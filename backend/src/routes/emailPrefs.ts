// backend/src/routes/emailPrefs.ts
// Opt-out for follower-update emails and basket reminders (&l=basket).
//  - GET  /unsubscribe  public: shows a confirm button (a GET must not change state,
//                       or a mail scanner pre-fetching the link would unsubscribe people)
//  - POST /unsubscribe  public: performs it; also what a mail client's one-click
//                       "Unsubscribe" button calls (RFC 8058)
//  - GET/PATCH /preferences  signed-in: the same switch, for the profile page

import { Router } from 'express'
import { db } from '../db'
import { authenticate } from '../middleware/auth'
import { asyncHandler, ValidationError } from '../middleware/error'
import { setBasketReminders } from '../services/basketReminders'
import { verifyUnsubscribeToken, EmailList } from '../services/emailPrefs'

const router = Router()

const page = (title: string, body: string) => `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;color:#1f2937;text-align:center">
<h1 style="font-size:22px">${title}</h1>${body}</body></html>`

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const COPY: Record<EmailList, { title: string; ask: string; done: string }> = {
  follow: {
    title: 'Unsubscribe from artist updates?',
    ask: 'You’ll stop getting emails when artists you follow release new models or start sales. You’ll still see them in your notifications on the site.',
    done: 'You won’t get any more artist-update emails. You can turn them back on any time in your Profile settings.',
  },
  basket: {
    title: 'Stop basket reminders?',
    ask: 'You’ll stop getting a reminder when you leave something in your basket.',
    done: 'You won’t get any more basket reminders. You can turn them back on any time in your Profile settings.',
  },
}

function readLink(req: any): { u: string; t: string; list: EmailList; query: string } | null {
  const list: EmailList = req.query.l === 'basket' ? 'basket' : 'follow'
  const u = String(req.query.u ?? '')
  const t = String(req.query.t ?? '')
  return UUID_RE.test(u) && verifyUnsubscribeToken(u, t, list)
    ? { u, t, list, query: `u=${u}&t=${t}${list === 'basket' ? '&l=basket' : ''}` }
    : null
}

router.get('/unsubscribe', (req, res) => {
  const link = readLink(req)
  if (!link) return res.status(400).send(page('This link isn’t valid', '<p>Sign in and use Profile settings to manage your emails.</p>'))
  res.send(page(COPY[link.list].title, `
<p>${COPY[link.list].ask}</p>
<form method="POST" action="/api/email/unsubscribe?${link.query}">
<button type="submit" style="padding:12px 24px;background:#2563eb;color:#fff;border:0;border-radius:6px;font-size:16px;cursor:pointer">Unsubscribe</button></form>`))
})

router.post('/unsubscribe', asyncHandler(async (req, res) => {
  const link = readLink(req)
  if (!link) return res.status(400).send(page('This link isn’t valid', ''))
  if (link.list === 'basket') await setBasketReminders(link.u, false)
  else await db.query('UPDATE users SET email_follow_updates = false WHERE id = $1', [link.u])
  res.send(page('You’re unsubscribed', `<p>${COPY[link.list].done}</p>`))
}))

router.get('/preferences', authenticate, asyncHandler(async (req, res) => {
  const r = await db.query('SELECT email_follow_updates, email_basket_reminders FROM users WHERE id = $1', [(req as any).userId])
  res.json({
    followUpdates: r.rows[0]?.email_follow_updates === true,
    basketReminders: r.rows[0]?.email_basket_reminders === true,
  })
}))

router.patch('/preferences', authenticate, asyncHandler(async (req, res) => {
  const { followUpdates, basketReminders } = req.body ?? {}
  if (basketReminders !== undefined) {
    if (typeof basketReminders !== 'boolean') throw new ValidationError('basketReminders must be true or false')
    await setBasketReminders((req as any).userId, basketReminders)
    if (followUpdates === undefined) return res.json({ basketReminders })
  }
  if (typeof followUpdates !== 'boolean') throw new ValidationError('followUpdates must be true or false')
  await db.query(
    `UPDATE users SET email_follow_updates = $1,
            marketing_consent_at = CASE WHEN $1 THEN CURRENT_TIMESTAMP ELSE marketing_consent_at END
      WHERE id = $2`,
    [followUpdates, (req as any).userId],
  )
  res.json({ followUpdates })
}))

export default router
