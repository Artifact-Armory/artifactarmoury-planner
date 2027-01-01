import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Heart, ShoppingCart, Star } from 'lucide-react'
import { TerrainModel } from '../../api/types'
import Button from '../ui/Button'
import PriceDisplay from './PriceDisplay'
import KickstarterLink from './KickstarterLink'
import { useCartStore } from '../../store/cartStore'
import { formatPrice, formatRating } from '../../utils/format'
import { FEATURES } from '../../config/features'
import { categoryLabel } from '../../utils/categories'

interface ModelCardProps {
  model: TerrainModel
  onAddToCart?: (model: TerrainModel) => void
  onToggleFavorite?: (model: TerrainModel) => void
}

const ModelCard: React.FC<ModelCardProps> = ({ model, onAddToCart, onToggleFavorite }) => {
  const navigate = useNavigate()
  const { addItem, openCart } = useCartStore((state) => ({
    addItem: state.addItem,
    openCart: state.openCart,
  }))

  const handleAddToCart = (event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (onAddToCart) {
      onAddToCart(model)
      return
    }

    addItem({
      kind: 'model',
      id: model.id,
      name: model.name,
      artistName: model.artistName,
      price: model.onSale && model.salePrice != null ? model.salePrice : model.basePrice,
      originalPrice: model.onSale && model.salePrice != null ? model.basePrice : undefined,
      imageUrl: model.thumbnailUrl,
    })
    openCart()
  }

  const handleFavorite = (event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    onToggleFavorite?.(model)
  }

  return (
    <article
      className="group relative flex h-full flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xs transition hover:-translate-y-1 hover:border-primary/40 hover:shadow-lg"
      role="button"
      tabIndex={0}
      onClick={() => navigate(`/models/${model.id}`)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          navigate(`/models/${model.id}`)
        }
      }}
    >
      <div className="relative h-48 w-full overflow-hidden bg-muted">
        {model.thumbnailUrl ? (
          <img
            src={model.thumbnailUrl}
            alt={model.name}
            loading="lazy"
            className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-sm text-muted-foreground">
            No preview
          </div>
        )}

        <button
          onClick={handleFavorite}
          className="absolute right-3 top-3 rounded-full bg-background/90 p-2 text-muted-foreground shadow-sm hover:text-rose-500"
          aria-label="Add to wishlist"
        >
          <Heart size={16} />
        </button>

        <div className="absolute left-3 top-3 flex flex-col items-start gap-1.5">
          {model.onSale && !model.previewOnly && model.salePercent != null && (
            <span className="rounded-full bg-rose-600/95 px-2.5 py-1 text-xs font-semibold text-white shadow-sm">
              -{model.salePercent}%
            </span>
          )}
          {FEATURES.printAndShip && model.printConsent && model.printPrice != null && (
            <span className="rounded-full bg-primary/95 px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-sm">
              Print &amp; Ship · {formatPrice(model.printPrice)}
            </span>
          )}
        </div>
      </div>

      <div className="flex flex-1 flex-col px-3 py-4">
        <h3
          className="line-clamp-2 min-h-[2.75rem] break-words text-base font-semibold leading-snug text-foreground"
          title={model.name}
        >
          {/* A real link (not just the card's click handler) so search engines can
              follow it to the model page, and people can open it in a new tab. */}
          <Link to={`/models/${model.id}`} onClick={(e) => e.stopPropagation()} className="hover:text-primary">
            {model.name}
          </Link>
        </h3>
        <p className="line-clamp-1 text-sm text-muted-foreground">by {model.artistName}</p>

        <div className="mt-3 flex items-center justify-between">
          {/* No percent badge here — the image corner badge above already shows it. */}
          {model.previewOnly ? (
            <span className="text-sm font-semibold text-foreground">Preview</span>
          ) : (
            <PriceDisplay
              price={model.onSale && model.salePrice != null ? model.salePrice : model.basePrice}
              originalPrice={
                model.onSale && model.salePrice != null ? model.originalPrice ?? model.basePrice : undefined
              }
            />
          )}
          {(model.reviewCount ?? 0) > 0 ? (
            <div className="flex items-center text-sm text-amber-500">
              <Star size={16} className="mr-1 fill-amber-400" />
              <span className="text-muted-foreground">{formatRating(model.averageRating)}</span>
            </div>
          ) : null /* no reviews yet: say nothing rather than "Not yet reviewed" on every card */}
        </div>

        <div className="mt-4 flex justify-between text-xs text-muted-foreground">
          <span>{categoryLabel(model.category)}</span>
          {(model.reviewCount ?? 0) > 0 && (
            <span>{model.reviewCount} {model.reviewCount === 1 ? 'review' : 'reviews'}</span>
          )}
        </div>

        {model.previewOnly && model.kickstarterUrl ? (
          <KickstarterLink url={model.kickstarterUrl} modelId={model.id} from="card" className="mt-4" />
        ) : model.salesDisabled ? (
          <p className="mt-4 rounded-md bg-muted px-3 py-2 text-center text-sm font-medium text-muted-foreground">
            {model.previewOnly ? 'Preview only' : 'Display only'}
          </p>
        ) : (
          <Button
            variant="primary"
            size="md"
            className="mt-4 w-full"
            onClick={handleAddToCart}
            leftIcon={<ShoppingCart size={16} />}
          >
            Add to cart
          </Button>
        )}
      </div>
    </article>
  )
}

export default ModelCard
