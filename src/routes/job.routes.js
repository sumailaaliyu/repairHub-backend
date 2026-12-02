import { Router } from 'express';
import { authenticate, authorize } from '../middleware/auth.middleware.js';
import * as jobController from '../controllers/job.controller.js';
import * as changeController from '../controllers/change.controller.js';

const router = Router();

router.use(authenticate);

router.get('/', authorize('CUSTOMER', 'TECHNICIAN'), jobController.listJobs);
router.get('/:id', authorize('CUSTOMER', 'TECHNICIAN', 'ADMIN'), jobController.getJob);
router.get('/:id/events', authorize('CUSTOMER', 'TECHNICIAN', 'ADMIN'), jobController.listJobEvents);

router.post('/:id/advance', authorize('TECHNICIAN'), jobController.advanceJob);
router.post('/:id/events', authorize('TECHNICIAN'), jobController.postJobEvent);
router.put('/:id/parts-and-warranty', authorize('TECHNICIAN'), jobController.updatePartsAndWarranty);
router.post('/:id/ready', authorize('TECHNICIAN'), jobController.markJobReady);

router.post('/:id/cancel', authorize('CUSTOMER', 'TECHNICIAN', 'ADMIN'), jobController.cancelJob);

router.post('/:id/changes', authorize('TECHNICIAN'), changeController.requestChange);
router.get('/:id/changes', authorize('CUSTOMER', 'TECHNICIAN', 'ADMIN'), changeController.listJobChanges);

router.post('/:id/confirm', authorize('CUSTOMER'), jobController.confirmJob);
router.post('/:id/send-back', authorize('CUSTOMER'), jobController.sendBackJob);

export default router;