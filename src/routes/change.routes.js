import { Router } from 'express';
import { authenticate, authorize } from '../middleware/auth.middleware.js';
import * as changeController from '../controllers/change.controller.js';

const router = Router();

router.use(authenticate);

router.post('/:id/approve', authorize('CUSTOMER'), changeController.approveChange);
router.post('/:id/reject', authorize('CUSTOMER'), changeController.rejectChange);

export default router;