// backend/src/routes/adminLibrary.ts
// Admin dashboard "My Files" section: how much artists keep in their file library
// (routes/files.ts). Kept out of admin.ts so it can ship on its own.

import { Router } from 'express';
import { db } from '../db';
import { authenticate, requireAdmin } from '../middleware/auth';
import { asyncHandler } from '../middleware/error';

const router = Router();

router.use(authenticate, requireAdmin);

/**
 * GET /api/admin/library-stats
 * Totals across all artists, plus one row per artist with anything in My Files.
 * A "model" is a card on My Files (artist_library_models with at least one file).
 */
router.get('/',
  asyncHandler(async (_req, res) => {
    const [totals, artists] = await Promise.all([
      db.query(`
        SELECT
          (SELECT COUNT(DISTINCT model_id) FROM artist_files WHERE model_id IS NOT NULL)::int AS models,
          COUNT(*)::int AS files,
          COALESCE(SUM(size_bytes), 0)::bigint AS bytes,
          COUNT(DISTINCT artist_id)::int AS artists,
          COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS files_last7,
          COUNT(DISTINCT model_id) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS models_last7,
          COUNT(*) FILTER (WHERE use_count > 0)::int AS files_used
        FROM artist_files
      `),
      db.query(`
        SELECT u.id, COALESCE(u.artist_name, u.display_name) AS name,
               COUNT(DISTINCT f.model_id)::int AS models,
               COUNT(*)::int AS files,
               COALESCE(SUM(f.size_bytes), 0)::bigint AS bytes,
               COUNT(*) FILTER (WHERE f.use_count > 0)::int AS files_used,
               MAX(f.created_at) AS last_upload
          FROM artist_files f
          JOIN users u ON u.id = f.artist_id
         GROUP BY u.id, u.artist_name, u.display_name
         ORDER BY models DESC, files DESC
         LIMIT 100
      `),
    ]);
    const t = totals.rows[0] ?? {};
    res.json({
      totals: {
        models: Number(t.models ?? 0),
        files: Number(t.files ?? 0),
        bytes: Number(t.bytes ?? 0),
        artists: Number(t.artists ?? 0),
        modelsLast7: Number(t.models_last7 ?? 0),
        filesLast7: Number(t.files_last7 ?? 0),
        filesUsed: Number(t.files_used ?? 0),
      },
      artists: artists.rows.map((r: any) => ({
        id: r.id,
        name: r.name,
        models: Number(r.models),
        files: Number(r.files),
        bytes: Number(r.bytes),
        filesUsed: Number(r.files_used),
        lastUpload: r.last_upload,
      })),
    });
  }),
);

export default router;
