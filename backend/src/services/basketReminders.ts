// backend/src/services/basketReminders.ts
// One reminder email to people who left items in their basket (migration 094).
//
// Rules:
//  - on for everyone signed in unless they OPTED OUT (users.email_basket_reminders,
//    default true: switched off at sign-up, in the basket, at checkout, in Profile
//    settings or from the link in the email)
//  - the address is verified and the account is active
//  - the basket hasn't changed for BASKET_REMINDER_DELAY_HOURS (24), and not for more than
//    three days, so a long outage can't send a pile of stale reminders
//  - one email per basket, and at most one every BASKET_REMINDER_GAP_DAYS (7)
//  - never while a payment is settling, or if they have paid since the basket changed
//  - items they can't buy (already owned, their own, withdrawn, display only) are left out;
//    if nothing is left, no email
// BASKET_REMINDERS_ENABLED=false turns the emails off.

import { db } from '../db'
import logger from '../utils/logger'
import { sendEmailBatch, BatchMessage } from './email'
import { unsubscribeUrl } from './emailPrefs'
import { publicUrl } from './r2'
import { annotateModelsWithSales, annotateBundlesWithSales } from './sales'

const log = logger.child('BASKET_REMINDER')

const FRONTEND_URL = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '')
const DELAY_HOURS = Number(process.env.BASKET_REMINDER_DELAY_HOURS) || 24
const MAX_AGE_HOURS = DELAY_HOURS + 48
const GAP_DAYS = Number(process.env.BASKET_REMINDER_GAP_DAYS) || 7
const KEEP_DAYS = 30
const CHECK_INTERVAL_MS = Number(process.env.BASKET_REMINDER_INTERVAL_MS) || 15 * 60 * 1000
const BATCH = 100
const MAX_SHOWN = 5
const COMPANY_ADDRESS = 'Artifact Armoury Ltd, Unit A, 82 James Carter Road, Mildenhall, IP28 7DE, UK'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface BasketRef { kind: 'model' | 'bundle'; id: string }

export interface BasketLine extends BasketRef {
  name: string
  artistName: string
  price: number
  originalPrice?: number
  imageUrl?: string
}

const esc = (v: unknown) =>
  String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const imageUrl = (path: string | null): string | undefined =>
  !path ? undefined : /^https?:\/\//i.test(path) ? path : publicUrl(path)

/** Turn reminders on or off. Off also deletes the saved basket: we no longer need it. */
export async function setBasketReminders(userId: string, on: boolean): Promise<void> {
  await db.query('UPDATE users SET email_basket_reminders = $1 WHERE id = $2', [on, userId])
  if (!on) await db.query('DELETE FROM saved_baskets WHERE user_id = $1', [userId])
}

/** Store the basket. Returns false (and stores nothing) unless reminders are on. */
export async function saveBasket(userId: string, raw: any[]): Promise<boolean> {
  // De-duplicated and sorted, so the same contents always compare equal below.
  const keys = [...new Set(
    raw
      .filter((i) => (i?.kind === 'model' || i?.kind === 'bundle') && typeof i.id === 'string' && UUID_RE.test(i.id))
      .map((i) => `${i.kind}:${i.id.toLowerCase()}`),
  )].sort()
  if (!keys.length) {
    await db.query('DELETE FROM saved_baskets WHERE user_id = $1', [userId])
    return true
  }
  const items = keys.map((k) => ({ kind: k.split(':')[0], id: k.split(':')[1] }))
  // updated_at moves only when the contents change: just coming back to the site must
  // not restart the clock or earn a second email about the same basket.
  const r = await db.query(
    `INSERT INTO saved_baskets (user_id, items)
     SELECT id, $2::jsonb FROM users WHERE id = $1 AND email_basket_reminders = true
     ON CONFLICT (user_id) DO UPDATE
        SET items = EXCLUDED.items,
            updated_at = CASE WHEN saved_baskets.items = EXCLUDED.items
                              THEN saved_baskets.updated_at ELSE CURRENT_TIMESTAMP END
     RETURNING user_id`,
    [userId, JSON.stringify(items)],
  )
  return r.rows.length > 0
}

export async function getSavedBasket(userId: string): Promise<BasketLine[]> {
  const r = await db.query('SELECT items FROM saved_baskets WHERE user_id = $1', [userId])
  return r.rows.length ? buyableLines(userId, r.rows[0].items) : []
}

/** The saved items this person could buy right now, priced like the basket. Mirrors POST /orders. */
async function buyableLines(userId: string, items: BasketRef[]): Promise<BasketLine[]> {
  const ids = (kind: string) => items.filter((i) => i.kind === kind).map((i) => i.id)

  const models = await db.query(
    `SELECT m.id, m.artist_id, m.name, m.base_price, m.thumbnail_path,
            COALESCE(NULLIF(a.artist_name, ''), a.display_name) AS artist_name
       FROM models m JOIN users a ON a.id = m.artist_id
      WHERE m.id = ANY($1::uuid[]) AND m.status = 'published'
        AND a.sales_disabled = false AND m.preview_only = false AND m.artist_id <> $2
        AND NOT EXISTS (
              SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id
               WHERE oi.model_id = m.id AND o.user_id = $2
                 AND o.payment_status = 'succeeded' AND oi.refunded_at IS NULL)`,
    [ids('model'), userId],
  )
  const bundles = await db.query(
    `SELECT b.id, b.artist_id, b.name, b.price, b.thumbnail_path,
            COALESCE(NULLIF(a.artist_name, ''), a.display_name) AS artist_name
       FROM bundles b JOIN users a ON a.id = b.artist_id
      WHERE b.id = ANY($1::uuid[]) AND b.status = 'published'
        AND a.sales_disabled = false AND b.artist_id <> $2
        AND NOT EXISTS (
              SELECT 1 FROM bundle_items bi JOIN models m ON m.id = bi.model_id
               WHERE bi.bundle_id = b.id AND (m.preview_only OR m.status IN ('archived', 'flagged', 'deleted')))
        AND EXISTS (
              SELECT 1 FROM bundle_items bi
               WHERE bi.bundle_id = b.id AND NOT EXISTS (
                     SELECT 1 FROM order_items oi JOIN orders o ON o.id = oi.order_id
                      WHERE oi.model_id = bi.model_id AND o.user_id = $2
                        AND o.payment_status = 'succeeded' AND oi.refunded_at IS NULL))`,
    [ids('bundle'), userId],
  )
  if (models.rows.length) await annotateModelsWithSales(models.rows)
  if (bundles.rows.length) await annotateBundlesWithSales(bundles.rows)

  const line = (kind: 'model' | 'bundle', r: any, listPrice: unknown): BasketLine => {
    const onSale = r.on_sale && r.sale_price != null
    return {
      kind,
      id: r.id,
      name: r.name,
      artistName: r.artist_name,
      price: Number(onSale ? r.sale_price : listPrice),
      originalPrice: onSale ? Number(r.original_price) : undefined,
      imageUrl: imageUrl(r.thumbnail_path),
    }
  }
  return [
    ...models.rows.map((r: any) => line('model', r, r.base_price)),
    ...bundles.rows.map((r: any) => line('bundle', r, r.price)),
  ]
}

const BASKET_LINK =
  `${FRONTEND_URL}/checkout?basket=saved&utm_source=email&utm_medium=email&utm_campaign=basket-reminder`

/** No prices: the VAT-inclusive price depends on the country chosen on the site. */
export function renderBasketReminder(name: string | null, lines: BasketLine[], userId: string) {
  const one = lines.length === 1
  const subject = one ? `Still want ${lines[0].name}?` : `You left ${lines.length} items in your basket`
  const more = lines.length - MAX_SHOWN
  const rows = lines.slice(0, MAX_SHOWN).map((l) => `
      <tr>
        <td width="88" style="padding: 8px 16px 8px 0; vertical-align: middle;">${l.imageUrl
          ? `<img src="${esc(l.imageUrl)}" width="72" height="72" alt="" style="display: block; width: 72px; height: 72px; object-fit: cover; border-radius: 6px; border: 0;">`
          : ''}</td>
        <td style="padding: 8px 0; vertical-align: middle;">
          <span style="display: block; color: #111827; font-weight: 600;">${esc(l.name)}</span>
          <span style="display: block; color: #6b7280; font-size: 14px;">by ${esc(l.artistName)}</span>
        </td>
      </tr>`).join('')

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 600px; margin: 0 auto; padding: 20px;">

  <div style="text-align: center; margin-bottom: 32px;">
    <h1 style="color: #111827; font-size: 26px; margin: 0;">Your basket is saved</h1>
  </div>

  <div style="background: #f9fafb; border-radius: 8px; padding: 24px; margin-bottom: 24px;">
    <p style="margin: 0 0 12px 0; color: #4b5563;">Hi${name ? ` ${esc(name)}` : ''},</p>
    <p style="margin: 0 0 12px 0; color: #4b5563;">You left ${one ? 'this' : 'these'} in your basket. ${one ? 'It’s' : 'They’re'} still there if you’d like to finish your order.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse: collapse;">${rows}
    </table>${more > 0 ? `
    <p style="margin: 8px 0 0 0; color: #6b7280; font-size: 14px;">and ${more} more</p>` : ''}
  </div>

  <div style="text-align: center; margin-bottom: 24px;">
    <a href="${esc(BASKET_LINK)}" style="display: inline-block; padding: 14px 28px; background: #2563eb; color: white; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 16px;">Go to your basket</a>
  </div>

  <p style="text-align: center; color: #4b5563; font-size: 14px; margin: 0 0 24px 0;">You buy each STL once, and can download it again from your account any time.</p>

  <div style="text-align: center; padding-top: 24px; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: 13px;">
    <p style="margin: 0 0 8px 0;">You're getting this because you left items in your basket while signed in. We only send one per basket.
      <a href="${esc(unsubscribeUrl(userId, 'basket'))}" style="color: #6b7280;">Stop basket reminders</a></p>
    <p style="margin: 0 0 4px 0;">&copy; ${new Date().getFullYear()} ${esc(COMPANY_ADDRESS)}</p>
  </div>

</body>
</html>
  `
  return { subject, html }
}

/** Find baskets that are due, claim them, email their owners. Returns how many were emailed. */
export async function sendDueBasketReminders(
  send: (messages: BatchMessage[]) => Promise<void> = sendEmailBatch,
): Promise<number> {
  // The log row is written in the same statement that picks the people, before anything is
  // sent: if two servers overlap only one wins each row, and a failed send means a missed
  // reminder rather than a double one.
  const claimed = await db.query(
    `WITH due AS (
       SELECT b.user_id, b.updated_at
         FROM saved_baskets b
         JOIN users u ON u.id = b.user_id
         LEFT JOIN basket_reminder_log l ON l.user_id = b.user_id
        WHERE u.email_basket_reminders = true
          AND u.email_verified = true
          AND u.account_status = 'active'
          AND b.updated_at <= NOW() - make_interval(hours => $1::int)
          AND b.updated_at >  NOW() - make_interval(hours => $2::int)
          AND (l.sent_at IS NULL
               OR (l.sent_at < b.updated_at AND l.sent_at < NOW() - make_interval(days => $3::int)))
          AND NOT EXISTS (
                SELECT 1 FROM orders o
                 WHERE o.user_id = b.user_id
                   AND (o.payment_status = 'processing'
                        OR (o.payment_status = 'succeeded' AND o.created_at >= b.updated_at)))
        ORDER BY b.updated_at
        LIMIT $4
     )
     INSERT INTO basket_reminder_log (user_id, sent_at)
     SELECT user_id, NOW() FROM due
     ON CONFLICT (user_id) DO UPDATE SET sent_at = EXCLUDED.sent_at
       WHERE basket_reminder_log.sent_at < NOW() - make_interval(days => $3::int)
     RETURNING user_id`,
    [Math.round(DELAY_HOURS), Math.round(MAX_AGE_HOURS), Math.round(GAP_DAYS), BATCH],
  )
  if (!claimed.rows.length) return 0

  const { rows } = await db.query(
    `SELECT u.id, u.email, u.display_name, b.items
       FROM users u JOIN saved_baskets b ON b.user_id = u.id
      WHERE u.id = ANY($1::uuid[]) AND u.email_basket_reminders = true`,
    [claimed.rows.map((r: any) => r.user_id)],
  )

  const messages: BatchMessage[] = []
  for (const r of rows) {
    try {
      const lines = await buyableLines(r.id, r.items)
      if (!lines.length) continue
      messages.push({
        to: r.email,
        ...renderBasketReminder(r.display_name, lines, r.id),
        headers: {
          'List-Unsubscribe': `<${unsubscribeUrl(r.id, 'basket')}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      })
    } catch (err) {
      log.error('Could not build basket reminder', { error: err, userId: r.id })
    }
  }
  if (messages.length) {
    await send(messages)
    log.info('Basket reminders sent', { recipients: messages.length })
  }
  return messages.length
}

/** Forget baskets nobody has touched for a month. */
export async function deleteOldBaskets(): Promise<void> {
  await db.query(
    'DELETE FROM saved_baskets WHERE updated_at < NOW() - make_interval(days => $1::int)',
    [KEEP_DAYS],
  )
}

export function startBasketReminderScheduler(): void {
  if (process.env.NODE_ENV === 'test') return
  const sending = process.env.BASKET_REMINDERS_ENABLED !== 'false'
  const tick = async () => {
    try {
      await deleteOldBaskets()
      if (sending) await sendDueBasketReminders()
    } catch (err) {
      log.error('Basket reminder run failed', { error: err })
    }
  }
  setTimeout(tick, 60_000)
  setInterval(tick, CHECK_INTERVAL_MS)
  log.info('Basket reminder scheduler started', { sending, delayHours: DELAY_HOURS, gapDays: GAP_DAYS })
}
