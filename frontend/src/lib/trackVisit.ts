// Tells the API once per tab where this visit came from, for the admin "Where visitors
// come from" table. Sends the linking site's name (not the full address), any campaign
// tags on the link. Described in the privacy policy, section 3.
import { analyticsApi } from '../api/endpoints/analytics'

const SENT_KEY = 'aa_visit_sent'
const CLICK_IDS = ['rdt_cid', 'gclid', 'gbraid', 'wbraid', 'msclkid', 'ttclid', 'fbclid']

function referrerHost(): string | null {
  try {
    return document.referrer ? new URL(document.referrer).hostname : null
  } catch {
    return null
  }
}

/** Call before the app renders: the router may drop the link's tags from the address. */
export function trackVisit(): void {
  try {
    // Embedded in another page: that is not someone visiting the site.
    if (window.top !== window.self) return
    // Throws if site storage is blocked, which is how a visitor opts out.
    if (sessionStorage.getItem(SENT_KEY)) return
    sessionStorage.setItem(SENT_KEY, '1')
    const q = new URLSearchParams(window.location.search)
    analyticsApi.visit({
      referrerHost: referrerHost(),
      utmSource: q.get('utm_source'),
      utmMedium: q.get('utm_medium'),
      utmCampaign: q.get('utm_campaign'),
      clickId: CLICK_IDS.find((id) => q.has(id)) ?? null,
    })
  } catch {
    // Counting visits must never stop the site loading.
  }
}
