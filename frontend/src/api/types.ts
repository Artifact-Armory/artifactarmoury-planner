// src/api/types.ts
import type { OptionsConfig } from '../utils/modelOptions'

export type AuthRole = 'customer' | 'artist' | 'admin'
export type AccountStatus = 'active' | 'suspended' | 'banned'

export interface ApiUser {
  id: string
  email: string
  displayName: string
  role: AuthRole
  emailVerified?: boolean
  isSuperAdmin?: boolean
  artistName?: string
  artistBio?: string
  artistUrl?: string
  accountStatus?: AccountStatus
  stripeOnboardingComplete?: boolean
  twoFactorEnabled?: boolean
  createdAt?: string
  updatedAt?: string
}

export interface User extends ApiUser {
  name: string
  profileImage?: string
  avatar?: string
  verified?: boolean
  artistId?: string
}

export interface LoginRequest {
  email: string
  password: string
}

export interface RegisterRequest {
  email: string
  password: string
  displayName: string
  artistName?: string
  inviteCode?: string
  /** Optional sign-up box: consent to emails about artists the user follows. */
  marketingEmails?: boolean
  /** false = ticked the sign-up box to opt out of basket reminder emails. */
  basketReminders?: boolean
}

export interface AuthResponse {
  message?: string
  user: User
  accessToken: string
  refreshToken: string
}

export interface ApiResponse<T = unknown> {
  data?: T
  message?: string
  success?: boolean
  pagination?: Pagination
  [key: string]: unknown
}

export interface Pagination {
  page: number
  limit: number
  totalItems: number
  totalPages: number
  pages?: number
}

export interface Category {
  id?: string
  name?: string
  category?: string
  modelCount: number
}

export interface Tag {
  id?: string
  tag: string
  usageCount: number
}

export interface TerrainModel {
  id: string
  name: string
  description?: string
  category: string
  tags: string[]
  basePrice: number
  fulfillmentType?: 'stl' | 'print'
  // Buyer usage licence (see utils/licenses). 'personal' = own use only;
  // 'commercial' = may sell physical prints. Neither permits sharing the file.
  license?: 'personal' | 'commercial'
  // Active sale (migration 034). When onSale, salePrice is the charged price and
  // originalPrice is the honest "was" price to strike through.
  onSale?: boolean
  salePercent?: number
  salePrice?: number
  originalPrice?: number
  saleEndsAt?: string | null
  // Printability metadata (artist-declared) + automated mesh QA (see utils/printability).
  printerType?: 'fdm' | 'resin' | 'both' | null
  supportsRequired?: boolean
  recommendedLayerHeight?: number
  recommendedInfill?: number
  meshAnalyzed?: boolean
  meshIsWatertight?: boolean | null
  meshIsManifold?: boolean | null
  meshTriangleCount?: number
  meshOpenEdges?: number
  // Artist override of a SERIOUS mesh warning (open edges > 0) — see migration 056.
  // Resets to false whenever the file changes (new upload / new version).
  meshWarningAcknowledged?: boolean
  meshWarningAcknowledgedAt?: string | null
  // File versioning (see migration 033). fileVersion starts at 1; versionNotes is
  // the latest changelog; versions is the full history (most recent first).
  fileVersion?: number
  versionNotes?: string | null
  filesUpdatedAt?: string | null
  versions?: Array<{ version: number; notes?: string | null; createdAt: string }>
  thumbnailUrl?: string
  /** Planner thumbnail for this listing's own primary model, separate from thumbnailUrl (the store page's main image, often a group shot of every model together). */
  primaryThumbnailUrl?: string
  glbUrl?: string
  previewImages?: string[]
  artistName: string
  artistUrl?: string
  artistId?: string
  /** Readable artist page link part (/artists/<slug>), when the API sends it. */
  artistSlug?: string
  artistBio?: string
  width?: number
  height?: number
  depth?: number
  printStats?: {
    estimatedWeightG?: number
    estimatedPrintTimeMinutes?: number
    volumeMm3?: number
  }
  viewCount?: number
  saleCount?: number
  reviewCount?: number
  averageRating?: number
  isFavorited?: boolean
  favoriteCount?: number
  status?: 'draft' | 'published' | 'archived' | string
  visibility?: 'public' | 'private' | 'unlisted'
  processingStatus?: 'processing' | 'ready' | 'failed' | string
  processingError?: string | null
  downloadCount?: number
  // Print-on-demand quote (artist dashboard Print button). printPrice is the
  // customer-facing total = provider cost + artist fee (basePrice) + £1 site fee.
  printProviderCost?: number
  printPrice?: number
  printProvider?: string
  printQuotedAt?: string
  // Artist has agreed this model may be manufactured by a third-party print service.
  printConsent?: boolean
  publishedAt?: string
  createdAt?: string
  updatedAt?: string
  // Multi-part ("set") models: 1 = ordinary single-STL model; >1 = a set whose
  // extra STL parts are listed in `parts`.
  partCount?: number
  // Total bytes the download will transfer (the STL, or the ZIP for a
  // multi-part set). Present on the model-details response and on the buyer's
  // library (My downloads); null if R2 is unavailable or a file's size couldn't
  // be read.
  downloadSizeBytes?: number | null
  // Extra PDF from the artist (game rules etc.). On the model-details response;
  // isPublic = anyone can download it, otherwise buyers only.
  document?: { name: string; sizeBytes: number; isPublic: boolean } | null
  // Buyer's library (My downloads): the PDF's name when the listing has one.
  documentName?: string | null
  // My Models list only: how many named models in this listing are missing from
  // the planner (their file was too dense to preview). Undefined everywhere else.
  partsNeedingPreviewCount?: number
  /**
   * Spin-around view: one image holding `frames` square pictures of the model,
   * `cols` per row, each turned a step further round. Undefined until the worker
   * has drawn it.
   */
  turntable?: { url: string; frames: number; cols: number }
  /** Mix-and-match options shown on the product page; null/undefined = none. */
  options?: OptionsConfig | null
  /** The listing's own 3D preview comes from a separate (usually assembled) file, not its print file. */
  primaryHasPreview?: boolean
  parts?: Array<{
    id: string
    name?: string
    thumbnailUrl?: string
    glbUrl?: string
    /** This piece's own spin-around sheet (same layout as the listing's `turntable`). */
    turntableUrl?: string
    width?: number
    depth?: number
    height?: number
    processingStatus?: string
    /** Set only when processingStatus is 'no_preview' or 'failed' — human-readable reason. */
    processingError?: string
    /** Component ("included model") this part belongs to — 0 is the primary's. */
    groupIndex?: number
    groupName?: string | null
    /** Download-only: a sibling preview file stands in for this part's named model on the planner. */
    previewSkipped?: boolean
    /** This part carries its own separate preview file. */
    hasPreview?: boolean
  }>
  /**
   * Name of the component that owns the primary file, when the listing groups its
   * files into several named models (a "Small Village" of tower + tavern + well).
   * Undefined/null = an ungrouped model or flat multi-part set.
   */
  primaryGroupName?: string | null
  /** Name of the listing's own first file (from its file name); null shows as "Part 1". */
  primaryPartName?: string | null
  // Default planner tilt (pitch about X, degrees) baked in by the artist so the
  // model stands upright when placed. 0 = no tilt.
  defaultPitchDeg?: number
  // Default planner roll (about Z, degrees), applied before the pitch.
  defaultRollDeg?: number
  // Artist opt-out: whether this model may be placed on the 3D planner at all.
  // Default true — a misc item (paint brush holder, display base, …) can be
  // turned off without affecting its normal marketplace listing/sale.
  showInPlanner?: boolean
  // Scale model of a real-world subject (vehicle, aircraft, ship, building): a
  // geometry match against another artist's model goes to admin review instead
  // of rejecting the upload.
  isRealSubject?: boolean
  // The artist's account is display-only (users.sales_disabled): shown and
  // placeable, but not for sale — checkout refuses it.
  salesDisabled?: boolean
  // Preview of a set selling on Kickstarter (models.preview_only): shown and
  // placeable, never sold here. kickstarterUrl is the "Join the Kickstarter" link.
  previewOnly?: boolean
  kickstarterUrl?: string
  images?: Array<{
    id: string
    imagePath?: string
    imageUrl?: string
    caption?: string
    displayOrder?: number
  }>
  recentReviews?: Array<{
    id: string
    rating: number
    comment?: string
    title?: string
    reviewerName?: string
    createdAt: string
  }>
  // Number of public planner tables that feature this model.
  featuredInTables?: number
  // Faceted taxonomy tags (facet terms) attached to this model.
  taxonomyTerms?: Array<{
    facetSlug: string
    facetName: string
    termId: string
    path: string
    name: string
  }>
}

export interface SearchFilters {
  search?: string
  category?: string
  tags?: string[] | string
  /** Faceted taxonomy filter: comma-separated `facetSlug:termPath` tokens. */
  terms?: string
  minPrice?: number
  maxPrice?: number
  /** Artist user id. */
  artist?: string
  /** 'relevance' = best match for the search words (name matches first). */
  sortBy?: 'relevance' | 'recent' | 'popular' | 'sales' | 'rating' | 'price_low' | 'price_high' | 'name'
  // Browse fulfillment tab: 'print' narrows to print-and-ship models; otherwise
  // digital downloads (all published models).
  fulfillment?: 'stl' | 'print'
  page?: number
  limit?: number
}

export interface SearchResponse {
  models: TerrainModel[]
  pagination: Pagination
}

export interface ModelUploadRequest {
  name: string
  description?: string
  category: string
  tags?: string[]
  basePrice: number
  visibility?: 'public' | 'private' | 'unlisted'
  draft?: boolean
  width?: number
  height?: number
  depth?: number
}

export interface UploadResponse {
  url: string
  message?: string
}

export interface Review {
  id: string
  modelId: string
  userId: string
  rating: number
  comment?: string
  createdAt: string
  updatedAt: string
  userDisplayName?: string
}

export interface CreateReviewRequest {
  modelId: string
  rating: number
  comment?: string
}

export interface ArtistSummary {
  id: string
  /** Readable page link part: /artists/<slug>. Falls back to id when missing. */
  slug?: string
  name: string
  bio?: string
  profileImageUrl?: string
  bannerImageUrl?: string
  backgroundImageUrl?: string
  accentColor?: string
  artistUrl?: string
  totalModels?: number
  totalSales?: number
  totalViews?: number
  followerCount?: number
  isFollowing?: boolean
  rating?: number
  createdAt?: string
}

export interface ArtistDetail extends ArtistSummary {
  totalPurchases?: number
}

// A published showcase planner surfaced on the artist's brand page.
export interface ArtistShowcase {
  id: string
  name: string
  description?: string
  modelCount: number
  viewCount: number
  /** Rendered image of the whole table, when one has been captured. */
  thumbnailUrl?: string
  thumbnails: string[]
  updatedAt?: string
}

export interface ArtistStats {
  grossRevenue: number
  netEarnings: number
  totalSales: number
  totalModels: number
  activeModels: number
  draftModels: number
  totalViews: number
  totalDownloads: number
  followers: number
}

export interface TableConfig {
  width: number
  depth: number
  grid_size?: number
  background_color?: string
  grid_color?: string
}

export interface TableLayoutData {
  models: Array<{
    modelId: string
    position: { x: number; y: number; z?: number }
    rotation?: number
    scale?: number
  }>
}

export interface TableLayout {
  id: string
  userId: string | null
  userEmail?: string | null
  name: string
  description?: string
  tableConfig: TableConfig
  layoutData: TableLayoutData
  shareToken?: string
  shareCode?: string
  isPublic: boolean
  /** On the public Tables page (080). Public alone only means the share link works. */
  isListed?: boolean
  viewCount: number
  cloneCount: number
  status?: string
  plan?: string
  maxAssets?: number
  /** Rendered image of the table (075); undefined until the planner has captured one. */
  thumbnailUrl?: string
  createdAt: string
  updatedAt: string
}

export interface SaveTablePayload {
  name: string
  description?: string
  tableConfig: TableConfig
  layoutData: TableLayoutData
  isPublic?: boolean
  userId?: string
  userEmail?: string
  sessionId?: string
}

export interface PaymentIntentResponse {
  clientSecret: string
  paymentIntentId?: string
  amount?: number
  currency?: string
}

export interface ArtistProfile {
  id: string
  name?: string
  displayName?: string
  email?: string
  artistName?: string
  bio?: string
  profileImageUrl?: string
  totalSales?: number
  totalRevenue?: number
  createdAt?: string
}

export interface OrderItem {
  modelId: string
  modelName: string
  artistId: string
  artistName: string
  price: number
  quantity: number
  downloadUrl?: string
}

export interface Order {
  id: string
  userId: string
  status: 'pending' | 'processing' | 'completed' | 'failed'
  items: OrderItem[]
  subtotal: number
  platformFee: number
  total: number
  createdAt: string
  updatedAt: string
}

export interface OrderSummary {
  id: string
  orderNumber: string
  total: number
  paymentStatus: string
  fulfillmentStatus: string
  trackingNumber?: string
  trackingUrl?: string
  createdAt: string
  paidAt?: string
  shippedAt?: string
  itemCount: number
}

export interface CreateOrderRequest {
  items: {
    modelId: string
    quantity: number
  }[]
}

export interface AdminStats {
  totalUsers: number
  totalArtists: number
  totalModels: number
  totalOrders: number
  totalRevenue: number
  pendingModels: number
}

export interface QueueHealth {
  waiting: number
  active: number
  completed: number
  failed: number
}

// A model as referenced inside a bundle (lightweight projection).
export interface BundleModelRef {
  id: string
  name: string
  thumbnailUrl?: string
  basePrice: number
  /** What the model costs today (sale-aware). */
  currentPrice: number
  status?: string
  processingStatus?: string
}

// Several models grouped under one name + one price.
export interface Bundle {
  id: string
  artistId?: string
  artistName?: string
  salesDisabled?: boolean
  name: string
  description?: string
  price: number
  thumbnailUrl?: string
  status?: string
  visibility?: string
  modelCount: number
  models: BundleModelRef[]
  createdAt?: string
  publishedAt?: string
  onSale?: boolean
  salePercent?: number
  salePrice?: number
  originalPrice?: number
  saleEndsAt?: string | null
}
