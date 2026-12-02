import * as jobService from '../services/job.service.js';

export async function listJobs(req, res, next) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const data = await jobService.listJobs(req.user, {
      status: req.query.status,
      page,
      limit,
    });
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getJob(req, res, next) {
  try {
    const data = await jobService.getJobById(req.params.id, req.user);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function listJobEvents(req, res, next) {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const data = await jobService.listJobEvents(req.params.id, req.user, { page, limit });
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function advanceJob(req, res, next) {
  try {
    const data = await jobService.advanceJob(req.params.id, req.user, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function postJobEvent(req, res, next) {
  try {
    const data = await jobService.postJobEvent(req.params.id, req.user, req.body);
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function updatePartsAndWarranty(req, res, next) {
  try {
    const data = await jobService.updatePartsAndWarranty(req.params.id, req.user, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function markJobReady(req, res, next) {
  try {
    const data = await jobService.markJobReady(req.params.id, req.user, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function cancelJob(req, res, next) {
  try {
    const data = await jobService.cancelJob(req.params.id, req.user, req.body || {});
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function confirmJob(req, res, next) {
  try {
    const data = await jobService.confirmJob(req.params.id, req.user, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function sendBackJob(req, res, next) {
  try {
    const data = await jobService.sendBackJob(req.params.id, req.user, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}