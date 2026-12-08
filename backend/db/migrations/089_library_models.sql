-- 089_library_models.sql
--
-- My files becomes a grid of models (Callum, 8 Dec 2026). An artist uploads a
-- ZIP (or folder/files); each subfolder becomes one model card holding its part
-- files. On the card they rename it, add a thumbnail and pick which file is the
-- preview, then "Create new listing" carries all of that into the listing form.
--
-- section = the upload it came from (ZIP or folder name), used to group cards.
-- thumbnail_key = PNG/JPEG/WebP under library-thumbs/ (set by routes/files.ts only).
-- preview_file_id = one of the model's own files, used only for the preview.

CREATE TABLE IF NOT EXISTS artist_library_models (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            VARCHAR(200) NOT NULL,
    section         VARCHAR(255),
    thumbnail_key   VARCHAR(255),
    preview_file_id UUID REFERENCES artist_files(id) ON DELETE SET NULL,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_artist_library_models_artist
    ON artist_library_models (artist_id, section, name);

ALTER TABLE artist_files
    ADD COLUMN IF NOT EXISTS model_id UUID REFERENCES artist_library_models(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_artist_files_model ON artist_files (model_id);

-- Files already in libraries: one model each (same id as the file), named after
-- the file, grouped under the top folder they were uploaded in.
INSERT INTO artist_library_models (id, artist_id, name, section, created_at)
SELECT f.id, f.artist_id,
       left(regexp_replace(f.file_name, '\.(stl|obj|3mf)$', '', 'i'), 200),
       nullif(split_part(coalesce(f.folder, ''), '/', 1), ''),
       f.created_at
  FROM artist_files f
 WHERE f.model_id IS NULL
ON CONFLICT (id) DO NOTHING;
UPDATE artist_files SET model_id = id WHERE model_id IS NULL;
