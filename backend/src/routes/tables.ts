// backend/src/routes/tables.ts
import express from 'express'
import crypto from 'crypto'
import { db } from '../db'
import logger from '../utils/logger'
import { validateString } from '../utils/validation'
import { authenticate, optionalAuth, type AuthRequest } from '../middleware/auth'
import { buildWatermarkHeader, WATERMARK_ZERO_ORDER, type WatermarkPayload } from '../services/watermark'
import { generateTerrainTiles, quoteTiles, type HeightField, type TileOptions, type TileQuote, type GeneratedTile } from '../services/terrainTiles'
import { syncTableModels } from '../services/tableModels'
import { countUnlessAdmin } from '../services/adminVisits'
import { reconcileCollaborations, publishBlockers } from '../services/collaborations'
import { isR2Enabled, uploadObject, deleteObject } from '../services/r2'
import { tableThumbnailRateLimit } from '../middleware/security'
import type { Archiver } from 'archiver'
// Using untyped request body locally to avoid cross-package imports during build
const createArchive: (format: string, options?: any) => Archiver = require('archiver')

const router = express.Router()

// Terrain sculpting is switched off in the frontend (config/features.ts terrainSculpt).
// While it is, its endpoints stay shut too: the download builds a ZIP of STL tiles per
// request, unauthenticated and un-rate-limited, so leaving it open is a free way to load
// the API. TERRAIN_EXPORT_ENABLED=true turns them back on with the feature.
const TERRAIN_EXPORT_ENABLED = process.env.TERRAIN_EXPORT_ENABLED === 'true'
const requireTerrainExport: express.RequestHandler = (_req, res, next) => {
  if (!TERRAIN_EXPORT_ENABLED) return res.status(404).json({ error: 'Not found' })
  next()
}
const tablesLogger = logger.child('TABLES')

/**
 * A table is owned by the user whose email it was saved under. Identity comes
 * from the verified JWT (`req.user`), NEVER from a client-supplied `user_email`
 * — otherwise anyone could edit/delete another user's table by passing their
 * email. Admins may act on any table.
 */
function canModifyTable(req: AuthRequest, ownerEmail: string): boolean {
  if (!req.user) return false
  if (req.user.role === 'admin') return true
  return req.user.email === ownerEmail
}

/**
 * A table row as a given viewer may see it. `user_email` is the owner's ACCOUNT
 * email; public and shared tables (artists' showcases among them) used to hand it to
 * anyone who opened them. It stays visible to the owner and admins only — the planner
 * compares it with the signed-in user's email to decide whether Save updates the table
 * or makes a copy, so for everyone else its absence correctly reads as "not yours".
 */
/**
 * Count a view of a public table by anyone other than its owner (or an admin).
 * Nothing incremented user_tables.view_count before, so every table read 0.
 * Fire-and-forget: a failed count must never fail the page load.
 */
function countTableView(req: AuthRequest, table: any) {
  if (!table.is_public || canModifyTable(req, table.user_email)) return
  void countUnlessAdmin(req, () => {
    db.query('UPDATE user_tables SET view_count = COALESCE(view_count, 0) + 1 WHERE id = $1', [table.id])
      .catch((error) => tablesLogger.error('Failed to count table view', { error, tableId: table.id }))
  })
}

function tableForViewer(req: AuthRequest, table: any) {
  if (canModifyTable(req, table.user_email)) return table
  const { user_email: _ownerEmail, ...rest } = table
  return rest
}

/** Flat price per generated terrain tile (£). Overridable via env. */
const TERRAIN_PRICE_PER_TILE = Number(process.env.TERRAIN_PRICE_PER_TILE ?? 1.5)

/** pg returns JSONB parsed, but older rows/mocks may hand back a string. */
function asObject(v: any): any {
  return typeof v === 'string' ? (() => { try { return JSON.parse(v) } catch { return null } })() : v
}

/** Extract the printable heightmap + physical size from a user_tables row. */
function terrainFromTable(row: any): { field: HeightField; opts: TileOptions } | null {
  const layout = asObject(row.layout_data)
  const hm = layout?.heightmap
  if (!hm || !Array.isArray(hm.mm) || !hm.cols || !hm.rows) return null
  const cfg = asObject(row.table_config) ?? {}
  const tableWidthMm = Number(cfg.width ?? 0) * 1000
  const tableDepthMm = Number(cfg.height ?? 0) * 1000
  if (!(tableWidthMm > 0 && tableDepthMm > 0)) return null
  return {
    field: { cols: Number(hm.cols), rows: Number(hm.rows), mm: hm.mm.map((n: any) => Number(n) || 0) },
    opts: { tableWidthMm, tableDepthMm },
  }
}

/** A human-readable assembly guide zipped alongside the tiles. */
function assemblyReadme(q: TileQuote, tiles: GeneratedTile[]): string {
  const present = new Set(tiles.map((t) => `${t.row},${t.col}`))
  const grid: string[] = []
  for (let r = 1; r <= q.tilesY; r++) {
    grid.push(
      Array.from({ length: q.tilesX }, (_, c) => (present.has(`${r},${c + 1}`) ? `r${r}c${c + 1}` : '  ·  ')).join('  '),
    )
  }
  return [
    'Artifact Planner — printable terrain tiles',
    '==========================================',
    '',
    `Tiles: ${tiles.length} (only sculpted areas are printed; "·" = flat/untouched, no tile)`,
    `Each tile is ~${Math.round(q.tileWidthMm)}mm x ${Math.round(q.tileDepthMm)}mm.`,
    '',
    'Printing: these are watertight shells. Slice with your normal settings and',
    'use infill (e.g. 15% gyroid/honeycomb) — do NOT print 100% solid.',
    '',
    'Each tile has interlocking pegs (East/North sides) and matching sockets',
    '(West/South) near the base, so neighbours click together like brick studs.',
    '',
    'Assembly grid (r = row/back-to-front, c = column/left-to-right):',
    '',
    ...grid,
    '',
    'Place r1c1 at the back-left; push each tile\'s pegs into its neighbour\'s sockets.',
  ].join('\n')
}

// ============================================================================
// SAVE TABLE LAYOUT
// ============================================================================

router.post('/', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const {
      name,
      table_config,
      layout_data,
      is_public = false
    } = req.body as any

    // Owner identity comes from the verified token, not the request body.
    const user_email = req.user!.email

    // Validate required fields
    validateString(name, 'name', { minLength: 3, maxLength: 255 })

    if (!table_config || typeof table_config !== 'object') {
      return res.status(400).json({ error: 'table_config is required' })
    }

    if (!layout_data || typeof layout_data !== 'object') {
      return res.status(400).json({ error: 'layout_data is required' })
    }

    if (!Array.isArray(layout_data.models)) {
      return res.status(400).json({ error: 'layout_data.models must be an array' })
    }

    // Generate unique share token
    const shareToken = crypto.randomBytes(16).toString('hex')

    // Save table
    const result = await db.query(
      `INSERT INTO user_tables (
        user_email, 
        name, 
        table_config, 
        layout_data, 
        share_token, 
        is_public
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *`,
      [
        user_email,
        name,
        JSON.stringify(table_config),
        JSON.stringify(layout_data),
        shareToken,
        is_public
      ]
    )

    const savedTable = result.rows[0]

    await syncTableModels(savedTable.id, layout_data)

    // Raise collaboration requests for any other artist's models on this table.
    if (req.user!.role === 'artist') {
      await reconcileCollaborations(savedTable.id, req.user!.id, layout_data)
    }

    tablesLogger.info('Table saved', {
      tableId: savedTable.id,
      userEmail: user_email,
      modelCount: layout_data.models.length
    })

    res.status(201).json({ table: savedTable })
  } catch (error) {
    tablesLogger.error('Save table failed', { error })
    next(error)
  }
})

// ============================================================================
// UPDATE TABLE LAYOUT
// ============================================================================

router.put('/:id', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params
    const {
      name,
      table_config,
      layout_data,
      is_public
    } = req.body

    // Renaming (name sent on its own, or with a save) gets the same rule as
    // creating; a blank name used to slip through COALESCE as an empty string.
    const newName = name === undefined || name === null ? null : String(name).trim()
    if (newName !== null) validateString(newName, 'name', { minLength: 3, maxLength: 255 })

    // Validate the authenticated user owns this table (JWT identity, not body).
    const checkResult = await db.query(
      'SELECT user_email FROM user_tables WHERE id = $1',
      [id]
    )

    if (checkResult.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }

    if (!canModifyTable(req, checkResult.rows[0].user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }
    const user_email = req.user!.email

    // Update table
    const result = await db.query(
      `UPDATE user_tables SET
        name = COALESCE($1, name),
        table_config = COALESCE($2, table_config),
        layout_data = COALESCE($3, layout_data),
        is_public = COALESCE($4, is_public),
        is_listed = CASE WHEN $4::boolean = false THEN false ELSE is_listed END,
        updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [
        newName,
        table_config ? JSON.stringify(table_config) : null,
        layout_data ? JSON.stringify(layout_data) : null,
        is_public,
        id
      ]
    )

    // Re-sync links from the resulting layout (works whether or not layout_data
    // was part of this update, thanks to the COALESCE above).
    await syncTableModels(id, result.rows[0].layout_data)

    // Raise/refresh collaboration requests for any foreign artist's models.
    if (req.user!.role === 'artist') {
      await reconcileCollaborations(id, req.user!.id, asObject(result.rows[0].layout_data))
    }

    tablesLogger.info('Table updated', {
      tableId: id,
      userEmail: user_email
    })

    res.json({ table: result.rows[0] })
  } catch (error) {
    tablesLogger.error('Update table failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// TABLE THUMBNAIL (rendered by the planner on save)
// ============================================================================

const MAX_TABLE_THUMBNAIL_BYTES = 5 * 1024 * 1024

/** Image type from the file's own magic bytes; the Content-Type header is not trusted. */
function sniffImage(buf: Buffer): { ext: string; type: string } | null {
  if (buf.length < 12) return null
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', type: 'image/webp' }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' }
  if (buf.readUInt32BE(0) === 0x89504e47) return { ext: 'png', type: 'image/png' }
  return null
}

/** Best-effort removal of a replaced/deleted thumbnail; a leftover object is harmless. */
async function dropThumbnail(key: string | null | undefined) {
  if (!key || !isR2Enabled()) return
  try { await deleteObject(key) } catch (error) { tablesLogger.warn('Old table thumbnail not deleted', { key, error }) }
}

router.post(
  '/:id/thumbnail',
  authenticate,
  tableThumbnailRateLimit,
  express.raw({ type: ['image/webp', 'image/jpeg', 'image/png'], limit: MAX_TABLE_THUMBNAIL_BYTES }),
  async (req: AuthRequest, res, next) => {
    try {
      const { id } = req.params
      const owner = await db.query('SELECT user_email, thumbnail_path FROM user_tables WHERE id = $1', [id])
      if (owner.rows.length === 0) return res.status(404).json({ error: 'Table not found' })
      if (!canModifyTable(req, owner.rows[0].user_email)) return res.status(403).json({ error: 'Forbidden' })

      const body = Buffer.isBuffer(req.body) ? req.body : null
      const kind = body ? sniffImage(body) : null
      if (!body || !kind) return res.status(400).json({ error: 'Expected a WebP, JPEG or PNG image' })
      if (!isR2Enabled()) return res.status(503).json({ error: 'Image storage is not configured' })

      // A fresh key per capture, so the CDN's immutable cache never serves an old picture.
      const key = `table-thumbs/${id}/${crypto.randomBytes(8).toString('hex')}.${kind.ext}`
      await uploadObject(key, body, kind.type)
      await db.query('UPDATE user_tables SET thumbnail_path = $1 WHERE id = $2', [key, id])
      await dropThumbnail(owner.rows[0].thumbnail_path)

      tablesLogger.info('Table thumbnail updated', { tableId: id, bytes: body.length })
      res.json({ thumbnail_path: key })
    } catch (error) {
      tablesLogger.error('Table thumbnail upload failed', { error, tableId: req.params.id })
      next(error)
    }
  },
)

// ============================================================================
// TABLE CONTRIBUTORS (multi-artist BOM credit)
// ============================================================================

router.get('/:id/contributors', async (req, res, next) => {
  try {
    const { id } = req.params
    const result = await db.query(
      `SELECT u.id,
              COALESCE(NULLIF(u.artist_name, ''), u.display_name) AS name,
              u.artist_avatar_url AS profile_image_url,
              COUNT(*)::int AS model_count
       FROM table_models tm
       JOIN users u ON u.id = tm.artist_id
       WHERE tm.table_id = $1
       GROUP BY u.id
       ORDER BY model_count DESC, name ASC`,
      [id],
    )
    res.json({ contributors: result.rows })
  } catch (error) {
    tablesLogger.error('Get table contributors failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// TABLE COLLABORATIONS (cross-artist consent — owner view)
// ============================================================================

// The collaboration status for a table (owner/admin only). Drives the planner's
// re-prompt suppression + "pending collaboration" chip and the Showcases badges.
router.get('/:id/collaborations', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params
    const owner = await db.query('SELECT user_email FROM user_tables WHERE id = $1', [id])
    if (owner.rows.length === 0) return res.status(404).json({ error: 'Table not found' })
    if (!canModifyTable(req, owner.rows[0].user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    const result = await db.query(
      `SELECT c.id,
              c.collaborator_id AS "collaboratorId",
              COALESCE(NULLIF(u.artist_name, ''), u.display_name, 'Artist') AS name,
              u.artist_avatar_url AS "avatarUrl",
              c.status,
              c.approve_all AS "approveAll",
              COALESCE(array_agg(cm.model_id::text) FILTER (WHERE cm.model_id IS NOT NULL), '{}') AS "approvedModelIds"
       FROM table_collaborations c
       JOIN users u ON u.id = c.collaborator_id
       LEFT JOIN table_collaboration_models cm ON cm.collaboration_id = c.id
       WHERE c.table_id = $1
       GROUP BY c.id, u.artist_name, u.display_name, u.artist_avatar_url
       ORDER BY c.created_at ASC`,
      [id],
    )
    res.json({ collaborations: result.rows })
  } catch (error) {
    tablesLogger.error('Get table collaborations failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// GET USER'S TABLES
// ============================================================================

router.get('/user/:email', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { email } = req.params
    const {
      page = '1',
      limit = '20'
    } = req.query as Record<string, string>

    // You can only list your own tables (admins may list anyone's). Prevents
    // enumerating another user's tables just by knowing their email.
    if (req.user!.role !== 'admin' && req.user!.email !== email) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    const pageNum = parseInt(page) || 1
    const limitNum = Math.min(parseInt(limit) || 20, 100)
    const offset = (pageNum - 1) * limitNum

    // Get total count
    const countResult = await db.query(
      'SELECT COUNT(*) as total FROM user_tables WHERE user_email = $1',
      [email]
    )
    const total = parseInt(countResult.rows[0].total)

    // Get tables
    const result = await db.query(
      `SELECT 
        id,
        name,
        table_config,
        share_token,
        is_public,
        thumbnail_path,
        created_at,
        updated_at,
        jsonb_array_length(layout_data->'models') as model_count
       FROM user_tables
       WHERE user_email = $1
       ORDER BY updated_at DESC
       LIMIT $2 OFFSET $3`,
      [email, limitNum, offset]
    )

    tablesLogger.debug('User tables fetched', {
      userEmail: email,
      count: result.rows.length,
      total
    })

    res.json({
      tables: result.rows,
      total,
      page: pageNum,
      limit: limitNum,
      total_pages: Math.ceil(total / limitNum)
    })
  } catch (error) {
    tablesLogger.error('Get user tables failed', { error, email: req.params.email })
    next(error)
  }
})

// ============================================================================
// GET SINGLE TABLE (by ID - requires ownership)
// ============================================================================

router.get('/:id', optionalAuth, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params

    const result = await db.query(
      'SELECT * FROM user_tables WHERE id = $1',
      [id]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }

    const table = result.rows[0]

    // Public tables are viewable by anyone; private ones only by their owner
    // (or an admin), identified via the verified token — not a query param.
    if (!table.is_public && !canModifyTable(req, table.user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    tablesLogger.debug('Table fetched', {
      tableId: id,
      isPublic: table.is_public
    })

    countTableView(req, table)
    res.json({ table: tableForViewer(req, table) })
  } catch (error) {
    tablesLogger.error('Get table failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// GET SHARED TABLE (by share token - public)
// ============================================================================

router.get('/shared/:token', optionalAuth, async (req: AuthRequest, res, next) => {
  try {
    const { token } = req.params

    const result = await db.query(
      'SELECT * FROM user_tables WHERE share_token = $1',
      [token]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Shared table not found' })
    }

    const table = result.rows[0]

    // Verify table is public
    if (!table.is_public) {
      return res.status(403).json({ error: 'Table is not public' })
    }

    tablesLogger.debug('Shared table viewed', {
      tableId: table.id,
      shareToken: token
    })

    countTableView(req, table)
    res.json({ table: tableForViewer(req, table) })
  } catch (error) {
    tablesLogger.error('Get shared table failed', { error, token: req.params.token })
    next(error)
  }
})

// ============================================================================
// DELETE TABLE
// ============================================================================

router.delete('/:id', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params

    // Look up the owner, then verify against the verified token.
    const owner = await db.query('SELECT user_email, thumbnail_path FROM user_tables WHERE id = $1', [id])
    if (owner.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }
    if (!canModifyTable(req, owner.rows[0].user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    const result = await db.query(
      'DELETE FROM user_tables WHERE id = $1 RETURNING id',
      [id]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }
    await dropThumbnail(owner.rows[0].thumbnail_path)

    tablesLogger.info('Table deleted', {
      tableId: id,
      userEmail: req.user!.email
    })

    res.json({ message: 'Table deleted successfully' })
  } catch (error) {
    tablesLogger.error('Delete table failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// TOGGLE TABLE VISIBILITY
// ============================================================================

router.patch('/:id/visibility', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params
    const { is_public } = req.body

    if (typeof is_public !== 'boolean') {
      return res.status(400).json({ error: 'is_public must be a boolean' })
    }

    const owner = await db.query(
      `SELECT ut.user_email, ut.layout_data, u.id AS owner_id, u.role AS owner_role
       FROM user_tables ut
       LEFT JOIN users u ON u.email = ut.user_email
       WHERE ut.id = $1`,
      [id],
    )
    if (owner.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }
    if (!canModifyTable(req, owner.rows[0].user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    // Publishing an artist's showcase requires every foreign artist whose model is
    // on the table to have accepted the collaboration. Customer "shop the look"
    // tables (non-artist owner) are unaffected.
    if (is_public === true && owner.rows[0].owner_role === 'artist' && owner.rows[0].owner_id) {
      const blockers = await publishBlockers(id, owner.rows[0].owner_id, asObject(owner.rows[0].layout_data))
      if (blockers.length > 0) {
        return res.status(409).json({ error: 'collaboration_required', blockers })
      }
    }

    // Making a table private also takes it off the Tables page. Artists' public
    // tables are their showcases, so publishing one lists it (as it always has);
    // everyone else lists separately via PATCH /:id/listing.
    const listWithIt = is_public === true && owner.rows[0].owner_role === 'artist'
    const result = await db.query(
      `UPDATE user_tables
       SET is_public = $1,
           is_listed = CASE WHEN $1::boolean = false THEN false WHEN $3::boolean THEN true ELSE is_listed END,
           listed_at = CASE WHEN $3::boolean AND NOT is_listed THEN NOW() ELSE listed_at END,
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [is_public, id, listWithIt]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }

    tablesLogger.info('Table visibility toggled', {
      tableId: id,
      isPublic: is_public
    })

    res.json({ table: result.rows[0] })
  } catch (error) {
    tablesLogger.error('Toggle visibility failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// LIST / UNLIST ON THE TABLES PAGE
// ============================================================================

// Listing a table puts it on /tables (artists' under "Artist created tables",
// everyone else's under "Community tables"). A listed table has to be public so
// it can be opened, so listing also makes it public. Admins can unlist any table
// (canModifyTable lets them through); that is the moderation route.
router.patch('/:id/listing', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params
    const { is_listed } = req.body

    if (typeof is_listed !== 'boolean') {
      return res.status(400).json({ error: 'is_listed must be a boolean' })
    }

    const owner = await db.query(
      `SELECT ut.user_email, ut.layout_data, u.id AS owner_id, u.role AS owner_role
       FROM user_tables ut
       LEFT JOIN users u ON u.email = ut.user_email
       WHERE ut.id = $1`,
      [id],
    )
    if (owner.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }
    if (!canModifyTable(req, owner.rows[0].user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    if (is_listed === true) {
      const layout = asObject(owner.rows[0].layout_data)
      if (!Array.isArray(layout?.models) || layout.models.length === 0) {
        return res.status(400).json({ error: 'Add some models before publishing this table' })
      }
      // Same collaboration rule as publishing an artist's showcase.
      if (owner.rows[0].owner_role === 'artist' && owner.rows[0].owner_id) {
        const blockers = await publishBlockers(id, owner.rows[0].owner_id, layout)
        if (blockers.length > 0) {
          return res.status(409).json({ error: 'collaboration_required', blockers })
        }
      }
    }

    const result = await db.query(
      `UPDATE user_tables
       SET is_listed = $1::boolean,
           is_public = is_public OR $1::boolean,
           listed_at = CASE WHEN $1::boolean AND NOT is_listed THEN NOW() ELSE listed_at END,
           updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [is_listed, id]
    )

    tablesLogger.info('Table listing changed', {
      tableId: id,
      isListed: is_listed,
      byAdmin: req.user!.role === 'admin' && req.user!.email !== owner.rows[0].user_email,
    })

    res.json({ table: tableForViewer(req, result.rows[0]) })
  } catch (error) {
    tablesLogger.error('Change listing failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// DUPLICATE TABLE
// ============================================================================

router.post('/:id/duplicate', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params
    const user_email = req.user!.email

    // Get original table
    const originalResult = await db.query(
      'SELECT * FROM user_tables WHERE id = $1',
      [id]
    )

    if (originalResult.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }

    const original = originalResult.rows[0]

    // You can duplicate a table you can view: a public one, or your own.
    if (!original.is_public && !canModifyTable(req, original.user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    // Generate new share token
    const newShareToken = crypto.randomBytes(16).toString('hex')

    // Create duplicate
    const result = await db.query(
      `INSERT INTO user_tables (
        user_email,
        name,
        table_config,
        layout_data,
        share_token,
        is_public
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *`,
      [
        user_email,
        `${original.name} (Copy)`,
        original.table_config,
        original.layout_data,
        newShareToken,
        false // Duplicates are private by default
      ]
    )

    await syncTableModels(result.rows[0].id, result.rows[0].layout_data)

    tablesLogger.info('Table duplicated', {
      originalId: id,
      newId: result.rows[0].id,
      userEmail: user_email
    })

    res.status(201).json({ table: result.rows[0] })
  } catch (error) {
    tablesLogger.error('Duplicate table failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// GET PUBLIC TABLES (browse/discover)
// ============================================================================

router.get('/public/list', async (req, res, next) => {
  try {
    const {
      page = '1',
      limit = '20',
      sort = 'recent',
      kind
    } = req.query as Record<string, string>

    const pageNum = parseInt(page) || 1
    const limitNum = Math.min(parseInt(limit) || 20, 50)
    const offset = (pageNum - 1) * limitNum

    // Build sort clause
    let orderBy = 'COALESCE(t.listed_at, t.created_at) DESC'
    switch (sort) {
      case 'recent':
        orderBy = 'COALESCE(t.listed_at, t.created_at) DESC'
        break
      case 'updated':
        orderBy = 't.updated_at DESC'
        break
      case 'popular':
        orderBy = 't.view_count DESC NULLS LAST, t.created_at DESC'
        break
      default:
        orderBy = 't.created_at DESC'
    }

    // kind=artist -> "Artist created tables", kind=community -> "Community tables",
    // anything else -> both.
    let kindFilter = ''
    if (kind === 'artist') kindFilter = `AND u.role = 'artist'`
    else if (kind === 'community') kindFilter = `AND u.role IS DISTINCT FROM 'artist'`

    // Get total count
    const countResult = await db.query(
      `SELECT COUNT(*) as total
       FROM user_tables t
       LEFT JOIN users u ON u.email = t.user_email
       WHERE t.is_public = true AND t.is_listed = true ${kindFilter}`
    )
    const total = parseInt(countResult.rows[0]?.total ?? '0', 10) || 0

    // Get public tables. We join `users` on email (user_tables is email-keyed) to
    // surface a public display name + a linkable creator id WITHOUT ever exposing
    // the raw email. A lateral subquery pulls up to 4 piece thumbnails from the
    // saved layout so the gallery cards are visual ("shop-the-look").
    const result = await db.query(
      `SELECT
        t.id,
        t.name,
        t.table_config,
        t.share_token,
        t.view_count,
        t.clone_count,
        t.thumbnail_path,
        t.created_at,
        t.updated_at,
        CASE WHEN jsonb_typeof(t.layout_data->'models') = 'array'
             THEN jsonb_array_length(t.layout_data->'models') ELSE 0 END AS piece_count,
        u.id            AS creator_id,
        COALESCE(NULLIF(u.artist_name, ''), NULLIF(u.display_name, ''), 'Anonymous') AS creator_name,
        (u.role = 'artist') AS creator_is_artist,
        thumbs.thumbnails
       FROM user_tables t
       LEFT JOIN users u ON u.email = t.user_email
       LEFT JOIN LATERAL (
         SELECT array_agg(m.thumbnail_path ORDER BY m.thumbnail_path) AS thumbnails
         FROM (
           SELECT DISTINCT COALESCE(elem->>'modelId', elem->>'assetId') AS mid
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(t.layout_data->'models') = 'array'
                  THEN t.layout_data->'models' ELSE '[]'::jsonb END
           ) AS elem
         ) ids
         JOIN models m ON m.id::text = ids.mid
          AND m.status = 'published'
          AND m.thumbnail_path IS NOT NULL
       ) thumbs ON true
       WHERE t.is_public = true AND t.is_listed = true ${kindFilter}
       ORDER BY ${orderBy}
       LIMIT $1 OFFSET $2`,
      [limitNum, offset]
    )

    // Cap thumbnails at 4 per card (aggregate above may return more).
    for (const row of result.rows) {
      row.model_count = row.piece_count
      row.thumbnails = Array.isArray(row.thumbnails) ? row.thumbnails.slice(0, 4) : []
    }

    tablesLogger.debug('Public tables fetched', {
      count: result.rows.length,
      total
    })

    res.json({
      tables: result.rows,
      total,
      page: pageNum,
      limit: limitNum,
      total_pages: Math.ceil(total / limitNum)
    })
  } catch (error) {
    tablesLogger.error('Get public tables failed', { error })
    next(error)
  }
})

// ============================================================================
// REGENERATE SHARE TOKEN
// ============================================================================

router.post('/:id/regenerate-token', authenticate, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params

    const owner = await db.query('SELECT user_email FROM user_tables WHERE id = $1', [id])
    if (owner.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }
    if (!canModifyTable(req, owner.rows[0].user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    // Generate new token
    const newShareToken = crypto.randomBytes(16).toString('hex')

    const result = await db.query(
      `UPDATE user_tables
       SET share_token = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [newShareToken, id]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Table not found' })
    }

    tablesLogger.info('Share token regenerated', {
      tableId: id,
      userEmail: req.user!.email
    })

    res.json({ table: result.rows[0] })
  } catch (error) {
    tablesLogger.error('Regenerate token failed', { error, tableId: req.params.id })
    next(error)
  }
})

// ============================================================================
// TERRAIN TILES — sculpted surface → printable STL tiles
// ============================================================================

// Price + tile-count quote for a table's sculpted surface (no auth: read-only info).
router.get('/:id/terrain/quote', requireTerrainExport, async (req, res, next) => {
  try {
    const { id } = req.params
    const result = await db.query('SELECT layout_data, table_config FROM user_tables WHERE id = $1', [id])
    if (result.rows.length === 0) return res.status(404).json({ error: 'Table not found' })

    const terrain = terrainFromTable(result.rows[0])
    if (!terrain) return res.json({ hasTerrain: false, tileCount: 0, price: 0, pricePerTile: TERRAIN_PRICE_PER_TILE })

    const q = quoteTiles(terrain.field, terrain.opts)
    res.json({
      hasTerrain: true,
      ...q,
      pricePerTile: TERRAIN_PRICE_PER_TILE,
      price: Number((q.tileCount * TERRAIN_PRICE_PER_TILE).toFixed(2)),
    })
  } catch (error) {
    tablesLogger.error('Terrain quote failed', { error, tableId: req.params.id })
    next(error)
  }
})

// Generate + stream a ZIP of watermarked, printable terrain tiles.
// NOTE: currently gated to the table owner (or a public table). The paid-purchase
// gate for other buyers is Phase 2b.
router.get('/:id/terrain/download', requireTerrainExport, optionalAuth, async (req: AuthRequest, res, next) => {
  try {
    const { id } = req.params

    const result = await db.query('SELECT * FROM user_tables WHERE id = $1', [id])
    if (result.rows.length === 0) return res.status(404).json({ error: 'Table not found' })
    const row = result.rows[0]
    if (!row.is_public && !canModifyTable(req, row.user_email)) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    const terrain = terrainFromTable(row)
    if (!terrain) return res.status(400).json({ error: 'This table has no sculpted terrain to print' })

    const tiles = generateTerrainTiles(terrain.field, terrain.opts)
    if (tiles.length === 0) return res.status(400).json({ error: 'No printable tiles could be generated' })

    // Watermark: modelId slot carries the map (table) id; buyer = the downloader
    // (identified via the verified token, so a leaked ZIP traces to that account).
    const buyerId = req.user?.id ?? WATERMARK_ZERO_ORDER
    const payload: WatermarkPayload = { modelId: id, buyerId, orderId: WATERMARK_ZERO_ORDER }

    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', 'attachment; filename="terrain-tiles.zip"')
    const archive = createArchive('zip', { zlib: { level: 6 } })
    archive.on('error', (err: Error) => {
      tablesLogger.error('Terrain ZIP error', { error: err })
      res.destroy(err)
    })
    archive.pipe(res)

    archive.append(assemblyReadme(quoteTiles(terrain.field, terrain.opts), tiles), { name: 'README.txt' })
    for (const tile of tiles) {
      // Stamp the encrypted watermark into the ignored 80-byte STL header.
      const stamped = Buffer.concat([buildWatermarkHeader(payload), tile.stl.subarray(80)])
      archive.append(stamped, { name: tile.name })
    }
    await archive.finalize()

    tablesLogger.info('Terrain tiles downloaded', { tableId: id, tiles: tiles.length })
  } catch (error) {
    tablesLogger.error('Terrain download failed', { error, tableId: req.params.id })
    next(error)
  }
})

export default router
