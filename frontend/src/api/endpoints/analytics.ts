import apiClient from '../client'

// A stable per-tab session id so placement events can later be deduped into
// "distinct table plans" without identifying the user.
function sessionId(): string {
  try {
    let s = sessionStorage.getItem('aa_sid')
    if (!s) {
      s = Math.random().toString(36).slice(2) + Date.now().toString(36)
      sessionStorage.setItem('aa_sid', s)
    }
    return s
  } catch {
    return 'anon'
  }
}

export const analyticsApi = {
  /** Fire-and-forget: a model was placed on a planner table (purchase intent). */
  placement: (modelId: string): void => {
    apiClient.post('/api/analytics/placement', { modelId, sessionId: sessionId() }).catch(() => {})
  },
  /** Spread onto a "Join the Kickstarter" link: counts the click, middle-click (new tab) included. */
  kickstarterClick: (modelId: string, from: 'card' | 'product' | 'planner') => {
    const count = () => {
      apiClient.post('/api/analytics/kickstarter-click', { modelId, from }).catch(() => {})
    }
    return {
      onClick: count,
      onAuxClick: (e: { button: number }) => { if (e.button === 1) count() },
    }
  },
  /** Fire-and-forget: the planner was opened (admin visit counts, no personal data). */
  plannerOpen: (mode: 'new' | 'saved' | 'shared' | 'view'): void => {
    apiClient.post('/api/analytics/planner-open', { mode, sessionId: sessionId() }).catch(() => {})
  },
  /** Fire-and-forget: where this visit came from (lib/trackVisit.ts sends it once per tab). */
  visit: (from: {
    referrerHost: string | null
    utmSource: string | null
    utmMedium: string | null
    utmCampaign: string | null
    clickId: string | null
  }): void => {
    apiClient.post('/api/analytics/visit', { ...from, sessionId: sessionId() }).catch(() => {})
  },
}
