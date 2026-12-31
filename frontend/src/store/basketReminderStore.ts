// Whether basket reminder emails are on for the signed-in shopper (on unless they opted out).
// Their basket is only copied to the server while this is on (components/cart/BasketSync).
import { create } from 'zustand'
import { emailPrefsApi } from '../api/endpoints/emailPrefs'

interface BasketReminderState {
  userId: string | null
  /** null = not known yet. */
  enabled: boolean | null
  load: (userId: string) => Promise<void>
  setEnabled: (on: boolean) => Promise<void>
  reset: () => void
}

export const useBasketReminderStore = create<BasketReminderState>()((set, get) => ({
  userId: null,
  enabled: null,

  load: async (userId) => {
    if (get().userId === userId) return
    set({ userId, enabled: null })
    try {
      const { basketReminders } = await emailPrefsApi.get()
      if (get().userId === userId) set({ enabled: basketReminders === true })
    } catch {
      // Unknown: save nothing and show no box; the next page load tries again.
      if (get().userId === userId) set({ userId: null })
    }
  },

  setEnabled: async (on) => {
    const before = get().enabled
    set({ enabled: on })
    try {
      await emailPrefsApi.setBasketReminders(on)
    } catch (err) {
      set({ enabled: before })
      throw err
    }
  },

  reset: () => set({ userId: null, enabled: null }),
}))
