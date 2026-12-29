import { PlayCircle } from 'lucide-react'

/** A silent how-to video from /videos, with captions burnt in. */
export function TutorialVideo({ open, onToggle, name, length }: { open: boolean; onToggle: (open: boolean) => void; name: string; length: string }) {
  return (
    <div className="mt-4">
      <button
        type="button"
        onClick={() => onToggle(!open)}
        className="inline-flex items-center gap-2 text-sm font-medium text-primary transition-colors hover:underline underline-offset-4 focus-visible:outline-none focus-visible:underline"
        aria-expanded={open}
      >
        <PlayCircle className="h-4 w-4" />
        {open ? 'Hide the how-to video' : `Watch how it works (${length} video)`}
      </button>
      {open && (
        <div className="mt-2 max-w-3xl overflow-hidden rounded-sm border bg-black">
          <video
            className="block aspect-video w-full"
            src={`/videos/${name}.mp4`}
            poster={`/videos/${name}.jpg`}
            controls
            playsInline
            preload="none"
          >
            Your browser can't play this video.
          </video>
        </div>
      )}
    </div>
  )
}
