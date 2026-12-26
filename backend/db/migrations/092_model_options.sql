-- 092_model_options.sql
-- Mix-and-match options on the product page (services/modelOptions.ts): the artist
-- groups a listing's files into choices ("Turret": short gun / long gun / none) and
-- the buyer switches between them on a 3D view. Purely a preview: one purchase still
-- downloads every file. NULL = the listing has no options.
--   { "base":   ["primary" | <model_parts.id>, ...],          always shown
--     "groups": [{ "name", "defaultIndex", "options": [{ "name", "partIds": [] }] }],
--     "placement": { "<partId>": { "x","y","z","turn" } } }   mm / degrees
ALTER TABLE models ADD COLUMN IF NOT EXISTS options_config JSONB;
