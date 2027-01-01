// backend/src/routes/analytics.ts
// Client-emitted analytics events. Currently just planner placement — the
// purchase-intent signal (a model dropped onto a planner table) that no rival
// terrain marketplace can offer. Other events (views/searches/wishlist) are logged
// server-side at their source.

import { Router } from 'express';
import { db } from '../db';
import { optionalAuth, authenticate, requireArtist } from '../middleware/auth';
import { asyncHandler } from '../middleware/error';
import { logKickstarterClick, logPlannerPlacement, logPlannerOpen, logVisit, sessionIdFrom } from '../services/analytics';
import { countUnlessAdmin } from '../services/adminVisits';
import { classifyVisit } from '../utils/trafficSource';
import { isNonHumanRequest } from '../utils/botDetect';
import { ensureRollupsFresh } from '../services/analyticsRollup';
import { getSummary, getTimeseries, getProducts, siteSearches, getModelFunnel, type Range } from '../services/artistAnalytics';

const router = Router();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse ?from&to (YYYY-MM-DD) with a default of the last 30 days. */
export function parseRange(q: any): Range {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const to = typeof q.to === 'string' && DATE_RE.test(q.to) ? q.to : iso(new Date());
  const from =
    typeof q.from === 'string' && DATE_RE.test(q.from)
      ? q.from
      : iso(new Date(Date.now() - 29 * 86400_000));
  return from <= to ? { from, to } : { from: to, to: from };
}

// POST /api/analytics/placement { modelId }
// Records that a model was placed on a planner table. Resolves the owning artist
// so it lands on their dashboard. No-ops for demo/local (non-UUID) asset ids.
router.post(
  '/placement',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const modelId = req.body?.modelId;
    if (typeof modelId !== 'string' || !UUID_RE.test(modelId)) {
      res.status(204).end();
      return;
    }
    const m = await db.query('SELECT artist_id FROM models WHERE id = $1', [modelId]);
    if (m.rows.length > 0) {
      void countUnlessAdmin(req, () => logPlannerPlacement(modelId, m.rows[0].artist_id ?? null, {
        userId: (req as any).userId ?? null,
        sessionId: typeof req.body?.sessionId === 'string' ? req.body.sessionId.slice(0, 64) : null,
      }));
    }
    res.status(204).end();
  }),
);

// POST /api/analytics/kickstarter-click { modelId, from }
// Our own count of people sent to an artist's campaign, to compare with Kickstarter's numbers.
const KICKSTARTER_PLACES = new Set(['card', 'product', 'planner']);
router.post(
  '/kickstarter-click',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { modelId, from } = req.body ?? {};
    if (typeof modelId === 'string' && UUID_RE.test(modelId) && !isNonHumanRequest(req)) {
      const m = await db.query(
        `SELECT artist_id, kickstarter_url FROM models
          WHERE id = $1 AND preview_only AND kickstarter_url IS NOT NULL AND deleted_at IS NULL`,
        [modelId],
      );
      const model = m.rows[0];
      if (model) {
        void countUnlessAdmin(req, () => logKickstarterClick(modelId, model.artist_id ?? null, model.kickstarter_url, {
          userId: (req as any).userId ?? null,
          sessionId: sessionIdFrom(req.get('x-session-id')),
          source: KICKSTARTER_PLACES.has(from) ? from : null,
        }));
      }
    }
    res.status(204).end();
  }),
);

// POST /api/analytics/planner-open { sessionId, mode }
// Counts a planner visit for the admin dashboard. Same anonymous per-tab id as
// placements; nothing personal is stored (user_id only if already signed in).
const PLANNER_MODES = new Set(['new', 'saved', 'shared', 'view']);
router.post(
  '/planner-open',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const mode = typeof req.body?.mode === 'string' && PLANNER_MODES.has(req.body.mode) ? req.body.mode : 'new';
    void countUnlessAdmin(req, () => logPlannerOpen(mode, {
      userId: (req as any).userId ?? null,
      sessionId: typeof req.body?.sessionId === 'string' ? req.body.sessionId.slice(0, 64) : null,
    }));
    res.status(204).end();
  }),
);

// POST /api/analytics/visit { sessionId, referrerHost, utmSource, utmMedium, utmCampaign, clickId }
// Sent once per browser tab, so the admin dashboard can show where visitors come from.
router.post(
  '/visit',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const sessionId = sessionIdFrom(req.get('x-session-id'));
    if (sessionId && !isNonHumanRequest(req)) {
      const b = req.body ?? {};
      void countUnlessAdmin(req, () => logVisit(
        classifyVisit({
          referrerHost: b.referrerHost,
          utmSource: b.utmSource,
          utmMedium: b.utmMedium,
          utmCampaign: b.utmCampaign,
          clickId: b.clickId,
          userAgent: req.get('user-agent'),
        }),
        {
          userId: (req as any).userId ?? null,
          sessionId,
          tabId: typeof b.sessionId === 'string' ? b.sessionId.slice(0, 64) : null,
        },
      ));
    }
    res.status(204).end();
  }),
);

// ============================================================================
// ARTIST ANALYTICS DASHBOARD (own data only). Refreshes recent rollups on read.
// ============================================================================

router.get('/me/summary', authenticate, requireArtist, asyncHandler(async (req, res) => {
  await ensureRollupsFresh();
  res.json(await getSummary((req as any).userId, parseRange(req.query)));
}));

router.get('/me/timeseries', authenticate, requireArtist, asyncHandler(async (req, res) => {
  await ensureRollupsFresh();
  res.json({ series: await getTimeseries((req as any).userId, parseRange(req.query)) });
}));

router.get('/me/products', authenticate, requireArtist, asyncHandler(async (req, res) => {
  await ensureRollupsFresh();
  const sort = typeof req.query.sort === 'string' ? req.query.sort : 'units';
  res.json({ products: await getProducts((req as any).userId, parseRange(req.query), sort) });
}));

router.get('/me/searches', authenticate, requireArtist, asyncHandler(async (req, res) => {
  await ensureRollupsFresh();
  res.json(await siteSearches(parseRange(req.query)));
}));

router.get('/me/model/:id', authenticate, requireArtist, asyncHandler(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Not found' });
  await ensureRollupsFresh();
  const data = await getModelFunnel(req.params.id, (req as any).userId, parseRange(req.query));
  if (!data) return res.status(404).json({ error: 'Model not found' });
  res.json(data);
}));

export default router;
