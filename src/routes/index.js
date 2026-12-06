import express from 'express';
import { query } from '../db.js';
import { ok, asyncHandler } from '../utils/respond.js';
import lookupsRoutes from './lookups.routes.js';
import authRoutes from './auth.routes.js';
import techniciansRoutes from './technicians.routes.js';
import technicianRequestsRoutes from './technician.requests.routes.js';
import mediaRoutes from './media.routes.js';
import adminVerificationsRoutes from './admin.verifications.routes.js';
import requestsRoutes from './requests.routes.js';
import jobsRoutes from './jobs.routes.js';
import jobsCompletionRoutes from './jobs.completion.routes.js';
import reviewsRoutes from './reviews.routes.js';
import technicianDocumentsRoutes from './technician.documents.routes.js';
import notificationsRoutes from './notifications.routes.js';
import claimsRoutes from './claims.routes.js';
import jobsCancelRoutes from './jobs.cancel.routes.js';
import jobsChangesRoutes from './jobs.changes.routes.js';
import adminJobsRoutes from './admin.jobs.routes.js';
import camelizeResponses from '../middleware/camelize.js';
import quotesRoutes from './quotes.routes.js';

const router = express.Router();

router.get(
  '/health',
  asyncHandler(async (req, res) => {
    let db = true;
    try {
      await query('SELECT 1');
    } catch (err) {
      db = false;
    }
    ok(res, { status: 'ok', db, time: new Date().toISOString() });
  })
);

router.use(lookupsRoutes);
router.use(authRoutes);
router.use(techniciansRoutes);
router.use(technicianRequestsRoutes);
router.use(mediaRoutes);
router.use(adminVerificationsRoutes);
router.use(['/requests', '/quotes'], camelizeResponses);
router.use(quotesRoutes); // must come before requestsRoutes: that router puts a customer-only guard on every /requests path
router.use(requestsRoutes);
router.use(jobsRoutes);
router.use(jobsCompletionRoutes);
router.use(reviewsRoutes);
router.use(technicianDocumentsRoutes);
router.use(notificationsRoutes);
router.use(claimsRoutes);
router.use(jobsCancelRoutes);
router.use(jobsChangesRoutes);
router.use(adminJobsRoutes);

export default router;
