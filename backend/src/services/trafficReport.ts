// backend/src/services/trafficReport.ts
// "Where visitors come from" on the admin dashboard, built from analytics_events:
//   visit          one per browser tab session: source, metadata { tab, paid, campaign }
//   signup         a new account
//   order_created  a checkout; only counted once its order is paid
// session_id is the random per-browser id the API client sends (X-Session-Id), the
// same one product_view uses. planner_open uses the per-tab id, kept in metadata.tab.
// Browsers an admin has signed in on are left out.

import { db } from '../db';

export interface TrafficRow {
  source: string;
  paid: boolean;
  visits: number;
  visitors: number;
  viewedModel: number;
  openedPlanner: number;
  signups: number;
  orders: number;
}

export interface TrafficReport {
  periodDays: number;
  trackedSince: string | null;
  sources: TrafficRow[];
  campaigns: Array<{ source: string; campaign: string; visits: number; visitors: number }>;
}

// $1 = period in days.
const ADMIN_SESSIONS = `
  admin_sessions AS (
    SELECT DISTINCT e.session_id
    FROM analytics_events e JOIN users u ON u.id = e.user_id
    WHERE u.role = 'admin' AND e.session_id IS NOT NULL
  )`;

export const SOURCES_SQL = `
  WITH ${ADMIN_SESSIONS},
  visits AS (
    SELECT e.session_id, e.source, e.created_at,
           COALESCE((e.metadata->>'paid')::boolean, FALSE) AS paid,
           e.metadata->>'tab' AS tab
    FROM analytics_events e
    WHERE e.type = 'visit' AND e.created_at > NOW() - make_interval(days => $1::int)
      AND NOT EXISTS (SELECT 1 FROM admin_sessions a WHERE a.session_id = e.session_id)
  ),
  -- What the visitor went on to do within the period, matched to the visit it followed.
  visit_stats AS (
    SELECT v.source, v.paid, COUNT(*) AS visits, COUNT(DISTINCT v.session_id) AS visitors,
           COUNT(DISTINCT v.session_id) FILTER (WHERE EXISTS (
             SELECT 1 FROM analytics_events p
             WHERE p.type = 'product_view' AND p.session_id = v.session_id
               AND p.created_at >= v.created_at - INTERVAL '1 minute'
               AND p.created_at < v.created_at + INTERVAL '1 day')) AS viewed_model,
           COUNT(DISTINCT v.session_id) FILTER (WHERE EXISTS (
             SELECT 1 FROM analytics_events p
             WHERE p.type = 'planner_open' AND p.session_id = v.tab)) AS opened_planner
    FROM visits v
    GROUP BY v.source, v.paid
  ),
  goals AS (
    SELECT e.type, e.session_id, e.created_at
    FROM analytics_events e
    WHERE e.type IN ('signup', 'order_created')
      AND e.created_at > NOW() - make_interval(days => $1::int)
      AND NOT EXISTS (SELECT 1 FROM admin_sessions a WHERE a.session_id = e.session_id)
      AND (e.type = 'signup' OR EXISTS (
        SELECT 1 FROM orders o
        WHERE o.id::text = e.metadata->>'orderId' AND o.payment_status = 'succeeded'))
  ),
  -- Credit goes to the first place we know that visitor came from, so someone who finds
  -- the site on Reddit and comes back by typing the address still counts for Reddit.
  goal_stats AS (
    SELECT COALESCE(f.source, $2) AS source, COALESCE(f.paid, FALSE) AS paid,
           COUNT(*) FILTER (WHERE g.type = 'signup') AS signups,
           COUNT(*) FILTER (WHERE g.type = 'order_created') AS orders
    FROM goals g
    LEFT JOIN LATERAL (
      SELECT e.source, COALESCE((e.metadata->>'paid')::boolean, FALSE) AS paid
      FROM analytics_events e
      WHERE e.type = 'visit' AND e.session_id = g.session_id AND e.created_at <= g.created_at
      ORDER BY (e.source = $2), e.created_at
      LIMIT 1
    ) f ON TRUE
    GROUP BY 1, 2
  )
  SELECT source, paid,
         COALESCE(v.visits, 0) AS visits, COALESCE(v.visitors, 0) AS visitors,
         COALESCE(v.viewed_model, 0) AS viewed_model, COALESCE(v.opened_planner, 0) AS opened_planner,
         COALESCE(g.signups, 0) AS signups, COALESCE(g.orders, 0) AS orders
  FROM visit_stats v FULL JOIN goal_stats g USING (source, paid)
  ORDER BY visits DESC, orders DESC, source
  LIMIT 50`;

export const CAMPAIGNS_SQL = `
  WITH ${ADMIN_SESSIONS}
  SELECT e.source, e.metadata->>'campaign' AS campaign,
         COUNT(*) AS visits, COUNT(DISTINCT e.session_id) AS visitors
  FROM analytics_events e
  WHERE e.type = 'visit' AND e.created_at > NOW() - make_interval(days => $1::int)
    AND e.metadata->>'campaign' IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM admin_sessions a WHERE a.session_id = e.session_id)
  GROUP BY 1, 2
  ORDER BY visits DESC, campaign
  LIMIT 20`;

export async function getTrafficReport(days: number, directLabel: string): Promise<TrafficReport> {
  const [sources, campaigns, since] = await Promise.all([
    db.query(SOURCES_SQL, [days, directLabel]),
    db.query(CAMPAIGNS_SQL, [days]),
    db.query(`SELECT MIN(created_at) AS since FROM analytics_events WHERE type = 'visit'`),
  ]);
  const n = (x: unknown) => Number(x || 0);
  return {
    periodDays: days,
    trackedSince: since.rows[0]?.since ?? null,
    sources: sources.rows.map((r: any) => ({
      source: r.source,
      paid: r.paid === true,
      visits: n(r.visits),
      visitors: n(r.visitors),
      viewedModel: n(r.viewed_model),
      openedPlanner: n(r.opened_planner),
      signups: n(r.signups),
      orders: n(r.orders),
    })),
    campaigns: campaigns.rows.map((r: any) => ({
      source: r.source, campaign: r.campaign, visits: n(r.visits), visitors: n(r.visitors),
    })),
  };
}
