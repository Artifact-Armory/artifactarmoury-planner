import React from 'react'
import { ExternalLink } from 'lucide-react'
import { analyticsApi } from '../../api/endpoints/analytics'

/** "Join the Kickstarter" button for a preview-only listing. Opens the artist's campaign
 *  in a new tab; the tracking tag is part of the link itself. */
const KickstarterLink: React.FC<{ url: string; modelId: string; from: 'card' | 'product'; className?: string }> = ({
  url, modelId, from, className = '',
}) => {
  const clicked = analyticsApi.kickstarterClick(modelId, from)
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener sponsored"
      onClick={(e) => { e.stopPropagation(); clicked.onClick() }}
      onAuxClick={clicked.onAuxClick}
      onKeyDown={(e) => e.stopPropagation()}
      className={`inline-flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2 ${className}`}
    >
      Join the Kickstarter <ExternalLink size={16} />
    </a>
  )
}

export default KickstarterLink
