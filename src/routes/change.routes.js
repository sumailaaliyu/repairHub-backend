import { Router } from 'express';
import { authenticate, requireRole } from '../middleware/auth.js';
import * as changeController from '../controllers/change.controller.js';

const router = Router();

router.use(authenticate);

router.post('/changes/:id/approve', requireRole('CUSTOMER'), changeController.approveChange);
router.post('/changes/:id/reject', requireRole('CUSTOMER'), changeController.rejectChange);

export default router;