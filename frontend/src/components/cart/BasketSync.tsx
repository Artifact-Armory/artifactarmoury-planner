import { useEffect, useRef } from 'react'
import { useAuthStore } from '../../store/authStore'
import { useCartStore } from '../../store/cartStore'
import { useBasketReminderStore } from '../../store/basketReminderStore'
import { cartApi } from '../../api/endpoints/cart'

const SAVE_DELAY_MS = 3000

/**
 * Keeps the server's copy of the basket up to date, only for signed-in people who
 * haven't switched basket reminders off. Renders nothing; mounted once, above the routes, so it also
 * covers the planner.
 */
const BasketSync: React.FC = () => {
  const userId = useAuthStore((s) => (s.isAuthenticated ? s.user?.id : undefined))
  const items = useCartStore((s) => s.items)
  const { enabled, load, reset } = useBasketReminderStore()
  const lastSaved = useRef<string | null>(null)
  const hasItems = items.length > 0

  useEffect(() => {
    lastSaved.current = null
    if (!userId) reset()
  }, [userId, reset])

  useEffect(() => {
    if (userId && hasItems) void load(userId)
  }, [userId, hasItems, load])

  useEffect(() => {
    if (!enabled) lastSaved.current = null
    if (!userId || !enabled) return
    const lines = items.map(({ kind, id }) => ({ kind, id }))
    const key = lines.map((l) => `${l.kind}:${l.id}`).sort().join(',')
    // An empty basket on arrival (say, a second device) must not wipe the saved one;
    // only emptying a basket we saved from here does.
    if (key === (lastSaved.current ?? '')) return
    const timer = setTimeout(() => {
      cartApi.save(lines).then(() => { lastSaved.current = key }).catch(() => {})
    }, SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [userId, enabled, items])

  return null
}

export default BasketSync
