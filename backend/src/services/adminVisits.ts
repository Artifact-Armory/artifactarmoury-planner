// backend/src/services/adminVisits.ts
// Keeps admins out of view counts and analytics. An admin is recognised by their
// sign-in, or by a browser an admin has used before: that covers browsing while signed
// out, and the first page after a sign-in has expired.

import type { Request } from 'express';
import { db } from '../db';
import logger from '../utils/logger';
import { sessionIdFrom } from './analytics';

const log = logger.child('ANALYTICS');

const isSignedInAdmin = (req: Request): boolean => (req as any).user?.role === 'admin';

/** Remember a signed-in admin's browser, as one 'admin_browser' event. Never throws. */
export async function rememberAdminBrowser(req: Request): Promise<void> {
  const sessionId = sessionIdFrom(req.get('x-session-id'));
  if (!sessionId || !isSignedInAdmin(req)) return;
  try {
    await db.query(
      `INSERT INTO analytics_events (type, user_id, session_id)
       SELECT 'admin_browser', $1::uuid, $2::varchar
       WHERE NOT EXISTS (
         SELECT 1 FROM analytics_events
         WHERE session_id = $2 AND type = 'admin_browser' AND user_id = $1)`,
      [(req as any).user.id, sessionId],
    );
  } catch (error) {
    log.error('Failed to remember admin browser', { error });
  }
}

async function isAdminVisit(req: Request): Promise<boolean> {
  if (isSignedInAdmin(req)) {
    await rememberAdminBrowser(req);
    return true;
  }
  const sessionId = sessionIdFrom(req.get('x-session-id'));
  if (!sessionId) return false;
  const known = await db.query(
    `SELECT 1 FROM analytics_events e JOIN users u ON u.id = e.user_id
     WHERE e.session_id = $1 AND u.role = 'admin' LIMIT 1`,
    [sessionId],
  );
  return known.rows.length > 0;
}

/** Run `count` unless this is an admin. Don't await it: counting must not slow the page. */
export async function countUnlessAdmin(req: Request, count: () => void): Promise<void> {
  try {
    if (!(await isAdminVisit(req))) count();
  } catch (error) {
    log.error('Failed to count a view', { error });
  }
}
