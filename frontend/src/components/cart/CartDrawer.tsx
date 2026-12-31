import React, { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router-dom'
import { X, Trash2 } from 'lucide-react'
import Button from '../ui/Button'
import { useCartStore, cartKey } from '../../store/cartStore'
import BasketReminderToggle from './BasketReminderToggle'
import PriceDisplay from '../models/PriceDisplay'
import { useTaxStore, grossFromLines } from '../../store/taxStore'
import { formatPrice } from '../../utils/format'
import LocalPriceNote from '../common/LocalPriceNote'
import { useAuthStore } from '../../store/authStore'
import { Badge } from '../shadcn/badge'
import { authPath } from '../../utils/authRedirect'

const CartDrawer: React.FC = () => {
  const {
    isOpen,
    items,
    subtotal,
    totalItems,
    toggleCart,
    closeCart,
    removeItem,
  } = useCartStore()
  const navigate = useNavigate()

  // Cart prices are net. The total is the sum of the *gross lines* rendered above
  // (each grossed up by PriceDisplay), not the rate applied to the net subtotal —
  // otherwise the visible line items wouldn't add up to it.
  const taxRate = useTaxStore((s) => s.rate())
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated)
  const grossSubtotal = grossFromLines(items.map((i) => i.price), taxRate)

  // Re-price on open so a sale started since the item was added shows up.
  useEffect(() => {
    if (isOpen) void useCartStore.getState().syncPrices()
  }, [isOpen])

  useEffect(() => {
    if (isOpen) {
      const originalOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      return () => {
        document.body.style.overflow = originalOverflow
      }
    }
    return
  }, [isOpen])

  if (typeof document === 'undefined') {
    return null
  }

  return createPortal(
    <div
      className={`fixed inset-0 z-50 transition ${
        isOpen ? 'pointer-events-auto' : 'pointer-events-none'
      }`}
      aria-hidden={!isOpen}
    >
      <div
        className={`absolute inset-0 bg-black/50 transition-opacity duration-300 ${
          isOpen ? 'opacity-100' : 'opacity-0'
        }`}
        onClick={() => closeCart()}
      />
      <aside
        className={`absolute right-0 top-0 flex h-full w-full max-w-md flex-col border-l border-border bg-background shadow-xl transition-transform duration-300 ease-out ${
          isOpen ? 'translate-x-0' : 'translate-x-full'
        }`}
        role="dialog"
        aria-modal="true"
      >
        <header className="flex shrink-0 items-center justify-between border-b border-border px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-foreground">Shopping Cart</h2>
            <p className="text-sm text-muted-foreground">
              {totalItems} item{totalItems === 1 ? '' : 's'} in your cart
            </p>
          </div>
          <button
            onClick={() => toggleCart()}
            className="rounded-full p-2 text-muted-foreground hover:text-foreground hover:bg-accent focus:outline-hidden focus:ring-2 focus:ring-ring"
            aria-label="Close cart"
          >
            <X size={20} />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 py-4">
          {items.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center">
              <p className="text-base font-medium text-foreground">Your cart is empty</p>
              <p className="mt-2 text-sm text-muted-foreground">
                Browse models and add them to your cart to begin checkout.
              </p>
              <Button
                variant="outline"
                className="mt-4"
                onClick={() => closeCart()}
              >
                Continue browsing
              </Button>
            </div>
          ) : (
            <ul className="space-y-4">
              {items.map((item) => (
                <li key={cartKey(item.kind, item.id)} className="flex items-start justify-between">
                  <div className="flex">
                    <div className="h-16 w-16 shrink-0 overflow-hidden rounded-md bg-muted">
                      {item.imageUrl ? (
                        <img
                          src={item.imageUrl}
                          alt={item.name}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
                          No image
                        </div>
                      )}
                    </div>
                    <div className="ml-4">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-medium text-foreground">{item.name}</h3>
                        {item.kind === 'bundle' && <Badge className="text-[10px]">BUNDLE</Badge>}
                      </div>
                      <p className="text-xs text-muted-foreground">{item.artistName}</p>
                      <div className="mt-1">
                        <PriceDisplay price={item.price} originalPrice={item.originalPrice} />
                      </div>
                    </div>
                  </div>

                  <button
                    onClick={() => removeItem(cartKey(item.kind, item.id))}
                    className="ml-4 rounded-full p-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10 focus:outline-hidden"
                    aria-label="Remove item"
                  >
                    <Trash2 size={16} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <footer className="shrink-0 border-t border-border px-6 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-muted-foreground">Total</span>
            <span className="text-lg font-semibold text-foreground">
              {formatPrice(grossSubtotal)}
            </span>
          </div>
          {/*
            This used to read "Taxes and discounts calculated at checkout" — the exact
            surprise the tax-inclusive pricing exists to remove. The line items above
            are already gross, so this total is the amount that will be charged.
          */}
          <p className="mt-1 text-xs text-muted-foreground">
            {taxRate > 0
              ? `Includes ${taxRate}% VAT. This is the total you'll pay.`
              : "No VAT applies where you are. This is the total you'll pay."}
          </p>
          <LocalPriceNote gbp={grossSubtotal} />
          <p className="mt-2 text-xs text-muted-foreground">
            Digital STL downloads. Files unlock in your account straight after payment; nothing is shipped.
            {!isAuthenticated && ' You\'ll be asked to sign in or create a free account at checkout.'}
          </p>
          {items.length > 0 && <BasketReminderToggle className="mt-3" />}
          <Button
            className="mt-4 w-full"
            disabled={items.length === 0}
            onClick={() => {
              closeCart()
              // Signed out: straight to sign-up (with a sign-in link), then back to checkout.
              navigate(isAuthenticated ? '/checkout' : authPath('register', '/checkout'))
            }}
          >
            Go to checkout
          </Button>
        </footer>
      </aside>
    </div>,
    document.body
  )
}

export default CartDrawer
