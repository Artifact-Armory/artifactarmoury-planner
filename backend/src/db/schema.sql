-- Terrain Builder Database Schema
-- PostgreSQL 14+

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================================
-- USERS & AUTHENTICATION
-- ============================================================================

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    email VARCHAR(255) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    display_name VARCHAR(100) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'customer' CHECK (role IN ('customer', 'artist', 'admin')),
    
    -- Artist-specific fields
    artist_name VARCHAR(100),
    artist_bio TEXT,
    artist_url VARCHAR(255),
    -- Brand-page media (migrations 012 + 035). Avatar/banner/background store R2
    -- object keys (assetUrl() builds the CDN URL); accent is a hex colour.
    artist_avatar_url VARCHAR(500),
    artist_banner_url VARCHAR(500),
    artist_background_url VARCHAR(500),
    artist_accent_color VARCHAR(9),
    commission_rate DECIMAL(5,2) DEFAULT 85.00, -- Artist's SHARE percent of each sale (platform keeps the remainder; 85 = 15% platform fee)
    stripe_account_id VARCHAR(255), -- Stripe Connect account
    stripe_onboarding_complete BOOLEAN DEFAULT false,

    -- Introductory commission offer (see migration 046). Pending until the
    -- artist's first-ever model is published, then commission_rate is set to
    -- intro_commission_rate until intro_commission_ends_at, when a scheduler
    -- reverts commission_rate to standard_commission_rate.
    intro_commission_rate DECIMAL(5,2),
    intro_commission_months INTEGER,
    standard_commission_rate DECIMAL(5,2),
    intro_commission_starts_at TIMESTAMP,
    intro_commission_ends_at TIMESTAMP,

    -- Account status
    email_verified BOOLEAN DEFAULT false,
    -- Consent for emails about followed artists' new models / sales (migration 066).
    -- Default OFF: only users who opted in (sign-up box or profile toggle) get them.
    email_follow_updates BOOLEAN NOT NULL DEFAULT false,
    marketing_consent_at TIMESTAMP,
    -- Opt-OUT switch for the "you left something in your basket" email (migration 094).
    email_basket_reminders BOOLEAN NOT NULL DEFAULT true,
    -- Email verification + password reset: only the SHA-256 HASH of the token is
    -- stored, never the raw token. See migration 024.
    email_verification_token VARCHAR(64),
    email_verification_expires TIMESTAMP,
    password_reset_token VARCHAR(64),
    password_reset_expires TIMESTAMP,
    account_status VARCHAR(20) DEFAULT 'active' CHECK (account_status IN ('active', 'suspended', 'banned')),
    -- Super-admin (owner) sees platform financials/analytics; regular admins don't. See migration 025.
    is_super_admin BOOLEAN NOT NULL DEFAULT false,
    -- Shadow-ban: still 'active' for buying (and reporting a model they own), but blocked
    -- from filing other reports, posting reviews, and messaging. Orthogonal to account_status.
    shadow_banned BOOLEAN NOT NULL DEFAULT false,
    -- Display-only seller (migration 073): listings show but can't be bought.
    sales_disabled BOOLEAN NOT NULL DEFAULT false,
    -- Card fee override (migration 082); NULL = standard rule in services/cardFee.ts.
    card_fee_percent DECIMAL(5,2),
    -- Collaboration requests: 'manual' | 'accept' | 'decline' (migration 084).
    collab_auto_response VARCHAR(10) NOT NULL DEFAULT 'manual'
        CHECK (collab_auto_response IN ('manual', 'accept', 'decline')),

    -- Optional TOTP two-factor auth (migration 031). totp_secret is encrypted at
    -- rest (services/totp.ts); backup codes are stored hashed.
    totp_secret TEXT,
    totp_enabled BOOLEAN NOT NULL DEFAULT false,
    totp_backup_codes JSONB,
    totp_enrolled_at TIMESTAMP,

    -- Timestamps
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_login TIMESTAMP,

    -- Per-user token-invalidation watermark (migration 060). NULL = no invalidation
    -- has ever happened. Set to NOW() on password change/reset and 2FA disable;
    -- middleware/auth.ts rejects any JWT whose `iat` predates this.
    tokens_valid_from TIMESTAMP
);

CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_users_role ON users(role);
CREATE INDEX idx_users_stripe_account ON users(stripe_account_id);

-- ============================================================================
-- INVITE CODES (Artist Registration)
-- ============================================================================

CREATE TABLE invite_codes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    code VARCHAR(50) UNIQUE NOT NULL,
    created_by UUID REFERENCES users(id),
    used_by UUID REFERENCES users(id),
    max_uses INTEGER DEFAULT 1,
    current_uses INTEGER DEFAULT 0,
    expires_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    used_at TIMESTAMP
);

CREATE INDEX idx_invite_codes_code ON invite_codes(code);
CREATE INDEX idx_invite_codes_created_by ON invite_codes(created_by);

-- ============================================================================
-- MODELS (3D Terrain Assets)
-- ============================================================================

CREATE TABLE models (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    
    -- Basic info
    name VARCHAR(255) NOT NULL,
    description TEXT,
    category VARCHAR(50) NOT NULL CHECK (category IN (
        'buildings', 'nature', 'scatter', 'props', 'complete_sets', 'other',
        'vehicles', 'characters'
    )),
    tags TEXT[], -- Array of searchable tags
    
    -- Files
    stl_file_path VARCHAR(500) NOT NULL, -- canonical STL (converted from source if needed)
    glb_file_path VARCHAR(500), -- For 3D preview (decimated + watermarked proxy)
    -- Owner-only full-fidelity GLB: the canonical STL converted with no
    -- decimation and no watermark, served only to the artist or a buyer with a
    -- succeeded order (migration 041). Built by a SEPARATE queue that never
    -- gates processing_status. The key is deliberately unguessable and must
    -- never appear in an API payload — the bucket is public through the CDN.
    full_glb_path VARCHAR(500),
    full_glb_status VARCHAR(20),   -- queued|processing|ready|failed|skipped
    full_glb_error TEXT,
    full_glb_tris INTEGER,
    -- Planner LOD (migration 064): a much lighter variant of the preview proxy,
    -- derived from the same bake, for the 3D planner — which lays out dozens of
    -- models at once where the product page shows one. NULL is normal (baked
    -- before 064, already under budget, or topology the simplifier can't reduce)
    -- and just means the planner loads glb_file_path instead. Key is
    -- unguessable and must never appear in an API payload, same as full_glb_path.
    lod_glb_path VARCHAR(500),
    -- Optional "clean preview" companion file (migration 053). An artist whose
    -- print STL already has supports attached ticks is_presupported and uploads a
    -- separate support-free STL; that file, canonicalized here, becomes the
    -- source for glb_file_path/full_glb_path instead of stl_file_path so the
    -- marketplace/planner never shows the support structures. Never served for
    -- download — stl_file_path (the print file) is unaffected either way.
    is_presupported BOOLEAN NOT NULL DEFAULT false,
    display_stl_path VARCHAR(500),
    -- Scale model of a real-world subject (migration 072): a geometry match against
    -- another artist's model is let through and queued in geometry_match_reviews
    -- instead of rejecting the upload.
    is_real_subject BOOLEAN NOT NULL DEFAULT false,
    thumbnail_path VARCHAR(500),
    -- Planner thumbnail for THIS model specifically (migration 059) — separate
    -- from thumbnail_path above, which is the store page's main image and is
    -- often a group shot of every model in the listing together. Falls back
    -- to thumbnail_path when unset.
    primary_thumbnail_path VARCHAR(500),
    -- Site-generated render of the primary piece (076, services/pieceRender.ts).
    render_thumbnail_path VARCHAR(500),
    render_failed_at TIMESTAMPTZ,
    -- Spin-around view sheet for the product page (migration 088).
    turntable_path VARCHAR(500),
    turntable_key VARCHAR(64),
    turntable_failed_at TIMESTAMPTZ,
    -- Mix-and-match options on the product page (migration 092, services/modelOptions.ts).
    options_config JSONB,
    -- Preview of a set selling on Kickstarter: visible and placeable, never for sale here
    -- (migration 095, set by an admin). kickstarter_url = the "Join the Kickstarter" link.
    preview_only BOOLEAN NOT NULL DEFAULT false,
    kickstarter_url VARCHAR(500),
    -- Original upload format: 'stl' | 'obj' | '3mf'. For non-STL, source_file_path
    -- is the artist's original file (delivered to the buyer alongside the STL).
    source_format VARCHAR(10) NOT NULL DEFAULT 'stl',
    source_file_path VARCHAR(500),
    
    -- Dimensions (in mm)
    width DECIMAL(10,2),
    depth DECIMAL(10,2),
    height DECIMAL(10,2),
    
    -- Fulfillment (digital STL only for now; print-and-ship comes later)
    fulfillment_type VARCHAR(10) NOT NULL DEFAULT 'stl' CHECK (fulfillment_type IN ('stl', 'print')),

    -- Pricing
    base_price DECIMAL(10,2) NOT NULL, -- Base price in USD

    -- Print-on-demand quote (see migration 027): the outsourced print provider's
    -- cost + the computed customer-facing print price. Set by the artist Print
    -- button; print_price = print_provider_cost + base_price + £1 site fee.
    print_provider_cost DECIMAL(10,2),
    print_price DECIMAL(10,2),
    print_provider VARCHAR(50),
    print_quoted_at TIMESTAMP,
    -- Artist agreement that this model may be manufactured by a third-party
    -- print service (see migration 028). Required before a print can be quoted.
    print_consent BOOLEAN NOT NULL DEFAULT false,
    print_consent_at TIMESTAMP,

    -- Print specifications
    estimated_print_time INTEGER, -- Minutes
    estimated_material_cost DECIMAL(10,2), -- USD
    supports_required BOOLEAN DEFAULT false,
    recommended_layer_height DECIMAL(5,3), -- mm (e.g., 0.2)
    recommended_infill INTEGER, -- Percentage
    
    -- Status & visibility
    -- 'archived'/'flagged' are MODERATION takedowns and block downloads for
    -- everyone but admins. 'deleted' (migration 061) is the artist's own soft
    -- delete: hidden from the storefront, but buyers keep downloading and the
    -- dedup fingerprint stays, so nobody else can re-upload the file.
    status VARCHAR(20) DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived', 'flagged', 'deleted')),
    visibility VARCHAR(20) DEFAULT 'public' CHECK (visibility IN ('public', 'private', 'unlisted')),
    in_library BOOLEAN DEFAULT false,
    
    -- Stats
    view_count INTEGER DEFAULT 0,
    download_count INTEGER DEFAULT 0,
    sale_count INTEGER DEFAULT 0,
    
    -- Multi-part ("set") models: number of STL files in the product (1 = ordinary
    -- single-STL model; extra parts live in model_parts, this row is part 1).
    part_count INTEGER NOT NULL DEFAULT 1,

    -- Name of the component that owns the primary STL, when the listing groups
    -- its files into several named models (migration 038). NULL = ungrouped.
    primary_group_name VARCHAR(255),

    -- Name of the listing's own first file (on this row, not model_parts), from
    -- its uploaded file name; NULL shows as "Part 1" (migration 081).
    primary_part_name VARCHAR(255),

    -- Default tilt (pitch about X, degrees) applied to this model when first placed
    -- in the planner. STL has no canonical "up" — terrain tends Z-up, character
    -- sculpts Y-up — so an artist can bake in the orientation that stands the model
    -- upright (0/90/180/270) instead of every buyer re-tilting it (migration 036).
    default_pitch_deg INTEGER NOT NULL DEFAULT 0,
    -- Default roll (about Z, degrees), applied before the pitch (migration 069).
    default_roll_deg INTEGER NOT NULL DEFAULT 0,

    -- Whether this model may be placed on the 3D table planner (migration 045).
    -- Artist-controlled opt-out for listings that aren't scenery at all (a paint
    -- brush holder, a display base, a tool) — the model still sells normally on
    -- the marketplace, it just never appears as a placeable planner asset.
    show_in_planner BOOLEAN NOT NULL DEFAULT true,

    -- Buyer usage licence (migration 030): personal (own use) | commercial (may
    -- sell physical prints). Neither permits redistributing the digital file.
    license TEXT NOT NULL DEFAULT 'personal' CHECK (license IN ('personal', 'commercial')),

    -- Printability metadata + automated mesh QA (migration 032).
    printer_type TEXT CHECK (printer_type IS NULL OR printer_type IN ('fdm', 'resin', 'both')),
    mesh_analyzed BOOLEAN NOT NULL DEFAULT false,
    mesh_is_watertight BOOLEAN,
    mesh_is_manifold BOOLEAN,
    mesh_triangle_count INTEGER,
    mesh_open_edges INTEGER,
    mesh_report JSONB,
    -- Artist override of a SERIOUS mesh warning (open edges > 0), migration 056.
    -- Reset to false whenever the file changes (new upload / new version).
    mesh_warning_acknowledged BOOLEAN NOT NULL DEFAULT false,
    mesh_warning_acknowledged_at TIMESTAMP,
    mesh_warning_acknowledged_by UUID REFERENCES users(id),

    -- Duplicate prevention
    -- SHA-256 of the canonical STL bytes. NOT unique: an artist may list the same
    -- piece more than once (on its own and inside a set) — dedup rejects a match
    -- against ANOTHER artist only (migration 039).
    file_hash VARCHAR(64),

    -- Moderation
    flagged_reason TEXT,
    moderated_by UUID REFERENCES users(id),
    moderated_at TIMESTAMP,
    -- Artist's own soft delete (migration 061). Non-NULL implies status='deleted'.
    -- The row, its R2 files and its dedup fingerprint are retained on purpose.
    deleted_at TIMESTAMP,
    deleted_by UUID REFERENCES users(id) ON DELETE SET NULL,

    -- Timestamps
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    published_at TIMESTAMP
);

CREATE INDEX idx_models_artist ON models(artist_id);
CREATE INDEX idx_models_category ON models(category);
CREATE INDEX idx_models_status ON models(status);
CREATE INDEX idx_models_visibility ON models(visibility);
CREATE INDEX idx_models_tags ON models USING GIN(tags);
CREATE INDEX idx_models_created ON models(created_at DESC);
CREATE INDEX idx_models_file_hash ON models(file_hash);

-- ============================================================================
-- MODEL IMAGES (Additional photos)
-- ============================================================================

CREATE TABLE model_images (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    image_path VARCHAR(500) NOT NULL,
    display_order INTEGER DEFAULT 0,
    caption TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- One extra PDF per listing, e.g. game rules (migration 084). file_path is the
-- R2 key and never leaves the server; is_public = free to anyone, else buyers only.
CREATE TABLE model_documents (
    model_id   UUID PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    file_path  TEXT NOT NULL,
    file_name  VARCHAR(100) NOT NULL,
    size_bytes BIGINT NOT NULL,
    is_public  BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_model_images_model ON model_images(model_id);

-- ============================================================================
-- ARTIST FEATURED MODELS (the profile carousel — migration 035)
-- ============================================================================

CREATE TABLE artist_featured_models (
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    model_id  UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    position  INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (artist_id, model_id)
);

CREATE INDEX idx_artist_featured_models ON artist_featured_models(artist_id, position);

-- ============================================================================
-- MODEL PARTS (Multi-part "set" models — one product, several STL files)
-- ============================================================================

CREATE TABLE model_parts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    name VARCHAR(255),
    stl_file_path VARCHAR(500) NOT NULL, -- canonical STL (converted from source if needed)
    source_format VARCHAR(10) NOT NULL DEFAULT 'stl',
    source_file_path VARCHAR(500),
    glb_file_path VARCHAR(500),
    -- Owner-only full-fidelity GLB for this part (see models.full_glb_path).
    full_glb_path VARCHAR(500),
    full_glb_status VARCHAR(20),
    full_glb_error TEXT,
    full_glb_tris INTEGER,
    -- Planner LOD for this part (see models.lod_glb_path, migration 064).
    lod_glb_path VARCHAR(500),
    width DECIMAL(10,2), depth DECIMAL(10,2), height DECIMAL(10,2), -- mm
    file_hash VARCHAR(64),
    geometry_fingerprint JSONB,
    processing_status VARCHAR(20) DEFAULT 'processing',
    processing_error TEXT,
    display_order INTEGER DEFAULT 0,
    -- Component ("included model") this part belongs to, e.g. a "Small Village"
    -- listing whose parts group into a Village Tower / Tavern / Well. Group 0 is
    -- the component that owns the model's own primary STL (migration 038).
    group_index INTEGER NOT NULL DEFAULT 0,
    group_name VARCHAR(255),
    -- Optional "clean preview" companion file, per-component (migration 054 —
    -- extends 053's models.is_presupported/display_stl_path to model_parts).
    -- Only meaningful on a component's first/primary part; every other part in
    -- that component still renders from its own print file.
    is_presupported BOOLEAN NOT NULL DEFAULT false,
    display_stl_path VARCHAR(500),
    -- Per-component planner thumbnail (migration 058). Only meaningful on a
    -- component's first/primary part — see that migration's comment.
    thumbnail_path VARCHAR(500),
    -- Site-generated render of this piece (076, services/pieceRender.ts).
    render_thumbnail_path VARCHAR(500),
    render_failed_at TIMESTAMPTZ,
    -- Spin-around view sheet for the product page (migration 088).
    turntable_path VARCHAR(500),
    turntable_key VARCHAR(64),
    turntable_failed_at TIMESTAMPTZ,
    -- Download-only part (migration 067): a sibling preview file stands in for its
    -- whole named model on the planner, so no GLB/bake is built for this one.
    preview_skipped BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_model_parts_model ON model_parts(model_id);

-- Queue for the owner full-fidelity GLB build (migration 041). Independent of
-- proxy_bake_jobs so a backlog of full-GLB work can never delay a preview bake,
-- and never gates models.processing_status — a late or failed full build just
-- means the owner keeps seeing the preview proxy.
CREATE TABLE full_glb_jobs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    part_id UUID REFERENCES model_parts(id) ON DELETE CASCADE,
    source_key VARCHAR(500) NOT NULL,   -- canonical STL key
    status VARCHAR(20) NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    report JSONB,
    error TEXT,
    locked_at TIMESTAMP,
    locked_by VARCHAR(120),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_full_glb_jobs_open ON full_glb_jobs (created_at)
    WHERE status IN ('queued', 'running');
CREATE INDEX idx_full_glb_jobs_model ON full_glb_jobs (model_id);
CREATE UNIQUE INDEX idx_full_glb_jobs_one_open
    ON full_glb_jobs (model_id, (COALESCE(part_id, '00000000-0000-0000-0000-000000000000'::uuid)))
    WHERE status IN ('queued', 'running');

-- Queue for moving the heavy upload-processing step (dedup, mesh QA, dims, the
-- pure-Node preview fallback) off the API server and onto the same worker that
-- bakes previews (migration 057). Off by default (MODEL_INGEST_WORKER_ENABLED
-- unset/false) — see that migration's comment for the full rationale.
CREATE TABLE model_ingest_jobs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    job_type VARCHAR(20) NOT NULL, -- 'upload' | 'version'
    payload JSONB NOT NULL,        -- raw R2 keys/filenames/notes, never the file itself
    status VARCHAR(20) NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    error TEXT,
    locked_at TIMESTAMP,
    locked_by VARCHAR(120),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_model_ingest_jobs_open ON model_ingest_jobs (created_at)
    WHERE status IN ('queued', 'running');
CREATE INDEX idx_model_ingest_jobs_model ON model_ingest_jobs (model_id);

-- ============================================================================
-- BUNDLES (Several models grouped under one name + one price)
-- ============================================================================

CREATE TABLE bundles (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    thumbnail_path VARCHAR(500),
    price DECIMAL(10,2) NOT NULL,
    status VARCHAR(20) DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    visibility VARCHAR(20) DEFAULT 'public' CHECK (visibility IN ('public', 'private', 'unlisted')),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    published_at TIMESTAMP
);

CREATE INDEX idx_bundles_artist ON bundles(artist_id);
CREATE INDEX idx_bundles_status ON bundles(status);

CREATE TABLE bundle_items (
    bundle_id UUID NOT NULL REFERENCES bundles(id) ON DELETE CASCADE,
    model_id  UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    display_order INTEGER DEFAULT 0,
    PRIMARY KEY (bundle_id, model_id)
);

CREATE INDEX idx_bundle_items_model ON bundle_items(model_id);

-- ============================================================================
-- TABLES (Saved Layouts)
-- ============================================================================

CREATE TABLE tables (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL, -- NULL for anonymous
    
    -- Table info
    name VARCHAR(255) NOT NULL,
    description TEXT,
    
    -- Table dimensions (in mm)
    width INTEGER NOT NULL DEFAULT 1200, -- 4ft standard
    depth INTEGER NOT NULL DEFAULT 900,  -- 3ft standard
    
    -- Layout data (JSON)
    layout JSONB NOT NULL, -- Array of {modelId, x, y, rotation, scale}
    
    -- Sharing
    is_public BOOLEAN DEFAULT false,
    share_code VARCHAR(50) UNIQUE,
    
    -- Stats
    view_count INTEGER DEFAULT 0,
    clone_count INTEGER DEFAULT 0,
    
    -- Timestamps
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_tables_user ON tables(user_id);
CREATE INDEX idx_tables_share_code ON tables(share_code);
CREATE INDEX idx_tables_public ON tables(is_public) WHERE is_public = true;

-- ============================================================================
-- USER TABLES (planner saves — used by routes/tables.ts at /api/tables)
-- Email-based ownership; separate from the legacy `tables` table above.
-- ============================================================================

CREATE TABLE user_tables (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_email VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    table_config JSONB NOT NULL,
    layout_data JSONB NOT NULL,
    share_token VARCHAR(64) UNIQUE,
    is_public BOOLEAN DEFAULT false,
    is_artist_display BOOLEAN DEFAULT false,
    view_count INTEGER DEFAULT 0,
    clone_count INTEGER DEFAULT 0,
    thumbnail_path VARCHAR(500), -- rendered table image (075)
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_user_tables_email ON user_tables(user_email);
CREATE INDEX idx_user_tables_share ON user_tables(share_token);
CREATE INDEX idx_user_tables_public ON user_tables(is_public) WHERE is_public = true;
CREATE INDEX idx_user_tables_artist_display ON user_tables(is_artist_display) WHERE is_artist_display = true;

-- ============================================================================
-- ORDERS
-- ============================================================================

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_number VARCHAR(50) UNIQUE NOT NULL, -- Human-readable (e.g., ORD-2024-001234)
    
    -- Customer
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    customer_email VARCHAR(255) NOT NULL,
    
    -- Shipping (nullable — digital STL orders have no shipping address)
    shipping_name VARCHAR(255),
    shipping_address_line1 VARCHAR(255),
    shipping_address_line2 VARCHAR(255),
    shipping_city VARCHAR(100),
    shipping_state VARCHAR(100),
    shipping_postal_code VARCHAR(20),
    shipping_country VARCHAR(2), -- ISO country code
    
    -- Pricing
    subtotal DECIMAL(10,2) NOT NULL,
    shipping_cost DECIMAL(10,2) NOT NULL,
    tax DECIMAL(10,2) DEFAULT 0.00,
    -- Destination VAT (migration 040). order_items.unit_price stays NET, so artist
    -- commission and payouts are unaffected; tax lives only at the order level.
    -- The rate is snapshotted because rates change and a historical order must keep
    -- reporting what was actually charged.
    tax_country VARCHAR(2),
    tax_rate NUMERIC(5,2) NOT NULL DEFAULT 0,
    -- Stripe Tax (migration 044): the calculation the order was quoted from, and the
    -- transaction recorded once payment succeeds (what counts the sale for filing).
    -- Both NULL under mock payments, which keep using tax_country/tax_rate above via
    -- the vat.ts estimate instead of a real Stripe Tax calculation.
    stripe_tax_calculation_id VARCHAR(255),
    stripe_tax_transaction_id VARCHAR(255),
    total DECIMAL(10,2) NOT NULL,
    
    -- Immediate-download consent: when the buyer agreed the download starts now and
    -- thereby waived the 14-day cancellation right (UK Consumer Contracts Regs 2013).
    -- Stamped together with terms_accepted_at from the one checkout checkbox.
    download_consent_at TIMESTAMP,

    -- When the buyer ticked "I agree to the Terms of Service" at checkout (migration
    -- 042). That one checkbox covers both the licence terms (personal/commercial use,
    -- no redistribution) and the download_consent_at waiver above.
    terms_accepted_at TIMESTAMP,

    -- Payment
    payment_method VARCHAR(20) NOT NULL CHECK (payment_method IN ('stripe', 'paypal')),
    payment_intent_id VARCHAR(255), -- Stripe PaymentIntent ID
    payment_status VARCHAR(20) DEFAULT 'pending' CHECK (payment_status IN (
        'pending', 'processing', 'succeeded', 'failed', 'refunded'
    )),
    
    -- Fulfillment
    fulfillment_status VARCHAR(20) DEFAULT 'pending' CHECK (fulfillment_status IN (
        'pending', 'processing', 'printing', 'shipped', 'delivered', 'cancelled'
    )),
    tracking_number VARCHAR(100),
    tracking_url VARCHAR(500),
    estimated_delivery DATE,
    
    -- Print farm integration
    print_farm_job_id VARCHAR(255), -- External print service job ID
    print_farm_status VARCHAR(50),
    
    -- Order notes
    customer_notes TEXT,
    internal_notes TEXT,
    
    -- Timestamps
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    paid_at TIMESTAMP,
    shipped_at TIMESTAMP,
    delivered_at TIMESTAMP
);

CREATE INDEX idx_orders_user ON orders(user_id);
CREATE INDEX idx_orders_number ON orders(order_number);
CREATE INDEX idx_orders_email ON orders(customer_email);
CREATE INDEX idx_orders_payment_status ON orders(payment_status);
CREATE INDEX idx_orders_fulfillment_status ON orders(fulfillment_status);
CREATE INDEX idx_orders_created ON orders(created_at DESC);

-- ============================================================================
-- ORDER ITEMS
-- ============================================================================

CREATE TABLE order_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    model_id UUID REFERENCES models(id) ON DELETE SET NULL, -- NULL if model deleted
    artist_id UUID REFERENCES users(id) ON DELETE SET NULL,

    -- Bundle linkage: a bundle purchase creates one row per constituent model,
    -- all tagged with the same bundle_id + a bundle_name snapshot.
    bundle_id UUID REFERENCES bundles(id) ON DELETE SET NULL,
    bundle_name VARCHAR(255),

    -- Item details (snapshot at time of purchase)
    model_name VARCHAR(255) NOT NULL,
    model_snapshot JSONB, -- Full model data at purchase time
    
    -- Quantity & pricing
    quantity INTEGER NOT NULL DEFAULT 1,
    unit_price DECIMAL(10,2) NOT NULL,
    total_price DECIMAL(10,2) NOT NULL,
    
    -- Artist commission
    artist_commission_rate DECIMAL(5,2) NOT NULL,
    artist_commission_amount DECIMAL(10,2) NOT NULL,
    artist_card_fee DECIMAL(10,2) NOT NULL DEFAULT 0, -- migration 082; already taken out of artist_commission_amount
    commission_paid BOOLEAN DEFAULT false,
    commission_paid_at TIMESTAMP,
    
    -- Print specifications (customer selections)
    print_color VARCHAR(50),
    print_material VARCHAR(50),
    print_quality VARCHAR(20), -- 'draft', 'standard', 'fine'
    special_instructions TEXT,

    -- Per-line refund (migration 049). orders.payment_status='refunded' is
    -- reserved for "every item refunded"; a single refunded line lives here so
    -- the order's other items keep their entitlement (see the refunded_at IS
    -- NULL filters in models.ts/orders.ts/reports.ts/artists.ts).
    refunded_at TIMESTAMP,
    refunded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    refund_amount DECIMAL(10,2), -- gross (net total_price + this line's VAT share)

    -- First time the buyer downloaded this line (migration 065). Set once, never
    -- overwritten; evidence that performance began, alongside orders.download_consent_at.
    first_downloaded_at TIMESTAMP,

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_order_items_order ON order_items(order_id);
CREATE INDEX idx_order_items_refunded ON order_items(refunded_at) WHERE refunded_at IS NOT NULL;
CREATE INDEX idx_order_items_model ON order_items(model_id);
CREATE INDEX idx_order_items_artist ON order_items(artist_id);

-- ============================================================================
-- PROMO CODES (migration 048): artist-run codes, cost comes from the artist's
-- own commission share, never the platform's. See services/promoCodes.ts.
-- ============================================================================

CREATE TABLE promo_codes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code VARCHAR(40) NOT NULL,
    discount_type VARCHAR(10) NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
    discount_value NUMERIC(10, 2) NOT NULL CHECK (discount_value > 0),
    scope VARCHAR(20) NOT NULL CHECK (scope IN ('model', 'portfolio')),
    target_id UUID,
    active BOOLEAN NOT NULL DEFAULT true,
    starts_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ends_at TIMESTAMP,
    max_redemptions INTEGER,
    redemption_count INTEGER NOT NULL DEFAULT 0,
    max_redemptions_per_customer INTEGER,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CHECK ((scope = 'portfolio' AND target_id IS NULL) OR (scope = 'model' AND target_id IS NOT NULL)),
    CHECK (max_redemptions IS NULL OR max_redemptions >= 1),
    CHECK (max_redemptions_per_customer IS NULL OR max_redemptions_per_customer >= 1)
);

CREATE UNIQUE INDEX idx_promo_codes_code ON promo_codes (UPPER(code));
CREATE INDEX idx_promo_codes_artist ON promo_codes(artist_id);
CREATE INDEX idx_promo_codes_target ON promo_codes(target_id) WHERE target_id IS NOT NULL;

CREATE TABLE promo_code_redemptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    promo_code_id UUID NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    order_item_id UUID REFERENCES order_items(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    model_id UUID REFERENCES models(id) ON DELETE SET NULL,
    discount_amount NUMERIC(10, 2) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_promo_redemptions_code ON promo_code_redemptions(promo_code_id);
CREATE INDEX idx_promo_redemptions_user ON promo_code_redemptions(promo_code_id, user_id);
CREATE INDEX idx_promo_redemptions_order ON promo_code_redemptions(order_id);

-- Added onto order_items (defined above) rather than inline, since promo_codes
-- must exist first for the FK.
ALTER TABLE order_items
  ADD COLUMN original_price NUMERIC(10, 2),
  ADD COLUMN discount_amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN promo_code_id UUID REFERENCES promo_codes(id) ON DELETE SET NULL;

COMMENT ON TABLE promo_codes IS 'Artist-run promo codes (migration 048). Discount comes entirely from the artist''s own commission share.';
COMMENT ON TABLE promo_code_redemptions IS 'One row per order line a promo code discounted.';
COMMENT ON COLUMN order_items.original_price IS 'Pre-promo-code price (post-Sale if one was active). Commission is calculated from this, not unit_price.';
COMMENT ON COLUMN order_items.discount_amount IS 'original_price - unit_price. Zero unless a promo code was applied.';

-- ============================================================================
-- PAYMENTS (Commission Tracking)
-- ============================================================================

CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_item_id UUID REFERENCES order_items(id),
    
    -- Payment details
    amount DECIMAL(10,2) NOT NULL,
    currency VARCHAR(3) DEFAULT 'USD',
    
    -- Stripe Connect
    stripe_transfer_id VARCHAR(255),
    stripe_payout_id VARCHAR(255),
    
    -- Status
    status VARCHAR(20) DEFAULT 'pending' CHECK (status IN (
        'pending', 'processing', 'completed', 'failed', 'refunded'
    )),
    
    -- Timestamps
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    paid_at TIMESTAMP,
    
    CONSTRAINT payments_amount_positive CHECK (amount > 0)
);

CREATE INDEX idx_payments_artist ON payments(artist_id);
CREATE INDEX idx_payments_order_item ON payments(order_item_id);
CREATE INDEX idx_payments_status ON payments(status);

-- ============================================================================
-- ARTIST EARNINGS LEDGER + PAYOUTS  (migration 021; supersedes the payments table)
-- ============================================================================
-- Separate charges & transfers: buyer pays the platform, we accrue one earning row
-- per order_item at the artist's share, hold it 21 days, then pay out in batches.

CREATE TABLE artist_earnings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_id      UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    order_item_id UUID NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
    model_id      UUID REFERENCES models(id) ON DELETE SET NULL,

    gross_amount    DECIMAL(10,2) NOT NULL,
    artist_amount   DECIMAL(10,2) NOT NULL,
    platform_amount DECIMAL(10,2) NOT NULL,
    currency        VARCHAR(3) NOT NULL DEFAULT 'GBP',

    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'cleared', 'paid', 'reversed')),
    available_at TIMESTAMP NOT NULL,   -- paid_at + 21 days
    payout_id    UUID,                  -- FK to payouts(id) added after that table (see below / migration 021)
    reversed_reason TEXT,

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT artist_earnings_order_item_unique UNIQUE (order_item_id)
);
CREATE INDEX idx_earnings_artist ON artist_earnings(artist_id, status);
CREATE INDEX idx_earnings_status_available ON artist_earnings(status, available_at);
CREATE INDEX idx_earnings_payout ON artist_earnings(payout_id);
CREATE INDEX idx_earnings_order ON artist_earnings(order_id);

CREATE TABLE payouts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount   DECIMAL(10,2) NOT NULL CHECK (amount > 0),
    currency VARCHAR(3) NOT NULL DEFAULT 'GBP',
    stripe_transfer_id VARCHAR(255),
    stripe_account_id  VARCHAR(255),
    -- Tag on the Stripe transfer, used to look it up if its outcome was lost (071).
    transfer_group VARCHAR(64),
    status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
    failure_reason TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    paid_at    TIMESTAMP
);
CREATE INDEX idx_payouts_artist ON payouts(artist_id, status);
-- One row per month whose scheduled payout run has happened (migration 083).
CREATE TABLE payout_runs (
    run_month DATE PRIMARY KEY,
    ran_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Now that payouts exists, wire the earnings→payout FK.
ALTER TABLE artist_earnings
    ADD CONSTRAINT artist_earnings_payout_fk
    FOREIGN KEY (payout_id) REFERENCES payouts(id) ON DELETE SET NULL;

-- ============================================================================
-- MODEL REPORTS (moderation queue)
-- ============================================================================

CREATE TABLE model_reports (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    report_number SERIAL UNIQUE NOT NULL, -- short ticket number for lookup/reference (migration 055)
    model_id    UUID REFERENCES models(id) ON DELETE SET NULL,
    artist_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    reporter_id UUID REFERENCES users(id) ON DELETE SET NULL,
    reason VARCHAR(30) NOT NULL CHECK (reason IN (
        'copyright', 'offensive', 'not_as_advertised', 'no_printed_photo', 'broken_file', 'other',
        'admin_action' -- created directly by an admin (migration 051), not filed by a user; reporter_id is NULL
    )),
    detail TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN (
        'open', 'under_review', 'awaiting_info', 'resolved_upheld', 'resolved_dismissed'
    )),
    resolution_action  VARCHAR(30),
    resolution_summary TEXT,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_reports_status ON model_reports(status, created_at DESC);
CREATE INDEX idx_reports_model ON model_reports(model_id);
CREATE INDEX idx_reports_artist ON model_reports(artist_id);
CREATE INDEX idx_reports_reporter ON model_reports(reporter_id);
CREATE UNIQUE INDEX idx_reports_reporter_model_open ON model_reports(reporter_id, model_id)
    WHERE status IN ('open', 'under_review', 'awaiting_info');

-- Two-way reply thread on a report / admin action (migration 052) — lets the
-- artist respond to a moderation decision instead of only reading it.
CREATE TABLE model_report_replies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    report_id UUID NOT NULL REFERENCES model_reports(id) ON DELETE CASCADE,
    sender_id UUID REFERENCES users(id) ON DELETE SET NULL,
    is_admin BOOLEAN NOT NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_model_report_replies_report ON model_report_replies(report_id, created_at);

CREATE TABLE model_report_attachments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    report_id  UUID NOT NULL REFERENCES model_reports(id) ON DELETE CASCADE,
    file_path  VARCHAR(500) NOT NULL,
    file_name  VARCHAR(255),
    content_type VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_report_attachments_report ON model_report_attachments(report_id);

-- ============================================================================
-- CONTACT MESSAGES (migration 043): public "Contact us" page submissions
-- ============================================================================

CREATE TABLE contact_messages (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL, -- NULL for an anonymous sender
    name    VARCHAR(200) NOT NULL,
    email   VARCHAR(255) NOT NULL,
    subject VARCHAR(200) NOT NULL,
    message TEXT NOT NULL,
    is_read BOOLEAN NOT NULL DEFAULT false, -- admin inbox: opened at least once
    status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_contact_messages_created ON contact_messages(created_at DESC);
CREATE INDEX idx_contact_messages_user ON contact_messages(user_id);
CREATE INDEX idx_contact_messages_status ON contact_messages(status);
CREATE INDEX idx_contact_messages_unread ON contact_messages(is_read) WHERE is_read = false;

-- ============================================================================
-- GEOMETRY MATCH REVIEWS (migration 072): real-world-subject uploads that matched
-- another artist's model, let through for an admin to clear or take down
-- ============================================================================

CREATE TABLE geometry_match_reviews (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    matched_model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    score NUMERIC(8, 4) NOT NULL,
    distances JSONB,
    file_label VARCHAR(255),
    status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'cleared', 'taken_down')),
    resolution_note TEXT,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX idx_geometry_match_reviews_open_pair ON geometry_match_reviews(model_id, matched_model_id) WHERE status = 'open';
CREATE INDEX idx_geometry_match_reviews_status ON geometry_match_reviews(status, created_at DESC);

CREATE TABLE contact_message_attachments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    contact_message_id UUID NOT NULL REFERENCES contact_messages(id) ON DELETE CASCADE,
    file_path    VARCHAR(500) NOT NULL,
    file_name    VARCHAR(255),
    content_type VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_contact_message_attachments_message ON contact_message_attachments(contact_message_id);

-- In-app admin replies (migration 050) — sent via Resend as SUPPORT_EMAIL, never
-- the replying admin's own address, so it doesn't have to open their desktop mail app.
CREATE TABLE contact_message_replies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    contact_message_id UUID NOT NULL REFERENCES contact_messages(id) ON DELETE CASCADE,
    admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_contact_message_replies_message ON contact_message_replies(contact_message_id, created_at);

-- ============================================================================
-- MESSAGING (migration 022): direct buyer<->artist threads + site/system messages
-- ============================================================================

CREATE TABLE conversations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    kind VARCHAR(20) NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct', 'system')),
    subject VARCHAR(255),
    pair_key VARCHAR(80),               -- canonical "minId:maxId" for direct threads; NULL for system
    allow_replies BOOLEAN NOT NULL DEFAULT true,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    last_message_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_message_preview TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX idx_conversations_pair ON conversations(pair_key) WHERE pair_key IS NOT NULL;
CREATE INDEX idx_conversations_last_message ON conversations(last_message_at DESC);

CREATE TABLE conversation_participants (
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_at TIMESTAMP NOT NULL DEFAULT to_timestamp(0),
    archived BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX idx_participants_user ON conversation_participants(user_id);

CREATE TABLE messages (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id UUID REFERENCES users(id) ON DELETE SET NULL,   -- NULL = site/system
    is_system BOOLEAN NOT NULL DEFAULT false,
    body TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_messages_conversation ON messages(conversation_id, created_at);

-- Conversation reports (migration 023): a participant reports a thread; a JSONB
-- snapshot captures the messages at report time for admin review.
CREATE TABLE conversation_reports (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    conversation_id  UUID REFERENCES conversations(id) ON DELETE SET NULL,
    reporter_id      UUID REFERENCES users(id) ON DELETE SET NULL,
    reported_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    reason VARCHAR(30) NOT NULL CHECK (reason IN (
        'harassment', 'threats', 'hate_speech', 'spam', 'scam', 'other'
    )),
    detail TEXT,
    snapshot JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (status IN (
        'open', 'under_review', 'resolved_upheld', 'resolved_dismissed'
    )),
    resolution_action  VARCHAR(30),
    resolution_summary TEXT,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_conv_reports_status ON conversation_reports(status, created_at DESC);
CREATE INDEX idx_conv_reports_reporter ON conversation_reports(reporter_id);
CREATE INDEX idx_conv_reports_reported ON conversation_reports(reported_user_id);
CREATE INDEX idx_conv_reports_conversation ON conversation_reports(conversation_id);
CREATE UNIQUE INDEX idx_conv_reports_reporter_conv_open
    ON conversation_reports(reporter_id, conversation_id)
    WHERE status IN ('open', 'under_review');

-- ============================================================================
-- REVIEWS
-- ============================================================================

CREATE TABLE reviews (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    order_item_id UUID REFERENCES order_items(id), -- Verified purchase
    
    -- Review content
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    title VARCHAR(255),
    comment TEXT,
    
    -- Print quality feedback
    print_quality_rating INTEGER CHECK (print_quality_rating >= 1 AND print_quality_rating <= 5),
    would_recommend BOOLEAN,
    
    -- Moderation
    is_visible BOOLEAN DEFAULT true,
    flagged BOOLEAN DEFAULT false,
    flagged_reason TEXT,
    
    -- Timestamps
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    
    UNIQUE(model_id, user_id) -- One review per model per user
);

CREATE INDEX idx_reviews_model ON reviews(model_id);
CREATE INDEX idx_reviews_user ON reviews(user_id);
CREATE INDEX idx_reviews_visible ON reviews(is_visible) WHERE is_visible = true;

-- ============================================================================
-- SALES / DISCOUNTS (migration 034) + price history (anti-inflation guard)
-- ============================================================================

CREATE TABLE sales (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('model', 'bundle', 'portfolio')),
    target_id UUID,
    discount_percent INTEGER NOT NULL CHECK (discount_percent BETWEEN 5 AND 90),
    starts_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ends_at TIMESTAMP NOT NULL,
    canceled_at TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (ends_at > starts_at),
    CHECK (ends_at <= starts_at + INTERVAL '14 days'),
    CHECK ((scope = 'portfolio' AND target_id IS NULL) OR (scope <> 'portfolio' AND target_id IS NOT NULL))
);
CREATE INDEX idx_sales_artist ON sales(artist_id);
CREATE INDEX idx_sales_active ON sales(starts_at, ends_at) WHERE canceled_at IS NULL;
CREATE UNIQUE INDEX idx_sales_one_live_per_target
    ON sales (artist_id, scope, COALESCE(target_id, artist_id)) WHERE canceled_at IS NULL;

CREATE TABLE price_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entity_type TEXT NOT NULL CHECK (entity_type IN ('model', 'bundle')),
    entity_id UUID NOT NULL,
    price NUMERIC(10, 2) NOT NULL,
    recorded_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_price_history_entity ON price_history(entity_type, entity_id, recorded_at DESC);

-- ============================================================================
-- FAVORITES (Wishlist)
-- ============================================================================

CREATE TABLE favorites (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    model_id UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    
    UNIQUE(user_id, model_id)
);

CREATE INDEX idx_favorites_user ON favorites(user_id);
CREATE INDEX idx_favorites_model ON favorites(model_id);

-- ============================================================================
-- ACTIVITY LOG (Audit Trail)
-- ============================================================================

CREATE TABLE activity_log (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    
    -- Activity details
    action VARCHAR(100) NOT NULL, -- 'model.created', 'order.placed', etc.
    resource_type VARCHAR(50), -- 'model', 'order', 'user'
    resource_id UUID,
    
    -- Additional context
    metadata JSONB,
    ip_address INET,
    user_agent TEXT,
    
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_activity_log_user ON activity_log(user_id);
CREATE INDEX idx_activity_log_action ON activity_log(action);
CREATE INDEX idx_activity_log_resource ON activity_log(resource_type, resource_id);
CREATE INDEX idx_activity_log_created ON activity_log(created_at DESC);

-- ============================================================================
-- FUNCTIONS & TRIGGERS
-- ============================================================================

-- Update updated_at timestamp
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Apply to relevant tables
CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_models_updated_at BEFORE UPDATE ON models
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_tables_updated_at BEFORE UPDATE ON tables
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_orders_updated_at BEFORE UPDATE ON orders
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_reviews_updated_at BEFORE UPDATE ON reviews
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER update_bundles_updated_at BEFORE UPDATE ON bundles
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Generate order number
CREATE OR REPLACE FUNCTION generate_order_number()
RETURNS TRIGGER AS $$
BEGIN
    NEW.order_number = 'ORD-' || TO_CHAR(CURRENT_DATE, 'YYYY') || '-' || 
                       LPAD(NEXTVAL('order_number_seq')::TEXT, 6, '0');
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE SEQUENCE order_number_seq START 1;

CREATE TRIGGER set_order_number BEFORE INSERT ON orders
    FOR EACH ROW EXECUTE FUNCTION generate_order_number();

-- ============================================================================
-- VIEWS (Convenient Queries)
-- ============================================================================

-- Active models with artist info
CREATE VIEW active_models AS
SELECT 
    m.*,
    u.artist_name,
    u.artist_url,
    COUNT(DISTINCT r.id) as review_count,
    COALESCE(AVG(r.rating), 0) as average_rating
FROM models m
JOIN users u ON m.artist_id = u.id
LEFT JOIN reviews r ON m.id = r.model_id AND r.is_visible = true
WHERE m.status = 'published' AND m.visibility = 'public'
GROUP BY m.id, u.artist_name, u.artist_url;

-- (Removed the legacy `artist_earnings` summary VIEW — it was built on the dead
--  `payments` table and is superseded by the artist_earnings ledger TABLE above,
--  which migration 021 drops the view to make room for.)

-- ============================================================================
-- SEED DATA (Initial Admin)
-- ============================================================================

-- Default admin user (password: 'admin123' - CHANGE IN PRODUCTION!)
-- Password hash generated with bcrypt, rounds=10
INSERT INTO users (email, password_hash, display_name, role, email_verified)
VALUES (
    'admin@terrainbuilder.com',
    '$2b$10$rZ3qPx7F8YvKxJ9mH5nE5eZQYYxJ9mH5nE5eZQYYxJ9mH5nE5eZQYY', -- Change this!
    'Admin',
    'admin',
    true
) ON CONFLICT (email) DO NOTHING;

-- ============================================================================
-- PERMISSIONS (Row Level Security - Optional)
-- ============================================================================

-- Enable RLS on sensitive tables
-- ALTER TABLE models ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY models_select ON models FOR SELECT USING (status = 'published' OR artist_id = current_user_id());
-- (Add more policies as needed)

-- ============================================================================
-- COMMENTS (Documentation)
-- ============================================================================

COMMENT ON TABLE users IS 'User accounts: customers, artists, and admins';
COMMENT ON TABLE models IS '3D terrain models uploaded by artists';
COMMENT ON TABLE orders IS 'Customer orders for printed models';
COMMENT ON TABLE order_items IS 'Individual items within an order';
COMMENT ON TABLE payments IS 'Artist commission payments via Stripe Connect';
COMMENT ON TABLE tables IS 'Saved table layouts created in the builder';
COMMENT ON TABLE invite_codes IS 'Invitation codes for artist registration';
COMMENT ON TABLE reviews IS 'Customer reviews and ratings for models';
COMMENT ON TABLE favorites IS 'User wishlists/favorites';
COMMENT ON TABLE activity_log IS 'Audit trail of all system actions';

-- Throttle + audit for follower emails (migration 066): one email per
-- (follower, artist, kind) per window, however many models the artist publishes.
CREATE TABLE IF NOT EXISTS follower_email_log (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    follower_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    artist_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('release', 'sale')),
    sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_follower_email_log_lookup
    ON follower_email_log (follower_id, artist_id, kind, sent_at DESC);

-- Basket reminder emails (migration 094): only for users with email_basket_reminders on.
CREATE TABLE IF NOT EXISTS saved_baskets (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    items JSONB NOT NULL,                                  -- [{kind:'model'|'bundle', id}], sorted
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP -- when the CONTENTS last changed
);
CREATE INDEX IF NOT EXISTS idx_saved_baskets_updated ON saved_baskets (updated_at);

-- Kept apart from saved_baskets so emptying and refilling a basket can't reset the limit
-- on how often one person is emailed.
CREATE TABLE IF NOT EXISTS basket_reminder_log (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- In-app artist applications (migration 068). An admin approves (mints a
-- single-use invite code and emails it) or rejects (emails the reason).
CREATE TABLE IF NOT EXISTS artist_applications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    applicant_name VARCHAR(200) NOT NULL,
    applicant_email VARCHAR(255) NOT NULL,
    artist_name VARCHAR(80) NOT NULL,
    about TEXT NOT NULL,
    what_you_make TEXT NOT NULL,
    website_url VARCHAR(500),
    social_links JSONB NOT NULL DEFAULT '[]'::jsonb,
    sells_elsewhere TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
    decision_reason TEXT,
    reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMP,
    invite_code_id UUID REFERENCES invite_codes(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_artist_applications_status
    ON artist_applications (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_artist_applications_user
    ON artist_applications (user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_artist_applications_one_pending
    ON artist_applications (user_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS artist_application_images (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    application_id UUID NOT NULL REFERENCES artist_applications(id) ON DELETE CASCADE,
    file_path VARCHAR(500) NOT NULL,
    file_name VARCHAR(255),
    content_type VARCHAR(100),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_artist_application_images_app
    ON artist_application_images (application_id);

-- ============================================================================
-- ARTIST COLLECTIONS (browse-only groups in an artist's store — migration 085)
-- ============================================================================

CREATE TABLE IF NOT EXISTS artist_collections (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        VARCHAR(80) NOT NULL,
    slug        VARCHAR(100) NOT NULL,
    description TEXT,
    position    INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (artist_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_artist_collections_artist
    ON artist_collections (artist_id, position);

CREATE TABLE IF NOT EXISTS artist_collection_models (
    collection_id UUID NOT NULL REFERENCES artist_collections(id) ON DELETE CASCADE,
    model_id      UUID NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    position      INTEGER NOT NULL DEFAULT 0,
    created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (collection_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_artist_collection_models_model
    ON artist_collection_models (model_id);

-- ============================================================================
-- ARTIST SLUGS (readable /artists/<slug> links — migration 086)
-- ============================================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS artist_slug VARCHAR(80);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_users_artist_slug ON users (artist_slug);

CREATE TABLE IF NOT EXISTS artist_slug_aliases (
    slug       VARCHAR(80) PRIMARY KEY,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- "Wargame 3D Studio" -> "wargame-3d-studio"; adds -2, -3… if taken (by another
-- artist's current slug or by someone else's old one).
CREATE OR REPLACE FUNCTION make_artist_slug(p_name TEXT, p_user_id UUID) RETURNS TEXT AS $$
DECLARE
    base TEXT;
    candidate TEXT;
    n INTEGER := 1;
BEGIN
    base := trim(both '-' from regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]+', '-', 'g'));
    base := left(base, 70);
    base := trim(both '-' from base);
    IF base = '' OR base IN ('me', 'featured', 'search') THEN
        base := 'artist';
    END IF;
    candidate := base;
    LOOP
        EXIT WHEN NOT EXISTS (SELECT 1 FROM users WHERE artist_slug = candidate AND id <> p_user_id)
              AND NOT EXISTS (SELECT 1 FROM artist_slug_aliases WHERE slug = candidate AND user_id <> p_user_id);
        n := n + 1;
        candidate := base || '-' || n;
    END LOOP;
    RETURN candidate;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION users_set_artist_slug() RETURNS TRIGGER AS $$
DECLARE
    display TEXT;
BEGIN
    IF NEW.role <> 'artist' THEN
        RETURN NEW;
    END IF;
    display := coalesce(nullif(NEW.artist_name, ''), NEW.display_name);
    IF TG_OP = 'INSERT' OR NEW.artist_slug IS NULL
       OR display IS DISTINCT FROM coalesce(nullif(OLD.artist_name, ''), OLD.display_name) THEN
        NEW.artist_slug := make_artist_slug(display, NEW.id);
        -- Keep the old slug pointing at this artist so shared links still work.
        IF TG_OP = 'UPDATE' AND OLD.artist_slug IS NOT NULL AND OLD.artist_slug <> NEW.artist_slug THEN
            INSERT INTO artist_slug_aliases (slug, user_id) VALUES (OLD.artist_slug, NEW.id)
            ON CONFLICT (slug) DO NOTHING;
        END IF;
        -- Renaming back to an old name takes that slug back.
        DELETE FROM artist_slug_aliases WHERE slug = NEW.artist_slug AND user_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_artist_slug ON users;
CREATE TRIGGER trg_users_artist_slug
    BEFORE INSERT OR UPDATE OF artist_name, display_name, role ON users
    FOR EACH ROW EXECUTE FUNCTION users_set_artist_slug();

-- Backfill existing artists, oldest first so the earliest artist keeps the plain slug.
DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN SELECT id, coalesce(nullif(artist_name, ''), display_name) AS display
             FROM users WHERE role = 'artist' AND artist_slug IS NULL ORDER BY created_at ASC
    LOOP
        UPDATE users SET artist_slug = make_artist_slug(r.display, r.id) WHERE id = r.id;
    END LOOP;
END $$;

-- 087_artist_files.sql
--
-- Artist file library (artist feedback, 3 Nov 2026): an artist uploads many
-- model files at once into "My files", then picks from them when creating a
-- listing or adding models to one. Library objects live under the R2 prefix
-- library/. Picking a file copies it to a fresh raw/ key for the normal upload
-- flow, so a listing never shares an object with the library or another listing,
-- and deleting a library file can't break a listing.

CREATE TABLE IF NOT EXISTS artist_files (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    r2_key      VARCHAR(255) NOT NULL UNIQUE,
    file_name   VARCHAR(255) NOT NULL,
    folder      VARCHAR(500),
    size_bytes  BIGINT NOT NULL DEFAULT 0,
    use_count   INTEGER NOT NULL DEFAULT 0,
    last_used_at TIMESTAMP,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_artist_files_artist
    ON artist_files (artist_id, folder, file_name);

-- 089_library_models.sql
--
-- My files becomes a grid of models (Callum, 8 Dec 2026). An artist uploads a
-- ZIP (or folder/files); each subfolder becomes one model card holding its part
-- files. On the card they rename it, add a thumbnail and pick which file is the
-- preview, then "Create new listing" carries all of that into the listing form.
--
-- section = the upload it came from (ZIP or folder name), used to group cards.
-- thumbnail_key = PNG/JPEG/WebP under library-thumbs/ (set by routes/files.ts only).
-- preview_file_id = one of the model's own files, used only for the preview.

CREATE TABLE IF NOT EXISTS artist_library_models (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    artist_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name            VARCHAR(200) NOT NULL,
    section         VARCHAR(255),
    thumbnail_key   VARCHAR(255),
    preview_file_id UUID REFERENCES artist_files(id) ON DELETE SET NULL,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_artist_library_models_artist
    ON artist_library_models (artist_id, section, name);

ALTER TABLE artist_files
    ADD COLUMN IF NOT EXISTS model_id UUID REFERENCES artist_library_models(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_artist_files_model ON artist_files (model_id);

-- Files already in libraries: one model each (same id as the file), named after
-- the file, grouped under the top folder they were uploaded in.
INSERT INTO artist_library_models (id, artist_id, name, section, created_at)
SELECT f.id, f.artist_id,
       left(regexp_replace(f.file_name, '\.(stl|obj|3mf)$', '', 'i'), 200),
       nullif(split_part(coalesce(f.folder, ''), '/', 1), ''),
       f.created_at
  FROM artist_files f
 WHERE f.model_id IS NULL
ON CONFLICT (id) DO NOTHING;
UPDATE artist_files SET model_id = id WHERE model_id IS NULL;

-- 090_library_model_tags.sql
--
-- Tags on My files models (Callum, 8 Dec 2026): an artist who only sells, say,
-- WW2 28mm can tag a whole upload once on My files, and "Create new listing"
-- fills those tags in on the listing form.
--
-- tags = taxonomy tokens "facetSlug:termPath", the same form the listing form uses.
-- users.library_default_tags = tags added to every model the artist uploads from now on.

ALTER TABLE artist_library_models
    ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS library_default_tags TEXT[] NOT NULL DEFAULT '{}';
