// backend/src/index.ts
// Main server entry point

// Sentry first, before anything else is imported or any request is served —
// the SDK instruments modules as they load, so initialising it after the app is
// already wired up leaves the earliest (and often most interesting) failures
// unreported. No-op when SENTRY_DSN is unset.
import { initSentry } from './services/sentry';
initSentry();

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { logger } from './utils/logger';
import { trustInternalProxies } from './utils/clientIp';
import { db } from './db';

// Middleware
import { corsOptions, helmetConfig, generalRateLimit } from './middleware/security';
import { 
  errorHandler, 
  notFoundHandler, 
  addRequestContext,
  handleUnhandledRejection,
  handleUncaughtException,
  setupGracefulShutdown
} from './middleware/error';

// Routes
import authRoutes from './routes/auth';
import modelsRoutes from './routes/models';
import browseRoutes from './routes/browse';
import taxonomyRoutes from './routes/taxonomy';
import notificationRoutes from './routes/notifications';
import analyticsRoutes from './routes/analytics';
import artistsRoutes from './routes/artists';
import tablesRoutes from './routes/tables';
import collaborationsRoutes from './routes/collaborations';
import ordersRoutes from './routes/orders';
import bundlesRoutes from './routes/bundles';
import collectionsRoutes from './routes/collections';
import releasesRoutes from './routes/releases';
import adminRoutes from './routes/admin';
import adminTrafficRoutes from './routes/adminTraffic';
import adminLibraryRoutes from './routes/adminLibrary';
import uploadsRoutes from './routes/uploads';
import webhookRoutes from './routes/webhooks';
import reportsRoutes from './routes/reports';
import payoutsRoutes from './routes/payouts';
import salesRoutes from './routes/sales';
import messagesRoutes from './routes/messages';
import taxRoutes from './routes/tax';
import contactRoutes from './routes/contact';
import artistApplicationRoutes from './routes/artistApplications';
import promoCodesRoutes from './routes/promoCodes';
import cartRoutes from './routes/cart';
import emailPrefsRoutes from './routes/emailPrefs';
import catalogueRoutes from './routes/catalogue';
import filesRoutes from './routes/files';
import { startReleaseScheduler } from './services/releases';
import { startPayoutScheduler } from './services/payouts';
import { startIntroCommissionScheduler } from './services/introCommission';
import { startNotificationCleanupScheduler } from './services/notificationCleanup';
import { startBasketReminderScheduler } from './services/basketReminders';
import { startAnalyticsRollupScheduler } from './services/analyticsRollup';
import { startFullGlbInlineDrainer } from './services/fullGlb/inline';
import { startQueueAlarmScheduler } from './services/queueAlarm';
import { getQueueHealth } from './services/queueHealth';

// ============================================================================
// CONFIGURATION
// ============================================================================

const PORT = process.env.PORT || 3001;
const NODE_ENV = process.env.NODE_ENV || 'development';

// ============================================================================
// INITIALIZE APP
// ============================================================================

const app = express();

// Behind Railway's edge (and possibly Cloudflare): trust only internal proxy hops, so
// `req.ip` is the visitor's address rather than the proxy's. See utils/clientIp.ts —
// without this every visitor shared one rate-limit bucket.
app.set('trust proxy', trustInternalProxies);

// ============================================================================
// GLOBAL MIDDLEWARE
// ============================================================================

// Security headers
app.use(helmetConfig);

// CORS
app.use(cors(corsOptions));

// Stripe webhook must be mounted BEFORE JSON parser to keep raw body
const API_PREFIX = '/api';
app.use(`${API_PREFIX}/webhooks`, webhookRoutes);

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Request context & logging
app.use(addRequestContext);

// Rate limiting
app.use(generalRateLimit);

// ============================================================================
// HEALTH CHECK
// ============================================================================

app.get('/health', async (req, res) => {
  try {
    // Check database connection
    await db.query('SELECT 1');
    
    res.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: NODE_ENV
    });
  } catch (error) {
    logger.error('Health check failed', { error });
    res.status(503).json({
      status: 'unhealthy',
      error: 'Database connection failed'
    });
  }
});

/**
 * Queue health for an EXTERNAL uptime monitor (Better Stack, UptimeRobot, ...).
 *
 * Deliberately separate from /health: that one is Railway's container probe, and
 * making it fail on a queue backlog would restart the API server — which is not
 * where the fault is and would take the storefront down over a worker problem.
 * This returns 503 when processing is broken so a monitor can page, and 200
 * otherwise.
 *
 * Unauthenticated so a monitor can poll it, therefore it exposes only counts and
 * problem messages — never model ids, artist names or R2 keys. Set
 * QUEUE_HEALTH_TOKEN to require `?token=` if even that should be private.
 */
app.get('/health/queues', async (req, res) => {
  const required = process.env.QUEUE_HEALTH_TOKEN;
  if (required && req.query.token !== required) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const health = await getQueueHealth();
    res.status(health.healthy ? 200 : 503).json({
      status: health.healthy ? 'healthy' : 'unhealthy',
      checkedAt: health.checkedAt,
      liveWorkers: health.liveWorkers,
      ingestWorkerRequired: health.ingestWorkerRequired,
      stuckModels: health.stuckModels.length,
      queues: health.queues.map((q) => ({
        queue: q.queue,
        enabled: q.enabled,
        queued: q.queued,
        running: q.running,
        failed: q.failed,
        oldestQueuedAgeSec: q.oldestQueuedAgeSec,
      })),
      problems: health.problems.map((p) => ({ key: p.key, severity: p.severity, message: p.message })),
    });
  } catch (error) {
    logger.error('Queue health check failed', { error });
    res.status(503).json({ status: 'unhealthy', error: 'Queue health check failed' });
  }
});

// ============================================================================
// API ROUTES
// ============================================================================

app.use(`${API_PREFIX}/auth`, authRoutes);
app.use(`${API_PREFIX}/models`, modelsRoutes);
app.use(`${API_PREFIX}/browse`, browseRoutes);
app.use(`${API_PREFIX}/taxonomy`, taxonomyRoutes);
app.use(`${API_PREFIX}/notifications`, notificationRoutes);
app.use(`${API_PREFIX}/analytics`, analyticsRoutes);
app.use(`${API_PREFIX}/artists`, artistsRoutes);
app.use(`${API_PREFIX}/tables`, tablesRoutes);
app.use(`${API_PREFIX}/collaborations`, collaborationsRoutes);
app.use(`${API_PREFIX}/orders`, ordersRoutes);
app.use(`${API_PREFIX}/bundles`, bundlesRoutes);
app.use(`${API_PREFIX}/collections`, collectionsRoutes);
app.use(`${API_PREFIX}/sales`, salesRoutes);
app.use(`${API_PREFIX}/releases`, releasesRoutes);
app.use(`${API_PREFIX}/admin/library-stats`, adminLibraryRoutes);
app.use(`${API_PREFIX}/admin/traffic-sources`, adminTrafficRoutes);
app.use(`${API_PREFIX}/admin`, adminRoutes);
app.use(`${API_PREFIX}/uploads`, uploadsRoutes);
app.use(`${API_PREFIX}/reports`, reportsRoutes);
app.use(`${API_PREFIX}/payouts`, payoutsRoutes);
app.use(`${API_PREFIX}/messages`, messagesRoutes);
app.use(`${API_PREFIX}/tax`, taxRoutes);
app.use(`${API_PREFIX}/contact`, contactRoutes);
app.use(`${API_PREFIX}/artist-applications`, artistApplicationRoutes);
app.use(`${API_PREFIX}/promo-codes`, promoCodesRoutes);
app.use(`${API_PREFIX}/cart`, cartRoutes);
app.use(`${API_PREFIX}/email`, emailPrefsRoutes);
app.use(`${API_PREFIX}/catalogue`, catalogueRoutes);
app.use(`${API_PREFIX}/files`, filesRoutes);

// API root
app.get(API_PREFIX, (req, res) => {
  res.json({
    name: 'Terrain Builder API',
    version: '1.0.0',
    endpoints: {
      auth: `${API_PREFIX}/auth`,
      models: `${API_PREFIX}/models`,
      browse: `${API_PREFIX}/browse`,
      artists: `${API_PREFIX}/artists`,
      tables: `${API_PREFIX}/tables`,
      orders: `${API_PREFIX}/orders`,
      admin: `${API_PREFIX}/admin`
    }
  });
});

// ============================================================================
// STATIC FILES (Uploads)
// ============================================================================

// Serve uploaded files
const UPLOAD_DIR = process.env.UPLOAD_DIR || './uploads';
app.use('/uploads', express.static(UPLOAD_DIR));

// ============================================================================
// ERROR HANDLING
// ============================================================================

// 404 handler (must be after all routes)
app.use(notFoundHandler);

// Global error handler (must be last)
app.use(errorHandler);

// ============================================================================
// PROCESS ERROR HANDLERS
// ============================================================================

handleUnhandledRejection();
handleUncaughtException();

// ============================================================================
// START SERVER
// ============================================================================

async function startServer() {
  try {
    // Test database connection
    await db.query('SELECT NOW()');
    logger.info('Database connected successfully');

    // Start the scheduled-release publisher (catch-up sweep + 60s poll).
    startReleaseScheduler();

    // Start the payout job: clears matured earnings + pays eligible artists on a timer.
    startPayoutScheduler();

    // Revert any artist's introductory commission rate once its window has lapsed.
    startIntroCommissionScheduler();

    // Email signed-in people who left items in their basket (one reminder, a day later).
    startBasketReminderScheduler();

    // Delete notifications 12 hours after they were read.
    startNotificationCleanupScheduler();

    // Keep the artist analytics rollups current. Without this, any day on which
    // no artist opened a dashboard never gets rolled up and reads as zero.
    startAnalyticsRollupScheduler();

    // Owner full-fidelity GLBs are normally built by the proxy bake worker. When
    // no worker is deployed this drains the queue in-process instead, so the
    // feature degrades to "slower" rather than "silently off". No-op otherwise.
    startFullGlbInlineDrainer();

    // Watch the processing queues and shout if uploads stop being processed.
    // Deliberately hosted HERE and not in the worker: an alarm running inside
    // the process it monitors cannot report that process being dead.
    startQueueAlarmScheduler();

    // Start HTTP server
    const server = app.listen(PORT, () => {
      logger.info(`🚀 Server running on port ${PORT}`, {
        environment: NODE_ENV,
        port: PORT,
        pid: process.pid
      });
      
      if (NODE_ENV === 'development') {
        logger.info(`📡 API available at http://localhost:${PORT}${API_PREFIX}`);
        logger.info(`🏥 Health check at http://localhost:${PORT}/health`);
      }
    });

    // Setup graceful shutdown
    setupGracefulShutdown(server);

  } catch (error) {
    logger.error('Failed to start server', { error });
    process.exit(1);
  }
}

// Start the server
startServer();

export default app;
