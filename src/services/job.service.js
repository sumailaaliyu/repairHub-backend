import prisma from '../config/prisma.js';
import ApiError from '../utils/apiError.js';
import { computeJobPrompt } from './guardrail.service.js';

const VALID_TRANSITIONS = {
  BOOKED: ['DIAGNOSED'],
  DIAGNOSED: ['PARTS_ORDERED', 'REPAIRING'],
  PARTS_ORDERED: ['REPAIRING'],
};

const LINE_GRADES = ['ORIGINAL', 'COMPATIBLE', 'USED'];
const PAYMENT_METHODS = ['CASH', 'TRANSFER', 'CARD', 'OTHER'];


async function validateMediaIds(tx, mediaIds, ownerId, { required = false } = {}) {
  const ids = mediaIds || [];
  if (required && ids.length === 0) {
    throw new ApiError(422, 'EVIDENCE_REQUIRED', 'At least one photo is required for this action.');
  }
  if (ids.length > 5) {
    throw new ApiError(422, 'LIMIT_EXCEEDED', 'A maximum of 5 photos is allowed per action.');
  }
  if (ids.length === 0) return [];

  const mediaRecords = await tx.media.findMany({
    where: {
      id: { in: ids },
      uploadedBy: ownerId,
      requestId: null,
      jobEventId: null,
      claimId: null,
    },
    select: { id: true, url: true },
  });

  if (mediaRecords.length !== ids.length) {
    throw new ApiError(422, 'MEDIA_INVALID', 'One or more photo IDs are invalid, already attached, or not yours.');
  }
  return mediaRecords;
}

