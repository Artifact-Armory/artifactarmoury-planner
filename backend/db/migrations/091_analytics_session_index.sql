-- Migration 091: look up one visitor's events by session_id.
-- The admin "Where visitors come from" table (services/trafficReport.ts) matches each
-- visit to what that visitor did next: model views, planner opens, sign-ups, orders.
CREATE INDEX IF NOT EXISTS idx_ae_session_type_time ON analytics_events(session_id, type, created_at);
