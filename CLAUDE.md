# Artifact Armoury — project guide for Claude Code

A marketplace + 3D tabletop-terrain planner. Buyers browse/purchase 3D-printable
terrain models; a full-screen planner lets them lay out a table and push the
whole build into the cart. Sellers ("artists") upload STLs that are processed,
watermarked on download, and protected against re-upload.

## Working rules
- If my request is ambiguous, ask one clarifying question before doing anything.
- Preplan your tool calls, and group them in batches where it makes sense; wait for
  them all to return before reading any.
- Don't trust assumptions when verifiable information exists. Assess confidence
  before acting.
- Do not apologize — just fix it and tell me what changed.
- I commit and push from a VS Code terminal. Whenever you change files that need committing,
  print the commands in order: `cd` to the repo, `git add` with each file path listed explicitly,
  `git commit -m "..."`, then `git push origin main`.

## Stack (the real one — ignore any Ruby/Rails mentions in old docs)
- **Frontend:** React 18 + Vite 5 + TypeScript + Tailwind. 3D planner uses
  **Three.js 0.160 (vanilla, no R3F)** + Zustand, at
  `frontend/src/table-top-terrain-builder/` (route `/planner`).
- **Backend:** Node + Express + TypeScript, PostgreSQL (`pg`), Stripe (mockable).
- **Assets:** Cloudflare **R2** (S3-compatible) behind the CDN domain
  `assets.artifactplanner.com`.

## Live deployment (all separate services)
| Piece | Where | URL |
|---|---|---|
| Backend API | Railway (service root dir = `backend`) | `https://api.artifactarmoury.com` (custom domain; underlying Railway service is `confident-purpose`, still reachable at `https://confident-purpose-production-3e3f.up.railway.app`) |
| Postgres | Railway managed | (private, referenced via `${{Postgres.DATABASE_URL}}`) |
| Frontend | Cloudflare **Pages** (root dir = `frontend`, build `npm install && npm run build`, output `dist`) | `https://artifactarmoury.com` (custom domain, added ~2026-08-31; still reachable at `https://artifactarmoury-planner.pages.dev`) |
| Static assets | Cloudflare R2 bucket `artifact-armoury-assets` | `https://assets.artifactplanner.com` |
| Repo | GitHub `Artifact-Armory/artifactarmoury-planner` | deploys from **`main`** |

**To deploy: push to `main`.** Railway auto-redeploys the backend (runs
`npm run migrate` as its **Pre-Deploy Command**), and Cloudflare Pages
auto-rebuilds the frontend. There is **no Dockerfile** (Nixpacks/Railpack).

> The user runs all `git push` / terminal commands themselves — **always print
> the exact copy-paste command** (see memory `feedback-print-commands`). Pushing
> to `main` from here is also blocked by policy.

## Environment variables
**Backend (Railway):** `NODE_ENV=production`, `JWT_SECRET`, `DATABASE_URL=${{Postgres.DATABASE_URL}}`,
`ALLOWED_ORIGINS` (comma-sep, **exact match, no spaces/trailing slash** — must include `https://artifactarmoury.com`, and ideally the pages.dev origin too as a fallback),
`FRONTEND_URL`, `STRIPE_MOCK=false`, `PAYMENTS_ENABLED=true` (**flipped live 2026-08-31** — real
Stripe payments, real Connect payouts; a real test payment has gone through in production. Live
`STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` are set and the webhook is registered), `PRINT_FARM_PROVIDER=mock`,
`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PUBLIC_BASE_URL`,
and `WATERMARK_SECRET` (falls back to `JWT_SECRET` if unset). `REVENUE_START_AT` (default
`2026-10-17T00:00:00Z`): admin revenue totals/reports ignore orders created before it (pre-launch
test purchases); orders, downloads and artist earnings are unaffected. Do **not** set `PORT` or `DB_MOCK`.
Owner full-fidelity GLBs (041) are on by default; knobs are `FULL_GLB_ENABLED` (`false` disables),
`FULL_GLB_INLINE` (force the API server to drain the queue; defaults to on only when
`PROXY_BAKE_ENABLED` is off), `FULL_GLB_MAX_TRIS` (1M — a memory ceiling, ~1.1 KB RSS/triangle) and
`FULL_GLB_POSITION_BITS` (16).
**Frontend (Cloudflare Pages, baked in at build):** `VITE_API_BASE_URL` (backend URL),
`VITE_ASSET_BASE_URL=https://assets.artifactplanner.com`. Local values live in `frontend/.env`, `backend/.env` (gitignored; R2 keys are already in `backend/.env`).

## Local dev
- `cd backend && npm run dev` (runs in **`DB_MOCK=true`** mode → `db.query` returns
  `{rows:[]}` for everything, so routes doing `rows[0].x` crash — guard them).
- `cd frontend && npm run dev` (Vite on :3000). `npm run typecheck` in each project.
- Migrations: `backend/db/migrations/*.sql`, run by `scripts/migrate.ts` against
  `DATABASE_URL` (skipped when `DB_MOCK`). Current: **001–095**.

## Seller upload → anti-theft pipeline (built this session)
1. **Upload (async, preferred):** browser presigns (`POST /api/uploads/presign`,
   prefix `raw`) → PUTs STL straight to R2 → `POST /api/models/from-upload`
   creates a `processing` row and a **background job** (`processUploadedModel` in
   `routes/models.ts`) pulls it from R2 → SHA-256 dedup → **geometry fingerprint
   dedup** → `processSTL` + `generateGLB` → stores derived GLB → flips
   `processing_status` to `ready`/`failed`. Frontend `CreateModel.tsx` polls.
2. **Geometry fingerprint** (`services/fingerprint.ts`, **v2 since 2026-10-13**). Stored in
   `models.geometry_fingerprint` / `model_parts.geometry_fingerprint` (JSONB, ~3 KB). Never
   modifies the file. v1 (one D2 histogram, 16k random pairs) had sampling noise as big as the
   gap between different models — a tank turret "matched" a house — so rejection was switched
   off on 2026-10-12. v2 measures **five** rotation/translation/scale/mirror-invariant things from
   131k stratified surface samples: exact principal-moment ratios (`eig`), centroid-distance
   (`d1`), pair-distance from 8.4M pairs (`d2`), per-principal-axis profiles (`axes`, swapped for
   in-plane radius when two moments are within 10% — square/round towers have arbitrary axes) and
   spherical-harmonic energies l=1..8 in 8 radial shells (`sh`). **Score = max over components of
   distance / `COMPONENT_TOLERANCE`; match when ≤ 1** (`FINGERPRINT_MATCH_SCORE` overrides; the old
   `FINGERPRINT_MATCH_THRESHOLD` / `_COMPACTNESS_TOLERANCE` are no longer read). Rejection is **ON**
   again (`GEOMETRY_DEDUP_ENABLED=false` turns it off; it then still logs).
   - **Calibrated on 49 real STLs** (`npm run test:fingerprint -- <dirs>`): rotate+mirror+rescale+
     shuffle, 4× re-mesh, 0.02 mm quantised re-export, 0.01 mm jitter and 50% decimation all score
     ≤ 0.68; the closest pair of **different artists'** models scored **4.22**; the closest
     same-artist variants (turret with vs without hatch) 1.89. Mirror images match by design.
     Not caught: 25%-decimating a low-poly piece (1 of 49), and anything that adds/removes real
     geometry (supports, a base, splitting into parts) — those change the shape.
   - Binary STLs are read straight into a Float32Array (detected by size, not the "solid" prefix),
     so fingerprinting no longer builds parseSTL's object graph; ~0.5–1 s per model.
   - **v1 and v2 can't be compared.** The **worker upgrades old fingerprints itself**
     (`services/fingerprintUpgrade.ts`): lowest priority, one file per idle cycle, only when the
     ingest/bake/full-GLB queues are empty, fingerprinted in the isolated child. The supervisor's
     `hasClaimableWork` counts stale rows so it starts the job process. Only rows that already have a
     fingerprint are touched; a file that fails (missing from R2, unparseable) gets `upgradeFailedAt`
     in its old JSON and is skipped. `FINGERPRINT_UPGRADE_ENABLED=false` turns it off. Built because
     `railway run npm run backfill:fingerprints` (laptop script, still there, retries failed rows)
     couldn't reach the DB proxy from the office network on 2026-10-13. Not-yet-upgraded models count
     as `incomparable` in the dedup log and can't block anything. Progress check:
     `SELECT geometry_fingerprint->>'v' AS v, COUNT(*) FROM models GROUP BY 1`.
   - `findGeometryDuplicate` logs `Geometry dedup check {closestScore, closestDistances, incomparable,
     matched}` on every upload. Failed dedup does **not** store a fingerprint, so rejected uploads
     never become match candidates.
   - **SILENT REVIEW FOR ALL FINGERPRINT MATCHES (2026-10-18) — supersedes the rejection and the
     real-subject gate below.** The fingerprint false-positived, so a geometry match against another
     artist is **never rejected any more, for any upload**: `findGeometryDuplicate` always queues a
     `geometry_match_reviews` row + notifies admins (`admin.geometry_review`) and returns
     `foreign: null`. **The artist is told nothing** (no notification, no `processing_error`); they only
     hear if an admin rejects (take down + reason). The ticket page `/admin/similar-models` shows both
     models' thumbnails side by side; Approve = `clear`, Reject = `take_down`. SHA-256 byte-identical
     files are still rejected outright. The callers' `if (geoDup.foreign)` reject branches and
     `duplicateMessage('geometry')` are now unreachable (kept as a fallback). The "real-world subject"
     checkbox no longer changes behaviour — its helper text still describes the old flow and tells
     artists a copy check exists; remove or reword it if the check should stay invisible.
     **Untested against a real Postgres** (DB_MOCK) — verify on deploy by uploading a near-duplicate.
   - **Real-world subjects (migration 072, 2026-10-13).** *(Gate removed 2026-10-18, see above.)* Two artists modelling the same real tank /
     plane / ship / building can legitimately match. The upload form (and Edit page) has a
     "Scale model of a real-world subject" checkbox → `models.is_real_subject`. When such a model
     matches **another artist's** model, `findGeometryDuplicate` does NOT reject: it writes a
     `geometry_match_reviews` row (one open row per upload+matched pair, score + distances + which
     file), notifies admins (`admin.geometry_review`) and lets the upload go live. Admins decide at
     **`/admin/similar-models`** (`AdminGeometryReviews.tsx`, `GET/PATCH /api/admin/geometry-reviews`):
     *clear* (stays live) or *take down* (needs a 10+ char reason; archives the model, voids un-paid
     earnings via `reverseEarningsForModel`, notifies the artist with the reason — refunds go through the
     normal moderation flow). Only the **uploader's** flag counts (old models all default false, so
     requiring both sides would have blocked every honest historical upload). A byte-identical file
     (SHA-256) is still rejected outright. A thief can tick the box, which is exactly why every
     exemption lands in front of an admin. The rejection message for a geometry duplicate now tells
     the artist about the checkbox. **Untested against a real Postgres** (DB_MOCK) — verify on deploy.
3. **Watermark** (`services/watermark.ts`): AES-256-GCM payload (modelId+buyerId+
   orderId) written into the binary STL's ignored **80-byte header** — traces a
   leaked file to the exact buyer by decrypting the header alone; **geometry
   bytes 84+ are untouched**; forged headers fail the GCM auth tag.
4. **Download** `GET /api/models/:id/download`: entitlement = artist OR buyer with
   a `succeeded` order (`order_items` ⋈ `orders`); streams the STL from R2
   stamping the watermark header on the fly (backpressure, low memory). Frontend
   "Download STL" button on `ModelDetails.tsx` fetches it as a blob.
5. **Purchase (mock):** `POST /orders` → `POST /orders/:id/confirm`; the Stripe
   mock returns `succeeded`, so a test purchase completes without real payment.

## Pricing model — DIGITAL STL ONLY + BUNDLES (built 2026-07-03)
The marketplace sells **digital STL downloads only** for now (print-and-ship is a
later feature). Consequences, all built this session (migration **008**):
- **Every model is `fulfillment_type='stl'`.** Default flipped to `'stl'` and all
  existing rows migrated; the create-model form no longer asks (both create routes
  in `routes/models.ts` hard-insert `'stl'`; the frontend fulfilment `<select>` is
  gone). `transformers.ts` defaults to `'stl'`.
- **Buy once per customer.** `POST /api/orders` now takes `items:[{modelId}|{bundleId}]`,
  requires a signed-in user, has **no shipping** (order shipping_* columns made
  nullable), sets `fulfillment_status='delivered'` on confirm and **does not** submit
  to the print farm. It rejects re-buying a model you already own (a bundle is only
  rejected if you own **every** model in it). New **`GET /api/orders/entitlements`**
  → `{modelIds}` drives the UI (Download vs Add-to-cart). Download entitlement +
  per-buyer watermark path are unchanged.
- **Mock checkout is now real** (`pages/Checkout.tsx`, was a stub): cart → create
  order → confirm (mock Stripe returns `succeeded`) → downloads unlock. `ordersApi`
  was realigned to the actual backend routes (the old `/payment-intent`,
  `/confirm-payment`, `/receipt`, `/invoice` calls were dead).
- **Cart generalised** (`store/cartStore.ts`) to `{kind:'model'|'bundle', id, …}`,
  **own-once (no quantity)**, dedupe key `kind:id`, persist **version 3** (migrates old
  `{modelId,quantity}` lines). Updated `CartDrawer`, `ModelCard`, `ModelDetails`, and
  the planner's `addLayoutToShopCart` (now adds each unique model once — you buy the
  STL once and print any number).
- **Bundles** = an artist groups several of **their own** models under one name + one
  price; buying grants download of each STL. Tables `bundles` + `bundle_items`
  (schema.sql + 008); `order_items` gained `bundle_id`/`bundle_name`. A bundle purchase
  **expands into one `order_items` row per constituent model** (price split across
  models proportional to `base_price`, remainder to the last), so per-model entitlement
  + watermark "just work". Backend `routes/bundles.ts` (CRUD + publish/unpublish;
  publish needs ≥2 models, thumbnail, desc≥20, price>0) mounted at `/api/bundles`.
  Frontend: `api/endpoints/bundles.ts`, artist `ArtistBundles`/`CreateBundle`/`EditBundle`
  (+ `BundleForm`, model multiselect, thumbnail via the presign path — avoids the latent
  `/models/:id/thumbnail` bug), public `pages/BundleDetails.tsx` at `/bundles/:id`,
  "My Bundles" nav in `DashboardLayout`, routes in `app.tsx`. Both projects typecheck clean.
- **Bundles marketplace + planner surfacing (built 2026-07-03):** a public **Bundles**
  browse page at `/bundles` (`pages/Bundles.tsx`, grid of published bundles → `/bundles/:id`)
  with a **"Bundles" nav link** in `Header` (desktop + mobile). Only **published** bundles
  appear anywhere public — a draft bundle shows only in the artist's `/artist/bundles`. The
  public `GET /api/bundles` list includes each bundle's members. In the **planner**, "My
  items" now also shows an **artist's own** published bundles (compare `bundle.artistId` to
  the signed-in user), on top of owned + basket ones — so a creator sees their bundle without
  buying it. Print-farm/"order a print" is deferred by design.
- **Planner price is buy-once (fixed 2026-07-03):** the "Your build" BOM used to multiply a
  model's price by how many copies were on the table. Digital STLs are bought **once** (print
  any number), so `bom.total` now sums each unique model's price a single time and each row
  shows `£price` with `×N` as a piece count only (`ui/App.tsx`). (`core/pricing.ts` is legacy
  print-cost maths and isn't used for this total.)
- **Planner palette has TWO tabs now (built 2026-07-03):** *Catalogue* (all published
  models, as before) and ***My items*** = the models/bundles the user **owns or has in
  their shop basket**. Bundles render as **expandable group tiles** (click to reveal the
  member models, each individually placeable) so a buyer sees them grouped *and*
  separately. **Placing a Catalogue model auto-adds it to the shop basket** (so it shows
  under My items) via `store.addPlacedModelToShopCart(assetId)` called from `addInstance`
  — it's **bundle-aware** (skips models you own, already have, or that are covered by an
  owned/in-cart bundle, so checkout's "appears more than once" guard never trips) and adds
  with `cartStore.addItem(item, /*openDrawer*/ false)` so the shop drawer doesn't pop over
  the planner. Data: `loadAssetCatalogue` now also loads `bundlesApi.list()` (public list
  now includes member `models`) + `ordersApi.getEntitlements()` (now returns
  `{modelIds, bundleIds}`) into store `bundles`/`ownedModelIds`/`ownedBundleIds`.
  UI in `ui/App.tsx` (`paletteTab`, `expandedBundles`, `renderModelTile`), styles
  `tb-palette-tabs`/`tb-tab`/`tb-bundle`/`tb-chev`/`tb-pill.bundle`. `getEntitlements` now
  returns `{models,bundles}` Sets — `ModelDetails`/`BundleDetails` updated accordingly.
  **Restored 2026-10-05:** auto-add had silently been removed from `addInstance` (a stale
  comment said "buying is an explicit action") while this file and the Basket tab still
  described it, and the planner tour said the opposite. `addPlacedModelToShopCart` is back in
  `state/store.ts` (also skips read-only showcases, demo/non-UUID assets and your own models),
  and the tour step (`components/help/tourSteps.ts`), Basket tab tooltip and empty-basket text
  now say placing adds to the basket. "Add all to basket" still exists. `planner-lab` untouched.
  Typechecks; not exercised in a browser.

## Multi-part "set" models (built 2026-07-03, migration 009)
A single piece of terrain can be **several STL files** (e.g. Gothic Ruin = 4 parts, or
one STL per floor). A model now optionally carries **extra parts**: **one listing, one
price, one purchase**, download = a **ZIP of all parts** (each watermarked), and in the
planner **each part is individually placeable**, grouped under a **SET** tile (reusing the
bundle group UI). Distinct from a **bundle** (which groups *independently-listed* models).
- **Schema (009 + schema.sql):** `models.part_count` (1 = ordinary model); the model's own
  `stl_file_path`/`glb_file_path`/dims are **part 1 (primary)**; extra parts live in new
  `model_parts` (per-part stl/glb/dims/file_hash/geometry_fingerprint/status/order).
- **Upload:** `POST /from-upload` accepts `parts:[{rawKey,filename,name?}]` (each its own
  presigned `raw/` upload); `processUploadedModel` processes the primary then
  `processModelParts` (per-part GLB via `convertSTLtoGLBPure` + fingerprint dedup + dims).
  The model stays `processing` until **all** parts are ready. `findGeometryDuplicate` now
  scans **`model_parts` too**, so a stolen file re-uploaded as a "part" is still caught.
  CreateModel.tsx has an "Extra parts (optional)" multi-file input.
- **Download (`GET /:id/download`):** if `part_count>1` → streams a **ZIP** (`archiver` dep,
  added) of the primary + each part, each run through `watermarkedSTLBuffer`. Single-STL
  models unchanged. Entitlement is still per **model**.
- **Marketplace:** `GET /:id` returns `part_count` + a `parts` array; `ModelDetails.tsx`
  shows a **"SET · N parts"** badge, the part list, and a "Download ZIP (N parts)" button.
  `browse.searchModels` exposes `part_count`. Multi-part models still show as one product card.
- **Planner:** new `GET /api/models/sets` → published multi-part models + parts. The planner
  **excludes multi-part models from the flat Catalogue** (`loadAssetsFromAPI` filters
  `partCount>1`) and instead `loadSetsFromAPI` (`core/assets.ts`) registers **each part as a
  placeable asset** (primary asset id = modelId; extras = `part:<partId>`; mm→m aabb,
  `scaleToFit`). Store holds `sets`/`setPartAssets`; "My items" renders bundles + sets as one
  expandable group list (`SET` vs `BUNDLE` pill), gated on the parent **model** owned/in-basket/own.
  Placing a part → `addPlacedModelToShopCart` adds the **parent model** once (buy-once). Only
  the **primary** part carries the price so the "Your build" total counts a set once (extras £0).
- **One line per set (fixed 2026-10-12):** the planner's Table list used to show a priced primary
  row plus a £0 row per extra part, and "Add all to basket" pushed every part into the shop cart as
  its own £0 `part:<id>` line. Now the BOM (`ui/App.tsx`) folds a set's placed parts into one `SET`
  row at the set's price (×N = pieces placed), and add-all uses the same `addModelForAssetToCart()`
  helper as auto-add (`state/store.ts`), which maps a part to its parent model. Cart persist is
  **version 4**, which drops stale `part:` lines from saved baskets. Typechecks; not browser-tested.

## Grouped listings — several named models in one product (built 2026-08-23, migration 038)
An artist selling a **"Small Village"** (a Village Tower of 3 parts, a Tavern of 2, a Well of 1)
lists it **once, at one price**. On top of 009's flat part list, every file now belongs to a
named **component** ("included model"):
- **Schema (038 + schema.sql):** `model_parts.group_index` (0 = the component that owns the
  model's own primary STL; 1..N added after it) + `model_parts.group_name`, and
  `models.primary_group_name` (name of component 0; **NULL = ungrouped**, i.e. a plain single
  model or a flat 009-style set — old rows keep working untouched).
- **Upload UI (`CreateModel.tsx`):** the old "Model file" + "Extra parts" inputs are replaced by a
  **component list** — each block has a name ("Village Tower") and takes **multiple part files**,
  with an **"Add another model"** button below. First file of the first block = the primary. Names
  are required as soon as there's more than one component. One progress bar spans **all** files
  ("Uploading… 40% · tower-roof.stl — file 4 of 11").
- **API:** `POST /from-upload` takes `primaryGroupName` plus `groupIndex`/`groupName` per part.
  Caps: `MAX_EXTRA_PARTS` 60 (was 20), `MAX_COMPONENTS` 20. Default part names count **within**
  their component. `GET /:id` and `GET /sets` return `group_index`/`group_name` +
  `primary_group_name`.
- **Download ZIP** nests each component in its **own folder** (`village-tower/roof.stl`) when the
  listing is grouped; ungrouped sets stay flat. Entry names are de-duplicated, since two
  components may legitimately reuse a part name.
- **Product page** shows `GROUP · N models` with a per-component breakdown (plain sets keep the
  old `SET · N parts` list). **Planner** labels a part by its component ("Village Tower — Roof")
  instead of the listing name; parts still sit flat under one SET tile (nested palette = follow-up).

## Upload failures are now told to the artist (2026-08-23)
Processing runs in the background *after* the artist has left the upload form, so a rejection
only ever landed in `models.processing_error` and was never shown — the model just sat there
with no preview (hit live: a 7-part "Houses" upload was rejected as a duplicate and the seller
was told nothing). Fixed on three fronts:
- **Notification on every failure.** `markModelFailed()` (the single choke point for upload-time
  rejections) and `failJob()` in `proxyBake/queue.ts` (permanent bake failures) both now
  `createNotification({type:'model.upload_failed'})` to the artist, with the reason in the body
  and a link to `/artist/models`. The bell renders title/body generically, so no UI work needed.
- **My Models shows the reason** (`ArtistModels.tsx`), not a bare "Preview failed" pill: the row
  gets a red block with `processingError` + advice, and the badge reads **Rejected** vs
  **Upload failed**. `publishBlocker()` returns the real reason — it used to say "re-upload this
  model", which is actively wrong for a duplicate (re-uploading fails identically).
  `isDuplicateRejection()` matches both the new and the pre-2026-08-23 wordings.
- **Duplicate messages are clearer and don't leak.** Dedup scans *every* artist's models
  (that's the anti-theft point), but the old message pasted the clashing model's **name** into
  the error — handing a stranger another artist's listing name, and reading as gibberish
  ("matches \"Model 2\"") to someone who's never seen it. `duplicateMessage()` now names the
  model **only when the uploader owns it** (where it's actually actionable) and otherwise says
  "already on the marketplace"; part rejections name **which file** clashed.
- **The artist is now exempt from dedup (migration 039).** Dedup exists to stop THEFT, so it
  only rejects a match against **another artist**. An artist may upload the same file as many
  times as they like — that's how a piece gets sold **individually and inside a set**. This
  required dropping the **UNIQUE constraint on `models.file_hash`** (from schema.sql's inline
  `UNIQUE` *and* migration 006's unique index — 039 drops both and re-creates a plain index),
  or the second upload would have died on a constraint violation instead.
  `findGeometryDuplicate(fp, excludeId, uploaderId)` now returns `{foreign, own}` and **foreign
  always wins**, so a file matching both the uploader's model and a stranger's is still
  rejected. Applied at all four dedup sites (direct upload, parts, new-version replace, legacy
  multipart create). Self-matches are collected and roll up into **one** informational
  notification per upload (`model.duplicate_allowed`) — an accidental double upload is now
  otherwise invisible. `duplicateMessage()` lost its "your own model" branch as unreachable.
  `npm run test:stage4` still passes (it exercises the fingerprint maths directly).

## PayPal at checkout (built 2026-08-25)
PayPal is accepted **through Stripe**, not as a second processor: same PaymentIntent, same
webhook, same settlement, same Connect payouts — one integration instead of two reconciliation
paths. `automatic_payment_methods` already surfaces every method enabled on the account, so the
Payment Element grows a PayPal tab on its own.
- **Still required, and only you can do it:** activate PayPal in the Stripe Dashboard
  (Settings → Payment methods). **Marketplaces on Connect must submit the onboarding request
  first** — until that's approved the tab will not appear, however correct the code is.
- **`return_url` was the real code change.** Cards settle in place under
  `redirect: 'if_required'`, but PayPal always hands off to a hosted approval page; without a
  `return_url` Stripe *rejects the confirm* rather than degrading. `Checkout.tsx` now passes
  `/checkout?order=<id>` and handles the come-back leg (Stripe appends `payment_intent` +
  `redirect_status`), because no in-page `confirmPayment` promise survives the round trip.
- **StrictMode gotcha, cost an hour:** the page mounts → unmounts → mounts, so state set by the
  first mount is thrown away, and `setSearchParams` (a router navigation) causes *another*
  remount that did the same. Fixed by stripping the query with `window.history.replaceState`
  (no popstate → React Router never sees it) and memoising the confirm **promise** at module
  scope in `returnConfirms`, so one request goes out and every mount subscribes to it. A ref
  guard does NOT work here — refs die with the discarded mount. Verified: one `/confirm` call.
- **`orders.payment_method`** (already CHECK'd to `'stripe'|'paypal'`) is now actually written.
  It's read **off the PaymentIntent**, never trusted from the client, since the buyer can switch
  method inside the Payment Element after the order row exists. NB `payment_method_types` is
  **not** a usable signal — with automatic methods it lists everything enabled on the account,
  so `[0]` would relabel card orders as PayPal; `paymentMethodOf()` reads the attached
  PaymentMethod (webhooks arrive unexpanded, hence `resolvePaymentMethod()` re-fetches).
- **Async settlement handled:** a `processing` intent no longer 500s or unlocks downloads — the
  order is marked `processing` and a "Payment processing" screen tells the buyer their files
  will appear once it clears. The webhook finishes the order.
- **Confirm is now idempotent.** Redirect returns make double-confirm genuinely reachable
  (reload the return URL, or the webhook racing the request). The claim is atomic —
  `UPDATE … WHERE id=$1 AND payment_status <> 'succeeded'` — and only the request that actually
  claims the row sends the receipt and counts the sale.
- **Test checkout** gained a Card / PayPal toggle (mock intent ids carry `_paypal`) so the path
  is exercisable without live keys. Live mode shows no picker — Stripe renders its own tabs.
- Verified in-browser on the mock path: toggle flips, cancelled-return shows its message and
  keeps the cart, confirm fires exactly once and surfaces the backend's response.

## Tax-inclusive pricing (built 2026-08-25, migration 040)
Buyers now see the price they will actually pay, from the first product card. Artist
prices are **NET**; the buyer picks their country and every buyer-facing surface renders
**net + that country's VAT**. Nothing new appears at checkout — the panel there only
*breaks out* tax the buyer has been looking at all along.
- **Artist earnings are untouched.** `order_items.unit_price` stays net and commission is
  still computed on net, so payouts and the earnings ledger are unaffected. Tax lives at
  the order level only (`orders.tax` + new `tax_country` / `tax_rate`, snapshotted because
  rates change and a historical order must report what was charged).
- **Rates live in the backend** (`services/vat.ts`, served by `GET /api/tax/countries`), so a
  rate change ships with a backend deploy and the storefront can't disagree with the charge.
  UK + EU-27 standard rates; everywhere else is zero-rated. **These need verifying before
  launch and re-checking periodically** — the real fix is Stripe Tax (~0.5%/txn), which the
  single `rateFor()` lookup is shaped to be swapped for.
- **Frontend:** `store/taxStore.ts` (persisted country, guessed from browser locale, never
  overriding an explicit choice), `components/common/CountrySelect.tsx` (header + checkout).
  `PriceDisplay` is where net becomes gross, which is why every buyer-facing price routes
  through it. **Artist/admin screens deliberately do NOT** — they show net, which is what an
  artist earns on. Cart drawer's "Taxes calculated at checkout" line is gone; it now states
  the VAT-inclusive total.
- **TWO money bugs were caught by testing, both would have shipped silently:**
  1. *Displayed ≠ charged.* The frontend grossed up in one step, the backend added a
     separately rounded VAT line — they disagreed by **1p on floating-point ties** (at 25%
     VAT a £4.10 model displayed £5.13, charged £5.12). Both now work in **integer pence**
     with the same expression. `grossFromNet`/`vatFromNet` in taxStore.ts and `vatPenceOn`
     in vat.ts **must be changed together**.
  2. *Baskets didn't add up.* VAT on the basket total ≠ sum of per-line VAT: lines of £5.13
     + £0.73 displayed against a £5.85 total. VAT is now charged **per cart line, then
     summed** (`vatOnLines` / `grossFromLines`), so the visible lines always reach the
     total. A bundle is **one** line at its own price, even though it expands into several
     `order_items`.
- **`npm run test:vat`** (`scripts/test-vat-parity.ts`) guards both: 2M price/country
  combinations + 160k multi-line baskets, asserting displayed == charged, the breakdown
  reconciles, and the lines sum to the total. Run it after touching either rounding path.
- Verified in-browser: header picker auto-detects locale, switching country re-prices the
  whole basket live (GB 20% → HU 27% → US 0%), and the previously-mismatching Swedish case
  now displays exactly what the backend charges.
- **Still open:** EU VAT needs **two pieces of non-contradictory location evidence** — a
  self-declared dropdown is not enough on its own. The card/PayPal country from Stripe is
  the natural second piece and isn't wired up yet.

## VAT: we are the deemed supplier, and that is not escapable
Worth knowing before pricing decisions. Under EU/UK platform rules (Art. 9a of Implementing
Reg. 282/2011) the presumption that the *platform* supplies the customer is **irrebuttable** if
the platform sets the T&Cs, authorises the charge, **or** authorises delivery. We do all three —
and delivery control is the watermarking pipeline itself, so it can't be given up. Consequence:
VAT is owed on the **full price the buyer pays**, not on our commission, with **no threshold**
for EU B2C digital sales (non-Union OSS registration from the first sale; the €10k threshold is
for EU-established sellers, not UK ones). **The pricing side of this is now built** — see
"Tax-inclusive pricing" above: listed prices are net, destination VAT is added at checkout, and
commission is computed on the net. What remains is not code: **OSS registration and filing**,
and verifying the rate table. **Get an accountant on this before launch.**
Note Stripe *direct charges* (`application_fee_amount`, artist as merchant of record) is the
only structural alternative, and it's a bad trade here: a 3-artist cart becomes 3 charges = 3×
the fixed fee, disputes land on artists, and it still may not escape the delivery-control test.

## Owner full-fidelity GLB in the planner (built 2026-08-26, migration 041)
The GLB the planner draws is a **preview proxy**: decimated to `PREVIEW_TARGET_TRIS` and,
on the bake path, carrying an embossed watermark round the model's base — deliberately
useless on a print bed. Someone who has **bought** the model already holds the STL, so
there is nothing left to protect them from: they now get the real mesh instead.
- **Second, independent pipeline.** `full_glb_jobs` (041) is a separate queue from
  `proxy_bake_jobs` and **never touches `models.processing_status`** — a model goes
  `ready`, and the artist leaves the upload form, on exactly the schedule it did before.
  A late/failed/skipped owner build just means the buyer keeps seeing the proxy, i.e. the
  pre-041 behaviour, so a failure notifies **nobody** (unlike a failed preview bake, which
  leaves a listing with no picture and must reach the artist).
- **Who builds it.** The bake worker drains this queue too, but **strictly second** — only
  when no preview bake is waiting, so an owner backlog can never delay an artist's preview.
  The build is pure Node (no Blender); it lives in the worker to keep its CPU off the web
  dyno. With no worker deployed, `services/fullGlb/inline.ts` drains it in the API server
  instead (default ON only when `PROXY_BAKE_ENABLED` is off), so switching the worker off
  degrades this to "slower", not "silently dead".
- **What "owner GLB" means (revised 2026-08-31 — see follow-up note below).**
  `convertSTLtoGLBFull` (fileProcessor.ts) is the preview converter with the watermark
  removed and its decimation made much lighter: **no `simplify()` at all** unless the
  source is denser than `OWNER_GLB_TARGET_TRIS` (default **3× `PREVIEW_TARGET_TRIS`**,
  i.e. 240k), in which case it's trimmed toward that budget at a **much tighter error**
  (`FULL_GLB_SIMPLIFY_ERROR`, default 0.001 vs the preview's 0.004). Most listings never
  approach the budget and pass through with every triangle intact. `weld()` merges only
  *bitwise-identical* vertices, so positions are untouched by it; crease normals are
  rebuilt at the same 45° as the preview so an owner's model doesn't suddenly shade
  differently from the one they were looking at before they bought it. Draco is the other
  approximation and POSITION is raised to **16 bits** (`FULL_GLB_POSITION_BITS`)
  ≈ 4.6 µm on a 300 mm model. **The STL the buyer downloads is untouched by all of it.**
- **One URL, two variants.** `GET /api/models/:id/preview.glb` (and `/parts/:partId/…`)
  now serves the owner copy when the viewer is entitled — artist, admin, or a buyer with a
  `succeeded` order, the same rule as `/:id/download`. Keeping it on one URL puts the
  entitlement decision on the server and means the planner needs **no ownership logic at
  load time** (which matters: `loadAssetCatalogue` registers assets *before* it fetches
  entitlements). `?variant=preview` forces the proxy. **No frontend change was needed.**
- **Cache lifetime dropped 3600s → 300s** on that route, with an ETag. The response is now
  viewer-dependent, so an hour-long cache would keep serving the proxy to someone who just
  bought the model. It can't go to `no-cache`: `previewRateLimit` is 150 requests / 15 min
  and a planner load is dozens of them, so reload bursts must still hit the browser cache.
- **The R2 key is random on purpose.** The bucket is public through the CDN and model ids
  are public, so `previews/<modelId>/full.glb` would have been a free, un-watermarked,
  full-resolution copy of every paid mesh. Keys are `owner-glb/<modelId>/<leaf>-<16 random
  bytes>.glb`, live only in `models.full_glb_path` / `model_parts.full_glb_path`, and are
  **never returned by any API** (not even in the ETag, which hashes them). Don't "helpfully"
  expose that column. Locking the bucket down is still the proper fix.
- **Backfill is required after deploying.** 041 only enqueues on new uploads and file-version
  replacements, so the existing catalogue would sit at `full_glb_status = NULL` forever:
  `railway run npm run backfill:full-glb -- --dry-run`, then without the flag. It queues
  most-sold-first and is safe to re-run.
- **`npm run test:fullglb`** proves the claim against the real service fn: on a mesh over
  the owner budget, the GLB decodes to no more than that budget (and to the exact source
  count when under it); the owner mesh stays meaningfully denser than the public preview;
  and the bbox survives decimation + Draco (0.00365% drift on a 307k-tri fixture, decimated
  to 240k → 4.70 MB).
- **Untested against a real Postgres:** there is no local DB (dev is `DB_MOCK`), so migration
  041 and the queue SQL have not actually been executed. Watch the first Railway deploy.
- **`FULL_GLB_MAX_TRIS` is a MEMORY ceiling, and the guard runs before conversion.**
  Measured peak RSS of the real pipeline: **307k tris → 419 MB, 614k → 704 MB, 1.23M →
  1318 MB** — about **1.1 KB of RSS per source triangle**, near-linear, at only ~8.6s even
  at 1.23M. So time isn't the constraint, memory is. Default is **1M ≈ 1.1 GB peak**; size it
  to whatever is building (the bake worker, or the API server itself when the inline drainer
  is on, where a 1 GB spike is far worse). The cap is checked from the **binary STL header**
  before anything is parsed — checking it after conversion, which the first cut did, guards
  nothing: the OOM happens *during* the conversion, the container dies mid-job, the row sits
  `running` until the stale lock expires, and the retry OOMs identically — which would take
  out the preview bakes this queue is supposed to stay out of the way of.
- **Known cost, accepted:** even a lightly-decimated dense mesh is heavier to raster than
  the public preview. Instancing shares the geometry, so N copies of one piece cost one
  upload, but an owner filling a table with many outlier-dense models will still see more
  framerate cost than a non-owner viewing the same table.

### Owner GLB given a light decimation budget (2026-08-31)
Originally this pipeline applied **zero** decimation regardless of source size — a genuine
"every triangle" full-fidelity copy. That meant an artist who uploaded a very dense mesh (up
toward the `FULL_GLB_MAX_TRIS` memory ceiling, ~1M tris) handed every owner of it the full
weight on their planner table, with no ceiling on the render cost. Changed so the owner tier
is now **capped at `OWNER_GLB_TARGET_TRIS`** (default 3× the public preview's budget) and only
decimated at all above that — using the same `weld → simplify → crease-normals → weld/dedup`
shape as the preview converter, just with a far tighter error bound (`FULL_GLB_SIMPLIFY_ERROR`,
default 0.001 vs the preview's 0.004) so the trim is close to invisible. **No watermark either
way** — that was already true and is unaffected. The overwhelming majority of listings are
still well under the new budget and get literally unchanged, full-fidelity treatment; this only
bites the outlier dense uploads that were the actual framerate risk. `FullGlbResult` /
`FullGlbBuildResult` now carry both `triangles` (what was actually written) and
`sourceTriangles` (the pre-decimation STL count) — the `FULL_GLB_MAX_TRIS` memory-ceiling check
in `build.ts`'s ASCII-STL backstop is checked against `sourceTriangles` (the number that
actually drove peak RSS), not the post-decimation count. `npm run test:fullglb` updated and
re-verified against the real `sandbags.stl` fixture (307k → 240k tris, 0.00365% bbox drift).
Backward compatible: an artist's existing owner GLBs stay as they are until the model is
re-uploaded / gets a new file version (or a backfill script is run) — nothing re-triggers a
rebuild on its own.

## On-screen PREVIEW watermark REMOVED from the planner (2026-08-30)
`scene/previewWatermark.ts` blended a tiled "ARTIFACT ARMOURY · PREVIEW" mark, in screen space,
over every marketplace piece the viewer didn't own. **It is gone** — file deleted, along with
`InstancedScene.setWatermarkPredicate`/`shouldWatermark` and the predicate wired up in
`ThreeStage.tsx`. Rationale: it duplicated protection the geometry already carries (the bake
emboss, the decimation, the stripped interior/underside faces that make a ripped proxy
unprintable) and the per-buyer AES watermark in the STL header, while making the planner look
worse than the product it sells. **No claim anywhere depended on it** — `CreatorProtection.tsx`
promises the proxy is *unprintable*, never that it is visibly marked, so that page stayed true
as written; check it again before reinstating or removing any other protection.

## Interior-face guard tightened 0.5 → 0.05 (2026-10-15)
The bake's poison-pill step deletes whatever Blender's `select_interior_faces()` calls interior,
skipping the delete only if it exceeds `interiorFaceMaxDeleteFrac`. At 0.5 a misfire stripped the
roof, ring mount and gunner off "Bunker Tobruk Regelbau 58c" (26% of the proxy) and 44% off
"Bunker Regelbau 611", both reporting success; every other listing's genuine run was ≤1.3%. Now
0.05 (defaults JSON + the `bake_proxy.py` fallback). Above it the step is skipped and the base-face
deletion alone keeps the proxy unprintable. Only affects new bakes — re-bake damaged models
(`/admin/queues` → Rebake). Spot misfires: `proxy_report.deletedInteriorFaces / proxyTriangles`.

## Debris cleanup was deleting real bodies — turrets lost from public previews (2026-11-04)
`remove_boolean_debris` (`bake_proxy.py`) separates the proxy into loose islands and keeps the largest.
When Blender left a SMALLER island on the original object (it depends on vertex order), the code swapped
the largest island's mesh in and threw the original island away unclassified. TCR Designs' assembled
tanks (turret first in the file) lost the whole turret from the public proxy (Tiger I H1, Panther G, Easy
Eight, Panzer I, Panzer II); owner GLBs were fine. The displaced island is now classified like any other
piece (kept if above the debris floor). Debris removal, emboss and poison pills are unchanged. Only
affects new bakes: re-bake affected models from `/admin/queues` → Re-bake a model.

## Proxy normal maps were blank — UV margin fix (2026-10-15)
Every decimated proxy's UVs had collapsed to ~0 area, so the baked normal map carried nothing and
decimation loss was never baked back in (live Tiger: 348k tris covering 0.00% of its map; same on the
Stryker, SU-76, Tobruk, markers, an August upload). Cause: `pack_islands(margin=0.02)` in Blender's
default SCALED mode, against thousands of islands. `unwrap()` now uses `margin_method='FRACTION'` with
`uvIslandMarginPx` (2 texels, replaces `uvIslandMargin`). Turret coverage 0.55% → 36%. Side effect: the
normal-map PNG now holds detail, ~69 KB → ~6.5 MB, so a re-baked dense proxy grows by about that much.
Only new/re-baked proxies change.

**Proxy decimation moved to meshoptimizer (same day).** Even at 1M, Blender's DECIMATE(COLLAPSE)
left the Tiger I's road wheels and tracks shredded, while meshopt at 240k (the owner-GLB path) was
hard to tell from the source. Blender's 0.05 mm `weldMergeDistanceMm` also merged that 5.12M-tri STL
down to 1.91M before decimating. Now `services/proxyBake/meshoptProxy.ts` decimates a **binary STL**
in Node (exact-position weld, `MeshoptSimplifier.simplify`, budget from the same formula as
`compute_adaptive_budget` — keep them in step) and passes it to `bake_proxy.py` as `--proxy-input`;
`make_proxy` then imports it instead of decimating (`remeshStrategy` = `meshopt` in the report, plus
`report.meshoptProxy`). Unwrap, normal/AO bake from the full source, emboss and poison pills are
unchanged. Config: `proxyDecimator` (`meshopt` | `blender`), `proxyMeshoptError` (0.01). ASCII STL,
OBJ, `voxel` and a failed meshopt step fall back to Blender. Tiger, measured locally: 6.6 s meshopt,
92 s bake, 300k tris, 10.6 MB. The global ceiling stays 300k and the Tiger needs no override.

## "Previews aren't your final print" popup (built 2026-08-30)
The planner draws a decimated proxy, which reads to a buyer as "this model is low quality"
rather than "this is a preview". `ui/PreviewQualityNotice.tsx` shows the two side by side once,
with the explanation and an acknowledgement checkbox.
- **The images are real pipeline output, not a mock-up** (generated 2026-08-30), at
  `frontend/public/assets/preview-quality/{planner-preview,stl-detail}.png`; paths are the
  exported `PREVIEW_IMG`/`STL_IMG` constants at the top of the component. A missing file
  renders a labelled placeholder naming the expected path, **not** a broken image. Source:
  `top.stl` (2,064,876 tris) through the **actual** `convertSTLtoGLB` (→80k, a 26× cut) and
  `convertSTLtoGLBFull` (→2.06M), rendered in Three.js with `ThreeStage.tsx`'s exact lighting,
  identical camera, whole model in frame. Method + "if you replace these" rules are in that
  folder's `README.md`. **Smooth models don't work** — sandbags/barrel were tried and the two
  shots came out nearly identical (and anything under the 80k budget isn't decimated at all).
- **KNOWN LIMITATION: at the ~215px the popup renders them, the two shots read as identical.**
  A whole-model view of a 26× decimation simply doesn't resolve at thumbnail size — the
  differences (rivet crispness, faceting on the circular vents, plank-line fineness) only
  appear around 600px+. An earlier cropped-in pair *did* read at thumbnail size but showed a
  wall detail rather than a model. If this needs to land visually, the options are a
  click-to-enlarge, a magnified inset beside the whole-model shot, or a wider modal — none
  are built.
- **The checkbox is what persists the dismissal.** `Got it` is disabled until it's ticked and
  writes `aa_planner_preview_quality_ack_v1`; Esc / the X close for this session only, so
  nobody is trapped in a modal and nobody is silently recorded as having understood it.
- **Timing avoids modal pile-up.** The first-visit effect waits for `sceneReady` and holds off
  while `tourActive` or `showHelp` is up (the buyer/artist walkthroughs already fire on first
  visit), then opens 600ms later against a table the user can actually see.
- Re-openable any time from **Help → "Preview vs print"** (`onShowPreviewQuality` prop on
  `HelpOverlay`); its backdrop is z-index 45 so it sits above the help overlay's 40.
- Verified in-browser: auto-opens on first visit, button stays disabled until ticked, closes and
  persists, does not reappear after reload, re-opens from Help, and the 4:3 frames lay out
  correctly with real images in place.

## Planner on tablets (built 2026-08-23)
The planner was **hard-gated to ≥1024px** (`pages/Planner.tsx`) and had **zero touch
handling** — a touch pointer always reports `button === 0` and never fires `wheel`, so
`BuilderCamera`'s right-drag/middle-drag/wheel handlers could never see it: on an iPad the
camera was frozen solid. Touch is now a **separate input path**, so no desktop control changed:
- **Gestures** (`scene/BuilderCamera.ts`): fingers are tracked in a `touches` map. **Two**
  fingers = pinch → zoom (via the extracted `zoomToward()`, shared with the wheel), twist →
  orbit, vertical drag → pitch. Mouse buttons keep their exact handlers.
- **One finger** (`scene/ThreeStage.tsx`): tap = place/select (the existing `maybe`/`maybePlace`
  movement threshold already distinguishes tap from drag), drag on a **piece** = move it (as on
  desktop), drag on **empty table** = pan the camera (`kind:'pan'` → `cam.panByScreenDelta`).
  Box-select is desktop-only. A second finger sets `gestureLatch`, cancels the in-flight drag
  (**and closes any terrain stroke**), and suppresses the trailing tap until all fingers lift;
  `pointercancel` resets everything (iOS steals touches).
- **On-screen controls**: rotate / place-level / delete have no finger equivalent, so a
  `.tb-touchbar` cluster renders **only** when `matchMedia('(pointer: coarse)')` matches
  (`ui/useDeviceLayout.ts`). Driven by a new store `stageApi` (`rotate`, `nudgeLevel`) that
  ThreeStage registers alongside `cameraApi`. Help overlay swaps to a gesture reference.
- **Compact layout** (`≤1100px`): the fixed 250px palette / 270px basket become **drawers**
  behind edge handles (one open at a time; picking a model closes it). `≤760px` they go full
  width. Touch bumps every icon button to 44px. The width gate is now **640px** — tablets in,
  phones still out.
- **Untested on real hardware**: synthetic pointer events verified the handlers run clean and
  the layout was checked at 1440/1024/700px, but multi-touch was never exercised on a device.

## Contact page (built 2026-08-29, migration 043)
The Contact page (`frontend/src/pages/Contact.tsx`) was a static "email us" stub — now a real
form: name, email, subject, message, and up to 5 file attachments, open to anonymous visitors
(pre-filled from the account if signed in). Mirrors the `routes/reports.ts` proof-upload pattern.
- **Backend** `routes/contact.ts`, mounted at `/api/contact`, both endpoints on `optionalAuth`
  (works signed-out or in): `POST /presign-attachment` (rate-limited via `uploadRateLimit`) signs
  an R2 PUT under the `contact/` prefix for images/PDF/zip/txt; `POST /` (rate-limited via
  `emailRateLimit`, 3/hour/IP-or-user) validates the fields, **writes the message to
  `contact_messages` + `contact_message_attachments` first**, then emails support — the DB write
  happens before the email send so a message survives even if Resend is down or misconfigured
  (`services/email.ts`'s `sendEmail()` logs and swallows failures by design, it never throws).
- **Email** (`services/email.ts`): `sendContactMessageToSupport` → `SUPPORT_EMAIL` (env, defaults
  `support@artifactarmoury.com`) with `reply_to` set to the sender's own address, so support can
  just hit Reply; `sendContactConfirmation` → a courtesy "we got it" reply to the sender. `sendEmail`
  gained a `replyTo` param (maps to Resend's `reply_to` field — **not** `replyTo`, that's silently
  ignored by the SDK's types).
- **Attachments** are served straight off the public R2 CDN via `publicUrl(key)` in the email body
  (same trust model as `model_report_attachments`: the bucket is public through the CDN, so the
  32-hex-char random key is what keeps them unguessable — no signed download URL needed).
- **Admin inbox built (2026-08-31, migration 047).** `/admin/contact` (`AdminContactMessages.tsx`,
  nav link "Contact Messages" in the admin sidebar): a list (open/resolved tabs, unread dot,
  attachment count) that opens a detail panel — sender, signed-in account if any, message body,
  attachments, a "Reply by email" `mailto:` link (replies still happen over real email, not
  in-app), and a Mark resolved / Reopen toggle. Backend `GET/PATCH /api/admin/contact*` in
  `routes/admin.ts`, mirroring the `model_reports` moderation-queue pattern (list w/ pagination +
  status filter, `GET /:id` marks it read, `PATCH /:id/status` toggles open↔resolved). Migration
  047 added `is_read`/`status`/`resolved_by`/`resolved_at` to `contact_messages` (schema.sql
  updated too). Both projects typecheck clean. **Untested against a real Postgres or a real admin
  login** — local dev is `DB_MOCK=true`, and `authenticate` does a real `SELECT ... FROM users`
  lookup that always 401s under the mock, so this couldn't be clicked through locally; verify on
  the first deploy after the migration runs. `npm run db:query` remains available as a fallback.
- **Known DB_MOCK-only crash**: `POST /api/contact` 500s in local dev (`DB_MOCK=true`) because the
  mock `db.query()` returns `{rows:[]}` for the `INSERT ... RETURNING id`, so `r.rows[0].id` throws
  — the exact same shape as the pre-existing gap in `routes/reports.ts`. Confirmed harmless against
  a real DB: this is a mock-only artifact, not a bug in the new route. Verified in-browser: form
  renders, client + server validation both fire correctly (empty required field, <10-char message),
  the request reaches the backend and gets rejected/accepted as expected, and `/presign-attachment`
  round-trips a real signed R2 PUT URL under `contact/` using the project's live R2 credentials.

## Promo codes (built 2026-08-31, migration 048)
Artist-run discount codes — distinct from the existing **Sales** system (034, `services/sales.ts`,
`/artist/promotions`): a Sale is automatic and public (everyone sees the reduced price; it can
surface on the front-page carousel) and shares its cost proportionally with the platform (commission
is a % of the already-discounted price). A promo code is **private** — a buyer must be given the
code, entered at checkout — and **its entire cost comes out of the artist's own commission share,
never the platform's**, per an explicit decision this session. v1 scope: a code discounts one
model or an artist's whole portfolio; **bundles are not discountable** (kept out to avoid the
bundle price-split + portfolio-code interaction; a clean follow-up if it's wanted).
- **The commission-direction bug this almost shipped with.** `users.commission_rate` is the
  **artist's** share (85 = artist keeps 85%, platform keeps 15% — see schema.sql's comment; it is
  *not* a platform-fee rate, however the name reads). The first cut of `pushModelRow` in
  `routes/orders.ts` computed the artist's cut off the original price and capped it at the
  discounted total — which protects the *artist's* amount and lets the *platform's* cut collapse
  under a big discount, the exact opposite of the requirement. Caught before shipping by tracing
  `services/earnings.ts` (`artist_amount = oi.artist_commission_amount`) back to the schema
  comment, then verified numerically (`node -e`, not just reasoned about): a £10 item at 85%
  artist / 15% platform, £2 promo off → platform keeps its normal £1.50, artist absorbs the full
  £2 (£8.50→£6.50); at 90% off the platform is capped at the £1 actually charged (artist floors at
  £0, never negative); the no-discount path is bit-identical to the pre-existing formula (checked
  against the original `Math.round(price * commissionRate) / 100`, not just re-derived) so every
  order that never touches a promo code is provably unaffected.
- **Schema (048):** `promo_codes` (artist_id, code — globally unique case-insensitive since a code
  is entered with no artist context, discount_type `percent`\|`fixed`, discount_value, scope
  `model`\|`portfolio` + target_id, active, starts_at/ends_at, max_redemptions,
  max_redemptions_per_customer, redemption_count) + `promo_code_redemptions` (one row per
  discounted order line — backs the redemption-limit checks and gives the artist usage stats).
  `order_items` gained `original_price` (pre-code, post-Sale — what commission is calculated from),
  `discount_amount`, `promo_code_id`. No 14-day/cooldown cap like Sales — that guard exists to keep
  the *public* carousel fair, which doesn't apply to a code nobody sees unless the artist shares it.
- **Safety floor:** after any discount a line can't drop below `PROMO_MIN_ITEM_PRICE` (50p) —
  keeps it above Stripe's practical minimum charge and stops a code being a de facto free giveaway
  of the whole marketplace fee. Enforced in `computeDiscountAmount` (`services/promoCodes.ts`).
- **Redemption-limit race closed with a row lock.** `routes/orders.ts` resolves the code with
  `findActiveCode(client, code, {forUpdate: true})` **inside** the order's transaction, so two
  concurrent checkouts racing for a code's last redemption can't both succeed.
- **One shared applier, used identically by the preview and the real charge.**
  `createPromoApplier()` walks cart lines in order, discounting up to whatever's left of the
  code's total/per-customer allowance and leaving the rest at full price (never rejecting the
  whole cart over a limit) — `POST /api/promo-codes/validate` (checkout preview) and
  `POST /api/orders` (the actual charge) both call it the same way, so they can't disagree about
  what a code does. The preview is never trusted as the charge either way — orders.ts re-resolves
  and re-applies the code itself.
- **Backend:** `routes/promoCodes.ts` (mounted `/api/promo-codes`) — artist `GET /mine`,
  `POST /` (create, gated `requireVerifiedEmail`+`requireTwoFactor` like Sales), `PATCH /:id/toggle`
  (pause/resume — never hard-deleted, redemptions reference it); buyer `POST /validate`.
  `routes/orders.ts` accepts an optional `promoCode` string; an invalid/expired/exhausted code
  fails the whole order with a clear message rather than silently checking out at full price.
- **Frontend:** `api/endpoints/promoCodes.ts`; `Checkout.tsx` gained a code field (shown only in
  the review step) with a green "applied" state, a "Promo (CODE) −£x.xx" line above VAT (VAT is
  correctly computed on the *discounted* net price via the existing per-line `vatOnLines`/
  `grossFromLines` machinery — a promo code is just another per-line net-price adjustment to that
  pipeline, not a separate tax path), and a green strikethrough on discounted cart rows. Clears
  itself if the cart contents change after applying, rather than risk showing a stale discount.
  `ArtistPromotions.tsx` (`/artist/promotions`) gained a "Promo codes" section below the existing
  Sales UI — create/pause/resume, redemption-count display.
- Both projects typecheck clean. **Untested against a real Postgres or a real checkout** — same
  `DB_MOCK=true` local-dev limitation as the contact inbox above; the commission-split arithmetic
  was verified numerically in isolation (see above), not through an actual paid order. Verify on
  the first deploy after the migration runs, ideally with a real test purchase using a code.

## Per-line-item refunds (built 2026-09-01, migration 049)
Previously the **only** refund mechanism at all was `refund_buyers`, one action inside the admin
moderation-report flow — it refunds **every buyer** of a model at once and only fires off the back
of a filed report. There was no way to open a specific order and refund one line, and no self-serve
buyer path either (Terms of Service promises "contact the artist or support," but nothing in code
backed that beyond the report route). Admins can now open any order (`/admin/orders`, rows are
clickable — the detail slide-over existed as an unused backend route already) and refund an
individual model out of it with one click, leaving the order's other items untouched.
- **Schema:** `order_items` gained `refunded_at` / `refunded_by` / `refund_amount`.
  `orders.payment_status='refunded'` (already a valid value) is now reserved for "every item in
  this order has been refunded" — flipped automatically once the last un-refunded item is refunded;
  a single refunded line just sets `order_items.refunded_at`, so the order's other items keep their
  entitlement.
- **Refund amount is gross, not net — a bug in the pre-existing `refund_buyers` action too.**
  `order_items.total_price` is NET (VAT lives only at the order level, see the tax-inclusive-pricing
  section above), so refunding that figure under-refunds the buyer by their VAT share. Both refund
  paths now compute gross via `vatPenceOn(netPence, order.tax_rate)` — the order's own snapshotted
  rate, same rounding function checkout used — and `refund_buyers` was fixed to match (it also now
  marks the underlying `order_items` refunded, which it never did before).
- **`services/earnings.ts` gained `reverseEarningsForOrderItem`**, scoped to one `order_item_id`
  (that column is UNIQUE on `artist_earnings`) rather than a whole model/order — voids the artist's
  un-paid earning for just that line. Same caveat as the existing `reverseEarningsForModel`: money
  already **paid out** to the artist isn't clawed back, just reported back to the admin
  (`alreadyPaidToArtist` in the response) so they know to follow up manually if needed.
- **A confirmed, separate, pre-existing bug found and fixed while doing this: `artist_commission_amount` had been read backwards on the artist's own dashboard.** That column IS the artist's
  share (schema.sql: "Artist's SHARE percent... platform keeps the remainder" — confirmed against
  the actual Stripe transfer in `services/payouts.ts`, which pays out exactly this figure). Three
  places had instead computed `total_price − artist_commission_amount` — which is the *platform's*
  cut — and shown that to the artist as their own money: the "You earned" column on
  `ArtistDashboard.tsx`'s recent-sales table (fed by `GET /artists/me/sales`), the (currently
  unrendered) `netEarnings` tile on `GET /artists/me/stats`, and — live and user-facing — the "Net
  (you)" figures on the artist's own Sales Detail / Model Funnel analytics pages
  (`daily_model_stats.net`, computed by the scheduled rollup in `services/analyticsRollup.ts`). All
  three fixed to sum `artist_commission_amount` directly. The admin-only "site revenue" / "top
  artists" aggregates in `routes/admin.ts` were already correct (they *want* the platform's cut) and
  were untouched apart from adding the same `refunded_at IS NULL` exclusion.
- **The analytics rollup fix needs a backfill to correct already-stored history**, since
  `daily_model_stats` is a materialized table, not computed live — rows written by past scheduler
  runs still hold the old (inverted) figures until recomputed. `rollupRange()` is idempotent
  (DELETE+INSERT per day), so this is safe to re-run:
  ```
  cd backend
  npm run rollup:analytics -- 365
  ```
  (or an explicit range: `npm run rollup:analytics -- 2026-01-01 2026-09-01`). Do this once after
  deploying — the artist-facing "Net (you)" figures stay wrong until it's run.
- **Entitlement sweep:** every place that checks "does this user own this model" now also excludes
  a refunded line (`oi.refunded_at IS NULL`) — the STL download route, the owner-tier GLB
  entitlement helper (`isEntitledToModel`), the review-eligibility gate, `GET /orders/entitlements`
  and `GET /orders/library` (drives "My Downloads" + planner ownership), the buy-once
  already-own check at checkout (a refunded buyer can re-purchase), and the shadow-banned-user
  own-model report gate. A bundle still reads as "owned" as long as at least one constituent model
  is un-refunded — only reads as un-owned once every model in it has been refunded.
- **Frontend:** `AdminOrders.tsx` rows are now clickable, opening a slide-over (same pattern as
  `AdminModeration`/`AdminContactMessages`) with every line item and a per-item Refund button
  (confirm dialog, since it charges back through Stripe immediately and can't be undone from the
  UI). Already-refunded lines show their refunded amount instead of the button.
- Both projects typecheck clean. **Untested against a real Postgres, a real Stripe refund, or a
  real login** — same `DB_MOCK=true` local-dev limitation as the contact inbox and promo codes
  above. Verify on the first deploy after the migration runs, ideally with a real test refund.

## Pre-supported preview upload (built 2026-09-02, migrations 053 + 054)
Some print files (resin especially) already have supports built into the STL. Rendering the
marketplace card / planner GLB straight from that file shows a strut forest instead of the model.
`CreateModel.tsx` has a checkbox per named model — **"This model's print file already has
supports"** — that, when ticked, reveals a required second upload: a support-free STL used
**only** to build that model's preview. The framing doubles as a nudge toward uploading one clean,
fully-assembled preview even when the actual print files are split into several parts for the
printer.
- **Per-component, not per-listing (054, same day as 053) — a scope change made after 053
  shipped.** 053's first cut was whole-listing-only: one checkbox, applying only to the model's own
  primary asset. That breaks down for a **grouped** listing ("Small Village" — several independently
  named models under one product, migration 038): only one of several models could ever get a clean
  preview, and there was no way to say *which* — "it'll just be a heap of separate models with no
  names to preview" (the actual bug report). 054 moves the checkbox+upload into each component block
  in `CreateModel.tsx` (the `Component` type gained `isPresupported`/`previewFile`) and adds
  `model_parts.is_presupported`/`display_stl_path`, mirroring 053's columns on `models`. Component 0
  (the listing's own primary file) still routes through the original top-level
  `isPresupported`/`displayRawKey` fields on `POST /from-upload`; every component after it attaches
  the same two fields to the **first part pushed for that component** (`isComponentPrimary = ci > 0
  && fi === 0` in `CreateModel.tsx` — that part's `display_order` is the lowest in its `group_index`,
  same "first file = primary" convention the rest of the grouped-listing feature already uses).
  `processModelParts` (`routes/models.ts`) mirrors `processUploadedModel`'s display-file handling
  almost line-for-line: dedup the display file (foreign match fails that part and the whole model,
  self-match rolls into the existing roll-up notice), canonicalize if non-STL, and resolve that
  part's own `previewSourceKey`/`previewSourceFormat`/`previewSourceLocalPath` for its GLB/bake/
  full-GLB job — same mechanism as 053, just keyed per-part instead of per-model. **Still one clean
  preview per NAMED MODEL, not per file** — a component with several of its own part files (a
  multi-part "Village Tower") still only swaps its first/primary part; the rest of that component's
  files keep rendering from their own print files, the same v1 limit 053 already had, just moved one
  level down instead of removed.
- Both projects typecheck clean. **Untested against a real Postgres or a real grouped upload** —
  same `DB_MOCK=true` limitation as 053; verify on the first deploy, ideally with a real multi-
  component pre-supported listing.

The rest of this section (053's original notes) still applies to the whole-listing / component-0
case unchanged:
- **Schema:** `models.is_presupported` (bool) + `models.display_stl_path` (canonical STL of the
  preview file, same "raw STL upload keeps its `raw/` key, OBJ/3MF gets canonicalized into
  `models/`" convention as the primary file). Never referenced by any download/watermark path —
  only `stl_file_path` is ever served to a buyer.
- **Both GLB tiers switch, per this session's decision:** the public preview proxy AND the
  buyer's owner-tier full-fidelity GLB (migration 041) are built from the display file when one
  is provided — nobody, owner included, sees the support structures in the planner; only the STL
  download shows them. `processUploadedModel` (`routes/models.ts`) resolves one `previewSourceKey`
  /`previewSourceFormat`/`previewSourceLocalPath` up front (display file if present, else the print
  file exactly as before) and both the pure-Node `generateGLB` fallback and the bake-worker /
  full-GLB queue enqueues read from it — no new job/table shape needed, since a job is already
  keyed by `(modelId, partId=null)` and simply gets a different `sourceKey`.
- **Dims, mesh QA, print-time estimate, and the file-hash/geometry-fingerprint dedup used to
  reject/publish the LISTING** all still read the **print file** (`stlTmp`), never the display
  file — those describe what a buyer actually prints. The display file gets its **own** file-hash +
  geometry-fingerprint dedup pass (foreign match rejects the whole upload, self-match rolls into the
  existing `model.duplicate_allowed` notice) — it's still someone's geometry and worth the same
  theft check, even though nobody downloads it.
- **Known v1 scope limits, not built:** replacing the print file later via **"Upload new
  version"** (`processModelVersionUpdate`) does NOT re-derive from an existing `display_stl_path` —
  it regenerates the preview straight from the new print file, same as a model that was never
  presupported, so a version bump can silently bring supports back into view (this applies to
  `model_parts` too — there's no per-part re-upload endpoint at all yet, so it's moot there for now).
  Editing/attaching a preview file after the initial upload isn't built either (`EditModel.tsx`
  untouched). Both are reasonable follow-ups if they turn out to matter.
- Both projects typecheck clean. **Untested against a real Postgres** — same `DB_MOCK=true`
  local-dev limitation as everything else in this list; verify on the first deploy after the
  migration runs, ideally with a real pre-supported upload.

## Upload size limit raised, informed by MyMiniFactory (built 2026-09-03)
`MAX_MODEL_FILE_BYTES` (`services/meshConvert.ts`) went **150MB → 250MB** — a deliberate middle
ground between MyMiniFactory's two tiers (100MB regular-designer, 500MB Store Manager —
[creator.myminifactory.com/whats-the-max-file-size](https://creator.myminifactory.com/whats-the-max-file-size)), chosen over matching their top tier
outright given the real memory risk below. Frontend's duplicate constant in `CreateModel.tsx` (fast
client-side fail before wasting an upload — must match) updated to match.
- **Added alongside it, not optional:** the byte cap alone never bounded memory for a *dense* mesh
  — the initial ingest parse (`fileProcessor.ts`'s `parseSTL`) had no triangle-count ceiling at all,
  unlike the owner-GLB pipeline's `FULL_GLB_MAX_TRIS`. New `MAX_INGEST_TRIANGLES` (default 1M,
  reusing that pipeline's evidenced-safe number as a conservative anchor — this parse is actually
  *heavier* per-triangle, since it builds a full JS object graph rather than typed arrays) rejects
  an over-dense STL from its binary header (or a cheap `facet normal` scan for ASCII) **before** the
  parse loop runs, same "check before, not after" reasoning as `fullGlb/build.ts`.
- **For binary STL (the common case) the triangle ceiling, not the byte cap, ends up binding.**
  Binary STL is exactly 50 bytes/triangle, so 1M triangles ≈ 48MB — well under 250MB. A dense binary
  STL anywhere near the new byte cap will still be rejected. The higher byte cap mainly helps
  less triangle-dense uploads (ASCII STL, OBJ, 3MF) and low-poly-but-physically-large terrain.
  Raising `MAX_INGEST_TRIANGLES` further would need real profiling of this parser's actual
  RSS/triangle first — the 1M default is a deliberately conservative placeholder, not a measurement.
- `fullGlb/build.ts`'s own `MAX_SOURCE_BYTES` (400MB, separate cap on the owner-tier GLB build, not
  the upload itself) is untouched and no longer reachable by any upload — the new 250MB ingest cap
  is comfortably under it.
- Both projects typecheck clean. The new ingest guard's logic (byte math, binary-header parsing, the
  ASCII `facet normal` scan not double-counting via `endfacet`) was verified standalone — instant
  rejection at 2M declared triangles, correct counts at both ends. **Not load-tested against a real
  large upload** — same `DB_MOCK=true` local-dev limitation as everything else in this list; the
  `MAX_INGEST_TRIANGLES` default is a reasoned estimate, not a profiled number, so watch Railway
  memory on the first real upload near the new ceiling.
- **`MAX_INGEST_TRIANGLES` raised 1M → 3M → 5M, all the same day,** at the user's request. The 1M→3M
  jump was for real MyMiniFactory source models tripping the 1M cap (MMF's own limit is file
  **size**, not triangle count, so passing there proves nothing about this cap) and was **explicitly
  flagged as unprofiled and higher-risk** at the time: this parser is *known* to cost more per
  triangle than the 1.1KB/tri fullGlb figure the original 1M default anchored to, and it still ran
  **inline in the API server**, so an OOM there risked the live site. See "Model ingest moved to the
  worker queue" below — built later the same day — which is the actual fix: this parse now runs in
  the separate worker, with a cluster-wide single-flight lock on large jobs (see that section). The
  3M→5M bump leans on that fix being live: a real 4,084,184-triangle upload ("Japan houses") hit the
  3M ceiling, and with the worker isolation + single-flight lock in place, a spike now costs a
  worker restart, not a site outage. Still unprofiled — watch worker memory on the first real upload
  near 5M.

- **Raised again 2026-10-13 (Railway Pro, 32GB/replica): `MAX_MODEL_FILE_BYTES` 250MB → 500MB**
  (backend `meshConvert.ts` + frontend `CreateModel.tsx`, must match), **`MAX_INGEST_TRIANGLES`
  5M → 10.5M** (a 500MB binary STL ≈ 10.48M tris; ~650 B child heap/tri ≈ 7GB at the ceiling),
  and `FULL_GLB_MAX_SOURCE_BYTES` 400MB → 600MB so it stays unreachable. Set
  `INGEST_CHILD_HEAP_MB` on the worker (16384) rather than trusting cgroup detection.
  `FULL_GLB_MAX_TRIS` also raised 3.5M → 10.5M (≈11.5 GB RSS). That build runs in the worker's
  **main** process, so `fullGlb/build.ts` now caps it at what the V8 heap can hold
  (`effectiveMaxTris()`, budget 1,100 B/tri = the measured RSS figure, an upper bound) and
  **skips** rather than crash-looping; the worker needs `NODE_OPTIONS=--max-old-space-size=14336`
  to reach 10.5M. `MAX_PREVIEW_PART_TRIANGLES` (3.5M) left as-is. The Blender
  proxy bake has not been exercised above ~5M tris — watch worker memory on the first one.
- **Raised again 2026-10-14** for the Wargames3D terrain batch: `MAX_MODEL_FILE_BYTES` **900MB**
  (backend + `CreateModel.tsx`), `MAX_INGEST_TRIANGLES` **18.9M** (≈12.3 GB child heap, inside
  `INGEST_CHILD_HEAP_MB=16384`), `MAX_PREVIEW_PART_TRIANGLES` **3.5M → 5M** (a part that drives a
  planner preview; a 3.7M-tri windmill and a 4.65M-tri decimated house preview were over it),
  `FULL_GLB_MAX_SOURCE_BYTES` 1000MB. `FULL_GLB_MAX_TRIS` stays 10.5M (owner GLB is skipped above
  it). A ZIP download still buffers each file whole, so an 887MB entry briefly costs the API
  server ~0.9 GB per concurrent download. `MAX_EXTRA_PARTS` (files per listing) is now **250** and `MAX_GALLERY_IMAGES` **40** (backend `createListing.ts` + `CreateModel.tsx`/`EditModel.tsx`, which mirror both).

## Preview file replaces a named model's part files in the planner (built 2026-10-01, migration 067)
The preview upload in `CreateModel.tsx` is no longer tied to "has supports" — it's an optional field on
every named model (pre-assembled one-piece model, or a support-free copy). When one is attached, that
model is placed in the planner as that single asset and its OTHER print files are **download-only**:
`model_parts.preview_skipped = true`, set at insert time in `POST /from-upload`. `processOnePart` still
runs the full anti-theft dedup + hash/fingerprint on them (and canonicalises non-STL files for the ZIP)
but builds no GLB and enqueues no bake or owner-GLB job; `/sets`, `rebake.ts` and both backfill scripts
ignore them. Opt-out per model: `keepPartsPlaceable` (checkbox shown only with a preview + >1 file) keeps
the old behaviour. For group 0 with skipped siblings the listing's `width/depth/height` come from the
**preview** (the planner scales the GLB to them; part 1's dims would squash the assembled model).
Not built: making the preview mandatory. Both projects typecheck clean; **untested against a real Postgres
or a real upload** (DB_MOCK limitation).

**Updating a live listing (built 2026-10-01, no new migration).** `EditModel.tsx` now lets an artist change
the ZIP files and/or the preview:
- `PUT /:id/components/:groupIndex` replaces a named model's part files (group 0 = its extra files only),
  optionally with a new preview; omitting the preview **carries the current one over**. Reuses the
  `new_component` ingest job (`processNewComponent(..., {replacePartIds, notes})`): old rows/files are retired
  only after the new ones succeed, then the file version is bumped and owners notified. A rejected replacement
  deletes the new rows, leaves the old ones and restores `processing_status` (the dedup path calls
  `markModelFailed` on the whole listing, which must not stick on a live one).
- `POST /:id/preview` (new `primary_preview` job, `processPrimaryPreviewUpdate`) swaps the listing's own
  preview only: no version bump, owners not notified. Component 1..N preview-only goes through the existing
  `POST /:id/parts/:partId/preview`, now taking `skipOtherParts`.
- `POST /:id/parts` (add a model) also accepts a preview + `keepPartsPlaceable`.
- `processModelVersionUpdate` now keeps drawing the preview from an existing `display_stl_path` instead of
  regenerating it from the new print file (which would have brought supports/split parts back).
- Replacing group 0's extras so they become download-only re-measures the preview and stores its size as the
  listing's dimensions (`syncPlannerDimsToPreviewIfSkipped`), so the planner doesn't squash the assembled model.
- Limits: flipping `keepPartsPlaceable` to true is only possible by re-uploading the files (replace); no
  single-file replace (a whole named model's files are replaced together).

## Model ingest moved to the worker queue (built 2026-09-03, migration 057)
Upload processing — download from R2, file-hash + geometry-fingerprint dedup, `parseSTL`
(the triangle-capped parse above), mesh QA, dims, the pure-Node preview-GLB fallback — ran
entirely **in the API server process**, "background" only in the sense of not being awaited
by the HTTP response (`processUploadedModel`/`processModelVersionUpdate` in `routes/models.ts`,
fired with `.catch()` and never awaited). A memory spike from a dense mesh could OOM-kill that
same process, taking the live storefront/checkout down with it — this is what motivated raising
`MAX_INGEST_TRIANGLES` cautiously above rather than just cranking it. This was already flagged as
a known gap in the old code's own comment ("For higher volume, move this to a real job queue").
- **Copies the pattern the preview-bake pipeline already proved** (`proxy_bake_jobs`,
  `services/proxyBake/queue.ts`): a DB-backed queue table, `SELECT ... FOR UPDATE SKIP LOCKED`
  claiming, a heartbeat while a job runs, stale-lock reclaim if a worker dies mid-job, and
  release-back-to-queue on SIGTERM so a Railway redeploy doesn't strand a job. New table
  `model_ingest_jobs` (migration 057): `job_type` (`'upload'|'version'`) + a small JSONB
  `payload` (raw R2 keys/filenames/notes — never the file itself).
- **The actual processing code moved unchanged** to `services/modelIngest/process.ts`
  (`processUploadedModel`, `processModelVersionUpdate`, `processModelParts`,
  `findGeometryDuplicate`, `markModelFailed`, `safeDeleteObject`) — cut-and-pasted with only
  import paths touched, specifically to minimize the chance of introducing a behavioural bug in
  this business-critical, anti-theft-load-bearing path. `findGeometryDuplicate` and
  `safeDeleteObject` are still used directly in `routes/models.ts` too (the legacy synchronous
  multipart create route's pre-flight checks), so they're exported and imported back rather than
  duplicated.
- **New `services/modelIngest/queue.ts` + `runner.ts`.** `dispatchIngestUpload` /
  `dispatchIngestVersionUpdate` are what `routes/models.ts` now calls from the two upload routes;
  internally they either enqueue a row (worker mode) or call the processing function directly
  in-process exactly as before (today's default) — the route file itself has no branching logic.
  `runner.ts`'s `runOneIngestJob` is what the worker calls to claim + run one job.
- **`worker/proxyBakeWorker.ts` now drains three queues, ingest at the HIGHEST priority** —
  ingest, then preview bake, then owner full-GLB. Ingest goes first because a bake/full-GLB job
  for a model literally can't exist until that model's ingest job has run and enqueued it, so
  anything else would just mean idling while ingest backs up. Same worker service, no new Railway
  service or cost — it already runs continuously for preview baking.
- **Off by default, deliberately, unlike the byte/triangle-cap changes above.** New env var
  `MODEL_INGEST_WORKER_ENABLED` (unset/false = today's exact in-process behaviour, zero risk on
  deploy). **To actually get the safety benefit in production: set
  `MODEL_INGEST_WORKER_ENABLED=true` on the backend Railway service, AND confirm the worker
  service (`npm run worker`) is deployed and running** — check whether it already is (it should
  be, for preview baking) before assuming. There is **deliberately no in-process inline fallback**
  for this queue (unlike `full_glb_jobs`'s `inline.ts`): the point of the flag is "this must never
  run in the API server again", so a silent fallback there would defeat it. **Consequence: turning
  the flag on without the worker actually running leaves every future upload stuck at
  `processing_status='processing'` forever** — nothing drains the queue. Don't flip this without
  confirming the worker is live.
- Both projects typecheck clean (`npx tsc --noEmit` in `backend`, and the full `npm run build`).
  **Untested against a real Postgres or a real worker deploy** — same `DB_MOCK=true` local-dev
  limitation as most of this file. Verify by setting the flag on staging/prod after the migration
  runs, uploading a model, and confirming (a) the model still reaches `ready`/`failed` correctly
  and (b) `railway logs` on the worker service shows it claiming ingest jobs.
- **LIVE in production as of 2026-09-03**: `MODEL_INGEST_WORKER_ENABLED=true` set on the
  `confident-purpose` (backend API) service; the worker service was already deployed and running
  for preview baking, so no new Railway service was needed. First real-world upload against it
  ("Japan houses", 4,084,184 triangles) correctly hit the `MAX_INGEST_TRIANGLES` rejection — proof
  the ingest pipeline is genuinely running end-to-end through the worker now, not just deployed.

### Analysis child heap sized to the container (2026-10-12)
The isolated parse child (`isolatedRunner.ts`) ran on V8's default **2 GB** heap, so the 5M
`MAX_INGEST_TRIANGLES` cap was never reachable: a 214MB / ~4.5M-tri Wargames3D tank assembly died
in the fingerprint step (and "Japanese houses" before it). The child now gets
`--max-old-space-size` = 60% of the cgroup memory limit (floor 2048; override
`INGEST_CHILD_HEAP_MB`). Measured locally on a 4.6M-tri STL: fingerprint needs ~2.5 GB, analyze +
mesh QA ~3 GB (fails at 2 GB), so the worker needs a ≥6 GB container, or set the override. The
OOM log line now carries `heapMB`. `markModelFailed` also marks the model's still-`processing`
parts `failed`, so a failed multi-part upload no longer looks like it's still running.

### Large-job single-flight lock (built 2026-09-03, same day)
The worker's poll loop already runs one job at a time *within a single process*, but with more
than one worker replica, two genuinely heavy uploads could still land on two different replicas
simultaneously — the "several large uploads at once" scenario the whole queue exists to defuse,
just relocated from "in the API server" to "across worker replicas" rather than eliminated.
- A job whose raw file is ≥ `MODEL_INGEST_LARGE_BYTES` (default **150MB**, raised from an initial
  75MB the same day — real uploads here routinely run well above 75MB, so that default was
  triggering the lock on ordinary files instead of just the heavy ones; 150MB ≈ 3.1M triangles at
  binary STL's 50 bytes/triangle, ~63% of `MAX_INGEST_TRIANGLES`, currently 5M) must win a
  cluster-wide Postgres advisory lock (`services/modelIngest/queue.ts`'s `tryAcquireLargeJobLock`)
  before it's allowed to run. Only one large job runs anywhere in the cluster at a time; any number
  of small/normal jobs keep running freely in parallel across replicas — this only gates the
  genuinely heavy ones.
  **No migration needed** — size comes from the raw byte count the route handler already knows via
  `objectSize()` (the same call that enforces `MAX_MODEL_FILE_BYTES`), threaded through the job's
  existing JSONB `payload` as `rawBytes`, not a new column.
- **Session-scoped lock, not transactional** (`pg_advisory_lock`/`pg_advisory_unlock`, not
  `_xact_`): it has to stay held for the job's whole duration — potentially minutes — not just the
  instant of claiming, so it's taken on a dedicated client held open for the job (`runner.ts`), not
  the shared query pool. If a large job can't get the lock (another replica holds it), the claimed
  row is handed straight back to the queue via the existing `releaseIngestJob` (not a failure, not
  penalized) and retried on a later poll.
- **Known v1 limitation:** "large" is judged only from the PRIMARY file's byte size. A grouped/
  multi-part listing (migration 038) whose primary file is small but whose extra parts are
  individually huge won't be flagged, even though `processModelParts` inside that one job will
  still process every part sequentially and could still spike memory. Summing all parts' sizes at
  enqueue time would fix this; not built, since the primary-file heuristic already catches the
  reported case and every plain single-file upload (the common case).
- Both projects typecheck clean. **Untested against a real Postgres / multiple real worker
  replicas** — same `DB_MOCK=true` limitation as everything else in this list, and this specific
  feature additionally can't be proven correct without at least two worker replicas actually racing
  for the lock. Verify by scaling the worker to 2+ replicas and uploading two large files at once,
  watching `railway logs` for one "Large ingest job deferred" line.

## Planner LOD + crease shading (built 2026-09-11, migration 064)
The planner took ~9s to show an artist's showcase table and ran heavily afterwards. Measured
in a browser against live production, that table is **28 models, 85.07 MB, 9,116,141 triangles
— and 26,217,059 stored vertices, i.e. 2.88 per triangle.** That last number is the whole
diagnosis: an STL has no vertex normals, so Blender imports it **flat-shaded**, and a
flat-shaded mesh cannot share a vertex between two triangles (each needs its own copy carrying
the face normal). With every edge a seam there is nothing to collapse and meshopt refuses —
asked for 33% of a real bake it returned 91-95% of the triangles. That, not a missing feature,
is why `proxyDecimationEnabled`'s long history of destructive results never had a good option.
- **`proxyCreaseAngleDeg` is now 45 (was 0).** Shades the proxy smooth with creases above the
  angle, restoring shared edges (2.88 → 0.6-1.4 verts/tri). **Changes shading, never geometry**:
  triangle count, emboss hole count and placement, deleted base faces and warnings came out
  IDENTICAL with and without, on every test bake. QA'd before flipping on the classes
  `config.ts` warns decimation destroys — a louvred shutter (thin shells), a dense
  architectural piece with railings/spires/balusters/pipework (0.79% of pixels changed by
  >8/255 at 0.3 m, 0.02% at 2 m, nothing lost), plus a wall panel and an organic stack. Bake
  time unaffected. **On its own it is roughly download-neutral** — the geometry shrinks but the
  normal map grows. Its value is that it makes simplification possible at all.
- **The LOD is a THIRD variant** (`services/proxyBake/lod.ts`, `models.lod_glb_path` /
  `model_parts.lod_glb_path`), derived from the same bake output with gltf-transform
  weld+simplify — no Blender, no new queue, ~2s on a mesh already in the bake's temp dir.
  Served from the existing URL as `GET /api/models/:id/preview.glb?variant=lod`; the planner
  asks for it unconditionally via `plannerMeshUrl` (frontend `api/transformers.ts`) and the
  server falls back to the proxy when a model has none. **Owners get the LOD too, deliberately**
  — their full-fidelity copy (041) is much of why an owner's table is heaviest, and at 2-16 m it
  cannot be told from the proxy; the product page asks for no variant, so an owner still gets
  their full copy there. **Before the backfill runs, `variant=lod` falls back to the
  PROXY, not the owner copy** — so an owner's planner table gets lighter on deploy day
  rather than waiting for a re-bake. Cache-Control for the LOD is back to 3600s (it is the same bytes for
  every viewer, unlike the proxy/full split). **The key is a secret like `full_glb_path`** —
  random 16-byte suffix, stripped at all three redaction sites.
- **Measured, shipped config** (crease 45, 50k budget, lockBorder on, normal map ≤1024):
  wall panel 196k tris/1,506 KB → 56k/512 KB (**−66% file, −71% tris**); dense architectural
  290k/2,379 KB → 173k/1,080 KB (−55%/−40%); organic 251k/2,542 KB → 50k/952 KB (−63%/−80%);
  a 14k-tri shutter is already under budget and correctly gets no LOD.
- **The dense-architectural ceiling is real and diagnosed.** It stops at 173k however low the
  budget, and the error bound is NOT what binds (even `error: 1.0` lands identically). Dropping
  `TEXCOORD_0` alone still stopped at 148k, `NORMAL` alone at 152k, but **both** reached 64k:
  it is the *union* of UV-island seams and crease seams that fragments a many-shell mesh into
  uncollapsible regions, and neither can be given up (UVs carry the baked normal map; creases
  are what made welding work). Getting past it needs a second unwrap+bake in Blender at LOD
  resolution (~+25s/bake, in the most failure-prone code here) — **not built**.
- **`plannerLodLockBorder` is an ANTI-THEFT setting, not a quality one.** A baked proxy's open
  boundaries ARE its non-printability (emboss through-holes, deleted base, stripped interior).
  With it off the LOD is only ~5% smaller and the monogram cut-outs visibly deform into lumpy
  blobs (verified by render); the organic source lost 55% of its boundary loops (751 → 335).
  Leave it on.
- **`plannerLodNormalMapSize` (1024) matters more than it looks** — once geometry collapses the
  map IS the file (1,446 KB of a 1,878 KB LOD on the organic source). Halving it changed nothing
  at 2 m/16 m and added 0.19pp of >8/255 pixels at 0.3 m, for a 40% smaller file. 512 was still
  legible but softened seams, so it was not taken.
- **The LOD drops `TANGENT`; the proxy keeps it.** It is 15-38% of the finished file and three.js
  derives tangents from screen-space derivatives without it. Verified in a real browser through
  the planner's own three.js + lighting, closer than its nearest camera preset, including a model
  that previously DID carry tangents — indistinguishable.
- **Fixed while in here: MikkTSpace was silently dropping TANGENT from whole models.** The emboss
  leaves n-gons, MikkTSpace aborts on those ("Tangent space can only be computed for tris/quads"),
  and the exporter then drops the attribute from the ENTIRE mesh — hit 2 of 4 real test bakes, so
  those models' normal maps had always shaded through three.js's fallback. New
  `triangulate_for_export` in `bake_proxy.py`, run **before** the final crease pass (so the new
  interior edges are classified by their real angle and a former n-gon still shades flat). Every
  emboss/cleanup number identical afterwards; 14,982 n-gons triangulated on the wall panel.
- **Heavy-table warning is now BYTE-based** (`HEAVY_TABLE_BYTES` 45MB, replacing
  `HEAVY_TABLE_MODELS` 15) via a new `glbBytesFor()` in `scene/loaders.ts`. A count was only ever
  a stand-in for weight and the LOD breaks the conversion — and the two tiers coexist for as long
  as the backfill takes, so no single count is right for both. 45 MB is exactly where the old
  15-model rule landed at the ~3 MB/model it was tuned against. The loading-bar note keeps a count
  (`LARGE_TABLE_LOAD_MODELS` 20) because during a load the sizes are what is still being fetched.
- **BACKFILL IS A RE-BAKE, NOT A RE-PROCESS** (`npm run backfill:planner-lod`). Existing proxies
  are flat-shaded and cannot be derived from. Jobs queue **behind live artist uploads**, so batch
  it with `--limit`. It also re-bakes the proxy (now crease-shaded), so it changes what buyers see
  on the product page too — QA'd, but not purely additive. Source-key resolution mirrors
  `previewSourceKey` in `modelIngest/process.ts` (pre-supported listings preview from
  `display_stl_path`, OBJ bakes from the original) — getting that wrong would regenerate a
  presupported model's preview *with the support struts back in*.
- `npm run measure:lod -- <proxy_raw.glb>` reports triangles, stored verts, unique positions,
  texture bytes and boundary loops for the proxy and for LOD candidates. The unique-position
  count is what reveals vertex splitting.
- Both projects typecheck clean and the frontend builds. **The backend route, migration 064 and
  the queue SQL are UNTESTED against a real Postgres** — local dev is `DB_MOCK=true`, the same
  limitation as most of this file. The frontend half WAS verified end-to-end against live
  production (the planner requests `?variant=lod` for all 28 models; today's backend ignores the
  param and returns the proxy, so the frontend is safe to deploy either side of the backend).
  **The post-LOD showcase figures are a PROJECTION from four local bakes, not a measurement of
  that table** — the LOD needs a production re-bake that can't be run from here: 85.07 MB →
  roughly 28-36 MB, 9.12M triangles → roughly 2.6-4.8M.

## Planner LOD in the browser + BVH picking (built 2026-10-05, frontend only)
The server-side LOD tier above was rolled back on 2026-09-30 (`plannerMeshUrl` returns the default
preview; that tier stays OFF). Its replacement is **frontend-only**: no backend change, no migration, no
backfill. Every model a planner table loads (proxy or owner copy) gets the treatment automatically.
- **Detail levels are computed in the browser, off the main thread** (`scene/meshExtras.ts` +
  `meshExtras.worker.ts`, deps `meshoptimizer` + `three-mesh-bvh`). After a template loads, a worker
  builds up to 3 LOD **index buffers over the part's own vertex buffer** (shared on the GPU, nothing
  re-uploaded) with meshopt, seams preserved, plus a picking BVH. One lane, or two on ≥8-core machines;
  ~0.5–1 s of worker time per dense model, after the table is already visible.
- **Switching is invisible by construction.** `InstancedScene` keeps one InstancedMesh per (part, level)
  and, every frame (`updateLod`), draws each piece at the coarsest level whose geometric error projects
  to under **`LOD_MAX_ERROR_PX` = 0.1 device px** (nearest point of the piece's bounding sphere, full-DPR
  height so the low-res-while-moving frames don't coarsen it; 0.8× hysteresis when coarsening). Measured
  on a 332k-tri production proxy with the planner's own lighting: at 0.12 px a LOD was indistinguishable
  even enlarged and changed fewer pixels than moving the camera **a quarter of a pixel**.
- **Measured on the live 28-model "South East Asian village" showcase** (1440×900, DPR 1): full-table
  view **9.14M → 2.49M triangles/frame**, close-up framing 9.14M → 6.41M; matched-camera A/B renders
  differ only by scattered single-pixel aliasing, and enlarged crops are indistinguishable.
- **Picking uses the BVH** (indirect, over the FULL mesh's own index, so no index copy): hover was a
  brute-force JS raycast over every triangle of every piece under the cursor on each pointer move
  (19–35 ms per candidate piece); now 0.01–0.04 ms, and 600/600 random rays matched the old raycast
  exactly. Parts whose BVH hasn't arrived yet fall back to the old raycast.
- **Also:** Draco decoder pool raised from three's default 4 to `clamp(cores − 2, 4, 8)`; the footprint
  bitmap pass (every triangle corner, main thread) now uses a typed array + inline matrix maths.
- **`?lod=0`** on any planner URL disables LODs (picking BVH stays), for side-by-side checks.
- **Rejected, with measurements:** (1) shipping LODs inside the GLB, which needs a non-Draco file:
  storing this geometry losslessly as meshopt is **4.7–5.6 MB gzipped vs Draco's 2.8 MB**, so tables
  would load slower (meshopt decodes 8× faster, but download dominates); (2) dropping `TANGENT` (once
  logged as "indistinguishable") changes **4–7% of pixels**; (3) gltf-transform's meshopt "filter" mode
  silently re-encodes normals at 8 bits; (4) "Permissive" simplification across UV seams visibly scrambles
  the baked normal map; (5) bounding normal drift leaves almost nothing to cut (~25%) on these sculpts.
- **Not done:** planner-lab has its own planner copy and is untouched (per the isolation rule). No
  IndexedDB cache of LODs/BVHs across reloads — they are recomputed each visit (background only).

## Print layout PDF (built 2026-10-12, frontend only)
Planner toolbar **Printer** button (next to Save) downloads a to-scale A4 plan of the table for
setting it out on a real table. `ui/layoutPdf.ts`, jsPDF (lazy-loaded on click, ~118 KB gzipped).
- **Page 1:** top-down plan, FRONT = bottom of page (the +Z edge the default camera looks from),
  ruler/grid measured from the left and front edges, each piece's footprint (its tilted + yawed
  bounding box projected flat, mirroring `InstancedScene.composeMatrix`) with a number badge, and
  an orange dimension line + label for each piece's **edge-to-edge gap to its nearest neighbour**.
  Stacked pieces are dashed and are not paired with the piece they sit on.
- **Page 2+:** list of every piece — centre distance from left and front edges, rotation, level,
  nearest gap. Inches for imperial, cm for metric (the planner's units toggle).
- Footprints are bounding boxes, not true silhouettes, so gaps are measured box-to-box.
- Verified by generating a PDF in Chromium with demo assets and checking the rendered pages.

## Landforms + ground-paint overhaul in the main planner (built 2026-10-15, frontend only)
Ported from the topography lab (`OneDrive/Documents/ChatGPT/Planner lab/topography-lab`), minus the
lab's routes/edges, terracing and manufacturing compiler.
- **Landforms** (`core/terrainFeatures.ts`, `ui/LandformControls.tsx`): hill / plateau / ridge (a
  stretched hill), each with length, width, rise, rotation, flat top (mm / ° / %) and Merge vs Add
  heights. Translucent surface preview + footprint/flat-top rings before placing; placed ones stay
  selected, drag keeping the grab offset, and have an "Edit existing" picker. Escape, Select and
  closing the panel cancel placement. **Behind `FEATURES.terrainLandforms`: on in `npm run dev`,
  off in production builds unless `VITE_ENABLE_TERRAIN_LANDFORMS=true`.** Saved landforms always
  render either way.
- **Surface = two layers.** `terrainDetail` (freehand brushes) + `terrainFeatures`; the store's
  `heightmap` is their composite (what the scene draws and pieces sit on), rewritten in place over
  the changed footprint only. Undo snapshots hold the layers, not the composite.
- **Save format (`state/tableMapping.ts`, layout_data v4):** `heightmap` is still the full
  composite, so the backend tile export and older builds see the whole surface; `terrainFeatures`
  + `terrainDetail` carry the layers. No `terrainFeatures` key = a pre-landform table, whose
  `heightmap` is the detail layer. Tables without landforms still save as v3, byte-for-byte as before.
- **Paint:** 5 mm grid (≤512² cells, was 4 cm), segment-covering dabs so fast strokes/erases have no
  gaps, soft world-space edge warp + feather (`core/groundCoverage.ts`), colour/normal/roughness
  overlay maps baked in `scene/paintPreview.worker.ts` (OffscreenCanvas; 1024 px live, 2048 settled,
  512 px main-thread fallback). One bake in flight + latest-wins (`scene/latestPaintJob.ts`); stale
  results dropped after undo/load/resize/dispose. Old 4 cm maps upsample on load. Saved as RLE
  (`rle`), which **older builds can't read** — they'd show those tables unpainted.
- **Textures:** paint uses bundled CC0 Poly Haven grass/dirt/sand (`frontend/public/textures/ground`,
  ~5.9 MB, fetched only once a table has paint; checksums in `sources.json`), warm-graded sand and
  generated water. New swatches Dirt + Water. The **base table surface still uses the R2 set**, so
  existing tables look unchanged (dirt/water as a base use the bundled maps).
- `npm run test:terrain` (frontend) — 18 checks. Verified in a browser on demo assets; **save/reopen
  verified via the same serialize→JSON→apply path, not against the real backend** (no local DB).

## Table thumbnails are a render of the table (built 2026-10-15, migration 075)
Table cards used to show a mosaic of the placed models' product photos. Now every save in the
planner also photographs the table: `stageApi.captureTable()` (`scene/ThreeStage.tsx`) waits for
in-flight model/texture loads, renders a fixed 3/4 view (az 30°, polar 52°, fov 30, fitted to the
table + pieces + terrain peaks) at **1920×1080, 2× supersampled**, with grid/ghost/rotate
handle/brush/selection/hover hidden, then restores the live view. `ui/tableSnapshot.ts` encodes it
(WebP 0.9, JPEG where the browser can't encode WebP — Safari) and uploads it **after** the save
succeeds; a failed upload never fails the save. ~110–140 KB, ~0.5 s.
- **Backend:** `POST /api/tables/:id/thumbnail` (owner/admin, raw image body ≤5 MB, type sniffed
  from magic bytes, own `tableThumbnailRateLimit` 60/h so saving can't eat the model-upload limit).
  Stored at `table-thumbs/<tableId>/<random>.<ext>` (fresh key per capture, old one deleted;
  deleted with the table). `user_tables.thumbnail_path` is returned by `/user/:email`,
  `/public/list`, `/artists/:id/showcases` and `/models/:id/tables`. Duplicates don't copy it.
- **Backfill is automatic:** when an owner opens a table that has no thumbnail, the planner
  captures and uploads one once the table has loaded. No script.
- Cards (Public tables, artist showcases, My Tables, product page "Featured in") use it and fall
  back to the old mosaic when it's missing.
- Capture verified in a browser (demo grey-box pieces): framing, hidden editor chrome, 1920×1080
  WebP, live canvas restored. **Upload route + 075 untested against a real Postgres/R2** (DB_MOCK).

## Planner palette renders of each piece (built 2026-10-15, migration 076)
Pack listings (Wargame3D markers, stowage…) put dozens of placeable pieces under ONE store photo, so
every palette tile showed the same pack shot. The worker now renders each piece itself:
`services/pieceRender.ts` is a pure-Node software rasteriser (no GPU/Blender) that draws the piece's
**owner GLB** (041, `full_glb_path` — no watermark emboss, not decimated like the proxy; 076 first used
the proxy and showed the emboss, 077 cleared those renders, but ran while the worker was still on 076 code and got redrawn from the
proxy; 078 cleared them again. Lesson: the API's pre-deploy migration runs before the worker redeploys) from a fixed 3/4 view, grey clay on light grey, 512px WebP, ~0.3–1.5 s. 
`services/pieceRenderBackfill.ts` runs one piece per idle worker cycle (after the fingerprint upgrade,
same lowest-priority slot; the supervisor's `hasClaimableWork` counts these rows too), for every
`model_parts` row without its own `thumbnail_path` and every multi-part listing's primary without
`primary_thumbnail_path`. Stored in `render_thumbnail_path` (`thumbnails/render-<random>.webp`);
failures set `render_failed_at` (clear it to retry). A piece waits until `full_glb_status='ready'`; one whose
owner GLB failed/was skipped is never rendered and keeps the shared photo. `PIECE_RENDER_ENABLED=false` turns it off.
Existing catalogue and new uploads are both covered — no script.
- **Which image the palette shows** (`GET /api/models/sets`): the piece's own photo; else a shared
  photo (named model's or listing's) only if it covers just that one piece; else the render; else the
  shared photo. So a single-piece named model keeps its photo, a pack shows renders.
- Verified the renderer on 6 real GLBs (proxies with Draco + normal maps). **Worker loop, SQL and
  the /sets change untested against a real Postgres** — watch worker logs for `Piece render stored`.

## Code-review fixes (2026-10-12, migration 070)
Five bugs found by running every migration and every backend SQL query against a real local
Postgres 16, then driving the API end-to-end in mock-payment mode. All reproduced before the
fix and re-tested after (28 checks + a real TOTP login).
- **2FA was bypassable with just the password.** Every JWT shares one secret and nothing checked
  its type, so the 5-minute 2FA challenge token worked as a full session and `/auth/refresh` swapped
  it for a 30-day one. Tokens now carry `typ: 'access' | 'refresh'`; `authenticate`/`optionalAuth`
  accept only access tokens, refresh only refresh tokens, and anything with `purpose` is refused by
  both. Pre-change tokens are recognised by shape (legacy access has `role`, legacy refresh doesn't),
  so nobody is logged out; drop those branches in `isAccessToken`/`isRefreshToken` after 30 days.
- **Invite redemption always 500'd.** `/auth/upgrade-to-artist` returned a non-existent
  `two_factor_enabled` column (it's `totp_enabled`).
- **`payment_intent.payment_failed` webhook always errored** (wrote `orders.status`/`notes`, which
  don't exist), so Stripe retried it for days. Now sets `payment_status='failed'` + `internal_notes`,
  only on a still-unpaid order. The success claim accepts `failed` so a retried card still settles.
- **Refunded orders could be re-confirmed.** A PaymentIntent stays `succeeded` after a refund, and both
  claims were `WHERE payment_status <> 'succeeded'`, so re-calling confirm (or a redelivered webhook)
  flipped a refunded order back to paid, double-counted the sale and re-sent the receipt + artist
  sale email. Both claims now list the payable states `IN ('pending','processing','failed')`, and
  confirm refuses a refunded order outright.
- **Promo codes were used up by unpaid orders.** Redemptions are still written at order creation
  (under the code's row lock), but limits are now counted live by `remainingAllowance()`: paid,
  refunded and settling orders count; another buyer's unpaid order counts for
  `PROMO_RESERVATION_MINUTES` (60); the buyer's own unpaid orders don't — a new checkout cancels
  their PaymentIntents (`cancelSupersededPromoOrders` in `routes/orders.ts`). `redemption_count` now
  means "used on a paid order" (bumped in `runOrderPaidSideEffects`); 070 recomputes it.
  Known gap: an unpaid order paid more than 60 minutes after creation can push a limited code one
  use over its limit.
- Not tested against live Stripe (cancel/webhook paths only ran their SQL under the mock).

### Second batch (2026-10-12, migration 071)
Same method (real local Postgres, real routes); 21 new checks plus a download-memory harness.
- **Public tables no longer expose the owner's account email.** `GET /tables/:id` and
  `/tables/shared/:token` returned `user_email` to anyone (artists' showcases included).
  `tableForViewer()` now keeps it only for the owner/admin — the planner (`App.tsx`, and
  planner-lab) still compares it to decide Save-vs-copy, so for anyone else its absence reads as
  "not yours". The public gallery's creator-name fallback was the email's local part; now
  `'Anonymous'`.
- **Refunds claim the line before calling Stripe** (`UPDATE … WHERE refunded_at IS NULL`), undo
  the claim if Stripe refuses, and pass idempotency key `refund-item-<orderItemId>`. A double-click
  or two admins used to send two Stripe refunds. Applies to the single-line route and
  `refund_buyers`.
- **Payouts can't double-pay on a lost Stripe response.** Each transfer is tagged
  `transfer_group = payout_<id>` (also its idempotency key; stored in `payouts.transfer_group`, 071).
  `transferPayout()`: confirmed → paid; Stripe definitely refused (`isAmbiguousStripeError` false)
  → failed + earnings released, as before; unknown (timeout/5xx/connection) → payout stays
  `pending` with earnings held. `reconcilePendingPayouts()` runs at the start of each payout cycle:
  for each pending payout older than 10 min it looks the transfer up by group and records it, or
  sends it (row-locked, writes on the same client). Pre-071 pending payouts have no group and are
  only logged for a manual Stripe-dashboard check.
- **ZIP downloads have a memory budget** (`ZIP_BUFFER_BUDGET_MB`, default 192, per download).
  Measured on 8 × 60 MB incompressible files with a slow client: server held 480 MB before, 187 MB
  after; a client that disconnects now stops further R2 fetches (3 of 8 vs all 8). The single-STL
  stream no longer hangs (and leaks its R2 stream) when the buyer cancels — it used to wait for a
  `drain` that never comes and was logged as a 500. Watermark functions untouched. The single-file
  ASCII path still buffers one whole file.
- **Bundles containing a taken-down (archived/flagged) or deleted model can't be bought.** Draft
  models inside a bundle are still allowed (bundle-only models).

### Rate limits keyed on the real visitor (2026-10-12, no migration)
Express had no `trust proxy`, so behind Railway's edge `req.ip` was the proxy's address and every
visitor shared one bucket. Reproduced locally: 16 failed logins from one visitor locked a
**different** visitor out of logging in (429). Now each visitor has their own bucket; same test →
the second visitor gets a normal 401.
- **`utils/clientIp.ts`.** `app.set('trust proxy', trustInternalProxies)` trusts only internal hops
  (loopback, private, link-local, `100.64.0.0/10` CGNAT that Railway uses), so a visitor can't spoof
  past them — they can only add X-Forwarded-For entries to the left of what the edge records.
  `clientIp(req)` then swaps in `CF-Connecting-IP` **only** when the address found is in Cloudflare's
  published ranges (override with `CLOUDFLARE_IP_RANGES`), so it works whether or not Cloudflare
  fronts `api.artifactarmoury.com` and can't be forged via the raw railway.app URL. IPv6 is keyed by
  /64. Railway doesn't document its header behaviour (staff answers conflict), and the live API
  wasn't reachable from the session that built this — so this design doesn't depend on it.
  **Verify after deploy:** log or eyeball `Rate limit exceeded` lines' `ip` field — it should be a
  real public address, not `100.x`/`10.x`.
- **General limit** (`GENERAL_RATE_LIMIT_MAX`, now default **300**/15 min, was a hard-coded 100 that
  in practice was shared site-wide) skips `/health*` and planner `preview.glb` requests, which
  `previewRateLimit` already counts — counted twice, one planner table could exhaust a visitor's budget.
- **Redis (`REDIS_URL`, optional; not set in prod) now actually works.** Before, the limiters were
  built at import time while the client was still null, and the store was passed a `client` option
  rate-limit-redis 4 doesn't take — so setting it did nothing (or would have crashed). Each limiter
  now uses `ResilientStore`: Redis while connected, in-process memory otherwise, so an outage
  degrades to per-replica limits instead of blocking requests or crashing the server (the Redis
  store's start-up script load would otherwise be an unhandled rejection, which this app treats as
  fatal). Tested with two API servers sharing a local Redis (counts shared), Redis killed mid-run
  (requests answered in ~11 ms, limits still enforced), and a server booted with Redis unreachable.

### Low-severity batch (2026-10-12, no migration)
- **Turning 2FA off (and password change) no longer signs you out.** Both end every session via
  `invalidateUserTokens()` — including the caller's own, so the Security page's very next request
  401'd and the user was logged out. They now call `reissueSessionAfterInvalidation()`
  (`middleware/auth.ts`), which invalidates and then returns a fresh `accessToken`/`refreshToken`
  pair, with `iat` pinned to no earlier than the DB's invalidation time so app/DB clock skew can't
  make the new session look stale. `SecuritySettings.tsx` stores them. Other devices are still
  signed out. NB there is **no change-password page** in the frontend at all (only reset via
  email) — the endpoint returns the new pair for whenever one is built.
- **Review text is length-checked** (`reviewText()` in `routes/models.ts`): comment ≤ 2,000 (same as
  `ReviewModal.tsx`'s `maxLength`), title ≤ 200. A title over the 255-char column used to be a 500.
- **Deleted four dead routes** in `routes/artists.ts` (`/:id/examples`, `/:artistId/examples/:exampleId`,
  `/:id/analytics`, `PUT /:id/profile`) — they queried `artists`/`example_tables`/`stripe_transfers`,
  which don't exist, so they always 500'd; nothing called them. `db/index.ts`'s unused
  `initializeDatabase`/`runMigrations` helpers also reference missing tables and were left alone.
- 22 checks against a real local Postgres, plus the earlier suites re-run.

## Display-only artist accounts (built 2026-10-13, migration 073)
`users.sales_disabled`: the account's models and bundles stay on the marketplace and in the planner, but
nobody can buy them. Used for the Wargames3D catalogue (uploaded on WG3D's behalf) and the "Tester Artist"
account. Enforced server-side in `POST /api/orders` (`assertSellable` in `routes/orders.ts`, both the
single-model and bundle paths); the storefront shows "Display only" instead of Add to cart (`ModelCard`,
`ModelDetails`, `BundleDetails`), and the planner never auto-adds them to the basket
(`addModelForAssetToCart`, plus the read-only "Add to basket" button). 073 sets the flag by matching
`artist_name`/`display_name` against "Tester Artist" and "wargame%3d%" — check which accounts it caught.
To start selling: `UPDATE users SET sales_disabled = false WHERE email = '...';`

## Read notifications self-delete after 12h (built 2026-10-14, migration 074)
`notifications.read_at` is stamped when a notification is marked read (single or read-all).
`services/notificationCleanup.ts` runs hourly on the API server and deletes rows read more than
`NOTIFICATION_READ_TTL_HOURS` (default 12) ago; unread rows are never deleted. 074 sets
`read_at = NOW()` on already-read rows so they go 12h after deploy, not all at once.
Typechecks; **SQL not run against a real Postgres** (no local DB).

## Bundle store page fixes (built 2026-09-09)
Three small buyer/artist-facing gaps on the bundle feature (see "Pricing model — DIGITAL STL ONLY
+ BUNDLES" above), fixed together in one session:
- **Thumbnail upload had no visible button.** `BundleForm.tsx` (used by both `CreateBundle.tsx`
  and `EditBundle.tsx`) had a bare unstyled `<input type="file">` — restyled to the same bordered
  "Choose image…" label + `Upload` icon pattern `CreateModel.tsx` already uses for its own
  thumbnail field, so there's now something to actually click.
- **Bundle savings are now shown to buyers.** `BundleDetails.tsx` sums each included model's
  `basePrice` and compares it to the bundle's own (sale-aware) price, rendering "Bought
  separately: £X" vs. "Bundle £Y — you save £Z (N%)" — once under the model list, once in the buy
  panel — but only when the saving is actually positive.
- **Owned models are now flagged inside a bundle.** Each model row gets a "You own this" badge
  when the signed-in buyer already holds it (reusing the `GET /orders/entitlements` query the page
  already ran for the "you own every model" banner — no extra request), plus an owned-count
  summary line under the section heading.
- Frontend typechecks clean. Not built: the `/bundles` **list** page cards still show only the
  bundle price, no savings badge — only the detail page (`/bundles/:id`) has it; a reasonable
  follow-up if wanted, not requested.

## Social trailer (built 2026-10-06, `trailer/`, not deployed)
A standalone Vite project (port 3200, `.claude/launch.json` → "trailer") that renders a ~19.7 s
9:16 advert from the **real** showcase table ("South East Asian village", share token in
`trailer/content.json`) plus the Gothic church and WW2 figures, and exports a frame-exact H.264
MP4 in the browser (WebCodecs + mp4-muxer, 5-sample motion blur, ~7 min). It imports the
planner's `loaders.ts` / `tableMaterials.ts` / `elevation.ts` straight out of `frontend/` (with
`three` aliased to the frontend's copy) and changes nothing in `frontend/`. Assets are cached by
`npm run fetch-assets` into the gitignored `trailer/public/cache` (the table textures too, because
the R2 CDN's CORS doesn't admit localhost). All timings live in `trailer/src/config.ts`, in beats.
See `trailer/README.md`. Live-data caveats when it was built: every listing's artist is
"Tester Artist" (shown as the on-screen credit unless `displayOverrides` in content.json is
filled in) and the "American military" thumbnail on the marketplace is a house image.

## Mix-and-match options on the product page (built 2026-12-26, migration 092)
An artist groups files already in a listing into choices ("Turret: short gun / long gun / none"); buyers switch
between them on a 3D view ("Build yours" under the photo). Preview only: one price, one purchase, full ZIP.
- **ADMIN ONLY for now (2026-12-30):** `OPTIONS_ADMIN_ONLY` in `services/modelOptions.ts` (the real lock) and in
  `frontend/src/utils/modelOptions.ts`. Set both to `false` to open it to artists and buyers; anything admins saved while
  testing then becomes public. Admins get a "Create variant showcase" link on every multi-file product page.
- **Data:** `models.options_config` JSONB `{base, groups, placement}`; ids are `model_parts.id` or `'primary'`.
  Validated by `services/modelOptions.ts`, saved by `PUT /api/models/:id/options`. `GET /:id` drops options whose
  files were replaced or removed.
- **3D:** `components/options/OptionsViewer.tsx` loads the same protected preview GLBs as the planner. GLBs keep the
  STL's own coordinates, so files exported in assembled position line up by themselves; others need a nudge
  (`placement`, mm, applied after the listing's default tilt).
  On the setup page the artist clicks a part, drags it (slides flat), pulls an arrow (one way) or the white ring (turn);
  `OptionsViewer` trims three.js's stock TransformControls handles (private `_gizmo`, so re-check it if three is upgraded).
- **Download-only files (`preview_skipped`)** have no GLB, so saving queues a bake for those used. They stay out of the
  planner. If such a bake fails, only the part gets `processing_error`; the live listing is never failed (`failJob`,
  `rollUpModelStatus` in `proxyBake/queue.ts`).
- **Look:** dark stand with shadows; each choice has its own colour (`groupColours`/`partColour` in `utils/modelOptions.ts`),
  tracks and wheels are dark by file name. Keep the preview's normal map on the material: it holds the fine detail.
- **Artist setup:** `/artist/models/:id/options` (`ArtistOptions.tsx`), linked from Edit model. How-to video on the page: `public/videos/variant-showcase-tutorial.mp4` via `components/artist/TutorialVideo.tsx` (shared with My Files).
- **"Create model variant showcase"** button (`utils/suggestOptions.ts`): sorts files into always-shown parts and choices from their NAMES (plain rules,
  no AI service, no cost) and mirrors a stray left/right part from its partner by shape. It only pre-fills the form; the artist checks
  and saves. Tracked vehicles that also supply loose parts are built from those (`fromSeparateParts`), so skirts, hull, turret,
  machine gun and antenna each switch by themselves (Centurion Mk.V: 24 versions). Kits with no turret that ship ready-assembled versions swap those whole files; numbered crew become "With crew / No crew". It backs off (says it couldn't) on muddled names. Turrets and crew saved out of place are not positioned: two
  shape-matching methods put the Stuart's turret about 20 mm out.
- **Tilt (2026-12-30):** `OptionPlacement` has optional `lean` (forward) and `side` (left seen from the front), degrees, applied side, lean, turn
  ('YXZ'). A spare head's own tilt sits under its id in `placement` and applies on every figure; `sockets[figureId]` tilts every head on that figure.
  On the setup page it is the pink ring in the 3D view (forward and back only; `side` is kept and drawn but has no handle).
  Fitted heads start levelled: `HeadPiece.lean` from the chin-to-nose-bridge line, stored as each head's own tilt.
- **No logo for the artist, admins and owners:** option files that are download-only get an owner GLB (041) too; migration 093
  queued it for the earlier ones, and the setup page waits for it. Buyers still get the protected proxy.
- **Spare-head sprues (2026-12-30):** when a listing has files named heads/têtes, the button takes the heads off each frame and
  fits them to every headless figure (`utils/headSprue.ts`, plain geometry on the 3D preview, run in the browser; nothing new is stored
  on the server). A single head is `<file id>#<n>` in `partIds`; `options_config.sockets[figureId]` says where a head goes on that figure,
  so moving one head moves them all on it. Files without a preview are baked first (`POST /:id/options/previews`) and the page carries on
  by itself. Tuned on 28 mm figures by Des Tranchées Aux Barricades: 91/91 heads on 12 sprues, 30/30 necks, 0 false necks on the 6 figures
  that already have heads. A listing's own first file is skipped when its preview is an assembled scene. `npm run test:heads` (frontend).
- Tested against a local Postgres 16 with the live M3A1 Stuart previews. Not tested: a real worker bake of an option.

## Basket reminder emails (built 2026-12-30, migration 094)
One email to a signed-in shopper who left items in the basket for 24 h. **On unless they opt out**
(`users.email_basket_reminders`, default true, existing accounts included; Callum's decision). Opt-out box at sign-up, switch in the
cart drawer, checkout and Profile settings, link in every email. The followed-artists emails stay opt-in.
- The basket normally lives only in the browser. `components/cart/BasketSync.tsx` copies it to `saved_baskets` (`PUT /api/cart/saved`)
  only while reminders are on; the server refuses to store it otherwise. Turning reminders off deletes it.
- `services/basketReminders.ts` runs every 15 min on the API server. Max one email per basket and one a week; needs a verified email;
  skips items the person can't buy (keep `buyableLines` in step with `POST /orders`). `basket_reminder_log` is claimed before sending.
- The email link is `/checkout?basket=saved`, which refills the basket on any device. No prices in the email (VAT depends on country).
- Knobs: `BASKET_REMINDERS_ENABLED=false` stops the emails, `BASKET_REMINDER_DELAY_HOURS` (24), `BASKET_REMINDER_GAP_DAYS` (7).
- Tested against a local Postgres 16 and in a browser; no real email has been sent through Resend.

## Kickstarter preview listings (built 2027-01-01, migration 095)
A listing people can see and use in the planner but not buy, with a "Join the Kickstarter" button. **Admins set it**
(`/admin/models` → open a model → Kickstarter preview); artists can't. `PATCH /api/admin/models/:id/kickstarter`.
- `models.preview_only` + `models.kickstarter_url` (https kickstarter.com / kck.st only, `utils/kickstarterLink.ts`; keep the artist's
  `?ref=` tag, it is how AA's cut is counted). The button shows only while `preview_only` is on, even if a link is still stored.
- The API folds `preview_only` into `sales_disabled`, so cards, bundles and the planner's auto-basket treat it as not for sale. The real
  lock is `assertSellable` in `routes/orders.ts` (single models and bundles containing one). Also left out of sales and basket reminders.
- Any new query that returns models needs `(u.sales_disabled OR m.preview_only) AS sales_disabled, m.preview_only, m.kickstarter_url`.
- People who bought it before it became a preview keep their download.
- **Click count:** every button (cards, product page, planner) posts to `POST /api/analytics/kickstarter-click`, stored as a
  `kickstarter_click` event with the link used. Bots and admins are left out. Totals show in the admin Kickstarter preview panel, per
  listing and per link (one campaign can have several listings). Clicks only: pledges are only visible to the artist.
- Tested against a local Postgres 16 and in a browser. Downloads by non-buyers not tested (no local storage); that code is unchanged.

## Gotchas that have already bitten us
- **Postgres string numerics:** `DECIMAL`/`NUMERIC`/`AVG()`/`COUNT()` come back as
  **strings**. Coerce with `Number()` before `.toFixed()` etc. (`transformers.ts`,
  `utils/format.ts`).
- **Migrations lagged the code:** columns can exist in `src/db/schema.sql` but not
  in migrations. Add missing ones via `ADD COLUMN IF NOT EXISTS` (see 006/007).
- **ESM in a CommonJS build:** `@gltf-transform/core` is ESM-only → loaded via a
  `new Function('s','return import(s)')` dynamic import in `fileProcessor.ts`.
  Migrate scripts must use CommonJS `__dirname`, not `import.meta.url`.
- **CORS is exact-match, no trim** (`middleware/security.ts`) — `ALLOWED_ORIGINS`
  entries must match the browser Origin character-for-character.
- **R2 texture CORS:** the bucket CORS uses `AllowedOrigins: ["*"]` (public assets)
  so the 1-year immutable cache doesn't serve header-less responses. After
  changing R2/cache, **Purge Everything** in Cloudflare.
- **`Input` needs `forwardRef`** or react-hook-form can't read field values
  (broke Register/Login). Any new RHF-driven UI component must forward its ref.
- **On-demand rendering** in the planner: async assets (GLB/textures) must nudge
  `requestRender()` or they only appear on the next camera move. Shared
  `THREE.LoadingManager` in `scene/loadManager.ts` drives the loading bar.
- **Table-surface textures** are WebP on R2 at `textures/<id>/{albedo,normal,arm}.webp`
  (ARM packing). Optimizer: `backend npm run optimize:textures`.
- **Dead duplicate:** the nested `artifactarmoury-planner/` dir is junk (a stale
  copy with 100MB+ STLs) that got swept into git — safe to strip later; the live
  tree is the repo root. Cloudflare Pages has a **25MB/file limit** (why big GLBs
  can't ship with the site — they belong on R2).

## Git state
- `main` is the deploy branch. Its history was **force-pushed** on 2026-07-01 to
  make the local working copy authoritative over an older Jan-2026 GitHub publish.
- The old GitHub version is preserved on branch **`backup/github-jan-2026-publish`**
  (it had a different, component-based planner UI — LeftSidebar/TopToolbar/etc.).

## Current state / where we left off (Stage 4 end-to-end test)
- Full seller pipeline + anti-theft is built, typechecks, and is committed to `main`.
- Artist test account: **`firefox68@hotmail.co.uk`** — promoted via
  `UPDATE users SET role='artist', email_verified=true WHERE email='…'` (run in
  Railway Postgres). A fresh DB has no artists/admins.
- Verified working live: registration/login (after the `forwardRef` fix), upload →
  processing → `ready`, model view (after the numeric-coercion fix).
- **Anti-theft proven end-to-end (automated, `npm run test:stage4`):** against real
  binary STLs, using the exact production service fns, all pass —
  (1) watermark adds 0 bytes / leaves geometry byte-identical / header decodes to
  the issued buyer+order / a tampered header fails the GCM tag; (2) re-uploading the
  *downloaded* file matches the original fingerprint (distance 0.0000 → rejected);
  (3) stripped-header thief: trace fails but the fingerprint still catches it;
  (4) an unrelated model doesn't match (0.39, no false positive). Script:
  `backend/scripts/test-stage4-e2e.ts`.
- **Stage 4 PROVEN LIVE (2026-07-03) ✅ — full chain end-to-end on production:**
  (a) artist self-download traced (buyer=artist id, order=`0000…` sentinel);
  (b) a real *buyer* purchase→download→trace: buyer `callumjwhite95@hotmail.co.uk`
  (id `ea58abec…`, role `customer`) bought model "Gothic Ruin Corner"
  (`eaa273ff…`) and the trace of their downloaded STL decoded to
  buyer=`ea58abec…`, order=`9edeff99…` (a real non-zero order) — the watermark
  traces a leaked file to the exact buyer+purchase. The anti-theft feature is done.
- **Bug found & fixed during the test:** `POST /orders/:id/confirm` 500'd because it
  `JSON.parse()`d the **JSONB** `model_snapshot` column (pg already returns it
  parsed). Fixed in `routes/orders.ts` (parse only if it's a string). The crash was
  cosmetic — it fired *after* the `payment_status='succeeded'` commit — but it broke
  print-job submission for every order. **Push this fix.**
- **New tooling (this session):** `npm run db:query -- "<SQL>"`
  (`scripts/db-query.ts`) runs one-off SQL on prod from a laptop **without psql**
  (uses pg + `DATABASE_PUBLIC_URL`; run `railway run` linked to the **Postgres**
  service). This is the preferred one-off-SQL path now.
- **Checkout caveat:** the frontend checkout page is still a stub
  ("Stripe UI integration coming soon"), so the purchase above was driven by
  calling `POST /api/orders` + `/confirm` directly with the buyer's JWT (the mock
  `getPaymentIntent` returns `succeeded` for any id). The backend order flow works;
  only the checkout **UI** is unbuilt.
- **Artist "My Models" dashboard BUILT (2026-07-03):** `ArtistModels.tsx` and
  `EditModel.tsx` were empty stubs — now real. My Models lists all of the artist's
  models incl. **drafts** and still-processing/failed ones (via new
  `modelsApi.getMyModels` → `GET /models/my-models`), with status/processing badges
  and **Publish / Unpublish / Edit** actions; Publish is disabled with an inline
  reason until the model is ready + has a thumbnail + a ≥20-char description. Edit
  page loads the model, edits name/desc/category/tags/price (PATCH `/models/:id` —
  fixed `updateModel` from a wrong `PUT`), shows a live 0/20 description counter, and
  has **Save & publish**. Backend `my-models` query now also selects
  `processing_status`/`processing_error`; `mapModelRecord` now maps
  `status`/`visibility`/`processingStatus`/`downloadCount`.
- **Artist can now DELETE a model** (My Models → Delete, with a confirm). Hits the
  existing hard-`DELETE /models/:id`, which removes the row — and therefore its
  `geometry_fingerprint` + `file_hash` — so the artist can **re-upload the same
  model later** without the dedup blocking it. Caveat baked into the confirm text:
  it also deletes the R2 files and, via `order_items.model_id ON DELETE SET NULL`,
  any buyer who purchased it loses download access (their order row survives).
- **Planner "can't place a marketplace model" — FIXED (root cause):** the palette is
  built from the API catalogue (`loadAssetsFromAPI` → `store().assets`), but the
  scene's ghost/placement code resolved assets via `getAssetById`, which only knew
  the **local demo manifest**. So an API model highlighted on click but produced no
  ghost and couldn't be placed. Fix: `loadAssetsFromAPI` now calls a new
  `registerAssets()` (`core/assets.ts`) that merges the API assets into the by-id
  lookup. **Second planner fix (scale):** API models come from mm-authored STLs, so
  their GLB rendered ~1000x too big (mm treated as metres) — a piece filled the whole
  screen. `loadAssetsFromAPI` now sets `scaleToFit: true` and `loaders.ts` uniformly
  rescales the GLB to the model's real-world `aabb` (DB dims ÷ 1000); dev-manifest
  GLBs (already metres) are untouched. NOTE the two separate carts remain by design:
  the **shop basket**
  (`store/cartStore.ts`, `cart-storage`) vs the **planner** (its palette + its own
  table-derived basket). Flow is planner→cart (`addLayoutToShopCart`); shop-basket
  items do NOT appear on the planner table. That disconnect still confuses users —
  a UI clarification is a good follow-up.
- **Planner opens on a CLEAR table now:** the auto starter-layout was removed
  (`App.tsx`) — it had been placing 5 copies of the first API asset (its demo ids
  like `floor` aren't in the API catalogue, so `pick()` fell back to `assets[0]`).
- **Models were rendering ON THEIR SIDE — fixed at source:** `convertSTLtoGLBPure`
  copied STL verts straight through, but STL is **Z-up** and glTF is **Y-up**, so
  every pure-Node GLB lay on its side (Blender's exporter converts; prod has no
  Blender). Now rotates `(x,y,z)→(x,z,-y)` for positions + normals. **Only affects
  GLBs generated after deploy** — existing models must be re-processed (delete +
  re-upload) to get an upright GLB.
- **Manual tilt/pitch control ADDED:** placed pieces now have an optional
  `Instance.pitchDeg` (tilt about X, in addition to `rotationDeg` yaw). Tilt the
  selection with **T** / **Shift+T** (±`rotationStep`, 90° in snap mode) or the
  RotateCw/RotateCcw toolbar buttons that appear when pieces are selected.
  `store.tiltSelected(deltaDeg)` patches via `updateInstances` (undoable);
  `InstancedScene.composeMatrix` applies yaw×pitch about the base-centre. This is
  the robust fallback for any model whose STL wasn't Z-up. (Known minor: the
  selection outline stays upright; the ghost doesn't pitch — tilt is applied to
  already-placed pieces.)
- **Planner FPS drop when close + moving camera — mitigated:** the render loop
  continuously re-renders while the camera moves, so a heavy print-resolution GLB at
  close range (max fill) tanked the framerate. Added **adaptive resolution**
  (`ThreeStage` render loop: renders at `LOW_DPR` while `cam.update()` reports motion,
  snaps back to `FULL_DPR` when settled) and skipped hover-raycasts while a mouse
  button is held (camera orbit). ROOT CAUSE still open: `convertSTLtoGLBPure` keeps
  every triangle of the raw STL un-indexed — the proper fix is **decimating the
  preview GLB** on the backend (e.g. `@gltf-transform/functions` `simplify` +
  meshopt) so heavy uploads aren't million-triangle previews. Draco alone won't help
  render cost (same triangle count after decode); decimation reduces it.
- **Preview GLB optimisation DONE (decimate + Draco):** `convertSTLtoGLBPure` now
  builds the mesh **positions-only** (STL flat per-face normals were blocking
  welding/decimation — every edge a seam), then weld → **simplify** (meshopt, down
  to `PREVIEW_TARGET_TRIS`=150k, error 0.004) → **crease-angle normals**
  (`PREVIEW_CREASE_ANGLE`=45° — pure smooth normals over-softened models; crease
  keeps hard edges crisp) → re-weld/dedup → **Draco** compress. (First pass used 60k
  + smooth normals; user found it lost too much detail + too smooth, hence 150k +
  crease.) sandbags 307k→150k tris (~3MB GLB). New deps:
  `@gltf-transform/functions`+`/extensions`,
  `meshoptimizer`, `draco3dgltf`. The **STL buyers download/print is untouched** —
  only the preview changes (now smooth-shaded, slightly decimated). Draco is safe
  because the ONLY consumer of these GLBs is the planner's `loaders.ts` (DRACOLoader
  wired, decoder at `/draco/`); marketplace pages use PNG thumbnails, and
  `assets.ts loadGLTFScene` (bare loader, no Draco) is dead code. Existing models
  need a **re-upload** to regenerate the optimised GLB (same re-upload also fixes
  orientation). Tune via `PREVIEW_TARGET_TRIS`.
- **Per-model footprint mask (planner):** placement/stacking used each piece's
  bounding-box rectangle, so placing a piece anywhere in a model's square (beside it,
  or in an L-corner's opening) made it stack. Now `core/footprintMask.ts` rasterizes
  each model's top-down silhouette into a 64² bitmap (computed from GLB geometry in
  `loaders.ts` at load), derives a per-cell mask at the current grid size + rotation
  (rotation is correct-by-construction: cell centres rotated by the same Y-matrix the
  mesh uses; validated on an L-shape), and `footprintCellsFor()` returns only covered
  cells (offsets cached per asset|grid|rot for perf). Wired into `placedCells`
  (elevation → surfaceTop/collision) and `ghostCells` (ThreeStage). Falls back to the
  full rectangle while the GLB loads or for degenerate masks. Validated on STLs:
  floor→full, barrel→filled disc (empty bbox corners), sandbags→solid. KNOWN cosmetic:
  the green/red `cellHi` placement highlight still draws the bbox square, not the mask
  shape (follow-up).
- **Per-account + collaborative planner DONE (share-link → edit-a-copy):** the 3D
  planner now loads/saves via the account-scoped **tables API** instead of
  `localStorage`. `App.tsx` takes `{ tableId?, shareToken? }`; a load effect fetches
  (`tablesApi.getById` / `getSharedTable`), maps the server shape via new
  `state/tableMapping.ts` (`serializeLayout`/`deserializeLayout` ↔ `table_config` +
  `layout_data.models`, incl. `pitchDeg`/`level`), and applies it via a new store
  action `applyLayout`. **Save** (`handleSave`): guests → toast + `/login`; owner of a
  loaded table → `updateTable`; new/scratch or a shared copy → `createTable` then
  navigate to `/planner/t/:id` (and it becomes owned). Routes: `/planner` (scratch),
  `/planner/t/:id` (edit own), `/planner/s/:token` (open a shared table as an editable
  copy). `Planner.tsx` reads params→props; `EditTable` passes its `:id`. `MyTables.tsx`
  now lists the user's server tables (Open → `/planner/t/:id`, **Share link** — makes it
  public + copies `…/planner/s/:token`, Delete). Backend `user_tables` API is
  **email-based** (trusts `user_email` in body/query — pre-existing; a JWT-auth
  hardening is a good follow-up). Frontend typechecks clean.
- **Model stacking (planner):** the planner already auto-rests pieces on the surface
  under the cursor, but `surfaceTop` only counted modular tiles with
  `elevation.heightUnits` — uploaded models (no metadata) contributed 0, so they
  never stacked. Added `surfaceUnits(asset)` in `core/elevation.ts` that falls back
  to real height (`aabb.y / LEVEL_HEIGHT`, fractional) for models without metadata;
  `surfaceTop`/`occupyUnits` use it. Now placing a model over another auto-stacks on
  its **exact** top (base level is fractional → `levelToY` gives the exact Y; only the
  collision grid rounds, so visuals are pixel-perfect). Side-by-side / open-corner
  placement is unaffected (different footprint cells). To bury/intersect instead,
  PageDown (+ hold Alt to permit overlap). `placementLevel` badge now rounds.
- **Login fixes:** `Login.tsx` never redirected after a successful sign-in (Register
  did) — added `navigate('/')`. And there were **two `<Toaster>`s** (app.tsx root +
  MainLayout) — duplicate react-hot-toast Toasters run conflicting dismiss timers so
  toasts wouldn't auto-dismiss; removed the MainLayout one (keep exactly one at the
  app root). (The planner-footprint "can't place inside an L-corner" request was
  dropped — holding **Alt** already allows free/overlapping placement; it's a
  tutorial/discoverability gap, not a bug.)
- **Still-latent frontend bug (NOT fixed):** `modelsApi.uploadThumbnail` and
  `uploadModelFile` POST to `/models/:id/thumbnail` and `/models/:id/file`, but those
  routes **don't exist** (only `POST /models/:id/images`). So a draft with no
  thumbnail currently can't get one via the UI — publish will be blocked. Add the
  routes (or point the client at `/images`) before that path matters.
- **Known unfinished polish:** the demo starter models (`floor/bottom/top/…glb`,
  git-ignored, 100MB+ raw) aren't hosted, so the planner opens with grey **box
  fallbacks**. To fix: Draco-compress + upload to R2 at `assets/models/`.

## Operational how-tos
**Run one-off SQL on production** (promote an artist, inspect data, etc.):
- Railway → **Postgres** service → **Data**/**Query** tab → run SQL. Or via CLI:
  ```
  railway link              # select project, then the Postgres service
  railway connect Postgres  # opens a psql shell
  ```
  The private `DATABASE_URL` is **not** reachable from a laptop directly — use
  `railway connect` (or `DATABASE_PUBLIC_URL`), not a local `psql "$DATABASE_URL"`.
  Example — promote the test artist:
  ```sql
  UPDATE users SET role='artist', email_verified=true WHERE email='firefox68@hotmail.co.uk';
  ```
  (Role is baked into the JWT, so the user must **log out/in** after promotion.)

## Artist onboarding is now self-serve (built 2026-09-09, migration 063)
The backend has always had a working `POST /auth/register/artist` (invite code -> artist
account) and the admin could mint invite codes at `/admin/artist-applications` — but **no
frontend anywhere collected an invite code**, so the documented path ("we email you a code")
was a dead end and every artist still had to be created by hand-run SQL. Fixed:
- **`POST /auth/upgrade-to-artist`** (new) turns the **signed-in** account into an artist
  against an invite code. Upgrading in place rather than registering again matters because
  `users.email` is UNIQUE — a buyer who starts selling would otherwise have to abandon the
  account holding their purchases, downloads and saved tables. The invite row is taken
  `FOR UPDATE` inside the transaction, so two people racing for a one-use code can't both win.
  It returns **fresh tokens**: role lives inside the JWT, so the old one still says `customer`
  and every artist route would keep 403ing until they happened to log out and back in.
- **UI:** `pages/artist/RedeemArtistInvite.tsx`, rendered on the already-sign-in-gated
  `/apply-artist` page (which previously just said "use it during registration" and offered
  nowhere to do so, plus a dead "Email the curation team" button — now a real `mailto:`).
- **`PATCH /admin/users/:id/role`** (new) replaces the hand-run `UPDATE users SET role=...`.
  Buttons on `/admin/users`. **Authority is split deliberately:** customer<->artist is routine
  seller onboarding that any admin can do (gating it on super-admin would push everyone back to
  raw SQL, which is what this replaces), but granting **or removing** `admin` is privilege
  escalation and stays super-admin-only. Every role change calls `invalidateUserTokens()` —
  a demotion would otherwise leave them holding an `artist` token for up to 7 days.
- **Seller terms are now recorded** (`users.artist_terms_accepted_at` + `artist_terms_version`
  + `became_artist_at`). Buyers have had `orders.terms_accepted_at` since 042; the artist side —
  the party we take commission from, hold files for and pay out to — had nothing. The **version**
  is stored alongside the timestamp because "they accepted" stops being evidence once the text is
  edited. Bump `SELLER_TERMS_VERSION` in `services/artistOnboarding.ts` when the terms change.
  **An admin promotion deliberately writes NO terms acceptance** — an admin clicking a button is
  not that person agreeing, and recording it as though it were would fabricate the exact evidence
  this migration exists to keep honest.
- Invite validation was written out twice with different behaviour; it now lives once in
  `services/artistOnboarding.ts` (`checkInvite`/`assertInviteUsable`), used by register, upgrade
  and verify alike.
- **Untested against a real Postgres or a real invite redemption** — same `DB_MOCK=true` limit as
  everything else here. Verify on first deploy by minting a code and redeeming it on a customer
  account.

## In-app artist applications (built 2026-10-02, migration 068)
Applying to sell used to mean emailing a portfolio to `artists@`, with nothing recorded. A signed-in
customer now applies on `/apply-artist` (`ArtistApplicationForm.tsx`): store name, about, what they make,
website, up to 5 social links, "sells elsewhere", and **3 to 10 portfolio images** (PNG/JPG/WebP, 10MB each,
presigned straight to R2 under `applications/`, same pattern as the Contact page).
- **Tables:** `artist_applications` + `artist_application_images`. A partial unique index allows only ONE
  `pending` application per user; re-applying after a rejection is fine. The decision reason is stored,
  since it is what the applicant was told.
- **Backend:** `routes/artistApplications.ts` (`/api/artist-applications`: `presign-image`, `mine`, submit).
  Admin review lives in `routes/admin.ts` (`/api/admin/artist-applications`, list/detail/`approve`/`reject`).
  Both decisions claim the row atomically (`WHERE status='pending'`) so two admins can't double-decide.
- **Approve** mints a single-use invite code (valid 30 days) in the same transaction and emails it
  (`sendApplicationApproved`); the code is also returned by `/mine` so the applicant's page pre-fills the
  existing redeem form. **Reject requires a reason** (10+ chars), emailed to the applicant. Both also create an
  in-app notification. Emails are best-effort (`sendEmail` never throws), so the decision is saved regardless.
- **Admin UI:** `/admin/artist-applications` now has an **Applications** tab (review queue + detail panel
  with image lightbox) and the old **Invite codes** tab for hand-made codes.
- The invite code is NOT locked to the applicant's email: it is a normal single-use code.
- **Untested against a real Postgres, real R2 uploads or real emails** (DB_MOCK limitation). Verify on the
  first deploy after migration 068: submit as a customer, approve as admin, redeem the code.
- Privacy Policy should mention that application details and portfolio images are collected and reviewed.

## Error tracking: Sentry (built 2026-09-09)
Previously a production 500 existed only as a Railway log line, so a crash affecting real users
was invisible unless one of them complained. `@sentry/node` (backend + worker) and
`@sentry/react` (frontend) are now wired in, **entirely optional** — with the DSN unset every
call is a no-op, so local dev and forks are unchanged.
- **Set `SENTRY_DSN` on BOTH Railway services** (API + worker) and `VITE_SENTRY_DSN` on
  Cloudflare Pages. Optional: `SENTRY_TRACES_RATE` / `VITE_SENTRY_TRACES_RATE` (default **0** —
  tracing is billed per transaction and this is here to catch crashes, not to profile).
- **Only 5xx is reported.** 4xx is the API correctly rejecting a bad request; shipping it would
  bury real crashes in routine traffic. Hooked into `errorHandler`, `handleUncaughtException`,
  `handleUnhandledRejection` (both **flush before `process.exit`** — otherwise the crash that
  killed the process is exactly the one Sentry never hears about), the pre-existing `reportError`
  stub, the worker's poll-loop catch, and the frontend `ErrorBoundary`.
- **The worker gets it too, and matters most** — it runs the memory-heavy work, so it is the
  process most likely to die, and the one nobody is watching since it serves no traffic.
- **PII is off by design.** This site holds real names, addresses and payment references, so
  `sendDefaultPii` is false, request bodies are never attached, auth/cookie/`stripe-signature`
  headers and password/token/code-ish query keys are scrubbed in `beforeSend`, and **Session
  Replay is deliberately NOT enabled** (it records the DOM, which at checkout includes billing
  addresses). User context is **id + role only, never the email** — enough to tell "one user hit
  this 40 times" from "40 users hit it once", which is the actual diagnostic need.

**RUNBOOK — "uploads are stuck at processing"** (the most likely invite-day failure).
Symptom: an artist uploads and the listing never gets a preview; `processing_status`
stays `processing`. Because `MODEL_INGEST_WORKER_ENABLED=true` and that queue has **no
in-process fallback** by design (see 057), a dead worker means *every* upload hangs while
the rest of the site looks perfectly healthy.
1. **Look:** `/admin/queues` (admin nav -> "Processing Queues"). It shows live workers, per-queue
   depth, the oldest waiting job, and which models are stuck. `GET /health/queues` returns the
   same verdict as 200/503 for an external uptime monitor.
2. **Diagnose:** if "live workers" is 0, the worker service is down -> `railway logs` on the
   **worker** service. If workers are live but the ingest queue's oldest job is old, it is
   wedged or crash-looping on one job — the logs name the model.
3. **Fix:** restart the worker service on Railway. Queued jobs resume on their own; a job that
   was mid-flight is reclaimed once its lock goes stale. Nothing is lost, so restarting is
   always safe.
4. **Individual stuck job:** requeue it from `/admin/queues`
   (`POST /api/admin/queues/:queue/:jobId/requeue`) — this clears `locked_at`/`locked_by` and
   resets `attempts`, so a job that burned its `max_attempts` can run again.
5. **Last resort** (worker cannot be brought back): unset `MODEL_INGEST_WORKER_ENABLED` to fall
   back to in-process ingest. This restores uploads but reinstates the OOM risk to the API
   server that 057 exists to remove — a deliberate emergency trade, not a resting state.

The alarm that tells you all this without looking: `services/queueAlarm.ts`, polled every
5 min on the **API server** (never the worker — an alarm inside the process it watches cannot
report that process being dead). It emails `SUPPORT_EMAIL` *and* raises an in-app admin
notification, because `sendEmail()` swallows its own failures by design. It latches per
incident (`queue_alert_state`, migration 062), so an ongoing outage mails once, repeats at most
every `QUEUE_ALARM_REPEAT_MS` (6h), and sends one recovery notice. Knobs:
`QUEUE_ALARM_ENABLED=false` to mute, `QUEUE_WORKER_STALE_MS` (5 min), `QUEUE_STUCK_MS` (20 min),
`QUEUE_DEPTH_WARN` (25), `QUEUE_HEALTH_TOKEN` to require a token on `/health/queues`.

**Trace a downloaded STL's watermark** (identify which buyer a leaked file came
from). Run via `railway run` so the production `WATERMARK_SECRET` is injected:
  ```
  cd backend
  railway link    # link the backend service
  railway run npm run trace:watermark -- "C:\path\to\downloaded.stl"
  ```
  Prints the model / buyer / order IDs, or "no valid watermark" if the header was
  stripped — in which case the **geometry fingerprint** is the fallback proof
  (it's already stored per model and rejects the re-upload automatically).

## Also see
- `memory/MEMORY.md` (+ files) — persistent user prefs & project state, auto-loaded.
- `RAILWAY_DEPLOYMENT_GUIDE.md`, `R2_SETUP.md`, `TABLE_TEXTURES.md` (older, partly
  superseded by this file).
