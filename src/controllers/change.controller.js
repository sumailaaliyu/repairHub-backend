import * as changeService from '../services/change.service.js';

export async function requestChange(req, res, next) {
  try {
    const data = await changeService.requestChange(req.params.id, req.user, req.body);
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function listJobChanges(req, res, next) {
  try {
    const data = await changeService.listJobChanges(req.params.id, req.user);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function approveChange(req, res, next) {
  try {
    const data = await changeService.approveChange(req.params.id, req.user);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function rejectChange(req, res, next) {
  try {
    const data = await changeService.rejectChange(req.params.id, req.user, req.body);
    res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}