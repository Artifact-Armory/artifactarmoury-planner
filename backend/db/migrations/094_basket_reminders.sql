-- 094_basket_reminders.sql
--
-- One reminder email to people who left items in their basket.
--
-- email_basket_reminders is an OPT-OUT switch (default ON, existing accounts included;
-- Callum's decision, 30 Dec 2026). It is separate from email_follow_updates, which stays
-- opt-in. People can switch it off at sign-up, in the basket, at checkout, in Profile
-- settings, or from the link in every reminder.
--
-- saved_baskets is the server's copy of a signed-in shopper's browser basket. It is kept
-- only while reminders are on for them, and deleted when they switch them off, empty the
-- basket, or leave it untouched for 30 days.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_basket_reminders BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS saved_baskets (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    items JSONB NOT NULL,                                  -- [{kind:'model'|'bundle', id}], sorted
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP -- when the CONTENTS last changed
);
CREATE INDEX IF NOT EXISTS idx_saved_baskets_updated ON saved_baskets (updated_at);

-- Kept apart from saved_baskets so emptying and refilling a basket can't reset the limit
-- on how often one person is emailed.
CREATE TABLE IF NOT EXISTS basket_reminder_log (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
