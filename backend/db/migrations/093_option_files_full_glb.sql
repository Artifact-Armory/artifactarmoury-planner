-- 093_option_files_full_glb.sql
-- Download-only files used in mix-and-match options (092) were given only the public
-- preview, so their artist and admins saw the logo cut into them. New ones now get an
-- owner copy (041) as well (services/modelOptions.ts); this queues it for the ones
-- that already have a preview. Built by the worker, after everything else.
WITH todo AS (
  UPDATE model_parts
     SET full_glb_status = 'queued'
   WHERE preview_skipped = true
     AND processing_status = 'ready'
     AND glb_file_path IS NOT NULL
     AND full_glb_status IS NULL
     AND COALESCE(display_stl_path, stl_file_path) IS NOT NULL
  RETURNING model_id, id, COALESCE(display_stl_path, stl_file_path) AS source_key
)
INSERT INTO full_glb_jobs (model_id, part_id, source_key, status)
SELECT model_id, id, source_key, 'queued' FROM todo
ON CONFLICT DO NOTHING;
