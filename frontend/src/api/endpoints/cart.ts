import apiClient from '../client'
import type { CartItem } from '../../store/cartStore'

export const cartApi = {
  /** Save the signed-in shopper's basket for reminders. An empty list deletes it. */
  async save(items: Pick<CartItem, 'kind' | 'id'>[]): Promise<void> {
    await apiClient.put('/api/cart/saved', { items })
  },
  /** The saved basket, minus anything that can no longer be bought. */
  async getSaved(): Promise<CartItem[]> {
    const res = await apiClient.get('/api/cart/saved')
    return res.data?.items ?? []
  },
}
