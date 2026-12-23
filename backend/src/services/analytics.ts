// backend/src/services/analytics.ts
// Fire-and-forget event logging into analytics_events (migration 014). Every helper
// swallows its own errors — analytics must NEVER break the request that emitted it.

import { db } from '../db';
import logger from '../utils/logger';

const log = logger.child('ANALYTICS');

export type EventType = 'product_view' | 'search_query' | 'planner_placement' | 'planner_open' | 'wishlist_add'
  | 'visit' | 'signup' | 'order_created';

export interface AnalyticsEvent {
  type: EventType;
  modelId?: string | null;
  artistId?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  query?: string | null;
  resultCount?: number | null;
  source?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Insert one event. Best-effort, non-blocking (don't await in hot paths). */
export function logEvent(e: AnalyticsEvent): void {
  db.query(
    `INSERT INTO analytics_events
       (type, model_id, artist_id, user_id, session_id, query, result_count, source, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      e.type,
      e.modelId ?? null,
      e.artistId ?? null,
      e.userId ?? null,
      e.sessionId ?? null,
      e.query ?? null,
      e.resultCount ?? null,
      e.source ?? null,
      e.metadata ? JSON.stringify(e.metadata) : null,
    ],
  ).catch((err) => log.error('logEvent failed', { error: err, type: e.type }));
}

export const logProductView = (
  modelId: string,
  artistId: string | null,
  opts: { userId?: string | null; sessionId?: string | null; source?: string | null } = {},
) => logEvent({ type: 'product_view', modelId, artistId, ...opts });

export const logSearch = (
  query: string,
  resultCount: number,
  opts: { userId?: string | null; sessionId?: string | null } = {},
) => logEvent({ type: 'search_query', query: query.slice(0, 200), resultCount, ...opts });

export const logPlannerPlacement = (
  modelId: string,
  artistId: string | null,
  opts: { userId?: string | null; sessionId?: string | null } = {},
) => logEvent({ type: 'planner_placement', modelId, artistId, source: 'planner', ...opts });

/** Someone opened the planner. mode = new | saved | shared | view. */
export const logPlannerOpen = (
  mode: string,
  opts: { userId?: string | null; sessionId?: string | null } = {},
) => logEvent({ type: 'planner_open', source: 'planner', metadata: { mode }, ...opts });

/** A new browser tab arrived on the site. `tabId` links it to that tab's planner events. */
export const logVisit = (
  from: { source: string; paid: boolean; campaign: string | null },
  opts: { userId?: string | null; sessionId?: string | null; tabId?: string | null } = {},
) => logEvent({
  type: 'visit',
  source: from.source,
  userId: opts.userId,
  sessionId: opts.sessionId,
  metadata: { tab: opts.tabId ?? null, paid: from.paid, ...(from.campaign ? { campaign: from.campaign } : {}) },
});

/** The API client's random per-browser id, or null if missing or malformed. */
export const sessionIdFrom = (header: string | undefined): string | null =>
  header && /^[\w-]{8,64}$/.test(header) ? header : null;

export const logWishlistAdd = (
  modelId: string,
  artistId: string | null,
  opts: { userId?: string | null } = {},
) => logEvent({ type: 'wishlist_add', modelId, artistId, ...opts });
