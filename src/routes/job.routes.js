import { Router } from 'express';
import { authenticate, requireRole, requireVerified } from '../middleware/auth.js';
import * as jobController from '../controllers/job.controller.js';
import * as changeController from '../controllers/change.controller.js';

const router = Router();

router.use(authenticate);

router.get('/jobs', requireRole('CUSTOMER', 'TECHNICIAN'), jobController.listJobs);
router.get('/jobs/:id', requireRole('CUSTOMER', 'TECHNICIAN', 'ADMIN'), jobController.getJob);
router.get('/jobs/:id/events', requireRole('CUSTOMER', 'TECHNICIAN', 'ADMIN'), jobController.listJobEvents);

router.post('/jobs/:id/advance', requireRole('TECHNICIAN'), requireVerified, jobController.advanceJob);
router.post('/jobs/:id/events', requireRole('TECHNICIAN'), requireVerified, jobController.postJobEvent);
router.put('/jobs/:id/parts-and-warranty', requireRole('TECHNICIAN'), requireVerified, jobController.updatePartsAndWarranty);
router.post('/jobs/:id/ready', requireRole('TECHNICIAN'), requireVerified, jobController.markJobReady);

router.post('/jobs/:id/cancel', requireRole('CUSTOMER', 'TECHNICIAN', 'ADMIN'), jobController.cancelJob);

router.post('/jobs/:id/changes', requireRole('TECHNICIAN'), requireVerified, changeController.requestChange);
router.get('/jobs/:id/changes', requireRole('CUSTOMER', 'TECHNICIAN', 'ADMIN'), changeController.listJobChanges);

router.post('/jobs/:id/confirm', requireRole('CUSTOMER'), jobController.confirmJob);
router.post('/jobs/:id/send-back', requireRole('CUSTOMER'), jobController.sendBackJob);

export default router;