-- 090_library_model_tags.sql
--
-- Tags on My files models (Callum, 8 Dec 2026): an artist who only sells, say,
-- WW2 28mm can tag a whole upload once on My files, and "Create new listing"
-- fills those tags in on the listing form.
--
-- tags = taxonomy tokens "facetSlug:termPath", the same form the listing form uses.
-- users.library_default_tags = tags added to every model the artist uploads from now on.

ALTER TABLE artist_library_models
    ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS library_default_tags TEXT[] NOT NULL DEFAULT '{}';
