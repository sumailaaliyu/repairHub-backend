import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, loginAll, loginAdmin, newJob, moveTo, jobDetail } from './helpers.js';

let ctx;
let admin;
before(async () => {
  ctx = await loginAll();
  admin = await loginAdmin();
});

describe('responses are camelCase', () => {
  test('requests, quotes and the accepted job use camelCase keys', async () => {
    const jobId = await newJob(ctx);
    const job = await jobDetail(ctx, jobId);
    const req = await call('GET', `/requests/${job.requestId}`, { token: ctx.customer.token });
    assert.equal(req.status, 200);
    assert.equal(req.data.request.deviceBrand, 'Apple');
    assert.ok('closedReason' in req.data.request);
    assert.ok(!('device_brand' in req.data.request));
    const rq = await call('POST', '/requests', {
      token: ctx.customer.token,
      body: {
        categoryId: ctx.categoryId,
        serviceAreaId: ctx.areaId,
        deviceBrand: 'Apple',
        deviceModel: 'iPhone 12',
        description: 'Cracked screen and the battery drains very fast',
        serviceMode: 'DROP_OFF',
      },
    });
    const sent = await call('POST', `/requests/${rq.data.request.id}/quotes`, {
      token: ctx.tech.token,
      body: { diagnosisFee: 5000, labour: 15000, estimatedHours: 2, warrantyDays: 30, lines: [] },
    });
    assert.equal(sent.status, 201);
    const quotes = await call('GET', `/requests/${rq.data.request.id}/quotes`, { token: ctx.customer.token });
    assert.equal(quotes.data.items[0].diagnosisFee, 5000);
  });

  test('a decimal estimatedHours is a 400, not a 500', async () => {
    const rq = await call('POST', '/requests', {
      token: ctx.customer.token,
      body: {
        categoryId: ctx.categoryId,
        serviceAreaId: ctx.areaId,
        deviceBrand: 'Apple',
        deviceModel: 'iPhone 12',
        description: 'Cracked screen and the battery drains very fast',
        serviceMode: 'DROP_OFF',
      },
    });
    const q = await call('POST', `/requests/${rq.data.request.id}/quotes`, {
      token: ctx.tech.token,
      body: { diagnosisFee: 5000, labour: 15000, estimatedHours: 2.5, warrantyDays: 30, lines: [] },
    });
    assert.equal(q.status, 400);
  });
});

describe('cancelling a job', () => {
  test('customer cancels a BOOKED job: no diagnosis fee is due', async () => {
    const id = await newJob(ctx);
    const r = await call('POST', `/jobs/${id}/cancel`, { token: ctx.customer.token, body: { reason: 'Changed my mind' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.job.status, 'CANCELLED');
    assert.equal(r.data.diagnosisFeeDue, false);
    const again = await call('POST', `/jobs/${id}/cancel`, { token: ctx.customer.token, body: { reason: 'Again please' } });
    assert.equal(again.status, 409);
  });

  test('a reason is required, and strangers get 404', async () => {
    const id = await newJob(ctx);
    assert.equal((await call('POST', `/jobs/${id}/cancel`, { token: ctx.customer.token, body: { reason: '' } })).status, 400);
    assert.equal((await call('POST', `/jobs/${id}/cancel`, { token: ctx.other.token, body: { reason: 'Not my job' } })).status, 404);
  });

  test('technician cancels after diagnosis: no fee is due from the customer', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'DIAGNOSED');
    const r = await call('POST', `/jobs/${id}/cancel`, { token: ctx.tech.token, body: { reason: 'Parts not available' } });
    assert.equal(r.data.job.status, 'CANCELLED');
    assert.equal(r.data.diagnosisFeeDue, false);
    const fee = await call('POST', `/jobs/${id}/diagnosis-fee`, { token: ctx.tech.token, body: { paymentMethod: 'CASH' } });
    assert.equal(fee.status, 409);
    assert.equal(fee.error.code, 'NOT_DUE');
  });

  test('customer cancels after diagnosis: the technician records the diagnosis fee once', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'DIAGNOSED');
    const r = await call('POST', `/jobs/${id}/cancel`, { token: ctx.customer.token, body: { reason: 'Too expensive' } });
    assert.equal(r.data.diagnosisFeeDue, true);
    assert.equal(r.data.diagnosisFee, 5000);
    assert.equal((await jobDetail(ctx, id)).diagnosisFeeDue, true);

    assert.equal((await call('POST', `/jobs/${id}/diagnosis-fee`, { token: ctx.customer.token, body: { paymentMethod: 'CASH' } })).status, 403);
    const fee = await call('POST', `/jobs/${id}/diagnosis-fee`, { token: ctx.tech.token, body: { paymentMethod: 'CASH' } });
    assert.equal(fee.status, 201);
    assert.equal(fee.data.payment.kind, 'DIAGNOSIS_FEE');
    assert.equal(fee.data.payment.amount, 5000);
    assert.equal((await call('POST', `/jobs/${id}/diagnosis-fee`, { token: ctx.tech.token, body: { paymentMethod: 'CASH' } })).status, 409);
    const detail = await jobDetail(ctx, id);
    assert.equal(detail.diagnosisFeeDue, false);
    assert.equal(detail.payment.kind, 'DIAGNOSIS_FEE');
    assert.equal(detail.cancelReason, 'Too expensive');
  });

  test('a READY job cannot be cancelled', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'READY');
    const r = await call('POST', `/jobs/${id}/cancel`, { token: ctx.customer.token, body: { reason: 'Too late now' } });
    assert.equal(r.status, 409);
  });
});

describe('change requests', () => {
  const change = (id, extra = {}) =>
    call('POST', `/jobs/${id}/changes`, {
      token: ctx.tech.token,
      body: {
        reason: 'The motherboard is damaged as well',
        newTotal: 60000,
        originalScopePossible: true,
        lines: [{ name: 'Motherboard', grade: 'COMPATIBLE', cost: 45000 }],
        ...extra,
      },
    });
  const decide = (id, changeId, body, who = 'customer') =>
    call('POST', `/jobs/${id}/changes/${changeId}/decision`, { token: ctx[who].token, body });

  test('request, block, approve, complete: the new total and parts carry through', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'REPAIRING');

    assert.equal((await call('POST', `/jobs/${id}/changes`, { token: ctx.customer.token, body: { reason: 'abc', newTotal: 1 } })).status, 403);
    const c = await change(id);
    assert.equal(c.status, 201);
    assert.equal(c.data.job.status, 'AWAITING_APPROVAL');
    assert.equal(c.data.change.status, 'PENDING');

    assert.equal((await call('POST', `/jobs/${id}/status`, { token: ctx.tech.token, body: { status: 'READY' } })).error.code, 'INVALID_TRANSITION');
    assert.equal((await change(id)).status, 409);
    assert.equal((await decide(id, c.data.change.id, { decision: 'APPROVE' }, 'tech')).status, 403);

    const ok = await decide(id, c.data.change.id, { decision: 'APPROVE' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.job.status, 'REPAIRING');
    assert.equal(ok.data.job.total, 60000);
    assert.equal((await decide(id, c.data.change.id, { decision: 'APPROVE' })).error.code, 'ALREADY_DECIDED');

    const list = await call('GET', `/jobs/${id}/changes`, { token: ctx.customer.token });
    assert.equal(list.data.items.length, 1);
    assert.equal(list.data.items[0].status, 'APPROVED');
    assert.equal(list.data.items[0].lines[0].name, 'Motherboard');

    await call('POST', `/jobs/${id}/status`, { token: ctx.tech.token, body: { status: 'READY' } });
    const done = await call('POST', `/jobs/${id}/complete`, { token: ctx.tech.token, body: { paymentMethod: 'CASH' } });
    assert.equal(done.data.payment.amount, 60000);
    const detail = await jobDetail(ctx, id);
    assert.deepEqual(detail.parts.map((p) => p.name).sort(), ['Motherboard', 'Screen']);
  });

  test('reject and continue with the original repair', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'REPAIRING');
    const c = await change(id);
    assert.equal((await decide(id, c.data.change.id, { decision: 'REJECT' })).status, 400);
    const r = await decide(id, c.data.change.id, { decision: 'REJECT', action: 'CONTINUE_ORIGINAL' });
    assert.equal(r.status, 200);
    assert.equal(r.data.job.status, 'REPAIRING');
    assert.equal(r.data.job.total, 40000);
    assert.equal(r.data.change.decisionAction, 'CONTINUE_ORIGINAL');
  });

  test('cannot continue the original repair when the technician said it is impossible', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'DIAGNOSED');
    const c = await change(id, { originalScopePossible: false });
    const r = await decide(id, c.data.change.id, { decision: 'REJECT', action: 'CONTINUE_ORIGINAL' });
    assert.equal(r.status, 409);
    assert.equal(r.error.code, 'CANNOT_CONTINUE');
  });

  test('reject and cancel: the job is cancelled and the diagnosis fee is due', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'REPAIRING');
    const c = await change(id);
    const r = await decide(id, c.data.change.id, { decision: 'REJECT', action: 'CANCEL' });
    assert.equal(r.status, 200);
    assert.equal(r.data.job.status, 'CANCELLED');
    assert.equal(r.data.diagnosisFeeDue, true);
    assert.equal((await jobDetail(ctx, id)).diagnosisFeeDue, true);
  });

  test('cancelling a job closes a pending change request', async () => {
    const id = await newJob(ctx);
    await moveTo(ctx, id, 'REPAIRING');
    await change(id);
    await call('POST', `/jobs/${id}/cancel`, { token: ctx.customer.token, body: { reason: 'Forget it' } });
    const list = await call('GET', `/jobs/${id}/changes`, { token: ctx.tech.token });
    assert.equal(list.data.items[0].status, 'REJECTED');
  });
});

describe('admin job views', () => {
  test('an admin sees every job with commission and parties', async (t) => {
    if (!admin) return t.skip('ADMIN_EMAIL / ADMIN_PASSWORD are not set in .env');
    const id = await newJob(ctx);
    const list = await call('GET', '/admin/jobs?limit=100', { token: admin.token });
    assert.equal(list.status, 200);
    assert.ok(list.data.items.some((j) => j.id === id));
    const one = await call('GET', `/admin/jobs/${id}`, { token: admin.token });
    assert.equal(one.status, 200);
    assert.equal(one.data.job.commissionRate, 0);
    assert.equal(one.data.job.customer.email, 'customer@repairhub.test');
    assert.ok(one.data.job.events.length >= 1);
    assert.equal((await call('GET', '/admin/jobs?status=CANCELLED', { token: admin.token })).status, 200);
  });

  test('customers and technicians are refused', async () => {
    assert.equal((await call('GET', '/admin/jobs', { token: ctx.customer.token })).status, 403);
    assert.equal((await call('GET', '/admin/jobs', { token: ctx.tech.token })).status, 403);
  });
});
