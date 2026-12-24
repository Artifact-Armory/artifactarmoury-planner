// backend/src/routes/adminTraffic.ts
// Admin dashboard "Where visitors come from".

import { Router } from 'express';
import { authenticate, requireAdmin } from '../middleware/auth';
import { asyncHandler } from '../middleware/error';
import { rememberAdminBrowser } from '../services/adminVisits';
import { getTrafficReport } from '../services/trafficReport';
import { DIRECT } from '../utils/trafficSource';

const router = Router();
router.use(authenticate, requireAdmin);

// GET /api/admin/traffic-sources?days=30
router.get('/', asyncHandler(async (req, res) => {
  // Marks this browser as an admin's even if nothing else on the site has yet.
  await rememberAdminBrowser(req);
  const days = Math.max(1, Math.min(365, Math.floor(Number(req.query.days)) || 30));
  res.json(await getTrafficReport(days, DIRECT));
}));

export default router;
