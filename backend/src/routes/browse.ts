// backend/src/routes/browse.ts
// Public browsing, search, and filtering of models

import { Router } from 'express';
import { db } from '../db';
import logger from '../utils/logger';
import { optionalAuth } from '../middleware/auth';
import { searchRateLimit } from '../middleware/security';
import { asyncHandler } from '../middleware/error';
import { ValidationError } from '../middleware/error';
import { parseTermsParam, facetConditions, searchKeywords, keywordSearchSql } from '../services/facetFilter';
import { logSearch } from '../services/analytics';
import { countUnlessAdmin } from '../services/adminVisits';
import { annotateModelsWithSales, effectiveModelPriceSql } from '../services/sales';

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ============================================================================
// BROWSE MODELS (Main catalog)
// ============================================================================

router.get('/',
  optionalAuth,
  searchRateLimit,
  asyncHandler(async (req, res) => {
    const {
      category,
      tags,
      terms,
      minPrice,
      maxPrice,
      sortBy = 'recent',
      page = 1,
      limit = 24,
      search,
      fulfillment,
      artist
    } = req.query;

    const offset = (Number(page) - 1) * Number(limit);

    // Build WHERE clause. `push` binds a parameter and returns its `$n` placeholder,
    // so facet helpers and this route share one consistent numbering scheme.
    const conditions: string[] = ["m.status = 'published'", "m.visibility = 'public'"];
    const params: any[] = [];
    const push = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };

    // Category filter (legacy loose category, kept for back-compat)
    if (category) {
      conditions.push(`m.category = ${push(category)}`);
    }

    // Tags filter (any of the provided tags)
    if (tags) {
      const tagsArray = typeof tags === 'string' ? tags.split(',') : tags;
      conditions.push(`m.tags && ${push(tagsArray)}::text[]`);
    }

    // Artist filter (one artist id)
    if (typeof artist === 'string' && UUID_RE.test(artist)) {
      conditions.push(`m.artist_id = ${push(artist)}`);
    }

    // Price range, on the price the buyer actually pays (sale price when on sale),
    // so it agrees with the price sorts and the card prices.
    if (minPrice) {
      conditions.push(`${effectiveModelPriceSql('m')} >= ${push(Number(minPrice))}`);
    }
    if (maxPrice) {
      conditions.push(`${effectiveModelPriceSql('m')} <= ${push(Number(maxPrice))}`);
    }

    // Fulfillment mode (Browse tabs). 'print' narrows to models the artist has
    // enabled for third-party print-and-ship (consented + a quoted print price).
    // Anything else = digital downloads, which is every published model.
    if (fulfillment === 'print') {
      conditions.push(`m.print_consent = true AND m.print_price IS NOT NULL`);
    }

    // Keyword search: every word must match the name, description, legacy tags,
    // taxonomy term names/synonyms or artist name (see services/facetFilter.ts).
    const keywordSearch = keywordSearchSql(searchKeywords(search), push);
    if (keywordSearch) {
      conditions.push(keywordSearch.where);
    }

    // Faceted taxonomy filters: OR within a facet, AND across facets, with
    // parent→descendant roll-up (see services/facetFilter.ts).
    const termGroups = parseTermsParam(terms);
    for (const cond of facetConditions(termGroups, push)) {
      conditions.push(cond);
    }

    const whereClause = conditions.join(' AND ');

    // Determine ORDER BY clause
    let orderBy = 'm.created_at DESC';
    switch (sortBy) {
      case 'relevance':
        // Best match: models with more search words in their name first.
        orderBy = keywordSearch
          ? `${keywordSearch.rank} DESC, m.sale_count DESC, m.published_at DESC`
          : 'm.published_at DESC, m.created_at DESC';
        break;
      case 'recent':
        orderBy = 'm.published_at DESC, m.created_at DESC';
        break;
      case 'popular':
        orderBy = 'm.view_count DESC';
        break;
      case 'sales':
        orderBy = 'm.sale_count DESC';
        break;
      case 'rating':
        orderBy = 'average_rating DESC NULLS LAST';
        break;
      case 'price_low':
        orderBy = `${effectiveModelPriceSql('m')} ASC, m.created_at DESC`;
        break;
      case 'price_high':
        orderBy = `${effectiveModelPriceSql('m')} DESC, m.created_at DESC`;
        break;
      case 'name':
        orderBy = 'm.name ASC';
        break;
    }

    // Get total count
    const countResult = await db.query(
      `SELECT COUNT(DISTINCT m.id) 
       FROM models m
       WHERE ${whereClause}`,
      params
    );
    const totalCount = parseInt(countResult.rows[0]?.count ?? '0', 10) || 0;

    // Log the search (first page only, to avoid double-counting pagination). The
    // result count powers zero-result-gap analytics.
    if (search && typeof search === 'string' && search.trim() && Number(page) === 1) {
      void countUnlessAdmin(req, () =>
        logSearch(search.trim(), totalCount, { userId: (req as any).userId ?? null }));
    }

    // Trailing params for the model query (after all filter params).
    const favP = push((req as any).userId || null);
    const limitP = push(Number(limit));
    const offsetP = push(offset);

    // Get models with artist info
    const result = await db.query(
      `SELECT
        m.id, m.name, m.description, m.category, m.tags,
        m.thumbnail_path, (m.glb_file_path IS NOT NULL) AS has_glb, m.base_price, m.fulfillment_type,
        m.print_price, m.print_consent,
        m.width, m.height, m.depth, m.part_count, m.default_pitch_deg, m.default_roll_deg, m.show_in_planner,
        m.view_count, m.sale_count,
        m.published_at,
        m.artist_id,
        u.artist_name, u.artist_url, (u.sales_disabled OR m.preview_only) AS sales_disabled, m.preview_only, m.kickstarter_url,
        COUNT(DISTINCT r.id) as review_count,
        COALESCE(AVG(r.rating), 0) as average_rating,
        EXISTS(
          SELECT 1 FROM favorites f
          WHERE f.model_id = m.id AND f.user_id = ${favP}
        ) as is_favorited
       FROM models m
       JOIN users u ON m.artist_id = u.id
       LEFT JOIN reviews r ON m.id = r.model_id AND r.is_visible = true
       WHERE ${whereClause}
       GROUP BY m.id, u.artist_name, u.artist_url, u.sales_disabled
       ORDER BY ${orderBy}
       LIMIT ${limitP} OFFSET ${offsetP}`,
      params
    );

    await annotateModelsWithSales(result.rows);

    res.json({
      models: result.rows,
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total: totalCount,
        pages: Math.ceil(totalCount / Number(limit))
      },
      filters: {
        category: category || null,
        tags: tags || null,
        minPrice: minPrice || null,
        maxPrice: maxPrice || null,
        search: search || null,
        fulfillment: fulfillment || null,
        artist: artist || null,
        sortBy
      }
    });
  })
);

// ============================================================================
// ARTISTS WITH LIVE MODELS (Browse "Artist" filter)
// ============================================================================

router.get('/artists',
  asyncHandler(async (_req, res) => {
    const result = await db.query(
      `SELECT u.id, u.artist_name, COUNT(m.id)::int AS model_count
       FROM users u
       JOIN models m ON m.artist_id = u.id
       WHERE m.status = 'published' AND m.visibility = 'public'
         AND u.artist_name IS NOT NULL AND u.artist_name <> ''
       GROUP BY u.id, u.artist_name
       ORDER BY u.artist_name ASC`
    );

    res.json({ artists: result.rows });
  })
);

// ============================================================================
// SEARCH SUGGESTIONS (Autocomplete)
// ============================================================================

router.get('/suggestions',
  searchRateLimit,
  asyncHandler(async (req, res) => {
    const { q, limit = 10 } = req.query;

    if (!q || typeof q !== 'string' || q.trim().length < 2) {
      res.json({ suggestions: [] });
      return;
    }

    const searchTerm = q.trim();

    // Get matching model names and popular tags
    const result = await db.query(
      `(
        SELECT DISTINCT name as suggestion, 'model' as type
        FROM models
        WHERE status = 'published' 
          AND visibility = 'public'
          AND name ILIKE $1
        LIMIT 5
      )
      UNION ALL
      (
        SELECT DISTINCT unnest(tags) as suggestion, 'tag' as type
        FROM models
        WHERE status = 'published' 
          AND visibility = 'public'
          AND EXISTS (
            SELECT 1 FROM unnest(tags) tag WHERE tag ILIKE $1
          )
        LIMIT 5
      )
      LIMIT $2`,
      [`%${searchTerm}%`, Number(limit)]
    );

    res.json({
      suggestions: result.rows
    });
  })
);

// ============================================================================
// GET FEATURED MODELS
// ============================================================================

router.get('/featured',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { limit = 12 } = req.query;
    // Optional model-class filter (terrain | vehicles | characters). Whitelisted,
    // and passed as a bind parameter either way.
    const modelClass = ['terrain', 'vehicles', 'characters'].includes(String(req.query.class))
      ? String(req.query.class)
      : null;

    // Featured models = highest rated + most sales in last 30 days
    const result = await db.query(
      `SELECT 
        m.id, m.name, m.description, m.category, m.artist_id,
        m.thumbnail_path, m.base_price, m.fulfillment_type,
        u.artist_name, u.artist_url, (u.sales_disabled OR m.preview_only) AS sales_disabled, m.preview_only, m.kickstarter_url,
        COUNT(DISTINCT r.id) as review_count,
        COALESCE(AVG(r.rating), 0) as average_rating,
        m.sale_count,
        EXISTS(
          SELECT 1 FROM favorites f 
          WHERE f.model_id = m.id AND f.user_id = $1
        ) as is_favorited
       FROM models m
       JOIN users u ON m.artist_id = u.id
       LEFT JOIN reviews r ON m.id = r.model_id AND r.is_visible = true
       WHERE m.status = 'published' 
         AND m.visibility = 'public'
         AND m.published_at > CURRENT_DATE - INTERVAL '90 days'
         AND ($3::text IS NULL OR EXISTS (
           SELECT 1 FROM model_terms mt
           JOIN terms t ON t.id = mt.term_id
           JOIN facets fc ON fc.id = t.facet_id
           WHERE mt.model_id = m.id AND fc.slug = 'model-class'
             AND t.path = $3 AND t.is_active = true
         ))
       GROUP BY m.id, u.artist_name, u.artist_url, u.sales_disabled
       HAVING COUNT(DISTINCT r.id) >= 3 AND AVG(r.rating) >= 4.0
       ORDER BY (AVG(r.rating) * 0.6 + (m.sale_count / 100.0) * 0.4) DESC
       LIMIT $2`,
      [(req as any).userId || null, Number(limit), modelClass]
    );

    await annotateModelsWithSales(result.rows);
    res.json({
      featured: result.rows
    });
  })
);

// ============================================================================
// GET NEW ARRIVALS
// ============================================================================

router.get('/new',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { limit = 12 } = req.query;

    const result = await db.query(
      `SELECT 
        m.id, m.name, m.description, m.category, m.artist_id,
        m.thumbnail_path, m.base_price,
        m.published_at,
        u.artist_name, u.artist_url, (u.sales_disabled OR m.preview_only) AS sales_disabled, m.preview_only, m.kickstarter_url,
        COUNT(DISTINCT r.id) as review_count,
        COALESCE(AVG(r.rating), 0) as average_rating,
        EXISTS(
          SELECT 1 FROM favorites f 
          WHERE f.model_id = m.id AND f.user_id = $1
        ) as is_favorited
       FROM models m
       JOIN users u ON m.artist_id = u.id
       LEFT JOIN reviews r ON m.id = r.model_id AND r.is_visible = true
       WHERE m.status = 'published' AND m.visibility = 'public'
       GROUP BY m.id, u.artist_name, u.artist_url, u.sales_disabled
       ORDER BY m.published_at DESC
       LIMIT $2`,
      [(req as any).userId || null, Number(limit)]
    );

    await annotateModelsWithSales(result.rows);
    res.json({
      newArrivals: result.rows
    });
  })
);

// ============================================================================
// GET TRENDING MODELS
// ============================================================================

router.get('/trending',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { limit = 12 } = req.query;

    // Trending = most views in last 7 days
    const result = await db.query(
      `SELECT 
        m.id, m.name, m.description, m.category, m.artist_id,
        m.thumbnail_path, m.base_price,
        m.view_count, m.sale_count,
        u.artist_name, u.artist_url, (u.sales_disabled OR m.preview_only) AS sales_disabled, m.preview_only, m.kickstarter_url,
        COUNT(DISTINCT r.id) as review_count,
        COALESCE(AVG(r.rating), 0) as average_rating,
        EXISTS(
          SELECT 1 FROM favorites f 
          WHERE f.model_id = m.id AND f.user_id = $1
        ) as is_favorited
       FROM models m
       JOIN users u ON m.artist_id = u.id
       LEFT JOIN reviews r ON m.id = r.model_id AND r.is_visible = true
       WHERE m.status = 'published' 
         AND m.visibility = 'public'
         AND m.published_at > CURRENT_DATE - INTERVAL '30 days'
       GROUP BY m.id, u.artist_name, u.artist_url, u.sales_disabled
       ORDER BY m.view_count DESC
       LIMIT $2`,
      [(req as any).userId || null, Number(limit)]
    );

    await annotateModelsWithSales(result.rows);
    res.json({
      trending: result.rows
    });
  })
);

// ============================================================================
// GET CATEGORIES WITH COUNTS
// ============================================================================

router.get('/categories',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT 
        category,
        COUNT(*) as model_count
       FROM models
       WHERE status = 'published' AND visibility = 'public'
       GROUP BY category
       ORDER BY category`
    );

    res.json({
      categories: result.rows
    });
  })
);

// ============================================================================
// GET POPULAR TAGS
// ============================================================================

router.get('/tags',
  asyncHandler(async (req, res) => {
    const { limit = 50 } = req.query;

    const result = await db.query(
      `SELECT 
        unnest(tags) as tag,
        COUNT(*) as usage_count
       FROM models
       WHERE status = 'published' 
         AND visibility = 'public'
         AND tags IS NOT NULL
       GROUP BY tag
       HAVING COUNT(*) >= 3
       ORDER BY usage_count DESC, tag ASC
       LIMIT $1`,
      [Number(limit)]
    );

    res.json({
      tags: result.rows
    });
  })
);

// ============================================================================
// GET RELATED MODELS
// ============================================================================

router.get('/:id/related',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { limit = 6 } = req.query;

    // Get the current model's category and tags
    const modelResult = await db.query(
      `SELECT category, tags FROM models WHERE id = $1`,
      [id]
    );

    if (modelResult.rows.length === 0) {
      res.json({ related: [] });
      return;
    }

    const { category, tags } = modelResult.rows[0];

    // Find related models by category and overlapping tags
    const result = await db.query(
      `SELECT 
        m.id, m.name, m.description, m.category, m.artist_id,
        m.thumbnail_path, m.base_price, m.fulfillment_type,
        u.artist_name, u.artist_url, (u.sales_disabled OR m.preview_only) AS sales_disabled, m.preview_only, m.kickstarter_url,
        COUNT(DISTINCT r.id) as review_count,
        COALESCE(AVG(r.rating), 0) as average_rating,
        EXISTS(
          SELECT 1 FROM favorites f
          WHERE f.model_id = m.id AND f.user_id = $1
        ) as is_favorited,
        CASE
          WHEN m.category = $2 THEN 2
          ELSE 0
        END +
        CASE 
          WHEN m.tags && $3::text[] THEN 1
          ELSE 0
        END as relevance_score
       FROM models m
       JOIN users u ON m.artist_id = u.id
       LEFT JOIN reviews r ON m.id = r.model_id AND r.is_visible = true
       WHERE m.status = 'published' 
         AND m.visibility = 'public'
         AND m.id != $4
         AND (m.category = $2 OR m.tags && $3::text[])
       GROUP BY m.id, u.artist_name, u.artist_url, u.sales_disabled
       ORDER BY relevance_score DESC, m.view_count DESC
       LIMIT $5`,
      [(req as any).userId || null, category, tags || [], id, Number(limit)]
    );

    await annotateModelsWithSales(result.rows);
    res.json({
      related: result.rows
    });
  })
);

// ============================================================================
// GET PRICE RANGE (For filter UI)
// ============================================================================

router.get('/price-range',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT 
        MIN(base_price) as min_price,
        MAX(base_price) as max_price,
        AVG(base_price) as avg_price
       FROM models
       WHERE status = 'published' AND visibility = 'public'`
    );

    const row = result.rows[0] ?? {};
    res.json({
      priceRange: {
        min: parseFloat(row.min_price ?? 0) || 0,
        max: parseFloat(row.max_price ?? 100) || 100,
        avg: parseFloat(row.avg_price ?? 20) || 20
      }
    });
  })
);

// ============================================================================
// CATALOG STATS (For homepage)
// ============================================================================

router.get('/stats',
  asyncHandler(async (req, res) => {
    const result = await db.query(
      `SELECT 
        COUNT(DISTINCT m.id) as total_models,
        COUNT(DISTINCT m.artist_id) as total_artists,
        COUNT(DISTINCT c.category) as total_categories,
        SUM(m.sale_count) as total_sales
       FROM models m
       CROSS JOIN (SELECT DISTINCT category FROM models WHERE status = 'published') c
       WHERE m.status = 'published' AND m.visibility = 'public'`
    );

    res.json({
      stats: result.rows[0]
    });
  })
);

export default router;
