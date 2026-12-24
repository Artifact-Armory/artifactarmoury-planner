import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { Compass, Play, RefreshCcw, ShieldCheck } from 'lucide-react'
import Spinner from '../components/ui/Spinner'
import ModelGrid from '../components/models/ModelGrid'
import SaleCarousel from '../components/models/SaleCarousel'
import Logo from '../components/common/Logo'
import Seo from '../components/common/Seo'
import { browseApi } from '../api/endpoints/browse'
import { SITE_NAME, SITE_TAGLINE } from '../config/brand'
import { categoryLabel } from '../utils/categories'
import { TOPICS, topicPath } from '../seo/topics'

// Brand first (so a search for the name shows it), then what the site is.
// Must match the <title> in index.html.
const HOME_TITLE = `${SITE_NAME} | 3D Printable Wargaming Terrain & STL Files`
const HOME_DESCRIPTION =
  'Artifact Armoury is a marketplace for 3D printable wargaming terrain, tanks and miniatures, with a free 3D table planner. Buy STL files from independent artists, plan your table before you print, and print each model as many times as you need.'

const FEATURES = [
  {
    icon: Compass,
    title: 'Plan your table in 3D',
    body: 'Build wargames tables and dioramas from the models in the shop, placing each piece exactly where you want it, down to a single crate or fence post. No account needed.',
  },
  {
    icon: RefreshCcw,
    title: 'Pay once, print as many as you like',
    body: 'Every model is yours to keep with no per-print fees. Print one piece or fill the whole table.',
  },
  {
    icon: ShieldCheck,
    title: 'Quality you can trust',
    body: 'We pride ourselves on making sure customers get high quality models and our artists get the protection their work deserves.',
  },
] as const

type ModelClass = 'terrain' | 'vehicles' | 'characters'

/**
 * One "Featured …" row per model class. The backend only returns models that meet
 * the featured bar, so until one does the row renders nothing at all (not even a
 * heading or spinner) — an empty merchandising block reads as a thin shop.
 */
const FeaturedRow: React.FC<{ modelClass: ModelClass; title: string }> = ({ modelClass, title }) => {
  const { data: models } = useQuery({
    queryKey: ['featured-models', modelClass],
    queryFn: () => browseApi.getFeaturedModels(8, modelClass),
  })

  if (!models || models.length === 0) return null

  return (
    <section className="mt-12">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-semibold text-foreground">{title}</h2>
        <Link
          to={`/browse?terms=${encodeURIComponent(`model-class:${modelClass}`)}`}
          className="text-sm font-medium text-primary hover:text-primary/80"
        >
          View all
        </Link>
      </div>
      <div className="mt-6">
        <ModelGrid models={models} />
      </div>
    </section>
  )
}

const HERO_PRIMARY =
  'inline-flex items-center justify-center rounded-md bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground shadow-sm transition-[background-color,transform] duration-150 ease-[var(--ease-out)] hover:bg-primary/90 motion-safe:active:scale-[0.98]'
const HERO_SECONDARY =
  'inline-flex items-center justify-center rounded-md border border-white/30 bg-white/10 px-6 py-3 text-sm font-semibold text-white backdrop-blur-sm transition-colors duration-150 ease-[var(--ease-out)] hover:bg-white/20'
// Below this width the planner refuses to open (pages/Planner.tsx PLANNER_MIN_WIDTH).
const PHONE_QUERY = '(max-width: 639px)'

function useIsPhone(): boolean {
  const [isPhone, setIsPhone] = React.useState(
    () => typeof window !== 'undefined' && window.matchMedia(PHONE_QUERY).matches,
  )
  React.useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY)
    const onChange = () => setIsPhone(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return isPhone
}

// The hero video shows Canada House (both artists), then Old City (BlackSheepScenery only).
// Seconds into the loop, halfway through each dissolve; keep in step with public/videos/hero-loop.mp4
// and hero-loop-phone.mp4, which share the same timing.
const OLD_CITY_FROM = 15.5
const OLD_CITY_TO = 31.5

// BlackSheepScenery is on both tables, so it sits last and stays put when Wargame3D fades out.
const HERO_ARTISTS = [
  { name: 'Wargame3D', slug: 'wargame3d', logo: '/credits/wargame3d.webp', inOldCity: false },
  { name: 'BlackSheepScenery', slug: 'blacksheepscenery', logo: '/credits/blacksheepscenery.webp', inOldCity: true },
] as const

/** Credits the artists whose models are on screen, in the hero's bottom right corner. */
const HeroCredits: React.FC<{ oldCity: boolean }> = ({ oldCity }) => (
  <div className="absolute bottom-3 right-4 flex flex-col items-end gap-1 sm:bottom-5 sm:right-6 sm:gap-1.5">
    <span className="text-xs text-white/70">Models by</span>
    <div className="flex gap-3 sm:gap-4">
      {HERO_ARTISTS.map((artist) => (
        <Link
          key={artist.slug}
          to={`/artists/${artist.slug}`}
          className={`flex items-center gap-2 text-xs font-medium text-white/90 transition-[opacity,visibility] duration-500 hover:text-white hover:underline sm:text-sm ${
            oldCity && !artist.inOldCity ? 'invisible opacity-0' : 'visible opacity-100'
          }`}
        >
          <img
            src={artist.logo}
            alt=""
            width={48}
            height={48}
            className="h-8 w-8 rounded-full bg-white object-cover ring-1 ring-white/40 sm:h-12 sm:w-12"
          />
          {artist.name}
        </Link>
      ))}
    </div>
  </div>
)

const prefersLessMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

const Home: React.FC = () => {
  const isPhone = useIsPhone()
  const [oldCityOnScreen, setOldCityOnScreen] = React.useState(false)
  const heroVideo = React.useRef<HTMLVideoElement>(null)
  // On a phone set to show less motion, the video waits for a tap on Play.
  const heroWaits = isPhone && prefersLessMotion()
  const [heroStopped, setHeroStopped] = React.useState(heroWaits)

  const playHero = React.useCallback(() => {
    const video = heroVideo.current
    if (!video) return
    // React sets `muted` after the element exists, and phones only autoplay a video that is already muted.
    video.defaultMuted = true
    video.muted = true
    video.play().catch((error: DOMException) => {
      // Blocked by the browser (e.g. Low Power Mode): the poster stays up and Play is offered.
      if (error.name === 'NotAllowedError') setHeroStopped(true)
    })
  }, [])

  React.useEffect(() => {
    setHeroStopped(heroWaits)
    if (!heroWaits) playHero()
  }, [isPhone, heroWaits, playHero])

  const { data: trendingModels, isLoading: loadingTrending } = useQuery({
    queryKey: ['trending-models'],
    queryFn: () => browseApi.getTrendingModels(8),
  })

  const { data: newArrivals, isLoading: loadingNew } = useQuery({
    queryKey: ['new-models'],
    queryFn: () => browseApi.getNewArrivals(8),
  })

  const { data: categories } = useQuery({
    queryKey: ['browse-categories'],
    queryFn: () => browseApi.getCategories(),
  })

  return (
    <div className="mx-auto max-w-7xl px-4 py-10">
      <Seo title={HOME_TITLE} description={HOME_DESCRIPTION} path="/" />
      <section className="relative isolate overflow-hidden rounded-3xl border border-border px-6 py-20 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_24px_48px_-24px_rgba(15,23,42,0.12)] sm:px-12 sm:py-28">
        {/* Phones get their own small, upright cut. */}
        <video
          // A new element per cut: changing src alone would not reload the video.
          key={isPhone ? 'phone' : 'wide'}
          ref={heroVideo}
          // The hidden button is the play icon iPhones draw when Low Power Mode blocks autoplay.
          className="absolute inset-0 -z-10 h-full w-full object-cover [&::-webkit-media-controls-start-playback-button]:hidden!"
          src={isPhone ? '/videos/hero-loop-phone.mp4' : '/videos/hero-loop.mp4'}
          poster={isPhone ? '/videos/hero-poster-phone.jpg' : '/videos/hero-poster.jpg'}
          autoPlay={!heroWaits}
          muted
          loop
          playsInline
          preload={heroWaits ? 'none' : 'metadata'}
          aria-hidden="true"
          onPlaying={(e) => setHeroStopped(e.currentTarget.paused)}
          onTimeUpdate={(e) => {
            const t = e.currentTarget.currentTime
            setOldCityOnScreen(t >= OLD_CITY_FROM && t < OLD_CITY_TO)
          }}
        />
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-black/80 via-black/40 to-black/10" />
        <div className="max-w-3xl">
          {/* The hero's overlay gradient is lightest at the top, so the lockup gets
              its own shadow to stay legible over whatever frame the video is on. */}
          <Logo
            variant="lockup"
            title={SITE_NAME}
            className="h-16 w-auto text-white drop-shadow-[0_2px_12px_rgba(0,0,0,0.55)] sm:h-20"
          />
          <h1 className="mt-4 text-3xl font-bold text-white sm:text-4xl">Artist-made STLs you can try in 3D before you buy.</h1>
          <p className="mt-4 text-white/80">
            {SITE_TAGLINE} Place and arrange every model in the planner, see how your scene comes together, then buy
            only what you need.
          </p>
          <p className="mt-2 text-sm text-white/70">
            Models are digital STL files for 3D printing, delivered as instant downloads. No physical item is shipped.
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            {/* Browsing leads: it is where people buy. Phones get no planner button, as it needs a tablet or bigger. */}
            {isPhone ? (
              <>
                <Link to="/browse" className={HERO_PRIMARY}>
                  Browse the models
                </Link>
                <p className="w-full text-xs text-white/70">
                  Open the 3D table planner on a computer or tablet.
                </p>
              </>
            ) : (
              <>
                <Link to="/browse" className={HERO_PRIMARY}>
                  Browse the models
                </Link>
                <Link to="/planner" className={HERO_SECONDARY}>
                  Open the planner
                </Link>
              </>
            )}
          </div>
        </div>
        {heroStopped && (
          <button
            type="button"
            onClick={playHero}
            className="absolute right-4 top-4 inline-flex min-h-11 items-center gap-2 rounded-full border border-white/40 bg-black/50 px-4 text-sm font-semibold text-white"
          >
            <Play size={16} aria-hidden="true" />
            Play video
          </button>
        )}
        <HeroCredits oldCity={oldCityOnScreen} />
      </section>

      <section className="mt-10 grid gap-5 sm:grid-cols-3">
        {FEATURES.map((f) => (
          <div
            key={f.title}
            className="group flex flex-col gap-3 rounded-xl border border-border bg-card p-6 shadow-[0_1px_2px_rgba(15,23,42,0.04),0_1px_1px_rgba(15,23,42,0.03)] transition-[transform,box-shadow,border-color] duration-200 ease-[var(--ease-out)] motion-safe:hover:-translate-y-1 hover:border-primary/40 hover:shadow-[0_20px_40px_-16px_rgba(37,99,235,0.18)]"
          >
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-accent-foreground transition-colors duration-200 ease-[var(--ease-out)] group-hover:bg-primary/15">
              <f.icon size={18} />
            </span>
            <h3 className="text-base font-semibold text-foreground">{f.title}</h3>
            <p className="text-sm text-muted-foreground">{f.body}</p>
          </div>
        ))}
      </section>

      {categories?.length ? (
        <section className="mt-12">
          <h2 className="text-lg font-semibold text-foreground">Popular categories</h2>
          <div className="mt-4 flex flex-wrap gap-3">
            {/* Hide near-empty categories ("nature · 1") — they make the shop look thin. */}
            {categories
              .filter((c) => Number(c.modelCount) >= 3)
              .sort((a, b) => Number(b.modelCount) - Number(a.modelCount))
              .slice(0, 8)
              .map((category) => (
              <Link
                key={category.category}
                to={`/browse?category=${encodeURIComponent(category.category ?? '')}`}
                className="rounded-full border border-border bg-muted px-4 py-2 text-sm text-muted-foreground transition-colors duration-150 ease-[var(--ease-out)] hover:bg-accent hover:text-accent-foreground"
              >
                {categoryLabel(category.category)} · {category.modelCount}
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      <SaleCarousel />

      {/* An empty merchandising block reads as a thin shop — only show it with content. */}
      <FeaturedRow modelClass="terrain" title="Featured terrain" />
      <FeaturedRow modelClass="vehicles" title="Featured vehicles" />
      <FeaturedRow modelClass="characters" title="Featured characters" />

      {(loadingTrending || (trendingModels?.length ?? 0) > 0) && (
      <section className="mt-16">
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-semibold text-foreground">Trending this week</h2>
          <Link to="/browse?sortBy=popular" className="text-sm font-medium text-primary hover:text-primary/80">
            Explore trending
          </Link>
        </div>
        <div className="mt-6">
          {loadingTrending ? (
            <div className="flex justify-center py-10">
              <Spinner size="lg" />
            </div>
          ) : (
            <ModelGrid models={trendingModels ?? []} />
          )}
        </div>
      </section>
      )}

      <section className="mt-16">
        <h2 className="text-lg font-semibold text-foreground">Browse by era and type</h2>
        <div className="mt-4 flex flex-wrap gap-3">
          {TOPICS.map((t) => (
            <Link
              key={t.slug}
              to={topicPath(t)}
              className="rounded-full border border-border bg-muted px-4 py-2 text-sm text-muted-foreground transition-colors duration-150 ease-[var(--ease-out)] hover:bg-accent hover:text-accent-foreground"
            >
              {t.label}
            </Link>
          ))}
        </div>
      </section>

      <section className="mt-16">
        <div className="flex items-center justify-between">
          <h2 className="text-2xl font-semibold text-foreground">New arrivals</h2>
          <Link to="/browse?sortBy=recent" className="text-sm font-medium text-primary hover:text-primary/80">
            See what's new
          </Link>
        </div>
        <div className="mt-6">
          {loadingNew ? (
            <div className="flex justify-center py-10">
              <Spinner size="lg" />
            </div>
          ) : (
            <ModelGrid models={newArrivals ?? []} emptyMessage="No new models published yet." />
          )}
        </div>
      </section>
    </div>
  )
}

export default Home
