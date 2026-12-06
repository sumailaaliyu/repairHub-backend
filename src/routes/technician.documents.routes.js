import express from 'express';
import { z } from 'zod';
import { pool } from '../db.js';
import { AppError, ok, asyncHandler } from '../utils/respond.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import upload from '../middleware/upload.js';
import { uploadVerificationDocument } from '../services/cloudinary.js';
import { loadProfile } from '../services/technicianProfile.js';

// Verification documents: the two documents an admin needs before approving a technician.
//   POST /technicians/verification-documents   multipart: type (ID or PROOF_OF_ADDRESS) and file (JPEG, PNG, WebP or PDF, max 5 MB)
// Stored privately in Cloudinary. Only the admin review ever reads them. A technician whose
// application was REJECTED goes back to PENDING when they upload a new document.
const router = express.Router();
const typeSchema = z.enum(['ID', 'PROOF_OF_ADDRESS']);

router.post(
  '/technicians/verification-documents',
  authenticate,
  requireRole('TECHNICIAN'),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const type = typeSchema.safeParse(req.body && req.body.type);
    if (!type.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'type must be ID or PROOF_OF_ADDRESS');
    }
    if (!req.file) throw new AppError(400, 'MEDIA_INVALID', 'Attach a file in the "file" field');

    const uid = req.user.id;
    const profile = await pool.query('SELECT verification_status FROM technician_profiles WHERE user_id = $1', [uid]);
    if (!profile.rowCount) throw new AppError(409, 'PROFILE_REQUIRED', 'Create your technician profile first');
    if (profile.rows[0].verification_status === 'APPROVED') {
      throw new AppError(409, 'ALREADY_APPROVED', 'Your account is already verified');
    }

    const uploaded = await uploadVerificationDocument(req.file.buffer, req.file.mimetype);

    await pool.query(
      'INSERT INTO verification_documents (technician_id, type, cloudinary_public_id) VALUES ($1, $2::document_type, $3)',
      [uid, type.data, uploaded.publicId]
    );
    await pool.query(
      `UPDATE technician_profiles
          SET verification_status = 'PENDING', rejection_reason = NULL, updated_at = now()
        WHERE user_id = $1 AND verification_status = 'REJECTED'`,
      [uid]
    );

    ok(res, { profile: await loadProfile(pool, uid) }, 201);
  })
);

export default router;
