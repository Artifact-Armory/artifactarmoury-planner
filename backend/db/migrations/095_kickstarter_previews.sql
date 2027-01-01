-- 095_kickstarter_previews.sql
-- Preview-only listings. An admin marks ONE listing (unlike users.sales_disabled, which
-- covers an artist's whole account) as a preview of a set that is being sold on
-- Kickstarter: people can see it and use it in the planner, but nobody can buy it here.
-- kickstarter_url is the link behind the "Join the Kickstarter" button; a preview with no
-- link yet simply says it is a preview. Turning preview_only off puts the listing on sale.
ALTER TABLE models ADD COLUMN IF NOT EXISTS preview_only BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE models ADD COLUMN IF NOT EXISTS kickstarter_url VARCHAR(500);
