// backend/src/routes/files.ts
// Artist file library ("My files", artist feedback 3 Nov 2026; models 8 Dec 2026).
//
// Files are grouped into library models (one card each on My files): a model is
// a name, a thumbnail, its part files and optionally one of them as the preview.
//
//   GET  /api/files                       → the signed-in artist's files + models
//   POST /api/files                       { key, fileName, folder?, modelId? } → register an uploaded library/ object
//   POST /api/files/delete                { ids } → remove files from the library (and R2)
//   POST /api/files/:id/use               → copy one library file to a fresh raw/ key for a listing upload
//   POST /api/files/:id/split             → move one file out into a model of its own
//   POST /api/files/models                { models: [{ name, section }] } → create empty models (before uploading their files)
//   PATCH /api/files/models/:id           { name?, previewFileId? }
//   POST /api/files/models/tags           { ids, tags, mode: add|replace|remove } → tag many models
//   PUT  /api/files/default-tags          { tags } → tags given to every new upload
//   POST /api/files/models/merge          { ids, name? } → put several models' files into the first one
//   POST /api/files/models/delete         { ids } → delete models and all their files
//   POST /api/files/models/:id/thumbnail  { image: data URL } → set the card's picture
//   GET  /api/files/models/:id/thumbnail  → the picture's bytes (the listing form re-uploads it)
//
// The browser uploads model bytes straight to R2 (presign/multipart with prefix
// "library"), exactly like listing uploads, then registers the key here.

import { Router } from 'express';
import crypto from 'crypto';
import path from 'path';
import { db } from '../db';
import logger from '../utils/logger';
import { authenticate, requireArtist, requireVerifiedEmail, requireTwoFactor } from '../middleware/auth';
import { presignRateLimit, libraryRateLimit } from '../middleware/security';
import { asyncHandler, ValidationError, NotFoundError } from '../middleware/error';
import { isR2Enabled, objectSize, copyObject, deleteObject, uploadObject, downloadObject, publicUrl } from '../services/r2';
import { MAX_MODEL_FILE_BYTES, MAX_MODEL_FILE_MB } from '../services/meshConvert';

const router = Router();

const MAX_FILES = Number(process.env.ARTIST_FILE_LIBRARY_MAX_FILES) || 20000;
const MAX_GB = Number(process.env.ARTIST_FILE_LIBRARY_MAX_GB) || 200;
const MAX_BYTES = MAX_GB * 1024 * 1024 * 1024;
const LIBRARY_KEY_RE = /^library\/[0-9a-f]{32}\.(stl|obj|3mf)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_THUMB_BYTES = 4 * 1024 * 1024;

function cleanFileName(v: unknown): string {
  const base = String(v ?? '').split(/[\\/]/).pop()?.trim() ?? '';
  if (!base) throw new ValidationError('fileName is required');
  if (!/\.(stl|obj|3mf)$/i.test(base)) throw new ValidationError('Only .stl, .obj and .3mf files can go in your library');
  return base.slice(0, 255);
}

// "Tanks/Shermans/" → "Tanks/Shermans" ; empty → null (top level).
function cleanFolder(v: unknown): string | null {
  if (v == null) return null;
  const parts = String(v).split(/[\\/]+/).map((p) => p.trim()).filter((p) => p && p !== '.' && p !== '..');
  const folder = parts.join('/').slice(0, 500);
  return folder || null;
}

function cleanName(v: unknown, fallback?: string): string {
  const s = String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
  if (s) return s;
  if (fallback) return fallback;
  throw new ValidationError('Give the model a name');
}

function cleanSection(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 255);
  return s || null;
}

// Taxonomy tokens "facetSlug:termPath" (see api/endpoints/taxonomy.ts termToken).
// Checked for shape only: the listing form drops any that no longer exist, and the
// listing route validates them properly when the listing is made.
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,79}:[a-z0-9][a-z0-9\-/]{0,299}$/;
const MAX_TAGS = 60;
function cleanTags(v: unknown): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new ValidationError('tags must be a list');
  const out = Array.from(new Set(v.map((t) => String(t ?? '').trim()).filter(Boolean)));
  if (out.length > MAX_TAGS) throw new ValidationError(`At most ${MAX_TAGS} tags`);
  if (!out.every((t) => TAG_RE.test(t))) throw new ValidationError('Invalid tag');
  return out;
}

async function defaultTags(userId: string): Promise<string[]> {
  const r = await db.query(`SELECT library_default_tags FROM users WHERE id = $1`, [userId]);
  return r.rows[0]?.library_default_tags ?? [];
}

const stem = (fileName: string) => fileName.replace(/\.(stl|obj|3mf)$/i, '') || fileName;

function assertIds(ids: unknown, max: number, what = 'models'): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError(`Choose ${what} first`);
  if (ids.length > max) throw new ValidationError(`At most ${max} ${what} at a time`);
  if (!ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) throw new ValidationError('Invalid id');
  return Array.from(new Set(ids as string[]));
}

async function deleteKeys(keys: (string | null | undefined)[]) {
  for (const key of keys) {
    if (!key) continue;
    try { await deleteObject(key); } catch (err) {
      logger.warn('Failed to delete library object', { error: err, key });
    }
  }
}

/**
 * Remove the artist's models that have no files left (and their pictures):
 * the given ones, or (no ids) any older than an hour. New models are empty while
 * their files upload, so age-based clean-up must never touch recent ones.
 */
async function pruneEmptyModels(userId: string, ids?: (string | null)[]) {
  const only = (ids ?? []).filter(Boolean) as string[];
  if (ids && !only.length) return;
  const r = await db.query(
    `DELETE FROM artist_library_models m
      WHERE m.artist_id = $1
        AND ($2::uuid[] IS NOT NULL AND m.id = ANY($2::uuid[])
             OR $2::uuid[] IS NULL AND m.created_at < CURRENT_TIMESTAMP - interval '1 hour')
        AND NOT EXISTS (SELECT 1 FROM artist_files f WHERE f.model_id = m.id)
      RETURNING thumbnail_key`,
    [userId, ids ? only : null],
  );
  await deleteKeys(r.rows.map((x: any) => x.thumbnail_key));
}

async function ownModel(userId: string, id: string) {
  if (!UUID_RE.test(id)) throw new NotFoundError('Model not found');
  const r = await db.query(
    `SELECT id, name, section, thumbnail_key, preview_file_id, tags FROM artist_library_models WHERE id = $1 AND artist_id = $2`,
    [id, userId],
  );
  if (!r.rows.length) throw new NotFoundError('Model not found in your files');
  return r.rows[0];
}

function modelJson(r: any) {
  return {
    id: r.id,
    name: r.name,
    section: r.section,
    thumbnailUrl: r.thumbnail_key ? publicUrl(r.thumbnail_key) : null,
    previewFileId: r.preview_file_id,
    tags: r.tags ?? [],
    createdAt: r.created_at,
  };
}

function fileJson(r: any) {
  return {
    id: r.id,
    fileName: r.file_name,
    folder: r.folder,
    modelId: r.model_id,
    size: Number(r.size_bytes),
    useCount: Number(r.use_count ?? 0),
    lastUsedAt: r.last_used_at ?? null,
    createdAt: r.created_at,
  };
}

/** PNG / JPEG / WebP only, checked by the bytes, not the name. */
function imageType(buf: Buffer): { ext: string; type: string } | null {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', type: 'image/png' };
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', type: 'image/jpeg' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { ext: '.webp', type: 'image/webp' };
  return null;
}

router.use(authenticate, requireArtist, libraryRateLimit);

router.get('/',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    // Models whose uploads all failed are left empty; tidy them up after an hour.
    await pruneEmptyModels(userId).catch((err) => logger.warn('Library prune failed', { error: err }));
    const [files, models, defaults] = await Promise.all([
      db.query(
        `SELECT id, file_name, folder, model_id, size_bytes, use_count, last_used_at, created_at
           FROM artist_files WHERE artist_id = $1
          ORDER BY folder NULLS FIRST, file_name`,
        [userId],
      ),
      db.query(
        `SELECT id, name, section, thumbnail_key, preview_file_id, tags, created_at
           FROM artist_library_models WHERE artist_id = $1
          ORDER BY created_at DESC, section NULLS FIRST, name`,
        [userId],
      ),
      defaultTags(userId),
    ]);
    const list = files.rows.map(fileJson);
    const totalBytes = list.reduce((n: number, f: any) => n + f.size, 0);
    res.json({
      files: list, models: models.rows.map(modelJson), defaultTags: defaults,
      totalBytes, maxFiles: MAX_FILES, maxBytes: MAX_BYTES,
    });
  }),
);

router.post('/',
  requireVerifiedEmail,
  requireTwoFactor,
  asyncHandler(async (req, res) => {
    if (!isR2Enabled()) throw new ValidationError('Direct uploads are not configured (R2 is disabled)');
    const userId = (req as any).userId;
    const { key, modelId } = req.body ?? {};
    if (typeof key !== 'string' || !LIBRARY_KEY_RE.test(key)) {
      throw new ValidationError('key must be an uploaded library/ object');
    }
    const fileName = cleanFileName(req.body?.fileName);
    const folder = cleanFolder(req.body?.folder);
    if (path.extname(fileName).toLowerCase() !== path.extname(key)) {
      throw new ValidationError('File type does not match the upload');
    }
    if (modelId != null) await ownModel(userId, String(modelId));

    const size = await objectSize(key);
    if (size == null) throw new ValidationError('File not found in storage. Upload it again.');
    if (size > MAX_MODEL_FILE_BYTES) {
      await deleteObject(key).catch(() => {});
      throw new ValidationError(`"${fileName}" is over the ${MAX_MODEL_FILE_MB}MB limit per file.`);
    }

    const usage = await db.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(size_bytes), 0)::bigint AS bytes FROM artist_files WHERE artist_id = $1`,
      [userId],
    );
    const n = Number(usage.rows[0]?.n ?? 0);
    const bytes = Number(usage.rows[0]?.bytes ?? 0);
    if (n >= MAX_FILES || bytes + size > MAX_BYTES) {
      await deleteObject(key).catch(() => {});
      throw new ValidationError(
        n >= MAX_FILES
          ? `Your library is full (${MAX_FILES} files). Delete files you no longer need.`
          : `Your library is full (${MAX_GB} GB). Delete files you no longer need.`,
      );
    }

    // No model given (older pages, single files): the file becomes its own model.
    let targetModel: string | null = modelId != null ? String(modelId) : null;
    let createdModel: any = null;
    if (!targetModel) {
      const m = await db.query(
        `INSERT INTO artist_library_models (artist_id, name, section, tags)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, section, thumbnail_key, preview_file_id, tags, created_at`,
        [userId, stem(fileName).slice(0, 200), folder ? folder.split('/')[0] : null, await defaultTags(userId)],
      );
      createdModel = m.rows[0];
      targetModel = createdModel.id;
    }

    const result = await db.query(
      `INSERT INTO artist_files (artist_id, r2_key, file_name, folder, size_bytes, model_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (r2_key) DO NOTHING
       RETURNING id, file_name, folder, model_id, size_bytes, use_count, created_at`,
      [userId, key, fileName, folder, size, targetModel],
    );
    if (!result.rows.length) {
      if (createdModel) await db.query(`DELETE FROM artist_library_models WHERE id = $1`, [createdModel.id]);
      throw new ValidationError('This file is already in a library');
    }
    await db.query(`UPDATE artist_library_models SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [targetModel]);
    res.status(201).json({ file: fileJson(result.rows[0]), model: createdModel ? modelJson(createdModel) : undefined });
  }),
);

router.post('/delete',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const ids = assertIds(req.body?.ids, 1000, 'files');

    // artist_id in the WHERE: only the artist's own files are ever deleted.
    const result = await db.query(
      `DELETE FROM artist_files WHERE artist_id = $1 AND id = ANY($2::uuid[]) RETURNING r2_key, model_id`,
      [userId, ids],
    );
    // Listings never point at library/ objects (picking copies the file), so
    // removing the object can't break a listing.
    await deleteKeys(result.rows.map((r: any) => r.r2_key));
    await pruneEmptyModels(userId, result.rows.map((r: any) => r.model_id));
    res.json({ deleted: result.rows.length });
  }),
);

router.post('/:id/use',
  requireVerifiedEmail,
  requireTwoFactor,
  presignRateLimit,
  asyncHandler(async (req, res) => {
    if (!isR2Enabled()) throw new ValidationError('Direct uploads are not configured (R2 is disabled)');
    const userId = (req as any).userId;
    const { id } = req.params;
    if (!UUID_RE.test(id)) throw new NotFoundError('File not found');
    const result = await db.query(
      `SELECT r2_key, file_name FROM artist_files WHERE id = $1 AND artist_id = $2`,
      [id, userId],
    );
    if (!result.rows.length) throw new NotFoundError('File not found in your library');
    const { r2_key, file_name } = result.rows[0];

    // Fresh quarantine key, same shape as /api/uploads/presign gives, so the
    // listing flow (from-upload, add parts, new version) treats it as a new upload.
    const ext = path.extname(r2_key).toLowerCase();
    const rawKey = `raw/${crypto.randomBytes(16).toString('hex')}${ext}`;
    await copyObject(r2_key, rawKey);

    await db.query(
      `UPDATE artist_files SET use_count = use_count + 1, last_used_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [id],
    );
    res.json({ key: rawKey, fileName: file_name });
  }),
);

router.post('/:id/split',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const { id } = req.params;
    if (!UUID_RE.test(id)) throw new NotFoundError('File not found');
    const f = await db.query(
      `SELECT f.id, f.file_name, f.model_id, m.section, m.tags
         FROM artist_files f LEFT JOIN artist_library_models m ON m.id = f.model_id
        WHERE f.id = $1 AND f.artist_id = $2`,
      [id, userId],
    );
    if (!f.rows.length) throw new NotFoundError('File not found in your library');
    const row = f.rows[0];
    const m = await db.query(
      `INSERT INTO artist_library_models (artist_id, name, section, tags) VALUES ($1, $2, $3, $4)
       RETURNING id, name, section, thumbnail_key, preview_file_id, tags, created_at`,
      [userId, stem(row.file_name).slice(0, 200), row.section, row.tags ?? []],
    );
    await db.query(`UPDATE artist_files SET model_id = $1 WHERE id = $2`, [m.rows[0].id, id]);
    if (row.model_id) {
      await db.query(
        `UPDATE artist_library_models SET preview_file_id = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1 AND preview_file_id = $2`,
        [row.model_id, id],
      );
    }
    await pruneEmptyModels(userId, [row.model_id]);
    res.status(201).json({ model: modelJson(m.rows[0]) });
  }),
);

// ---- models ---------------------------------------------------------------

router.post('/models',
  requireVerifiedEmail,
  requireTwoFactor,
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const list = req.body?.models;
    if (!Array.isArray(list) || list.length === 0) throw new ValidationError('No models given');
    if (list.length > 2000) throw new ValidationError('At most 2000 models per upload');
    const names = list.map((m: any) => cleanName(m?.name, 'Untitled model'));
    const sections = list.map((m: any) => cleanSection(m?.section));
    const r = await db.query(
      `INSERT INTO artist_library_models (artist_id, name, section, tags)
       SELECT $1, n, s, $4::text[] FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS t(n, s, ord)
       ORDER BY ord
       RETURNING id, name, section, thumbnail_key, preview_file_id, tags, created_at`,
      [userId, names, sections, await defaultTags(userId)],
    );
    res.status(201).json({ models: r.rows.map(modelJson) });
  }),
);

router.post('/models/merge',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const ids = assertIds(req.body?.ids, 500);
    if (ids.length < 2) throw new ValidationError('Choose at least two models to merge');
    const owned = await db.query(
      `SELECT id, thumbnail_key, tags FROM artist_library_models WHERE artist_id = $1 AND id = ANY($2::uuid[])`,
      [userId, ids],
    );
    if (owned.rows.length !== ids.length) throw new NotFoundError('Model not found in your files');
    const byId = new Map(owned.rows.map((r: any) => [r.id, r]));
    const [target, ...others] = ids;
    await db.query(
      `UPDATE artist_files SET model_id = $1 WHERE artist_id = $2 AND model_id = ANY($3::uuid[])`,
      [target, userId, others],
    );
    // Keep the first model's picture, or borrow one from the others.
    let thumb: string | null = (byId.get(target) as any).thumbnail_key ?? null;
    const dropKeys: string[] = [];
    for (const o of others) {
      const k = (byId.get(o) as any).thumbnail_key as string | null;
      if (!k) continue;
      if (!thumb) thumb = k; else dropKeys.push(k);
    }
    const name = req.body?.name != null ? cleanName(req.body.name) : null;
    // The merged model keeps every tag the merged models had.
    const tags = Array.from(new Set(ids.flatMap((id) => ((byId.get(id) as any).tags ?? []) as string[]))).slice(0, MAX_TAGS);
    await db.query(
      `UPDATE artist_library_models
          SET thumbnail_key = $2, name = COALESCE($3, name), tags = $4, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [target, thumb, name, tags],
    );
    await db.query(`DELETE FROM artist_library_models WHERE artist_id = $1 AND id = ANY($2::uuid[])`, [userId, others]);
    await deleteKeys(dropKeys);
    const m = await ownModel(userId, target);
    res.json({ model: modelJson(m) });
  }),
);

router.post('/models/delete',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const ids = assertIds(req.body?.ids, 2000);
    const files = await db.query(
      `DELETE FROM artist_files WHERE artist_id = $1 AND model_id = ANY($2::uuid[]) RETURNING r2_key`,
      [userId, ids],
    );
    const models = await db.query(
      `DELETE FROM artist_library_models WHERE artist_id = $1 AND id = ANY($2::uuid[]) RETURNING thumbnail_key`,
      [userId, ids],
    );
    await deleteKeys([...files.rows.map((r: any) => r.r2_key), ...models.rows.map((r: any) => r.thumbnail_key)]);
    res.json({ deleted: models.rows.length, filesDeleted: files.rows.length });
  }),
);

// Tag many models at once: add (keep their other tags), replace, or remove.
router.post('/models/tags',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const ids = assertIds(req.body?.ids, 2000);
    const tags = cleanTags(req.body?.tags);
    const mode = String(req.body?.mode ?? 'add');
    if (!['add', 'replace', 'remove'].includes(mode)) throw new ValidationError('Invalid mode');
    const r = await db.query(
      `UPDATE artist_library_models
          SET tags = CASE $4::text
                WHEN 'replace' THEN $3::text[]
                WHEN 'remove' THEN ARRAY(SELECT t FROM unnest(tags) t WHERE t <> ALL($3::text[]))
                ELSE ARRAY(SELECT DISTINCT t FROM unnest(tags || $3::text[]) t)
              END,
              updated_at = CURRENT_TIMESTAMP
        WHERE artist_id = $1 AND id = ANY($2::uuid[])
        RETURNING id, name, section, thumbnail_key, preview_file_id, tags, created_at`,
      [userId, ids, tags, mode],
    );
    const tooMany = r.rows.filter((m: any) => (m.tags ?? []).length > MAX_TAGS);
    if (tooMany.length) {
      await db.query(
        `UPDATE artist_library_models SET tags = tags[1:${MAX_TAGS}] WHERE id = ANY($1::uuid[])`,
        [tooMany.map((m: any) => m.id)],
      );
      tooMany.forEach((m: any) => { m.tags = m.tags.slice(0, MAX_TAGS); });
    }
    res.json({ models: r.rows.map(modelJson) });
  }),
);

// Tags added to every model the artist uploads from now on.
router.put('/default-tags',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const tags = cleanTags(req.body?.tags);
    await db.query(`UPDATE users SET library_default_tags = $2 WHERE id = $1`, [userId, tags]);
    res.json({ defaultTags: tags });
  }),
);

router.patch('/models/:id',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const m = await ownModel(userId, req.params.id);
    const body = req.body ?? {};
    const name = body.name !== undefined ? cleanName(body.name) : m.name;
    let preview = m.preview_file_id;
    if (body.previewFileId !== undefined) {
      if (body.previewFileId === null || body.previewFileId === '') {
        preview = null;
      } else {
        const pid = String(body.previewFileId);
        if (!UUID_RE.test(pid)) throw new ValidationError('Invalid preview file');
        const f = await db.query(`SELECT 1 FROM artist_files WHERE id = $1 AND model_id = $2 AND artist_id = $3`, [pid, m.id, userId]);
        if (!f.rows.length) throw new ValidationError('The preview must be one of this model’s own files');
        preview = pid;
      }
    }
    const r = await db.query(
      `UPDATE artist_library_models SET name = $2, preview_file_id = $3, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING id, name, section, thumbnail_key, preview_file_id, tags, created_at`,
      [m.id, name, preview],
    );
    res.json({ model: modelJson(r.rows[0]) });
  }),
);

router.post('/models/:id/thumbnail',
  asyncHandler(async (req, res) => {
    if (!isR2Enabled()) throw new ValidationError('Uploads are not configured (R2 is disabled)');
    const userId = (req as any).userId;
    const m = await ownModel(userId, req.params.id);
    const raw = String(req.body?.image ?? '');
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(raw);
    if (!match) throw new ValidationError('Send the picture as a PNG, JPEG or WebP image');
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > MAX_THUMB_BYTES) throw new ValidationError('That picture is too big (4 MB max)');
    const kind = imageType(buf);
    if (!kind) throw new ValidationError('That file is not a PNG, JPEG or WebP image');

    const key = `library-thumbs/${crypto.randomBytes(16).toString('hex')}${kind.ext}`;
    await uploadObject(key, buf, kind.type);
    const r = await db.query(
      `UPDATE artist_library_models SET thumbnail_key = $2, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        RETURNING id, name, section, thumbnail_key, preview_file_id, tags, created_at`,
      [m.id, key],
    );
    await deleteKeys([m.thumbnail_key]);
    res.json({ model: modelJson(r.rows[0]) });
  }),
);

router.get('/models/:id/thumbnail',
  asyncHandler(async (req, res) => {
    const userId = (req as any).userId;
    const m = await ownModel(userId, req.params.id);
    if (!m.thumbnail_key) throw new NotFoundError('This model has no picture');
    const buf = await downloadObject(m.thumbnail_key);
    const kind = imageType(buf);
    res.setHeader('Content-Type', kind?.type ?? 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buf);
  }),
);

export default router;
