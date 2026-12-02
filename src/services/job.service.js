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
