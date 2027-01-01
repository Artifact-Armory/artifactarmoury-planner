// backend/src/routes/admin.ts
// Admin panel: user management, moderation, invite codes, analytics

import { Router } from 'express';
import { db } from '../db';
import logger from '../utils/logger';
import { authenticate, requireAdmin, requireSuperAdmin } from '../middleware/auth';
import { asyncHandler } from '../middleware/error';
import { ValidationError, NotFoundError } from '../middleware/error';
import crypto from 'crypto';
import { deleteFromStorage } from '../services/storage';
import { reverseEarningsForModel, reverseEarningsForOrderItem } from '../services/earnings';
import { createRefund } from '../services/stripe';
import { createNotification } from '../services/notifications';
import { sendContactReply, sendRefundNotification, sendApplicationApproved, sendApplicationApprovedUpgraded, sendApplicationRejected } from '../services/email';
import { sendWelcomeToNewArtist } from '../services/artistOnboarding';
import { sanitizeString } from '../utils/validation';
import { kickstarterClicks } from '../services/analytics';
import { kickstarterLink } from '../utils/kickstarterLink';
import { createBroadcast, sendSupportMessage } from '../services/messaging';
import { runPayoutCycle } from '../services/payouts';
import { setIntroOffer, cancelIntroOffer } from '../services/introCommission';
import { publicUrl } from '../services/r2';
import { vatPenceOn } from '../services/vat';
import { getSummary, getProducts } from '../services/artistAnalytics';
import { ensureRollupsFresh } from '../services/analyticsRollup';
import { parseRange } from './analytics';
import { getQueueHealth } from '../services/queueHealth';
import { rebakeModel, rebakeBatch } from '../services/proxyBake/rebake';
import { invalidateUserTokens } from '../middleware/auth';
import { estimateStripeFee } from '../services/cardFee';

const router = Router();

// Platform revenue figures only count orders placed on or after this instant.
// Everything before it was test purchases (set 2026-10-16). Orders, downloads and
// artist earnings are untouched — this only moves where the admin totals start.
const REVENUE_START_AT = new Date(process.env.REVENUE_START_AT || '2026-10-17T00:00:00Z');

// All admin routes require authentication and admin role
router.use(authenticate, requireAdmin);

/**
 * Gross refund for one order line: its net price plus its share of VAT at the rate
 * the order was charged. VAT was rounded per cart line at checkout (a bundle is one
 * line; Stripe Tax rounds its own way), so per-item shares can add up to a penny or
 * two more than was charged, and Stripe refuses a refund above what is left. The last
 * line to be refunded therefore takes exactly what remains of the order total.
 */
async function grossRefundForItem(orderId: string, itemId: string, orderTotal: unknown, itemNet: unknown, taxRate: unknown): Promise<number> {
  const netPence = Math.round(Number(itemNet) * 100);
  const grossPence = netPence + vatPenceOn(netPence, Number(taxRate) || 0);
  const { rows } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE refunded_at IS NULL AND id <> $2)::int AS others_left,
            COALESCE(SUM(refund_amount) FILTER (WHERE refunded_at IS NOT NULL), 0) AS refunded
     FROM order_items WHERE order_id = $1`,
    [orderId, itemId],
  );
  if (rows[0] && Number(rows[0].others_left) === 0) {
    const remainingPence = Math.round(Number(orderTotal) * 100) - Math.round(Number(rows[0].refunded) * 100);
    // Only a rounding correction: anything bigger means the figures disagree for
    // some other reason, and the per-line amount is the safer one to send.
    if (remainingPence >= 0 && Math.abs(remainingPence - grossPence) <= 5) return remainingPence / 100;
  }
  return grossPence / 100;
}

/**
 * Only a super admin may act against another admin, and nobody may act against a
 * super admin from the panel. Without this any admin could ban or delete the owner.
 */
async function assertMayManageUser(req: any, targetId: string): Promise<void> {
  const target = await db.query('SELECT role, is_super_admin FROM users WHERE id = $1', [targetId]);
  if (target.rows.length === 0) throw new NotFoundError('User');
  const t = target.rows[0];
  if (t.is_super_admin) throw new ValidationError('A super admin cannot be changed from the admin panel');
  if (t.role === 'admin' && !req.user?.is_super_admin) {
    throw new ValidationError('Only a super admin can change another admin');
  }
}

// ============================================================================
// DASHBOARD STATS
// ============================================================================

router.get('/dashboard',
  asyncHandler(async (req, res) => {
    // Overview stats
    const statsResult = await db.query(`
      SELECT 
        (SELECT COUNT(*) FROM users WHERE role = 'customer') as customer_count,
        (SELECT COUNT(*) FROM users WHERE role = 'artist') as artist_count,
        (SELECT COUNT(*) FROM models WHERE status = 'published') as published_models,
        (SELECT COUNT(*) FROM orders) as total_orders,
        (SELECT SUM(total) FROM orders WHERE payment_status = 'succeeded' AND created_at >= $1) as total_revenue,
        (SELECT COUNT(*) FROM orders WHERE created_at > CURRENT_DATE - INTERVAL '7 days') as orders_last_7_days,
        (SELECT COUNT(*) FROM models WHERE created_at > CURRENT_DATE - INTERVAL '7 days') as models_last_7_days
    `, [REVENUE_START_AT]);

    // Recent activity
    const activityResult = await db.query(
      `SELECT al.action, al.resource_type, al.resource_id, al.metadata, al.created_at, al.user_id, u.display_name
       FROM activity_log al
       LEFT JOIN users u ON al.user_id = u.id
       ORDER BY al.created_at DESC
       LIMIT 20`
    );

    // Pending reviews
    const flaggedResult = await db.query(
      `SELECT m.id, m.name, m.flagged_reason, m.created_at, u.artist_name
       FROM models m
       JOIN users u ON m.artist_id = u.id
       WHERE m.status = 'flagged'
       ORDER BY m.created_at DESC
       LIMIT 10`
    );

    // Preview bake queue depth (the proxy-bake worker). Guarded so the dashboard
    // still loads if the bake pipeline/table isn't present in this environment.
    // "failed" counts only bakes that are still broken: a failed job is ignored
    // once a newer job exists for the same model and part (re-baked or
    // re-uploaded), matching the Failed jobs list on the Processing queues page.
    let previewQueue: {
      queued: number;
      running: number;
      failed: number;
      failedModels: Array<{ id: string; name: string | null }>;
    } = { queued: 0, running: 0, failed: 0, failedModels: [] };
    try {
      const stillFailed = `j.status = 'failed' AND NOT EXISTS (
          SELECT 1 FROM proxy_bake_jobs n
           WHERE n.model_id = j.model_id
             AND n.part_id IS NOT DISTINCT FROM j.part_id
             AND n.created_at > j.created_at)`;
      const bake = await db.query(`
        SELECT
          COUNT(*) FILTER (WHERE j.status = 'queued')  AS queued,
          COUNT(*) FILTER (WHERE j.status = 'running') AS running,
          COUNT(*) FILTER (WHERE ${stillFailed})       AS failed
        FROM proxy_bake_jobs j
      `);
      const names = await db.query(`
        SELECT m.id, m.name, MAX(j.updated_at) AS failed_at
          FROM proxy_bake_jobs j
          LEFT JOIN models m ON m.id = j.model_id
         WHERE ${stillFailed}
         GROUP BY m.id, m.name
         ORDER BY failed_at DESC
         LIMIT 5
      `);
      const r = bake.rows[0] || {};
      previewQueue = {
        queued: Number(r.queued || 0),
        running: Number(r.running || 0),
        failed: Number(r.failed || 0),
        failedModels: names.rows.map((m: any) => ({ id: m.id, name: m.name ?? null })),
      };
    } catch {
      /* proxy_bake_jobs missing (pipeline off) — leave zeros */
    }

    // Platform revenue is owner-only. Regular admins see everything else.
    const stats = statsResult.rows[0];
    if (!(req as any).user?.is_super_admin) {
      delete stats.total_revenue;
    }

    res.json({
      stats,
      previewQueue,
      recentActivity: activityResult.rows,
      flaggedModels: flaggedResult.rows
    });
  })
);

// ============================================================================
// PLANNER STATS (admin dashboard "Planner" section)
// ============================================================================
// Built from data the site already keeps:
//   analytics_events  planner_open (one per planner visit) and planner_placement
//                     (one per piece dropped on a table). session_id is a random
//                     per-browser-tab id (sessionStorage, gone when the tab closes),
//                     user_id is NULL for guests. No IPs, no names, no cookies.
//   user_tables       saved tables (saving needs an account, owner by email).
//   table_models      which models are on which saved table.
// Admin accounts are left out of the signed-in figures so testing doesn't skew them.
router.get('/planner-stats',
  asyncHandler(async (req, res) => {
    const days = Math.max(1, Math.min(365, Number(req.query.days) || 30));
    const since = `NOW() - INTERVAL '${days} days'`;

    const [visits, building, saved, topPlaced, topSaved, tracking] = await Promise.all([
      // Planner visits (opens), split guest vs signed-in.
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE e.user_id IS NULL) AS guest_opens,
          COUNT(DISTINCT e.session_id) FILTER (WHERE e.user_id IS NULL) AS guest_visitors,
          COUNT(*) FILTER (WHERE e.user_id IS NOT NULL) AS member_opens,
          COUNT(DISTINCT e.user_id) AS member_visitors
        FROM analytics_events e
        LEFT JOIN users u ON u.id = e.user_id
        WHERE e.type = 'planner_open' AND e.created_at > ${since}
          AND (u.role IS NULL OR u.role <> 'admin')
      `),
      // People who actually built something (placed at least one piece).
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE e.user_id IS NULL) AS guest_placements,
          COUNT(DISTINCT e.session_id) FILTER (WHERE e.user_id IS NULL) AS guest_builders,
          COUNT(*) FILTER (WHERE e.user_id IS NOT NULL) AS member_placements,
          COUNT(DISTINCT e.user_id) AS member_builders
        FROM analytics_events e
        LEFT JOIN users u ON u.id = e.user_id
        WHERE e.type = 'planner_placement' AND e.created_at > ${since}
          AND (u.role IS NULL OR u.role <> 'admin')
      `),
      // Saved tables (all need an account).
      db.query(`
        SELECT
          COUNT(*) AS total,
          COUNT(*) FILTER (WHERE ut.created_at > ${since}) AS new_in_period,
          COUNT(*) FILTER (WHERE u.role = 'artist') AS by_artists,
          COUNT(*) FILTER (WHERE u.role IS DISTINCT FROM 'artist' AND u.role IS DISTINCT FROM 'admin') AS by_customers,
          COUNT(*) FILTER (WHERE ut.is_listed) AS listed,
          COUNT(DISTINCT LOWER(ut.user_email)) AS owners
        FROM user_tables ut
        LEFT JOIN users u ON LOWER(u.email) = LOWER(ut.user_email)
      `),
      // Most placed models in the period (guests + members, admins excluded).
      db.query(`
        SELECT m.id, m.name, a.artist_name,
               COUNT(*) AS placements,
               COUNT(DISTINCT COALESCE(e.user_id::text, e.session_id)) AS people,
               COUNT(*) FILTER (WHERE e.user_id IS NULL) AS guest_placements
        FROM analytics_events e
        JOIN models m ON m.id = e.model_id
        LEFT JOIN users a ON a.id = m.artist_id
        LEFT JOIN users u ON u.id = e.user_id
        WHERE e.type = 'planner_placement' AND e.created_at > ${since}
          AND (u.role IS NULL OR u.role <> 'admin')
        GROUP BY m.id, m.name, a.artist_name
        ORDER BY placements DESC
        LIMIT 10
      `),
      // Models on the most saved tables (all time).
      db.query(`
        SELECT m.id, m.name, a.artist_name, COUNT(*) AS tables
        FROM table_models tm
        JOIN models m ON m.id = tm.model_id
        LEFT JOIN users a ON a.id = m.artist_id
        GROUP BY m.id, m.name, a.artist_name
        ORDER BY tables DESC
        LIMIT 10
      `),
      // When each event started being recorded, so the page can say "since ...".
      db.query(`
        SELECT
          MIN(created_at) FILTER (WHERE type = 'planner_open') AS opens_since,
          MIN(created_at) FILTER (WHERE type = 'planner_placement') AS placements_since
        FROM analytics_events
        WHERE type IN ('planner_open', 'planner_placement')
      `),
    ]);

    const v = visits.rows[0] || {};
    const b = building.rows[0] || {};
    const s = saved.rows[0] || {};
    const t = tracking.rows[0] || {};
    const n = (x: any) => Number(x || 0);

    res.json({
      periodDays: days,
      visits: {
        guestOpens: n(v.guest_opens),
        guestVisitors: n(v.guest_visitors),
        memberOpens: n(v.member_opens),
        memberVisitors: n(v.member_visitors),
        trackedSince: t.opens_since ?? null,
      },
      building: {
        guestPlacements: n(b.guest_placements),
        guestBuilders: n(b.guest_builders),
        memberPlacements: n(b.member_placements),
        memberBuilders: n(b.member_builders),
        trackedSince: t.placements_since ?? null,
      },
      savedTables: {
        total: n(s.total),
        newInPeriod: n(s.new_in_period),
        byArtists: n(s.by_artists),
        byCustomers: n(s.by_customers),
        listed: n(s.listed),
        owners: n(s.owners),
      },
      topPlaced: topPlaced.rows.map((r: any) => ({
        id: r.id,
        name: r.name,
        artistName: r.artist_name ?? null,
        placements: n(r.placements),
        people: n(r.people),
        guestPlacements: n(r.guest_placements),
      })),
      topOnSavedTables: topSaved.rows.map((r: any) => ({
        id: r.id,
        name: r.name,
        artistName: r.artist_name ?? null,
        tables: n(r.tables),
      })),
    });
  })
);

// ============================================================================
// USER MANAGEMENT
// ============================================================================

// Get all users
router.get('/users',
  asyncHandler(async (req, res) => {
    const { role, status, search, page = 1, limit = 50 } = req.query;

    const offset = (Number(page) - 1) * Number(limit);
    
    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (role) {
      conditions.push(`role = $${paramIndex}`);
      params.push(role);
      paramIndex++;
    }

    if (status) {
      conditions.push(`account_status = $${paramIndex}`);
      params.push(status);
      paramIndex++;
    }

    if (search && typeof search === 'string') {
      conditions.push(`(email ILIKE $${paramIndex} OR display_name ILIKE $${paramIndex})`);
      params.push(`%${search}%`);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Get total count
    const countResult = await db.query(
      `SELECT COUNT(*) FROM users ${whereClause}`,
      params
    );
    const totalCount = parseInt(countResult.rows[0].count);

    // Get users
    const result = await db.query(
      `SELECT
        u.id, u.email, u.display_name, u.role, u.account_status,
        u.artist_name, u.created_at, u.last_login, u.commission_rate,
        u.intro_commission_rate, u.intro_commission_months, u.standard_commission_rate,
        u.intro_commission_starts_at, u.intro_commission_ends_at,
        COUNT(DISTINCT m.id) as model_count,
        COUNT(DISTINCT o.id) as order_count
       FROM users u
       LEFT JOIN models m ON u.id = m.artist_id
       LEFT JOIN orders o ON u.id = o.user_id
       ${whereClause}
       GROUP BY u.id
       ORDER BY u.created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, Number(limit), offset]
    );

    res.json({
      users: result.rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total: totalCount,
        pages: Math.ceil(totalCount / Number(limit))
      }
    });
  })
);

// Get single user details — profile + order history + published models +
// tables built, so an admin can click into a user from the Users list and
// see everything about them in one place without hunting across the Orders
// and Models admin screens.
router.get('/users/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const userResult = await db.query(
      `SELECT
        u.*,
        COUNT(DISTINCT m.id) as model_count,
        COUNT(DISTINCT o.id) as order_count,
        SUM(o.total) as total_spent
       FROM users u
       LEFT JOIN models m ON u.id = m.artist_id
       LEFT JOIN orders o ON u.id = o.user_id
       WHERE u.id = $1
       GROUP BY u.id`,
      [id]
    );

    if (userResult.rows.length === 0) {
      throw new NotFoundError('User');
    }

    const user = userResult.rows[0];
    // u.* carries credentials; the admin screen never needs them, and a leaked admin
    // session shouldn't hand over every user's password hash and 2FA secret.
    delete user.password_hash;
    delete user.totp_secret;
    delete user.totp_backup_codes;

    // Recent activity
    const activityResult = await db.query(
      `SELECT action, resource_type, resource_id, metadata, created_at
       FROM activity_log
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [id]
    );

    // Order history (as a buyer)
    const ordersResult = await db.query(
      `SELECT o.id, o.order_number, o.total, o.payment_status, o.fulfillment_status,
              o.created_at, COUNT(oi.id) as item_count
       FROM orders o
       LEFT JOIN order_items oi ON o.id = oi.order_id
       WHERE o.user_id = $1
       GROUP BY o.id
       ORDER BY o.created_at DESC
       LIMIT 50`,
      [id]
    );

    // Models uploaded/published (as an artist) — every status, not just published,
    // so an admin can see drafts/flagged models too.
    const modelsResult = await db.query(
      `SELECT id, name, status, processing_status, thumbnail_path, base_price,
              sale_count, view_count, created_at
       FROM models
       WHERE artist_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [id]
    );

    // Tables built in the planner. user_tables is keyed by email, not user id.
    const tablesResult = await db.query(
      `SELECT id, name, is_public, is_artist_display, view_count, clone_count,
              share_token, created_at, updated_at
       FROM user_tables
       WHERE user_email = $1
       ORDER BY updated_at DESC
       LIMIT 50`,
      [user.email]
    );

    res.json({
      user,
      recentActivity: activityResult.rows,
      orders: ordersResult.rows,
      models: modelsResult.rows,
      tables: tablesResult.rows,
    });
  })
);

// Sale analytics for an artist — the same read-side queries behind the artist's
// own dashboard (services/artistAnalytics.ts), just parameterised on :id instead
// of the caller's own userId, so an admin sees exactly what the artist sees.
router.get('/users/:id/analytics/summary',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const roleResult = await db.query('SELECT role FROM users WHERE id = $1', [id]);
    if (roleResult.rows.length === 0) throw new NotFoundError('User');
    if (roleResult.rows[0].role !== 'artist') {
      res.status(404).json({ error: 'Not an artist' });
      return;
    }
    await ensureRollupsFresh();
    res.json(await getSummary(id, parseRange(req.query)));
  })
);

router.get('/users/:id/analytics/products',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const roleResult = await db.query('SELECT role FROM users WHERE id = $1', [id]);
    if (roleResult.rows.length === 0) throw new NotFoundError('User');
    if (roleResult.rows[0].role !== 'artist') {
      res.status(404).json({ error: 'Not an artist' });
      return;
    }
    await ensureRollupsFresh();
    const sort = typeof req.query.sort === 'string' ? req.query.sort : 'units';
    res.json({ products: await getProducts(id, parseRange(req.query), sort) });
  })
);

/**
 * Change a user's role. The admin counterpart to the invite-code flow — for
 * promoting someone without a code, and for demoting an artist back to customer.
 *
 * Replaces the hand-run `UPDATE users SET role='artist'` this used to require,
 * which left no audit trail and could not be done by anyone who did not have
 * Postgres access.
 */
router.patch('/users/:id/role',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { role, artistName } = req.body ?? {};
    const adminId = (req as any).userId;

    const VALID_ROLES = ['customer', 'artist', 'admin'];
    if (!VALID_ROLES.includes(role)) {
      throw new ValidationError(`Role must be one of: ${VALID_ROLES.join(', ')}`);
    }

    // Granting or removing ADMIN is privilege escalation and stays super-admin
    // only. Customer <-> artist is routine seller onboarding, so any admin can
    // do it — gating that on super-admin too would just push everyone back to
    // running UPDATE statements by hand, which is what this replaces.
    const touchesAdminRole = role === 'admin';
    if (touchesAdminRole && !(req as any).user?.is_super_admin) {
      throw new ValidationError('Only a super admin can grant the admin role');
    }

    const existing = await db.query(
      'SELECT id, email, role, artist_name, is_super_admin FROM users WHERE id = $1',
      [id]
    );
    if (existing.rows.length === 0) throw new NotFoundError('User');
    const user = existing.rows[0];

    // Guard rails. An admin locking themselves out, or quietly stripping a
    // super-admin, are both one careless click away otherwise.
    if (user.id === adminId) {
      throw new ValidationError('You cannot change your own role');
    }
    if (user.is_super_admin && role !== 'admin') {
      throw new ValidationError('A super admin cannot be demoted from the admin panel');
    }
    // Removing someone's admin rights is the same privilege decision as granting
    // them, so it needs the same authority.
    if (user.role === 'admin' && !(req as any).user?.is_super_admin) {
      throw new ValidationError("Only a super admin can change an admin's role");
    }
    if (user.role === role) {
      throw new ValidationError(`This user is already a ${role}`);
    }

    // Promoting to artist needs a store name, since every listing renders it.
    // Reuse whatever they already had if this is a re-promotion.
    let nameForArtist: string | null = user.artist_name ?? null;
    if (role === 'artist') {
      if (!nameForArtist && !artistName) {
        throw new ValidationError('An artist name is required when promoting a user to artist');
      }
      if (artistName) nameForArtist = String(artistName).trim().slice(0, 80);
    }

    // NB: no artist_terms_accepted_at is written here. An admin promoting an
    // account is NOT that person agreeing to the seller terms, and recording it
    // as though they had would fabricate the exact evidence 063 exists to keep
    // honest. The artist is prompted to accept on first entering the dashboard.
    // "Is this a promotion to artist" goes in as its own boolean ($4). Reusing $2
    // for both `role = $2` (varchar) and `$2 = 'artist'` (text) makes Postgres
    // refuse the statement with "inconsistent types deduced for parameter $2".
    const updated = await db.query(
      `UPDATE users
          SET role = $2,
              artist_name = CASE WHEN $4 THEN $3 ELSE artist_name END,
              became_artist_at = CASE WHEN $4
                                      THEN COALESCE(became_artist_at, CURRENT_TIMESTAMP)
                                      ELSE became_artist_at END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING id, email, display_name, role, artist_name, became_artist_at,
                  artist_terms_accepted_at`,
      [id, role, nameForArtist, role === 'artist']
    );

    // Role lives in the JWT, so a demotion would otherwise leave the user holding
    // a token that still says 'artist' for up to its full 7-day life. Invalidate
    // every existing session on any role change — the privilege set just moved.
    await invalidateUserTokens(id);

    await db.query(
      `INSERT INTO activity_log (user_id, action, resource_type, resource_id, metadata, ip_address, user_agent)
       VALUES ($1, 'admin.role_changed', 'user', $2, $3, $4, $5)`,
      [adminId, id, JSON.stringify({ from: user.role, to: role, email: user.email }),
       req.ip, req.get('user-agent')]
    );

    await createNotification({
      userId: id,
      type: role === 'artist' ? 'account.became_artist' : 'account.role_changed',
      title: role === 'artist' ? 'Your account can now sell models' : 'Your account role changed',
      body: role === 'artist'
        ? 'An admin enabled selling on your account. Sign in again to open your artist dashboard.'
        : `Your account role is now "${role}". Please sign in again.`,
      link: role === 'artist' ? '/artist/models' : '/',
    });

    logger.info('Admin changed user role', { adminId, userId: id, from: user.role, to: role });
    res.json({ message: `Role updated to ${role}`, user: updated.rows[0] });
  })
);

// Update user status
router.patch('/users/:id/status',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    const validStatuses = ['active', 'suspended', 'banned'];
    if (!validStatuses.includes(status)) {
      throw new ValidationError('Invalid status');
    }
    if (id === (req as any).userId) {
      throw new ValidationError('You cannot change your own account status');
    }
    // Same authority rules as a role change: suspending an admin (or the owner)
    // locks them out, so a regular admin must not be able to do it.
    await assertMayManageUser(req, id);

    await db.query(
      `UPDATE users SET account_status = $1 WHERE id = $2`,
      [status, id]
    );

    logger.warn('User status changed by admin', {
      adminId: (req as any).userId,
      targetUserId: id,
      newStatus: status
    });

    res.json({ message: 'User status updated successfully' });
  })
);

// Set an artist's commission share (% of each sale THEY keep — platform keeps the
// remainder). Per-artist, so deals can differ from the site default (85).
router.patch('/users/:id/commission-rate',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { commissionRate } = req.body;

    const rate = Number(commissionRate);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100) {
      throw new ValidationError('commissionRate must be a number between 0 (exclusive) and 100');
    }

    const result = await db.query(
      `UPDATE users SET commission_rate = $1 WHERE id = $2 AND role = 'artist' RETURNING id, commission_rate`,
      [rate, id]
    );

    if (result.rows.length === 0) {
      throw new NotFoundError('Artist');
    }

    logger.warn('Artist commission rate changed by admin', {
      adminId: (req as any).userId,
      targetUserId: id,
      newRate: rate,
    });

    res.json({ message: 'Commission rate updated', commissionRate: Number(result.rows[0].commission_rate) });
  })
);

// Set an introductory commission offer: the artist keeps introRate% for
// `months` starting from their FIRST-EVER model publish (not from now), then
// automatically reverts to standardRate%. Pending until that publish happens —
// see services/introCommission.ts. Only settable while no offer is running.
router.put('/users/:id/intro-commission',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { introRate, months, standardRate } = req.body;

    const intro = Number(introRate);
    const term = Number(months);
    const std = standardRate == null ? undefined : Number(standardRate);

    if (!Number.isFinite(intro) || intro <= 0 || intro > 100) {
      throw new ValidationError('introRate must be a number between 0 (exclusive) and 100');
    }
    if (!Number.isInteger(term) || term <= 0 || term > 60) {
      throw new ValidationError('months must be a whole number between 1 and 60');
    }

    // Default the "revert to" rate to whatever the artist's rate currently is.
    let finalStandard = std;
    if (finalStandard === undefined) {
      const current = await db.query(`SELECT commission_rate FROM users WHERE id = $1`, [id]);
      if (current.rows.length === 0) throw new NotFoundError('Artist');
      finalStandard = Number(current.rows[0].commission_rate);
    }
    if (!Number.isFinite(finalStandard) || finalStandard <= 0 || finalStandard > 100) {
      throw new ValidationError('standardRate must be a number between 0 (exclusive) and 100');
    }

    const { startedImmediately } = await setIntroOffer(id, intro, term, finalStandard);

    logger.warn('Introductory commission offer set by admin', {
      adminId: (req as any).userId,
      targetUserId: id,
      introRate: intro,
      months: term,
      standardRate: finalStandard,
      startedImmediately,
    });

    res.json({
      message: startedImmediately
        ? `Introductory offer set and started immediately (this artist already has a published model)`
        : `Introductory offer set — it will start on this artist's first published model`,
      startedImmediately,
    });
  })
);

// Cancel a pending or active introductory offer. If it was active, the artist's
// commission_rate reverts to their standard rate immediately.
router.delete('/users/:id/intro-commission',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    await cancelIntroOffer(id);

    logger.warn('Introductory commission offer cancelled by admin', {
      adminId: (req as any).userId,
      targetUserId: id,
    });

    res.json({ message: 'Introductory offer cancelled' });
  })
);

// Delete user
router.delete('/users/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    if (id === (req as any).userId) {
      throw new ValidationError('Cannot delete your own account');
    }
    await assertMayManageUser(req, id);

    // A hard delete cascades through models, artist_earnings and payouts, and nulls
    // the user on their orders: an artist's sales ledger and payout history, or a
    // buyer's downloads, would vanish with no record. Ban such accounts instead.
    const history = await db.query(
      `SELECT EXISTS (SELECT 1 FROM orders WHERE user_id = $1 AND payment_status IN ('succeeded', 'refunded')) AS bought,
              EXISTS (SELECT 1 FROM artist_earnings WHERE artist_id = $1) AS earned,
              EXISTS (SELECT 1 FROM payouts WHERE artist_id = $1) AS paid`,
      [id]
    );
    const h = history.rows[0];
    if (h?.bought || h?.earned || h?.paid) {
      throw new ValidationError('This account has purchases, sales or payouts on record, so it cannot be deleted. Ban it instead.');
    }

    await db.query('DELETE FROM users WHERE id = $1', [id]);

    logger.warn('User deleted by admin', {
      adminId: (req as any).userId,
      deletedUserId: id
    });

    res.json({ message: 'User deleted successfully' });
  })
);

// ============================================================================
// MODEL MODERATION
// ============================================================================

// Every model in any status (drafts included — the public /browse the admin page
// used to read only ever returns published ones). Soft-deleted rows are left out.
router.get('/models',
  asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 24));
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const params: any[] = [];
    let where = `m.deleted_at IS NULL`;
    if (search) {
      params.push(`%${search}%`);
      where += ` AND (m.name ILIKE $1 OR u.artist_name ILIKE $1 OR u.email ILIKE $1)`;
    }
    const total = Number(
      (await db.query(`SELECT COUNT(*) FROM models m JOIN users u ON u.id = m.artist_id WHERE ${where}`, params))
        .rows[0]?.count ?? 0,
    );
    const rows = (
      await db.query(
        `SELECT m.id, m.name, m.status, m.processing_status, m.thumbnail_path, m.base_price, m.preview_only, m.created_at,
                u.artist_name, u.email AS artist_email
           FROM models m JOIN users u ON u.id = m.artist_id
          WHERE ${where}
          ORDER BY m.created_at DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, (page - 1) * limit],
      )
    ).rows;
    res.json({ models: rows, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
  })
);

// Get flagged models
router.get('/models/flagged',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT 
        m.*, u.artist_name, u.email as artist_email
       FROM models m
       JOIN users u ON m.artist_id = u.id
       WHERE m.status = 'flagged'
       ORDER BY m.created_at DESC`
    );

    res.json({
      flaggedModels: result.rows
    });
  })
);

// Flag model
router.post('/models/:id/flag',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) {
      throw new ValidationError('Reason is required');
    }

    await db.query(
      `UPDATE models 
       SET status = 'flagged', 
           flagged_reason = $1,
           moderated_by = $2,
           moderated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [reason, (req as any).userId, id]
    );

    logger.warn('Model flagged by admin', {
      adminId: (req as any).userId,
      modelId: id,
      reason
    });

    res.json({ message: 'Model flagged successfully' });
  })
);

// Approve model
router.post('/models/:id/approve',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    await db.query(
      `UPDATE models 
       SET status = 'published',
           flagged_reason = NULL,
           moderated_by = $1,
           moderated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [(req as any).userId, id]
    );

    logger.info('Model approved by admin', {
      adminId: (req as any).userId,
      modelId: id
    });

    res.json({ message: 'Model approved successfully' });
  })
);

// Aggregated per-model view of open user complaints — the "Flagged" tab on the
// Models admin page (AdminModels.tsx). One row per MODEL with at least one
// open/under_review/awaiting_info report, unlike GET /reports which is one row
// per report (that's the Moderation queue's own granularity). Registered before
// GET /models/:id so this literal path isn't swallowed by the dynamic one.
router.get('/models/reported',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT m.id, m.name, m.thumbnail_path, m.status, m.base_price, m.created_at,
              u.id AS artist_id, u.artist_name, u.email AS artist_email,
              COUNT(r.id) FILTER (WHERE r.status IN ('open','under_review','awaiting_info')) AS open_report_count,
              COUNT(r.id) AS total_report_count,
              MAX(r.created_at) AS last_reported_at,
              array_agg(DISTINCT r.reason) FILTER (WHERE r.status IN ('open','under_review','awaiting_info')) AS open_reasons
       FROM model_reports r
       JOIN models m ON m.id = r.model_id
       JOIN users u ON u.id = m.artist_id
       GROUP BY m.id, u.id, u.artist_name, u.email
       HAVING COUNT(r.id) FILTER (WHERE r.status IN ('open','under_review','awaiting_info')) > 0
       ORDER BY MAX(r.created_at) DESC`
    );

    res.json({
      models: result.rows.map((m: any) => ({
        ...m,
        open_reasons: (m.open_reasons || []).map((rsn: string) => REASON_LABELS[rsn] || rsn),
      })),
    });
  })
);

// Full detail for the "admin mode" model panel (AdminModels.tsx slide-over):
// the model + artist + its complete moderation history, both user-filed reports
// and admin-initiated actions (reason 'admin_action', see /moderate below).
router.get('/models/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const modelResult = await db.query(
      `SELECT m.*, u.artist_name, u.email AS artist_email, u.account_status AS artist_account_status
       FROM models m JOIN users u ON u.id = m.artist_id
       WHERE m.id = $1`,
      [id],
    );
    if (modelResult.rows.length === 0) throw new NotFoundError('Model');

    // SECURITY: admin is already fully entitled to every model, but there's no reason
    // for this response to carry the raw R2 keys either (2026-09-05 audit) — the admin
    // frontend never reads them, and it costs nothing to keep the same rule everywhere.
    const model = modelResult.rows[0];
    delete model.stl_file_path;
    delete model.glb_file_path;
    delete model.source_file_path;
    delete model.full_glb_path;
    delete model.lod_glb_path;
    delete model.display_stl_path;

    const reportsResult = await db.query(
      `SELECT r.id, r.report_number, r.reason, r.status, r.detail, r.resolution_action, r.resolution_summary,
              r.created_at, r.resolved_at, ru.display_name AS reporter_name, resu.display_name AS resolved_by_name
       FROM model_reports r
       LEFT JOIN users ru ON r.reporter_id = ru.id
       LEFT JOIN users resu ON r.resolved_by = resu.id
       WHERE r.model_id = $1
       ORDER BY r.created_at DESC`,
      [id],
    );

    res.json({
      model,
      kickstarterClicks: await kickstarterClicks(id, model.kickstarter_url),
      reports: reportsResult.rows.map((r: any) => ({ ...r, reason_label: REASON_LABELS[r.reason] || r.reason })),
    });
  })
);

// Preview-only listing for a Kickstarter campaign (migration 095). Admin only on purpose:
// the link is the one agreed with the artist, and tracks the pledges we send.
router.patch('/models/:id/kickstarter',
  asyncHandler(async (req, res) => {
    const { previewOnly, kickstarterUrl } = req.body ?? {};
    if (typeof previewOnly !== 'boolean') throw new ValidationError('previewOnly must be true or false');
    const url = kickstarterLink(kickstarterUrl);
    const updated = await db.query(
      `UPDATE models SET preview_only = $2, kickstarter_url = $3, updated_at = NOW()
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING id, preview_only, kickstarter_url`,
      [req.params.id, previewOnly, url],
    );
    if (updated.rows.length === 0) throw new NotFoundError('Model');
    logger.info('Kickstarter preview updated', { adminId: (req as any).userId, modelId: req.params.id, previewOnly, url });
    res.json({ model: updated.rows[0] });
  })
);

// "Fast actions" from the admin model panel — act on a model directly, with no
// existing user report required. Requires a message (forced in the frontend via
// a confirmation modal) that reaches the artist exactly the way a report
// decision does: a synthetic model_reports row (reporter_id NULL, reason
// 'admin_action') is created and immediately resolved through the same
// resolveReport() logic the moderation queue uses below, so the DB mutation,
// earnings reversal/refund handling, and artist notification are all identical
// — the artist sees this on their existing /artist/reports page.
const DIRECT_MODEL_ACTIONS = ['warn_artist', 'unpublish_model', 'flag_model', 'remove_model', 'refund_buyers', 'reinstate_model'];

router.post('/models/:id/moderate',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { action, message } = req.body ?? {};
    const adminId = (req as any).userId as string;

    if (!action || !DIRECT_MODEL_ACTIONS.includes(action)) {
      throw new ValidationError(`action must be one of: ${DIRECT_MODEL_ACTIONS.join(', ')}`);
    }
    if (!message || typeof message !== 'string' || message.trim().length < 5) {
      throw new ValidationError('Please write a short message to the artist explaining why (this is shown to them)');
    }

    const modelResult = await db.query(`SELECT id, artist_id FROM models WHERE id = $1`, [id]);
    if (modelResult.rows.length === 0) throw new NotFoundError('Model');
    const model = modelResult.rows[0];

    const inserted = await db.query(
      `INSERT INTO model_reports (model_id, artist_id, reporter_id, reason, status)
       VALUES ($1, $2, NULL, 'admin_action', 'open')
       RETURNING id`,
      [id, model.artist_id],
    );

    const result = await resolveReport(inserted.rows[0].id, action, message.trim(), adminId);

    logger.warn('Model moderated directly by admin', { adminId, modelId: id, action });
    res.json({ message: 'Action applied', ...result });
  })
);

// Delete model
router.delete('/models/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    await db.query('DELETE FROM models WHERE id = $1', [id]);

    logger.warn('Model deleted by admin', {
      adminId: (req as any).userId,
      modelId: id
    });

    res.json({ message: 'Model deleted successfully' });
  })
);

// Delete all models
router.delete('/models',
  asyncHandler(async (req, res) => {
    const client = await db.connect();

    let modelRows: Array<{
      stl_file_path: string | null;
      glb_file_path: string | null;
      thumbnail_path: string | null;
    }> = [];
    let imageRows: Array<{ image_path: string | null }> = [];

    try {
      await client.query('BEGIN');

      const modelsResult = await client.query(
        `SELECT stl_file_path, glb_file_path, thumbnail_path FROM models`
      );
      const imagesResult = await client.query(
        `SELECT image_path FROM model_images`
      );

      modelRows = modelsResult.rows;
      imageRows = imagesResult.rows;

      await client.query('DELETE FROM models');

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const filePaths = new Set<string>();

    for (const model of modelRows) {
      if (model.stl_file_path) filePaths.add(model.stl_file_path);
      if (model.glb_file_path) filePaths.add(model.glb_file_path);
      if (model.thumbnail_path) filePaths.add(model.thumbnail_path);
    }

    for (const image of imageRows) {
      if (image.image_path) filePaths.add(image.image_path);
    }

    if (filePaths.size > 0) {
      const deleteResults = await Promise.allSettled(
        Array.from(filePaths).map(filePath => deleteFromStorage(filePath))
      );

      const failed = deleteResults.filter(result => result.status === 'rejected');
      if (failed.length > 0) {
        logger.warn('Some model files failed to delete during bulk removal', {
          totalFiles: filePaths.size,
          failedCount: failed.length
        });
      }
    }

    logger.warn('All models purged by admin', {
      adminId: (req as any).userId,
      deletedCount: modelRows.length
    });

    res.json({
      message: 'All models deleted successfully',
      deletedCount: modelRows.length
    });
  })
);

// ============================================================================
// MODERATION — MODEL REPORTS
// ============================================================================

const REASON_LABELS: Record<string, string> = {
  copyright: 'Copyright infringement',
  offensive: 'Offensive / inappropriate',
  not_as_advertised: 'Not as advertised',
  no_printed_photo: 'No photo of a printed model',
  broken_file: 'Broken / unprintable file',
  other: 'Other',
  admin_action: 'Admin-initiated action',
};

// Counts behind every badge on the moderation queue: the sidebar nav link and
// the three tabs on the page itself (Open queue / Upheld / Dismissed). One
// query, shared so the two surfaces can never disagree.
async function getReportCounts() {
  const r = await db.query(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('open','under_review','awaiting_info')) AS open_count,
       COUNT(*) FILTER (WHERE status = 'resolved_upheld') AS upheld_count,
       COUNT(*) FILTER (WHERE status = 'resolved_dismissed') AS dismissed_count
     FROM model_reports`,
  );
  const row = r.rows[0] ?? {};
  return {
    openCount: parseInt(row.open_count ?? '0', 10) || 0,
    upheldCount: parseInt(row.upheld_count ?? '0', 10) || 0,
    dismissedCount: parseInt(row.dismissed_count ?? '0', 10) || 0,
  };
}

// Lightweight counts for the "Moderation" sidebar badge — mounted regardless of
// which admin page is open, so it needs its own cheap endpoint rather than
// fetching the full report list. Registered before /reports/:id so this literal
// path isn't swallowed by the dynamic one.
router.get('/reports/counts',
  asyncHandler(async (req, res) => {
    res.json(await getReportCounts());
  }),
);

// The moderation queue: report tiles, newest first, filterable by status.
// `q` is a free-text lookup (report number, model name, artist, or reporter) —
// searching an accurate record only works if you can actually find a report
// again later, including ones already resolved, so a search overrides the
// default "open queue only" view rather than being limited by it.
router.get('/reports',
  asyncHandler(async (req, res) => {
    const { status, q, page = 1, limit = 50 } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    const conditions: string[] = [];
    const params: any[] = [];
    if (status) { conditions.push(`r.status = $${params.length + 1}`); params.push(status); }
    // Default view hides resolved reports unless explicitly asked for — a
    // search, though, looks across every status, resolved included.
    else if (!q) conditions.push(`r.status IN ('open', 'under_review', 'awaiting_info')`);

    const term = typeof q === 'string' ? q.trim() : '';
    if (term) {
      const searchConds: string[] = [];
      const asNumber = term.replace(/^#/, '');
      if (/^\d+$/.test(asNumber)) {
        params.push(Number(asNumber));
        searchConds.push(`r.report_number = $${params.length}`);
      }
      params.push(`%${term}%`);
      const likeIdx = params.length;
      searchConds.push(`m.name ILIKE $${likeIdx}`);
      searchConds.push(`au.artist_name ILIKE $${likeIdx}`);
      searchConds.push(`au.display_name ILIKE $${likeIdx}`);
      searchConds.push(`au.email ILIKE $${likeIdx}`);
      searchConds.push(`ru.display_name ILIKE $${likeIdx}`);
      searchConds.push(`ru.email ILIKE $${likeIdx}`);
      conditions.push(`(${searchConds.join(' OR ')})`);
    }

    const fromClause = `FROM model_reports r
       LEFT JOIN models m ON r.model_id = m.id
       LEFT JOIN users au ON r.artist_id = au.id
       LEFT JOIN users ru ON r.reporter_id = ru.id`;
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await db.query(`SELECT COUNT(*) ${fromClause} ${whereClause}`, params);
    const totalCount = parseInt(countResult.rows[0].count);

    const result = await db.query(
      `SELECT r.id, r.report_number, r.reason, r.status, r.created_at, r.detail,
              r.model_id, m.name AS model_name, m.thumbnail_path, m.status AS model_status,
              r.artist_id, au.artist_name, au.display_name AS artist_display_name,
              r.reporter_id, ru.display_name AS reporter_name,
              (SELECT COUNT(*) FROM model_report_attachments a WHERE a.report_id = r.id) AS attachment_count
       ${fromClause}
       ${whereClause}
       ORDER BY
         ${term ? '' : `CASE r.status WHEN 'open' THEN 0 WHEN 'under_review' THEN 1 WHEN 'awaiting_info' THEN 2 ELSE 3 END,`}
         r.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, Number(limit), offset],
    );

    // Also surface counts for all three tabs — not just the one currently being
    // viewed — so switching tabs doesn't need a second round trip to know their badges.
    const counts = await getReportCounts();

    res.json({
      reports: result.rows.map((r: any) => ({ ...r, reason_label: REASON_LABELS[r.reason] || r.reason })),
      ...counts,
      pagination: { page: Number(page), limit: Number(limit), total: totalCount, pages: Math.ceil(totalCount / Number(limit)) },
    });
  }),
);

// Full report detail for the moderation drill-down. `id` is normally the
// report's UUID, but also accepts its short report_number (e.g. a plain
// "482" typed into a lookup box, or "#482") so a report can be looked up by
// the number an admin/artist would actually reference in a conversation.
router.get('/reports/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const asNumber = id.replace(/^#/, '');
    const byNumber = /^\d+$/.test(asNumber);

    const reportResult = await db.query(
      `SELECT r.*,
              m.name AS model_name, m.thumbnail_path, m.status AS model_status,
              m.description AS model_description, m.category AS model_category,
              au.artist_name, au.email AS artist_email, au.display_name AS artist_display_name,
              au.account_status AS artist_account_status, au.shadow_banned AS artist_shadow_banned,
              ru.display_name AS reporter_name, ru.email AS reporter_email,
              ru.shadow_banned AS reporter_shadow_banned,
              resu.display_name AS resolved_by_name
       FROM model_reports r
       LEFT JOIN models m ON r.model_id = m.id
       LEFT JOIN users au ON r.artist_id = au.id
       LEFT JOIN users ru ON r.reporter_id = ru.id
       LEFT JOIN users resu ON r.resolved_by = resu.id
       WHERE ${byNumber ? 'r.report_number = $1' : 'r.id = $1'}`,
      [byNumber ? Number(asNumber) : id],
    );
    if (reportResult.rows.length === 0) throw new NotFoundError('Report');
    const report = reportResult.rows[0];
    const reportId = report.id; // always the UUID from here on, regardless of how it was looked up

    const attachmentsResult = await db.query(
      `SELECT id, file_path, file_name, content_type, created_at
       FROM model_report_attachments WHERE report_id = $1 ORDER BY created_at ASC`,
      [reportId],
    );

    // Context: how many other reports on this model / against this artist.
    const historyResult = await db.query(
      `SELECT
        (SELECT COUNT(*) FROM model_reports x WHERE x.model_id = $1 AND x.id <> $3) AS other_reports_on_model,
        (SELECT COUNT(*) FROM model_reports x WHERE x.artist_id = $2 AND x.id <> $3) AS other_reports_on_artist,
        (SELECT COUNT(*) FROM models WHERE artist_id = $2) AS artist_model_count`,
      [report.model_id, report.artist_id, reportId],
    );

    // Mark an untouched report as under_review the moment an admin opens it.
    if (report.status === 'open') {
      await db.query(`UPDATE model_reports SET status = 'under_review', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [reportId]);
      report.status = 'under_review';
    }

    const repliesResult = await db.query(
      `SELECT rr.id, rr.is_admin, rr.body, rr.created_at, u.display_name AS sender_name
       FROM model_report_replies rr
       LEFT JOIN users u ON rr.sender_id = u.id
       WHERE rr.report_id = $1
       ORDER BY rr.created_at ASC`,
      [reportId],
    );

    res.json({
      report: { ...report, reason_label: REASON_LABELS[report.reason] || report.reason },
      attachments: attachmentsResult.rows.map((a: any) => ({ ...a, url: publicUrl(a.file_path) })),
      context: historyResult.rows[0],
      replies: repliesResult.rows,
    });
  }),
);

// Admin replies into a report's thread (e.g. following up on something the
// artist said back) — mirrors POST /reports/:id/reply on the artist side.
router.post('/reports/:id/reply',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { message } = req.body ?? {};
    const adminId = (req as any).userId as string;

    if (!message || typeof message !== 'string' || !message.trim()) {
      throw new ValidationError('A message is required');
    }
    const trimmed = message.trim().slice(0, 5000);

    const reportResult = await db.query(
      `SELECT r.id, r.report_number, r.artist_id, m.name AS model_name FROM model_reports r
       LEFT JOIN models m ON r.model_id = m.id WHERE r.id = $1`,
      [id],
    );
    if (reportResult.rows.length === 0) throw new NotFoundError('Report');
    const report = reportResult.rows[0];

    const inserted = await db.query(
      `INSERT INTO model_report_replies (report_id, sender_id, is_admin, body)
       VALUES ($1, $2, true, $3)
       RETURNING id, is_admin, body, created_at`,
      [id, adminId, trimmed],
    );

    if (report.artist_id) {
      createNotification({
        userId: report.artist_id,
        type: 'report_reply',
        title: `New reply on report #${report.report_number} ("${report.model_name || 'your model'}")`,
        body: trimmed,
        link: '/artist/reports',
      });
    }

    const adminResult = await db.query(`SELECT display_name FROM users WHERE id = $1`, [adminId]);
    logger.info('Admin replied to a report', { reportId: id, adminId });
    res.status(201).json({ reply: { ...inserted.rows[0], sender_name: adminResult.rows[0]?.display_name ?? null } });
  }),
);

// Apply a moderation action to a report, record findings, and notify the
// reporter + artist. Shared by POST /reports/:id/resolve (an admin working the
// report queue) and POST /models/:id/moderate (an admin acting on a model
// directly, via a synthetic report — see that route for why). Keeping this in
// one place means both paths mutate the model/earnings/refunds identically and
// notify the artist identically — there's exactly one way this happens, not two
// that could quietly drift apart.
async function resolveReport(id: string, action: string, summary: string, adminId: string, targetUserId?: string) {
    const VALID_ACTIONS = [
      'dismiss', 'request_info', 'warn_artist', 'unpublish_model', 'flag_model',
      'remove_model', 'refund_buyers', 'suspend_artist', 'ban_artist',
      'shadow_ban_user', 'reinstate_model',
    ];
    if (!action || !VALID_ACTIONS.includes(action)) {
      throw new ValidationError('A valid action is required');
    }
    if (!summary || typeof summary !== 'string' || summary.trim().length < 5) {
      throw new ValidationError('Please write a short findings summary (this is shown to the reporter and artist)');
    }

    const reportResult = await db.query(
      `SELECT r.*, m.name AS model_name FROM model_reports r
       LEFT JOIN models m ON r.model_id = m.id WHERE r.id = $1`,
      [id],
    );
    if (reportResult.rows.length === 0) throw new NotFoundError('Report');
    const report = reportResult.rows[0];
    const modelId = report.model_id;
    const artistId = report.artist_id;

    let newStatus = 'resolved_upheld';
    const notes: string[] = [];

    switch (action) {
      case 'dismiss':
        newStatus = 'resolved_dismissed';
        break;

      case 'request_info':
        newStatus = 'awaiting_info';
        break;

      case 'warn_artist':
        // Formal warning — recorded via notification + activity log below.
        break;

      case 'unpublish_model':
        if (modelId) await db.query(`UPDATE models SET status = 'draft', moderated_by = $1, moderated_at = CURRENT_TIMESTAMP WHERE id = $2`, [adminId, modelId]);
        break;

      case 'flag_model':
        if (modelId) await db.query(`UPDATE models SET status = 'flagged', flagged_reason = $1, moderated_by = $2, moderated_at = CURRENT_TIMESTAMP WHERE id = $3`, [summary, adminId, modelId]);
        break;

      case 'remove_model':
        // Archive (not hard-delete) so evidence + purchase history survive; the download
        // route blocks buyers on archived models, and we void the artist's un-paid earnings.
        if (modelId) {
          await db.query(`UPDATE models SET status = 'archived', flagged_reason = $1, moderated_by = $2, moderated_at = CURRENT_TIMESTAMP WHERE id = $3`, [summary, adminId, modelId]);
          const { reversed, alreadyPaid } = await reverseEarningsForModel(modelId, `Model removed: report ${id}`);
          notes.push(`voided ${reversed} un-paid earning(s)${alreadyPaid ? `, ${alreadyPaid} already paid`: ''}`);
        }
        break;

      case 'refund_buyers': {
        if (modelId) {
          // Refund each buyer's line for this model individually — gross,
          // including that line's own VAT share via the order's snapshotted
          // tax_rate (same computation as the single-item refund route above),
          // and marked refunded_at so their entitlement + this artist's
          // dashboard stats correctly stop counting it (see the refunded_at IS
          // NULL filters in models.ts/orders.ts/reports.ts/artists.ts). Then
          // void artist earnings and archive the model so downloads stop.
          const affected = await db.query(
            `SELECT oi.id AS order_item_id, o.id AS order_id, o.payment_intent_id,
                    o.user_id, o.tax_rate, o.total, oi.total_price, o.customer_email, o.order_number
             FROM orders o JOIN order_items oi ON oi.order_id = o.id
             WHERE oi.model_id = $1 AND o.payment_status = 'succeeded' AND oi.refunded_at IS NULL`,
            [modelId],
          );
          let refundCount = 0;
          for (const row of affected.rows) {
            if (!row.payment_intent_id) continue;
            const grossAmount = await grossRefundForItem(row.order_id, row.order_item_id, row.total, row.total_price, row.tax_rate);
            try {
              // Claim first, then refund — same reasoning as the single-line refund
              // route: a concurrent refund of the same line must not pay out twice.
              const claimed = await db.query(
                `UPDATE order_items SET refunded_at = CURRENT_TIMESTAMP, refunded_by = $1, refund_amount = $2
                 WHERE id = $3 AND refunded_at IS NULL`,
                [adminId, grossAmount, row.order_item_id],
              );
              if ((claimed.rowCount ?? 0) === 0) continue;
              try {
                await createRefund(row.payment_intent_id, grossAmount, 'requested_by_customer', `refund-item-${row.order_item_id}`);
              } catch (refundErr) {
                await db.query(
                  `UPDATE order_items SET refunded_at = NULL, refunded_by = NULL, refund_amount = NULL WHERE id = $1`,
                  [row.order_item_id],
                );
                throw refundErr;
              }
              const remaining = await db.query(
                `SELECT COUNT(*) FROM order_items WHERE order_id = $1 AND refunded_at IS NULL`,
                [row.order_id],
              );
              if (parseInt(remaining.rows[0].count, 10) === 0) {
                await db.query(`UPDATE orders SET payment_status = 'refunded' WHERE id = $1`, [row.order_id]);
              }
              refundCount++;
              if (row.user_id) {
                createNotification({
                  userId: row.user_id,
                  type: 'refund_issued',
                  title: `Refund issued for "${report.model_name}"`,
                  body: `We've refunded £${grossAmount.toFixed(2)} for this model following a moderation review.`,
                  link: '/dashboard/purchases',
                });
              }
              if (row.customer_email) {
                sendRefundNotification({
                  to: row.customer_email,
                  orderNumber: row.order_number,
                  itemName: report.model_name,
                  amount: grossAmount,
                  reason: 'following a moderation review',
                }).catch((err) => logger.error('Failed to send refund email', { error: err, orderId: row.order_id }));
              }
            } catch (err) {
              logger.error('Refund failed during moderation', { error: err, orderId: row.order_id, modelId });
            }
          }
          await db.query(`UPDATE models SET status = 'archived', flagged_reason = $1, moderated_by = $2, moderated_at = CURRENT_TIMESTAMP WHERE id = $3`, [summary, adminId, modelId]);
          await reverseEarningsForModel(modelId, `Buyers refunded: report ${id}`);
          notes.push(`refunded ${refundCount} buyer(s)`);
        }
        break;
      }

      case 'suspend_artist':
        if (artistId) await db.query(`UPDATE users SET account_status = 'suspended' WHERE id = $1`, [artistId]);
        break;

      case 'ban_artist':
        if (artistId) await db.query(`UPDATE users SET account_status = 'banned' WHERE id = $1`, [artistId]);
        break;

      case 'shadow_ban_user': {
        // Defaults to the reporter (abusive reporting); admin may target another user.
        const target = targetUserId || report.reporter_id;
        if (target) await db.query(`UPDATE users SET shadow_banned = true WHERE id = $1`, [target]);
        notes.push(`shadow-banned user ${target}`);
        break;
      }

      case 'reinstate_model':
        if (modelId) await db.query(`UPDATE models SET status = 'published', flagged_reason = NULL, moderated_by = $1, moderated_at = CURRENT_TIMESTAMP WHERE id = $2`, [adminId, modelId]);
        newStatus = 'resolved_dismissed';
        break;
    }

    // "awaiting_info" isn't a final resolution, so it has no resolved_at. Compute this
    // in JS rather than a SQL CASE that reuses $1 (Postgres can't always infer the
    // param's type across `status = $1` + `$1 = 'awaiting_info'`, which 500s as a
    // generic DB error).
    const resolvedAt = newStatus === 'awaiting_info' ? null : new Date();
    await db.query(
      `UPDATE model_reports
       SET status = $1, resolution_action = $2, resolution_summary = $3,
           resolved_by = $4, resolved_at = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [newStatus, action, summary, adminId, resolvedAt, id],
    );

    // Notify both parties of the outcome (except pure "request more info", which pings
    // the reporter only).
    if (report.reporter_id) {
      createNotification({
        userId: report.reporter_id,
        type: 'report_resolved',
        title: action === 'request_info'
          ? `We need more information about report #${report.report_number}`
          : `Update on report #${report.report_number} ("${report.model_name || 'a model'}")`,
        body: summary,
        link: '/dashboard',
      });
    }
    if (artistId && action !== 'request_info') {
      createNotification({
        userId: artistId,
        type: 'moderation_decision',
        title: `Moderation decision on report #${report.report_number} ("${report.model_name || 'your model'}")`,
        body: summary,
        link: '/artist/reports',
      });
    }

    logger.warn('Report resolved by admin', { adminId, reportId: id, reportNumber: report.report_number, action, notes });
    return { action, status: newStatus, notes };
}

router.post('/reports/:id/resolve',
  asyncHandler(async (req, res) => {
    const { action, summary, targetUserId } = req.body;
    const adminId = (req as any).userId;
    const result = await resolveReport(req.params.id, action, summary, adminId, targetUserId);
    res.json({ message: 'Report resolved', ...result });
  }),
);

// Directly toggle a user's shadow-ban (from the Users admin page).
router.patch('/users/:id/shadow-ban',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { shadowBanned } = req.body;
    await db.query(`UPDATE users SET shadow_banned = $1 WHERE id = $2`, [!!shadowBanned, id]);
    logger.warn('User shadow-ban toggled by admin', { adminId: (req as any).userId, targetUserId: id, shadowBanned: !!shadowBanned });
    res.json({ message: 'Shadow-ban updated', shadowBanned: !!shadowBanned });
  }),
);

// Manually trigger a payout cycle (clear matured earnings + pay eligible artists).
router.post('/payouts/run',
  asyncHandler(async (req, res) => {
    const result = await runPayoutCycle();
    logger.info('Payout cycle run manually by admin', { adminId: (req as any).userId, ...result });
    res.json({ message: 'Payout cycle complete', ...result });
  }),
);

// ============================================================================
// INVITE CODE MANAGEMENT
// ============================================================================

// Get all invite codes
router.get('/invites',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT 
        ic.*,
        u1.display_name as created_by_name,
        u2.display_name as used_by_name,
        u2.email as used_by_email
       FROM invite_codes ic
       LEFT JOIN users u1 ON ic.created_by = u1.id
       LEFT JOIN users u2 ON ic.used_by = u2.id
       ORDER BY ic.created_at DESC`
    );

    res.json({
      invites: result.rows
    });
  })
);

// Create invite code
router.post('/invites',
  asyncHandler(async (req, res) => {
    const { maxUses = 1, expiresInDays } = req.body;

    // Generate random code
    const code = generateInviteCode();

    // Calculate expiry
    let expiresAt = null;
    if (expiresInDays) {
      expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + Number(expiresInDays));
    }

    const result = await db.query(
      `INSERT INTO invite_codes (code, created_by, max_uses, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [code, (req as any).userId, maxUses, expiresAt]
    );

    logger.info('Invite code created', {
      adminId: (req as any).userId,
      code,
      maxUses,
      expiresAt
    });

    res.status(201).json({
      message: 'Invite code created successfully',
      invite: result.rows[0]
    });
  })
);

// Delete invite code
router.delete('/invites/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    await db.query('DELETE FROM invite_codes WHERE id = $1', [id]);

    logger.info('Invite code deleted', {
      adminId: (req as any).userId,
      inviteId: id
    });

    res.json({ message: 'Invite code deleted successfully' });
  })
);

// ============================================================================
// ORDER MANAGEMENT
// ============================================================================

// Get all orders. `search` matches the order number or the buyer (email or
// display name) — the account's current display name/email, not just the
// snapshotted customer_email on the order, so renamed/re-emailed accounts are
// still findable by their current details.
router.get('/orders',
  asyncHandler(async (req, res) => {
    const { status, search, page = 1, limit = 50 } = req.query;

    const offset = (Number(page) - 1) * Number(limit);

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (status) {
      conditions.push(`o.fulfillment_status = $${paramIndex}`);
      params.push(status);
      paramIndex++;
    }

    if (search && typeof search === 'string') {
      conditions.push(
        `(o.order_number ILIKE $${paramIndex} OR o.customer_email ILIKE $${paramIndex} OR u.email ILIKE $${paramIndex} OR u.display_name ILIKE $${paramIndex})`
      );
      params.push(`%${search}%`);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Get total count
    const countResult = await db.query(
      `SELECT COUNT(*) FROM orders o LEFT JOIN users u ON o.user_id = u.id ${whereClause}`,
      params
    );
    const totalCount = parseInt(countResult.rows[0].count);

    // Get orders
    const result = await db.query(
      `SELECT
        o.id, o.order_number, o.customer_email, o.total,
        o.payment_status, o.fulfillment_status,
        o.created_at, o.paid_at, o.shipped_at,
        u.display_name as customer_name,
        COUNT(oi.id) as item_count
       FROM orders o
       LEFT JOIN users u ON o.user_id = u.id
       LEFT JOIN order_items oi ON o.id = oi.order_id
       ${whereClause}
       GROUP BY o.id, u.display_name
       ORDER BY o.created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, Number(limit), offset]
    );

    res.json({
      orders: result.rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total: totalCount,
        pages: Math.ceil(totalCount / Number(limit))
      }
    });
  })
);

// Get single order details
router.get('/orders/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const orderResult = await db.query(
      `SELECT o.*, u.display_name as customer_name
       FROM orders o
       LEFT JOIN users u ON o.user_id = u.id
       WHERE o.id = $1`,
      [id]
    );

    if (orderResult.rows.length === 0) {
      throw new NotFoundError('Order');
    }

    // Get order items
    const itemsResult = await db.query(
      `SELECT oi.*, m.thumbnail_path
       FROM order_items oi
       LEFT JOIN models m ON oi.model_id = m.id
       WHERE oi.order_id = $1`,
      [id]
    );

    res.json({
      order: orderResult.rows[0],
      items: itemsResult.rows
    });
  })
);

// ============================================================================
// REFUND ONE LINE ITEM (migration 049) — the other items in the order are
// untouched and keep their download entitlement; see the `refunded_at IS
// NULL` filters added across models.ts/orders.ts/reports.ts/artists.ts.
// ============================================================================

router.post('/orders/:orderId/items/:itemId/refund',
  asyncHandler(async (req, res) => {
    const adminId = (req as any).userId as string;
    const { orderId, itemId } = req.params;

    const orderResult = await db.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    if (orderResult.rows.length === 0) throw new NotFoundError('Order');
    const order = orderResult.rows[0];

    const itemResult = await db.query(`SELECT * FROM order_items WHERE id = $1 AND order_id = $2`, [itemId, orderId]);
    if (itemResult.rows.length === 0) throw new NotFoundError('Order item');
    const item = itemResult.rows[0];

    if (item.refunded_at) throw new ValidationError('This item has already been refunded');
    if (order.payment_status !== 'succeeded') {
      throw new ValidationError('Only a succeeded order can be refunded');
    }
    if (!order.payment_intent_id) {
      throw new ValidationError('This order has no payment on file to refund');
    }

    // Refund the GROSS amount — total_price is net (tax lives only at the order
    // level, see schema.sql), so this line's VAT share is added back on using the
    // order's own snapshotted tax_rate (the rate actually charged), via the same
    // rounding function checkout used (vatPenceOn — must stay the single
    // definition of that rounding, see services/vat.ts).
    const grossAmount = await grossRefundForItem(orderId, itemId, order.total, item.total_price, order.tax_rate);

    // Claim the line BEFORE asking Stripe for money back. The check above reads and
    // the refund writes separately, so a double-click (or two admins) used to send two
    // Stripe refunds for one line. Only the request that flips refunded_at from NULL
    // goes on; the idempotency key is a second guard if a claim is ever undone and
    // retried after Stripe did act (e.g. its response was lost).
    const claimed = await db.query(
      `UPDATE order_items SET refunded_at = CURRENT_TIMESTAMP, refunded_by = $1, refund_amount = $2
       WHERE id = $3 AND refunded_at IS NULL`,
      [adminId, grossAmount, itemId],
    );
    if ((claimed.rowCount ?? 0) === 0) throw new ValidationError('This item has already been refunded');
    try {
      await createRefund(order.payment_intent_id, grossAmount, 'requested_by_customer', `refund-item-${itemId}`);
    } catch (err) {
      await db.query(
        `UPDATE order_items SET refunded_at = NULL, refunded_by = NULL, refund_amount = NULL WHERE id = $1`,
        [itemId],
      );
      throw err;
    }
    const { alreadyPaid } = await reverseEarningsForOrderItem(itemId, `Refunded by admin — order ${order.order_number}`);

    // If every item in the order is now refunded, reflect that at the order level.
    const remaining = await db.query(
      `SELECT COUNT(*) FROM order_items WHERE order_id = $1 AND refunded_at IS NULL`,
      [orderId],
    );
    let orderFullyRefunded = false;
    if (parseInt(remaining.rows[0].count, 10) === 0) {
      await db.query(`UPDATE orders SET payment_status = 'refunded' WHERE id = $1`, [orderId]);
      orderFullyRefunded = true;
    }

    if (order.user_id) {
      createNotification({
        userId: order.user_id,
        type: 'refund_issued',
        title: `Refund issued for "${item.model_name}"`,
        body: `We've refunded £${grossAmount.toFixed(2)} for this item from order ${order.order_number}.`,
        link: '/dashboard/purchases',
      });
    }
    if (order.customer_email) {
      sendRefundNotification({
        to: order.customer_email,
        orderNumber: order.order_number,
        itemName: item.model_name,
        amount: grossAmount,
      }).catch((err) => logger.error('Failed to send refund email', { error: err, orderId }));
    }

    logger.warn('Order item refunded', {
      adminId, orderId, itemId, grossAmount, alreadyPaidToArtist: alreadyPaid, orderFullyRefunded,
    });

    res.json({
      message: alreadyPaid
        ? `Refund issued (£${grossAmount.toFixed(2)}). Note: the artist had already been paid out for this sale — that payout was not clawed back.`
        : `Refund issued (£${grossAmount.toFixed(2)}).`,
      refundAmount: grossAmount,
      alreadyPaidToArtist: alreadyPaid,
      orderFullyRefunded,
    });
  }),
);

// Update order fulfillment status
router.patch('/orders/:id/fulfillment',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { status, trackingNumber, trackingUrl } = req.body;

    const validStatuses = ['pending', 'processing', 'printing', 'shipped', 'delivered', 'cancelled'];
    if (!validStatuses.includes(status)) {
      throw new ValidationError('Invalid fulfillment status');
    }

    const updates: string[] = ['fulfillment_status = $1'];
    const values: any[] = [status];
    let paramIndex = 2;

    if (trackingNumber) {
      updates.push(`tracking_number = $${paramIndex}`);
      values.push(trackingNumber);
      paramIndex++;
    }

    if (trackingUrl) {
      updates.push(`tracking_url = $${paramIndex}`);
      values.push(trackingUrl);
      paramIndex++;
    }

    if (status === 'shipped') {
      updates.push(`shipped_at = CURRENT_TIMESTAMP`);
    }

    values.push(id);

    await db.query(
      `UPDATE orders
       SET ${updates.join(', ')}
       WHERE id = $${paramIndex}`,
      values
    );

    logger.info('Order fulfillment updated by admin', {
      adminId: (req as any).userId,
      orderId: id,
      status
    });

    res.json({ message: 'Order fulfillment updated successfully' });
  })
);

// ============================================================================
// ANALYTICS
// ============================================================================

// Owner-only KPI overview: revenue (gross + platform cut), catalogue/user counts,
// view & visitor analytics, and a peak-hours histogram. One round-trip.
router.get('/analytics/overview',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const days = Math.max(1, Math.min(365, Number(req.query.period) || 30));

    const [
      revenue,
      counts,
      views,
      active,
      viewsByHour,
      viewsByDay,
      paidOrderTotals,
    ] = await Promise.all([
      // Gross revenue + platform's cut (total_price minus the artist's share).
      db.query(`
        SELECT
          -- Order totals summed per ORDER, not per joined item row (which counted a
          -- 3-item order's total three times).
          (SELECT COALESCE(SUM(total), 0) FROM orders
            WHERE payment_status = 'succeeded' AND created_at >= $1) AS total_revenue,
          COALESCE(SUM(oi.total_price - oi.artist_commission_amount), 0) AS site_revenue,
          COALESCE(SUM(oi.artist_card_fee), 0) AS card_fees,
          COUNT(DISTINCT o.id) AS paid_orders
        FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
        WHERE o.payment_status = 'succeeded' AND o.created_at >= $1
        -- NB: a PARTIAL refund (one item out of several) isn't backed out of these
        -- two figures — o.total/oi.total_price stay as originally charged unless
        -- every item in the order is refunded (which flips payment_status to
        -- 'refunded' and excludes it here). Pre-existing coarseness, not something
        -- this pass fixes; site_revenue would need order-level refund totals to do
        -- properly. Low-stakes: superadmin-only dashboard, not customer/artist-facing.
      `, [REVENUE_START_AT]),
      // Headline catalogue / user counts (all-time).
      db.query(`
        SELECT
          (SELECT COUNT(*) FROM users) AS total_users,
          (SELECT COUNT(*) FROM users WHERE role = 'artist') AS total_artists,
          (SELECT COUNT(*) FROM users WHERE role = 'customer') AS total_customers,
          (SELECT COUNT(*) FROM models) AS total_models,
          (SELECT COUNT(*) FROM models WHERE status = 'published') AS published_models,
          (SELECT COUNT(*) FROM orders) AS total_orders,
          (SELECT COALESCE(SUM(view_count), 0) FROM models) AS total_views
      `),
      // Windowed view + unique-visitor counts (timestamped events).
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') AS views_24h,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')  AS views_7d,
          COUNT(DISTINCT COALESCE(session_id, user_id::text))
            FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') AS visitors_24h,
          COUNT(DISTINCT COALESCE(session_id, user_id::text))
            FILTER (WHERE created_at > NOW() - INTERVAL '7 days')  AS visitors_7d
        FROM analytics_events
        WHERE type = 'product_view'
      `),
      // Active (logged-in) users by recency of any logged action.
      db.query(`
        SELECT
          COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours') AS active_24h,
          COUNT(DISTINCT user_id) FILTER (WHERE created_at > NOW() - INTERVAL '30 days')  AS active_30d
        FROM activity_log
      `),
      // Peak-times histogram: views bucketed by hour-of-day in UK local time
      // (Europe/London handles BST/GMT automatically) over the window.
      db.query(`
        SELECT EXTRACT(HOUR FROM created_at AT TIME ZONE 'Europe/London')::int AS hour, COUNT(*) AS views
        FROM analytics_events
        WHERE type = 'product_view'
          AND created_at > NOW() - INTERVAL '${days} days'
        GROUP BY hour
        ORDER BY hour
      `),
      // Daily view trend over the window (UK-local day boundaries).
      db.query(`
        SELECT DATE(created_at AT TIME ZONE 'Europe/London') AS date, COUNT(*) AS views
        FROM analytics_events
        WHERE type = 'product_view'
          AND created_at > NOW() - INTERVAL '${days} days'
        GROUP BY 1
        ORDER BY 1
      `),
      // Each paid order's charge + buyer country, to estimate Stripe's fees on it.
      db.query(`
        SELECT total, tax_country FROM orders
        WHERE payment_status = 'succeeded' AND created_at >= $1
      `, [REVENUE_START_AT]),
    ]);

    const stripeFeesEstimate = Math.round(
      paidOrderTotals.rows.reduce((sum: number, r: any) => sum + estimateStripeFee(Number(r.total), r.tax_country), 0) * 100
    ) / 100;

    // Fill every hour 0–23 so the chart has no gaps.
    const hourMap = new Map<number, number>(
      viewsByHour.rows.map((r: any) => [Number(r.hour), Number(r.views)])
    );
    const viewsByHourOfDay = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      views: hourMap.get(h) ?? 0,
    }));

    res.json({
      periodDays: days,
      totals: {
        totalRevenue: Number(revenue.rows[0].total_revenue),
        siteRevenue: Number(revenue.rows[0].site_revenue),
        // Card fees taken from artists' shares (already inside siteRevenue).
        cardFees: Number(revenue.rows[0].card_fees),
        stripeFeesEstimate,
        paidOrders: Number(revenue.rows[0].paid_orders),
        totalOrders: Number(counts.rows[0].total_orders),
        totalUsers: Number(counts.rows[0].total_users),
        totalArtists: Number(counts.rows[0].total_artists),
        totalCustomers: Number(counts.rows[0].total_customers),
        totalModels: Number(counts.rows[0].total_models),
        publishedModels: Number(counts.rows[0].published_models),
        totalViews: Number(counts.rows[0].total_views),
        views24h: Number(views.rows[0].views_24h),
        views7d: Number(views.rows[0].views_7d),
        visitors24h: Number(views.rows[0].visitors_24h),
        visitors7d: Number(views.rows[0].visitors_7d),
        activeUsers24h: Number(active.rows[0].active_24h),
        activeUsers30d: Number(active.rows[0].active_30d),
      },
      viewsByHourOfDay,
      viewsByDay: viewsByDay.rows.map((r: any) => ({
        date: r.date,
        views: Number(r.views),
      })),
    });
  })
);

router.get('/analytics/revenue',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const { period = '30' } = req.query;

    const days = Number(period);

    // Revenue by day
    const revenueResult = await db.query(
      `SELECT 
        DATE(paid_at) as date,
        COUNT(*) as order_count,
        SUM(total) as revenue
       FROM orders
       WHERE paid_at > CURRENT_DATE - INTERVAL '${days} days'
         AND payment_status = 'succeeded'
         AND created_at >= $1
       GROUP BY DATE(paid_at)
       ORDER BY date DESC`,
      [REVENUE_START_AT]
    );

    // Revenue by category
    const categoryResult = await db.query(
      `SELECT 
        m.category,
        COUNT(DISTINCT oi.id) as sales_count,
        SUM(oi.total_price) as revenue
       FROM order_items oi
       JOIN models m ON oi.model_id = m.id
       JOIN orders o ON oi.order_id = o.id
       WHERE o.paid_at > CURRENT_DATE - INTERVAL '${days} days'
         AND o.payment_status = 'succeeded' AND oi.refunded_at IS NULL
         AND o.created_at >= $1
       GROUP BY m.category
       ORDER BY revenue DESC`,
      [REVENUE_START_AT]
    );

    // Top selling models
    const topModelsResult = await db.query(
      `SELECT 
        m.id, m.name, m.thumbnail_path,
        COUNT(oi.id) as sales_count,
        SUM(oi.total_price) as revenue,
        u.artist_name
       FROM order_items oi
       JOIN models m ON oi.model_id = m.id
       JOIN users u ON m.artist_id = u.id
       JOIN orders o ON oi.order_id = o.id
       WHERE o.paid_at > CURRENT_DATE - INTERVAL '${days} days'
         AND o.payment_status = 'succeeded' AND oi.refunded_at IS NULL
         AND o.created_at >= $1
       GROUP BY m.id, u.artist_name
       ORDER BY sales_count DESC
       LIMIT 10`,
      [REVENUE_START_AT]
    );

    // Top artists
    const topArtistsResult = await db.query(
      `SELECT 
        u.id, u.artist_name,
        COUNT(DISTINCT oi.id) as sales_count,
        SUM(oi.artist_commission_amount) as earnings
       FROM order_items oi
       JOIN users u ON oi.artist_id = u.id
       JOIN orders o ON oi.order_id = o.id
       WHERE o.paid_at > CURRENT_DATE - INTERVAL '${days} days'
         AND o.payment_status = 'succeeded' AND oi.refunded_at IS NULL
         AND o.created_at >= $1
       GROUP BY u.id
       ORDER BY sales_count DESC
       LIMIT 10`,
      [REVENUE_START_AT]
    );

    res.json({
      revenueByDay: revenueResult.rows,
      revenueByCategory: categoryResult.rows,
      topModels: topModelsResult.rows,
      topArtists: topArtistsResult.rows
    });
  })
);

router.get('/analytics/users',
  requireSuperAdmin,
  asyncHandler(async (req, res) => {
    const { period = '30' } = req.query;

    const days = Number(period);

    // User growth
    const growthResult = await db.query(
      `SELECT 
        DATE(created_at) as date,
        role,
        COUNT(*) as new_users
       FROM users
       WHERE created_at > CURRENT_DATE - INTERVAL '${days} days'
       GROUP BY DATE(created_at), role
       ORDER BY date DESC`
    );

    // Active users
    const activeResult = await db.query(
      `SELECT 
        COUNT(DISTINCT user_id) as active_users
       FROM activity_log
       WHERE created_at > CURRENT_DATE - INTERVAL '${days} days'`
    );

    res.json({
      userGrowth: growthResult.rows,
      activeUsers: activeResult.rows[0]
    });
  })
);

// ============================================================================
// SYSTEM SETTINGS
// ============================================================================

router.get('/settings',
  asyncHandler(async (req, res) => {
    // In a real app, these would come from a settings table
    const settings = {
      siteName: 'Terrain Builder',
      maintenanceMode: false,
      registrationEnabled: true,
      artistRegistrationEnabled: true,
      maxUploadSize: 100, // MB
      commissionRate: 15, // Default %
      shippingEnabled: true
    };

    res.json({ settings });
  })
);

// ============================================================================
// ACTIVITY LOG
// ============================================================================

router.get('/activity',
  asyncHandler(async (req, res) => {
    const { page = 1, limit = 100, action, userId } = req.query;

    const offset = (Number(page) - 1) * Number(limit);
    
    const conditions: string[] = [];
    const params: any[] = [];
    let paramIndex = 1;

    if (action) {
      conditions.push(`action = $${paramIndex}`);
      params.push(action);
      paramIndex++;
    }

    if (userId) {
      conditions.push(`user_id = $${paramIndex}`);
      params.push(userId);
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // Get total count
    const countResult = await db.query(
      `SELECT COUNT(*) FROM activity_log ${whereClause}`,
      params
    );
    const totalCount = parseInt(countResult.rows[0].count);

    // Get activity
    const result = await db.query(
      `SELECT 
        al.*,
        u.display_name, u.email
       FROM activity_log al
       LEFT JOIN users u ON al.user_id = u.id
       ${whereClause}
       ORDER BY al.created_at DESC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, Number(limit), offset]
    );

    res.json({
      activity: result.rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total: totalCount,
        pages: Math.ceil(totalCount / Number(limit))
      }
    });
  })
);

// ============================================================================
// SITE MESSAGING (migration 022): broadcasts + one-to-one support DMs
// ============================================================================

// Broadcast an announcement to an audience. One-way (recipients can't reply).
router.post('/messages/broadcast',
  asyncHandler(async (req, res) => {
    const adminId = (req as any).userId as string;
    const { subject, body, audience } = req.body ?? {};
    if (!subject || typeof subject !== 'string' || !subject.trim()) {
      throw new ValidationError('A subject is required');
    }
    if (!body || typeof body !== 'string' || !body.trim()) {
      throw new ValidationError('A message body is required');
    }
    const aud = ['all', 'customers', 'artists'].includes(audience) ? audience : 'all';
    const result = await createBroadcast({
      subject: subject.trim().slice(0, 255),
      body: body.trim().slice(0, 5000),
      createdBy: adminId,
      audience: aud,
    });
    logger.info('Admin broadcast sent', { adminId, audience: aud, recipients: result.recipients });
    res.status(201).json({ message: 'Broadcast sent', ...result });
  })
);

// Send a one-to-one support message to a user (by id or email). Repliable.
router.post('/messages/dm',
  asyncHandler(async (req, res) => {
    const adminId = (req as any).userId as string;
    const { userId, email, body, subject } = req.body ?? {};
    if (!body || typeof body !== 'string' || !body.trim()) {
      throw new ValidationError('A message body is required');
    }
    let targetId: string | undefined = typeof userId === 'string' ? userId : undefined;
    if (!targetId && typeof email === 'string' && email.trim()) {
      const found = await db.query('SELECT id FROM users WHERE lower(email) = lower($1)', [email.trim()]);
      if (found.rows.length === 0) throw new NotFoundError('User');
      targetId = found.rows[0].id;
    }
    if (!targetId) throw new ValidationError('A target userId or email is required');

    const conversationId = await sendSupportMessage(
      targetId,
      body.trim().slice(0, 5000),
      adminId,
      typeof subject === 'string' ? subject.trim().slice(0, 255) : undefined,
    );
    logger.info('Admin support DM sent', { adminId, targetId });
    res.status(201).json({ message: 'Message sent', conversationId });
  })
);

// List support threads (repliable system conversations) for the admin desk, newest
// activity first, flagging those whose last message came from the user (needs a reply).
router.get('/messages/threads',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const result = await db.query(
      `SELECT c.id, c.subject, c.last_message_at, c.last_message_preview,
              u.id AS user_id, u.email AS user_email,
              COALESCE(NULLIF(u.artist_name, ''), u.display_name) AS user_name,
              lm.sender_id AS last_sender_id,
              (lm.sender_id IS NOT NULL) AS awaiting_reply
       FROM conversations c
       JOIN conversation_participants p ON p.conversation_id = c.id
       JOIN users u ON u.id = p.user_id
       LEFT JOIN LATERAL (
         SELECT sender_id FROM messages m
         WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1
       ) lm ON true
       WHERE c.kind = 'system' AND c.allow_replies = true
       ORDER BY c.last_message_at DESC
       LIMIT $1`,
      [limit],
    );
    res.json({ threads: result.rows });
  })
);

// ============================================================================
// CONVERSATION REPORTS (migration 023): review reported message threads
// ============================================================================

// Queue: open/under-review first, newest first. Optional ?status= filter.
router.get('/conversation-reports',
  asyncHandler(async (req, res) => {
    const { status } = req.query;
    const params: any[] = [];
    let where = '';
    if (status && typeof status === 'string') {
      params.push(status);
      where = `WHERE r.status = $1`;
    }
    const result = await db.query(
      `SELECT r.id, r.reason, r.status, r.detail, r.created_at, r.resolved_at,
              r.resolution_action, r.resolution_summary, r.conversation_id,
              r.reporter_id, COALESCE(NULLIF(rep.artist_name, ''), rep.display_name) AS reporter_name,
              r.reported_user_id, COALESCE(NULLIF(ru.artist_name, ''), ru.display_name) AS reported_user_name,
              ru.account_status AS reported_account_status, ru.shadow_banned AS reported_shadow_banned,
              jsonb_array_length(r.snapshot -> 'messages') AS message_count
       FROM conversation_reports r
       LEFT JOIN users rep ON rep.id = r.reporter_id
       LEFT JOIN users ru ON ru.id = r.reported_user_id
       ${where}
       ORDER BY (r.status IN ('open', 'under_review')) DESC, r.created_at DESC
       LIMIT 200`,
      params,
    );
    const openCountResult = await db.query(
      `SELECT COUNT(*) AS c FROM conversation_reports WHERE status IN ('open', 'under_review')`,
    );
    res.json({ reports: result.rows, openCount: parseInt(openCountResult.rows[0]?.c ?? '0', 10) || 0 });
  })
);

// One report with its captured snapshot.
router.get('/conversation-reports/:id',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT r.*,
              COALESCE(NULLIF(rep.artist_name, ''), rep.display_name) AS reporter_name,
              rep.email AS reporter_email,
              COALESCE(NULLIF(ru.artist_name, ''), ru.display_name) AS reported_user_name,
              ru.email AS reported_user_email,
              ru.account_status AS reported_account_status,
              ru.shadow_banned AS reported_shadow_banned,
              rb.display_name AS resolved_by_name
       FROM conversation_reports r
       LEFT JOIN users rep ON rep.id = r.reporter_id
       LEFT JOIN users ru ON ru.id = r.reported_user_id
       LEFT JOIN users rb ON rb.id = r.resolved_by
       WHERE r.id = $1`,
      [req.params.id],
    );
    if (result.rows.length === 0) throw new NotFoundError('Report');

    // Mark an unreviewed report as under_review when an admin opens it.
    if (result.rows[0].status === 'open') {
      await db.query(
        `UPDATE conversation_reports SET status = 'under_review', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [req.params.id],
      );
      result.rows[0].status = 'under_review';
    }
    res.json({ report: result.rows[0] });
  })
);

// Resolve: dismiss, or uphold and act on the reported user.
router.post('/conversation-reports/:id/resolve',
  asyncHandler(async (req, res) => {
    const adminId = (req as any).userId as string;
    const { id } = req.params;
    const { action, summary } = req.body ?? {};

    const VALID = ['dismiss', 'warn_user', 'shadow_ban_user', 'suspend_user', 'ban_user'];
    if (!action || !VALID.includes(action)) throw new ValidationError('A valid action is required');
    if (!summary || typeof summary !== 'string' || !summary.trim()) {
      throw new ValidationError('A resolution summary is required');
    }

    const r = await db.query(`SELECT * FROM conversation_reports WHERE id = $1`, [id]);
    if (r.rows.length === 0) throw new NotFoundError('Report');
    const report = r.rows[0];
    const target = report.reported_user_id;

    const notes: string[] = [];
    switch (action) {
      case 'shadow_ban_user':
        if (target) { await db.query(`UPDATE users SET shadow_banned = true WHERE id = $1`, [target]); notes.push('shadow-banned reported user'); }
        break;
      case 'suspend_user':
        if (target) { await db.query(`UPDATE users SET account_status = 'suspended' WHERE id = $1`, [target]); notes.push('suspended reported user'); }
        break;
      case 'ban_user':
        if (target) { await db.query(`UPDATE users SET account_status = 'banned' WHERE id = $1`, [target]); notes.push('banned reported user'); }
        break;
      case 'warn_user':
        if (target) {
          createNotification({
            userId: target,
            type: 'moderation_warning',
            title: 'Warning about your conduct',
            body: summary.trim(),
            link: '/dashboard/messages',
          });
          notes.push('warned reported user');
        }
        break;
    }

    const newStatus = action === 'dismiss' ? 'resolved_dismissed' : 'resolved_upheld';
    await db.query(
      `UPDATE conversation_reports
       SET status = $1, resolution_action = $2, resolution_summary = $3,
           resolved_by = $4, resolved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $5`,
      [newStatus, action, summary.trim(), adminId, id],
    );

    if (report.reporter_id) {
      createNotification({
        userId: report.reporter_id,
        type: 'report_resolved',
        title: 'Update on the conversation you reported',
        body: summary.trim(),
        link: '/dashboard/messages',
      });
    }

    logger.warn('Conversation report resolved', { adminId, reportId: id, action, notes });
    res.json({ message: 'Report resolved', action, status: newStatus, notes });
  })
);

// ============================================================================
// PROCESSING QUEUES (migration 062): is upload processing actually working?
// Read-only dashboard data plus a requeue escape hatch. The alarm in
// services/queueAlarm.ts pushes the same signal out by email/bell; this is
// where you look once it has.
// ============================================================================

router.get('/queues',
  asyncHandler(async (_req, res) => {
    res.json(await getQueueHealth());
  })
);

/**
 * Hand a stuck or failed job back to the queue.
 *
 * The runbook action for "uploads are stuck". Clearing locked_at/locked_by as
 * well as the status matters: a row left 'running' by a worker that died is
 * still lock-held, and resetting only the status would leave the next claim
 * skipping it until the stale-lock window expired anyway. attempts is reset so
 * a job that already burned its max_attempts can actually run again.
 */
router.post('/queues/:queue/:jobId/requeue',
  asyncHandler(async (req, res) => {
    const { queue, jobId } = req.params;
    // Fixed allowlist — the table name is interpolated, so it must never come
    // from user input.
    const TABLES: Record<string, string> = {
      ingest: 'model_ingest_jobs',
      bake: 'proxy_bake_jobs',
      full_glb: 'full_glb_jobs',
    };
    const table = TABLES[queue];
    if (!table) throw new ValidationError('Unknown queue');

    const result = await db.query(
      `UPDATE ${table}
          SET status = 'queued', attempts = 0, error = NULL,
              locked_at = NULL, locked_by = NULL, updated_at = NOW()
        WHERE id = $1
        RETURNING id, status`,
      [jobId]
    );
    if (result.rows.length === 0) throw new NotFoundError('Job');

    logger.info('Admin requeued job', { adminId: (req as any).userId, queue, jobId });
    res.json({ message: 'Job requeued', job: result.rows[0] });
  })
);

/** Re-bake a slice of the catalogue, `limit` models from `offset`. Step through with nextOffset. */
router.post('/models/rebake-batch',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(String(req.body?.limit ?? 10), 10) || 10, 1), 50);
    const offset = Math.max(parseInt(String(req.body?.offset ?? 0), 10) || 0, 0);
    const result = await rebakeBatch(limit, offset);
    logger.info('Admin queued re-bake batch', { adminId: (req as any).userId, limit, offset });
    res.json(result);
  })
);

/**
 * Re-bake one model (and its set parts) with the worker's CURRENT config.
 *
 * The in-platform alternative to `railway run npm run backfill:planner-lod --
 * --model <id> --force`, for when reaching the database from a laptop is not an
 * option. Only queues jobs - the worker does the bake - and refuses to queue when
 * no worker is alive, since jobs nobody will run just look like success.
 */
router.post('/models/:id/rebake',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new ValidationError('That is not a valid model id.');
    }
    const result = await rebakeModel(id);
    logger.info('Admin queued model re-bake', { adminId: (req as any).userId, modelId: id, queued: result.queued.length });
    res.json(result);
  })
);

// ============================================================================
// SIMILAR-MODEL REVIEWS (migration 072): uploads whose geometry fingerprint
// matched another artist's model. They are not rejected and the artist is not
// told; an admin compares the pair and either clears (approves) it as independent
// work or takes the upload down (rejects it as a copy).
// ============================================================================

const REVIEW_MODEL_COLUMNS = (alias: string, prefix: string) => `
  ${alias}.id AS ${prefix}_id, ${alias}.name AS ${prefix}_name, ${alias}.thumbnail_path AS ${prefix}_thumbnail_path,
  ${alias}.status AS ${prefix}_status, ${alias}.processing_status AS ${prefix}_processing_status,
  ${alias}.width AS ${prefix}_width, ${alias}.depth AS ${prefix}_depth, ${alias}.height AS ${prefix}_height,
  ${alias}.part_count AS ${prefix}_part_count, ${alias}.created_at AS ${prefix}_created_at,
  ${alias}.artist_id AS ${prefix}_artist_id`;

router.get('/geometry-reviews',
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'open';
    if (!['open', 'cleared', 'taken_down'].includes(status)) {
      throw new ValidationError('status must be open, cleared or taken_down');
    }
    const result = await db.query(
      `SELECT r.id, r.score, r.distances, r.file_label, r.status, r.resolution_note,
              r.resolved_at, r.created_at, ru.display_name AS resolved_by_name,
              ${REVIEW_MODEL_COLUMNS('m', 'upload')}, ua.display_name AS upload_artist_name,
              ${REVIEW_MODEL_COLUMNS('o', 'matched')}, oa.display_name AS matched_artist_name
         FROM geometry_match_reviews r
         JOIN models m ON m.id = r.model_id
         JOIN users ua ON ua.id = m.artist_id
         JOIN models o ON o.id = r.matched_model_id
         JOIN users oa ON oa.id = o.artist_id
         LEFT JOIN users ru ON ru.id = r.resolved_by
        WHERE r.status = $1
        ORDER BY r.created_at DESC
        LIMIT 200`,
      [status],
    );
    const openResult = await db.query(`SELECT COUNT(*) FROM geometry_match_reviews WHERE status = 'open'`);
    res.json({ reviews: result.rows, openCount: parseInt(openResult.rows[0]?.count ?? '0') });
  }),
);

// Decide a review: 'clear' (independent work, leave it live) or 'take_down'
// (a copy: archive the upload, void its artist's un-paid earnings, tell them).
router.patch('/geometry-reviews/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { action, note } = req.body ?? {};
    const adminId = (req as any).userId as string;
    if (action !== 'clear' && action !== 'take_down') {
      throw new ValidationError('action must be "clear" or "take_down"');
    }
    const cleanNote = typeof note === 'string' ? note.trim().slice(0, 2000) : '';
    if (action === 'take_down' && cleanNote.length < 10) {
      throw new ValidationError('Give a reason (10+ characters) — it is sent to the artist');
    }

    // Claim atomically so two admins can't decide the same review twice.
    const claimed = await db.query(
      `UPDATE geometry_match_reviews
          SET status = $2, resolution_note = $3, resolved_by = $4, resolved_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND status = 'open'
        RETURNING id, model_id, status`,
      [id, action === 'clear' ? 'cleared' : 'taken_down', cleanNote || null, adminId],
    );
    if (claimed.rows.length === 0) {
      const exists = await db.query(`SELECT status FROM geometry_match_reviews WHERE id = $1`, [id]);
      if (exists.rows.length === 0) throw new NotFoundError('Review');
      throw new ValidationError(`This review was already decided (${exists.rows[0].status})`);
    }
    const modelId = claimed.rows[0].model_id as string;
    const notes: string[] = [];

    if (action === 'take_down') {
      const reason = `Taken down after a similar-model review: ${cleanNote}`;
      const model = await db.query(
        `UPDATE models SET status = 'archived', flagged_reason = $1, moderated_by = $2, moderated_at = CURRENT_TIMESTAMP
          WHERE id = $3 RETURNING name, artist_id`,
        [reason, adminId, modelId],
      );
      // The listing is gone, so any other open reviews of it are moot.
      await db.query(
        `UPDATE geometry_match_reviews
            SET status = 'taken_down', resolution_note = $2, resolved_by = $3, resolved_at = CURRENT_TIMESTAMP
          WHERE model_id = $1 AND status = 'open'`,
        [modelId, cleanNote, adminId],
      );
      const { reversed, alreadyPaid } = await reverseEarningsForModel(modelId, `Model taken down: similar-model review ${id}`);
      notes.push(`voided ${reversed} un-paid earning(s)${alreadyPaid ? `, ${alreadyPaid} already paid` : ''}`);
      const m = model.rows[0];
      if (m) {
        await createNotification({
          userId: m.artist_id,
          type: 'model.taken_down',
          title: `"${m.name}" has been taken down`,
          body: `Our team compared it with a very similar model already on the marketplace and concluded it is a copy. Reason: ${cleanNote}. If you think this is wrong, reply via the Contact page.`,
          link: '/artist/models',
          modelId,
        });
      }
    }

    logger.info('Geometry match review decided', { reviewId: id, modelId, action, adminId });
    res.json({ review: claimed.rows[0], notes });
  }),
);

// ============================================================================
// CONTACT INBOX (migration 047): admin view of the public Contact page
// (routes/contact.ts). Simple by design — no assignment/workflow, just an
// unread flag for the nav badge and an open/resolved toggle.
// ============================================================================

router.get('/contact',
  asyncHandler(async (req, res) => {
    const { status, page = 1, limit = 50 } = req.query;
    const offset = (Number(page) - 1) * Number(limit);

    const conditions: string[] = [];
    const params: any[] = [];
    if (status) { conditions.push(`status = $${params.length + 1}`); params.push(status); }
    // Default view hides resolved messages unless explicitly asked for.
    else conditions.push(`status = 'open'`);
    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countResult = await db.query(`SELECT COUNT(*) FROM contact_messages ${whereClause}`, params);
    const totalCount = parseInt(countResult.rows[0].count);

    const result = await db.query(
      `SELECT cm.id, cm.name, cm.email, cm.subject, cm.message, cm.is_read, cm.status,
              cm.created_at, cm.user_id, u.display_name AS user_display_name,
              (SELECT COUNT(*) FROM contact_message_attachments a WHERE a.contact_message_id = cm.id) AS attachment_count
       FROM contact_messages cm
       LEFT JOIN users u ON cm.user_id = u.id
       ${whereClause}
       ORDER BY cm.is_read ASC, cm.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, Number(limit), offset],
    );

    const unreadResult = await db.query(
      `SELECT COUNT(*) FROM contact_messages WHERE is_read = false AND status = 'open'`,
    );

    res.json({
      messages: result.rows,
      unreadCount: parseInt(unreadResult.rows[0].count),
      pagination: { page: Number(page), limit: Number(limit), total: totalCount, pages: Math.ceil(totalCount / Number(limit)) },
    });
  }),
);

// Unread count for the red badge on the admin "Contact Messages" nav link.
router.get('/contact/unread-count',
  asyncHandler(async (_req, res) => {
    const r = await db.query(
      `SELECT COUNT(*) FROM contact_messages WHERE is_read = false AND status = 'open'`,
    );
    res.json({ unreadCount: parseInt(r.rows[0].count) });
  }),
);

// Detail. Marks the message read on first open (like model_reports' open -> under_review).
router.get('/contact/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const result = await db.query(
      `SELECT cm.*, u.display_name AS user_display_name, u.email AS user_email, u.role AS user_role,
              resu.display_name AS resolved_by_name
       FROM contact_messages cm
       LEFT JOIN users u ON cm.user_id = u.id
       LEFT JOIN users resu ON cm.resolved_by = resu.id
       WHERE cm.id = $1`,
      [id],
    );
    if (result.rows.length === 0) throw new NotFoundError('Message');
    const message = result.rows[0];

    const attachmentsResult = await db.query(
      `SELECT id, file_path, file_name, content_type, created_at
       FROM contact_message_attachments WHERE contact_message_id = $1 ORDER BY created_at ASC`,
      [id],
    );

    const repliesResult = await db.query(
      `SELECT r.id, r.body, r.created_at, r.admin_id, u.display_name AS admin_name
       FROM contact_message_replies r
       LEFT JOIN users u ON r.admin_id = u.id
       WHERE r.contact_message_id = $1
       ORDER BY r.created_at ASC`,
      [id],
    );

    if (!message.is_read) {
      await db.query(`UPDATE contact_messages SET is_read = true WHERE id = $1`, [id]);
      message.is_read = true;
    }

    res.json({
      message,
      attachments: attachmentsResult.rows.map((a: any) => ({ ...a, url: publicUrl(a.file_path) })),
      replies: repliesResult.rows,
    });
  }),
);

// Send a reply — in-app, via Resend as SUPPORT_EMAIL, so it never opens the
// admin's own desktop email client under their personal address. Recorded in
// contact_message_replies so the thread is visible to any admin who reopens this.
router.post('/contact/:id/reply',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { body } = req.body ?? {};
    const adminId = (req as any).userId as string;

    if (!body || typeof body !== 'string' || !body.trim()) {
      throw new ValidationError('Reply message is required');
    }
    const trimmedBody = body.trim().slice(0, 10000);

    const msgResult = await db.query(
      `SELECT id, name, email, subject, message FROM contact_messages WHERE id = $1`,
      [id],
    );
    if (msgResult.rows.length === 0) throw new NotFoundError('Message');
    const cm = msgResult.rows[0];

    const inserted = await db.query(
      `INSERT INTO contact_message_replies (contact_message_id, admin_id, body)
       VALUES ($1, $2, $3)
       RETURNING id, contact_message_id, admin_id, body, created_at`,
      [id, adminId, trimmedBody],
    );

    // Best-effort send — sendEmail() logs and swallows failures rather than
    // throwing (see services/email.ts), so the reply is recorded either way.
    await sendContactReply({
      to: cm.email,
      name: cm.name,
      subject: cm.subject,
      originalMessage: cm.message,
      replyBody: trimmedBody,
    }).catch((err) => logger.error('Failed to send contact reply email', { error: err, messageId: id }));

    const adminResult = await db.query(`SELECT display_name FROM users WHERE id = $1`, [adminId]);

    logger.info('Contact message replied', { messageId: id, adminId });
    res.status(201).json({
      reply: { ...inserted.rows[0], admin_name: adminResult.rows[0]?.display_name ?? null },
    });
  }),
);

// Toggle open <-> resolved.
router.patch('/contact/:id/status',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { status } = req.body ?? {};
    const adminId = (req as any).userId as string;

    if (status !== 'open' && status !== 'resolved') {
      throw new ValidationError('status must be "open" or "resolved"');
    }

    const result = await db.query(
      status === 'resolved'
        ? `UPDATE contact_messages SET status = 'resolved', resolved_by = $2, resolved_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING id, status`
        : `UPDATE contact_messages SET status = 'open', resolved_by = NULL, resolved_at = NULL WHERE id = $1 RETURNING id, status`,
      status === 'resolved' ? [id, adminId] : [id],
    );
    if (result.rows.length === 0) throw new NotFoundError('Message');

    res.json({ message: result.rows[0] });
  }),
);

// ============================================================================
// ARTIST APPLICATIONS (migration 068): review what applicants submitted through
// /apply-artist. Approving mints a single-use invite code and emails it; rejecting
// emails the reason. Both decisions are final for that application (the applicant
// can submit a new one), and the reason is stored as the record of what we said.
// ============================================================================

const APPLICATION_INVITE_DAYS = 30;

router.get('/artist-applications',
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    if (!['pending', 'approved', 'rejected'].includes(status)) {
      throw new ValidationError('status must be pending, approved or rejected');
    }

    const result = await db.query(
      `SELECT a.id, a.status, a.artist_name, a.applicant_name, a.applicant_email,
              a.created_at, a.reviewed_at,
              (SELECT COUNT(*) FROM artist_application_images i WHERE i.application_id = a.id) AS image_count
         FROM artist_applications a
        WHERE a.status = $1
        ORDER BY a.created_at ${status === 'pending' ? 'ASC' : 'DESC'}
        LIMIT 200`,
      [status],
    );
    const pending = await db.query(`SELECT COUNT(*) FROM artist_applications WHERE status = 'pending'`);

    res.json({ applications: result.rows, pendingCount: parseInt(pending.rows[0].count) });
  }),
);

router.get('/artist-applications/:id',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const result = await db.query(
      `SELECT a.*, u.role AS user_role, rv.display_name AS reviewed_by_name, ic.code AS invite_code
         FROM artist_applications a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN users rv ON rv.id = a.reviewed_by
         LEFT JOIN invite_codes ic ON ic.id = a.invite_code_id
        WHERE a.id = $1`,
      [id],
    );
    if (result.rows.length === 0) throw new NotFoundError('Application');

    const images = await db.query(
      `SELECT id, file_path, file_name, content_type
         FROM artist_application_images WHERE application_id = $1 ORDER BY created_at ASC`,
      [id],
    );

    res.json({
      application: result.rows[0],
      images: images.rows.map((i: any) => ({ ...i, url: publicUrl(i.file_path) })),
    });
  }),
);

router.post('/artist-applications/:id/approve',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const adminId = (req as any).userId as string;
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 2000) : '';

    const client = await db.connect();
    let application: any;
    // Set only for applications submitted before 079, which never recorded the
    // applicant accepting the seller terms: those still get an invite code, and
    // accept the terms themselves when they redeem it.
    let code: string | null = null;
    let upgraded = false;
    try {
      await client.query('BEGIN');

      // Claim atomically so two admins clicking at once can't approve twice.
      const claimed = await client.query(
        `UPDATE artist_applications
            SET status = 'approved', decision_reason = $2, reviewed_by = $3, reviewed_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND status = 'pending'
          RETURNING id, user_id, applicant_name, applicant_email, artist_name,
                    terms_accepted_at, terms_version`,
        [id, message || null, adminId],
      );
      if (claimed.rows.length === 0) {
        const exists = await client.query('SELECT status FROM artist_applications WHERE id = $1', [id]);
        if (exists.rows.length === 0) throw new NotFoundError('Application');
        throw new ValidationError(`This application was already ${exists.rows[0].status}`);
      }
      application = claimed.rows[0];

      if (application.terms_accepted_at) {
        // The applicant accepted the seller terms when they applied, so approval
        // can upgrade the account directly. Their acceptance time and version are
        // copied across as-is: the admin approving is not them agreeing.
        // Only customers are upgraded: role is a single column, so flipping an
        // admin to 'artist' would silently demote them.
        const result = await client.query(
          `UPDATE users
              SET role = 'artist',
                  artist_name = $2,
                  artist_terms_accepted_at = $3,
                  artist_terms_version = $4,
                  became_artist_at = COALESCE(became_artist_at, CURRENT_TIMESTAMP),
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND role = 'customer'
            RETURNING id`,
          [application.user_id, sanitizeString(application.artist_name),
           application.terms_accepted_at, application.terms_version],
        );
        upgraded = result.rows.length > 0;
        if (upgraded) {
          await client.query(
            `INSERT INTO activity_log (user_id, action, resource_type, resource_id, metadata, ip_address, user_agent)
             VALUES ($1, 'artist.upgraded', 'user', $2, $3, $4, $5)`,
            [adminId, application.user_id,
             JSON.stringify({ applicationId: id, termsVersion: application.terms_version }),
             req.ip, req.get('user-agent')],
          );
        }
      } else {
        code = generateInviteCode();
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + APPLICATION_INVITE_DAYS);
        const invite = await client.query(
          `INSERT INTO invite_codes (code, created_by, max_uses, expires_at)
           VALUES ($1, $2, 1, $3) RETURNING id`,
          [code, adminId, expiresAt],
        );
        await client.query(
          `UPDATE artist_applications SET invite_code_id = $2 WHERE id = $1`,
          [id, invite.rows[0].id],
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // Best-effort: the decision is saved either way, and the applicant page
    // shows the outcome (or the code) too, so a failed email never strands them.
    if (code) {
      await sendApplicationApproved({
        to: application.applicant_email,
        name: application.applicant_name,
        code,
        expiresInDays: APPLICATION_INVITE_DAYS,
        message: message || undefined,
      }).catch((err) => logger.error('Failed to send application approval email', { error: err, applicationId: id }));
    } else {
      await sendApplicationApprovedUpgraded({
        to: application.applicant_email,
        name: application.applicant_name,
        message: message || undefined,
      }).catch((err) => logger.error('Failed to send application approval email', { error: err, applicationId: id }));
      if (upgraded) void sendWelcomeToNewArtist(application.user_id);
    }

    await createNotification({
      userId: application.user_id,
      type: 'artist_application.approved',
      title: 'Your artist application was approved',
      body: code
        ? 'Check your email for your invite code, or enter it on the artist page.'
        : 'Your account can now sell models. Upload your first model from My Models.',
      link: code ? '/apply-artist' : '/artist/models',
      actorId: adminId,
    });

    logger.info('Artist application approved', { applicationId: id, adminId, upgraded, inviteCode: !!code });
    res.json({
      message: code ? 'Application approved and invite code emailed' : 'Application approved and account upgraded to artist',
      code,
    });
  }),
);

router.post('/artist-applications/:id/reject',
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const adminId = (req as any).userId as string;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 10) {
      throw new ValidationError('Please give the applicant a reason (at least 10 characters)');
    }
    const trimmedReason = reason.slice(0, 2000);

    const claimed = await db.query(
      `UPDATE artist_applications
          SET status = 'rejected', decision_reason = $2, reviewed_by = $3, reviewed_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND status = 'pending'
        RETURNING user_id, applicant_name, applicant_email`,
      [id, trimmedReason, adminId],
    );
    if (claimed.rows.length === 0) {
      const exists = await db.query('SELECT status FROM artist_applications WHERE id = $1', [id]);
      if (exists.rows.length === 0) throw new NotFoundError('Application');
      throw new ValidationError(`This application was already ${exists.rows[0].status}`);
    }
    const application = claimed.rows[0];

    await sendApplicationRejected({
      to: application.applicant_email,
      name: application.applicant_name,
      reason: trimmedReason,
    }).catch((err) => logger.error('Failed to send application rejection email', { error: err, applicationId: id }));

    await createNotification({
      userId: application.user_id,
      type: 'artist_application.rejected',
      title: 'An update on your artist application',
      body: trimmedReason,
      link: '/apply-artist',
      actorId: adminId,
    });

    logger.info('Artist application rejected', { applicationId: id, adminId });
    res.json({ message: 'Application rejected and applicant emailed' });
  }),
);

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function generateInviteCode(): string {
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

export default router;
