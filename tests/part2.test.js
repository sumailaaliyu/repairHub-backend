import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, loginAll, loginAdmin, newJob, moveTo, jobDetail, PASSWORD } from './helpers.js';

let ctx;
let admin;
before(async () => {
  ctx = await loginAll();
  admin = await loginAdmin();
});

// A completed job with a 30 day warranty
async function completedJob() {
  const id = await newJob(ctx);
  await moveTo(ctx, id, 'READY');
  const done = await call('POST', `/jobs/${id}/complete`, { token: ctx.tech.token, body: { paymentMethod: 'CASH' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return id;
}

const raise = (id, description = 'The screen flickers again after two days') =>
  call('POST', `/jobs/${id}/claims`, { token: ctx.customer.token, body: { description } });

describe('notifications and devices', () => {
  test('actions create notifications that can be read and cleared', async () => {
    await newJob(ctx); // the technician is told their quote was accepted, the customer got a quote earlier
    const list = await call('GET', '/notifications', { token: ctx.tech.token });
    assert.equal(list.status, 200);
    assert.ok(list.data.items.length > 0);
    assert.ok(list.data.unreadCount > 0);
    assert.ok('type' in list.data.items[0] && 'payload' in list.data.items[0]);

    const first = list.data.items[0];
    const read = await call('POST', `/notifications/${first.id}/read`, { token: ctx.tech.token });
    assert.equal(read.status, 200);
    assert.ok(read.data.notification.readAt);

    assert.equal((await call('POST', `/notifications/${first.id}/read`, { token: ctx.customer.token })).status, 404, 'not yours');
    assert.equal((await call('POST', '/notifications/not-a-uuid/read', { token: ctx.tech.token })).status, 404);

    const all = await call('POST', '/notifications/read-all', { token: ctx.tech.token });
    assert.equal(all.status, 200);
    const after = await call('GET', '/notifications?unread=true', { token: ctx.tech.token });
    assert.equal(after.data.unreadCount, 0);
    assert.equal(after.data.items.length, 0);
  });

  test('notifications need a sign in', async () => {
    assert.equal((await call('GET', '/notifications')).status, 401);
  });

  test('a device token can be registered, refreshed and removed', async () => {
    const token = `test-device-token-${Date.now()}`;
    const bad = await call('POST', '/devices', { token: ctx.customer.token, body: { token, platform: 'WINDOWS' } });
    assert.equal(bad.status, 400);
    const a = await call('POST', '/devices', { token: ctx.customer.token, body: { token, platform: 'ANDROID' } });
    assert.equal(a.status, 200);
    const b = await call('POST', '/devices', { token: ctx.customer.token, body: { token, platform: 'IOS' } });
    assert.equal(b.status, 200);
    const gone = await call('DELETE', `/devices/${token}`, { token: ctx.customer.token });
    assert.equal(gone.data.removed, 1);
    assert.equal((await call('DELETE', `/devices/${token}`, { token: ctx.customer.token })).data.removed, 0);
  });
});

describe('warranty claims', () => {
  test('cannot claim on a job that is not completed, or with a short description', async () => {
    const id = await newJob(ctx);
    assert.equal((await raise(id)).status, 409);
    const done = await completedJob();
    assert.equal((await raise(done, 'too short')).status, 400);
    assert.equal((await call('POST', `/jobs/${done}/claims`, { token: ctx.tech.token, body: { description: 'The screen flickers again' } })).status, 403);
  });

  test('declined claims are escalated and an admin resolves them', async (t) => {
    const id = await completedJob();
    const c = await raise(id);
    assert.equal(c.status, 201);
    assert.equal(c.data.claim.status, 'OPEN');
    assert.equal(c.data.claim.escalated, false);

    const second = await raise(id, 'A second claim while the first is open');
    assert.equal(second.status, 409);
    assert.equal(second.error.code, 'CLAIM_ALREADY_OPEN');

    const mine = await call('GET', '/claims', { token: ctx.tech.token });
    assert.ok(mine.data.items.some((x) => x.id === c.data.claim.id));
    const none = await call('GET', '/claims', { token: ctx.other.token });
    assert.ok(!none.data.items.some((x) => x.id === c.data.claim.id));
    assert.equal((await call('GET', `/claims/${c.data.claim.id}`, { token: ctx.other.token })).status, 404);

    assert.equal((await call('POST', `/claims/${c.data.claim.id}/respond`, { token: ctx.customer.token, body: { action: 'ACCEPT' } })).status, 403);
    assert.equal((await call('POST', `/claims/${c.data.claim.id}/respond`, { token: ctx.tech.token, body: { action: 'DECLINE' } })).status, 400);
    const declined = await call('POST', `/claims/${c.data.claim.id}/respond`, {
      token: ctx.tech.token,
      body: { action: 'DECLINE', reason: 'Damage caused by a drop' },
    });
    assert.equal(declined.data.claim.status, 'DECLINED');
    assert.equal(declined.data.claim.escalated, true);
    assert.equal((await call('POST', `/claims/${c.data.claim.id}/respond`, { token: ctx.tech.token, body: { action: 'ACCEPT' } })).status, 409);

    if (!admin) return t.skip('ADMIN_EMAIL / ADMIN_PASSWORD are not set in .env');
    const queue = await call('GET', '/admin/claims', { token: admin.token });
    assert.ok(queue.data.items.some((x) => x.id === c.data.claim.id));
    assert.equal((await call('GET', '/admin/claims', { token: ctx.customer.token })).status, 403);
    assert.equal((await call('POST', `/admin/claims/${c.data.claim.id}/resolve`, { token: admin.token, body: { outcome: 'MAYBE', reason: 'x y z' } })).status, 400);
    const r = await call('POST', `/admin/claims/${c.data.claim.id}/resolve`, {
      token: admin.token,
      body: { outcome: 'UPHELD', reason: 'The photos show a manufacturing fault' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.claim.status, 'RESOLVED');
    assert.equal(r.data.claim.outcome, 'UPHELD');
    assert.equal((await call('POST', `/admin/claims/${c.data.claim.id}/resolve`, { token: admin.token, body: { outcome: 'UPHELD', reason: 'Again please' } })).error.code, 'NOT_ESCALATED');

    const events = (await jobDetail(ctx, id)).events.map((e) => e.type);
    assert.ok(events.includes('CLAIM_REOPENED'));
    // The claim is resolved, so a new one is allowed
    assert.equal((await raise(id, 'The flicker came back a week later')).status, 201);
  });

  test('an accepted claim is fixed by the technician', async () => {
    const id = await completedJob();
    const c = await raise(id);
    const accepted = await call('POST', `/claims/${c.data.claim.id}/respond`, { token: ctx.tech.token, body: { action: 'ACCEPT' } });
    assert.equal(accepted.data.claim.status, 'ACCEPTED');
    assert.equal((await call('POST', `/claims/${c.data.claim.id}/resolve`, { token: ctx.customer.token, body: {} })).status, 403);
    const fixed = await call('POST', `/claims/${c.data.claim.id}/resolve`, { token: ctx.tech.token, body: { note: 'Replaced the display cable' } });
    assert.equal(fixed.data.claim.status, 'RESOLVED');
    assert.equal(fixed.data.claim.outcome, 'FIXED');
    assert.equal((await call('POST', `/claims/${c.data.claim.id}/resolve`, { token: ctx.tech.token, body: {} })).status, 409);
    const detail = await call('GET', `/claims/${c.data.claim.id}`, { token: ctx.customer.token });
    assert.equal(detail.data.claim.outcomeReason, 'Replaced the display cable');
  });

  test('an admin can see every claim in the all queue', async (t) => {
    if (!admin) return t.skip('ADMIN_EMAIL / ADMIN_PASSWORD are not set in .env');
    const id = await completedJob();
    const c = await raise(id);
    const queue = await call('GET', '/admin/claims?queue=all', { token: admin.token });
    assert.ok(queue.data.items.some((x) => x.id === c.data.claim.id));
    const detail = await call('GET', `/claims/${c.data.claim.id}`, { token: admin.token });
    assert.equal(detail.status, 200);
  });
});

describe('technician verification documents', () => {
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const form = (type) => {
    const f = new FormData();
    if (type) f.append('type', type);
    f.append('file', new Blob([PNG], { type: 'image/png' }), 'document.png');
    return f;
  };

  test('only technicians can upload, and the type must be valid', async () => {
    assert.equal((await call('POST', '/technicians/verification-documents', { token: ctx.customer.token, form: form('ID') })).status, 403);
    assert.equal((await call('POST', '/technicians/verification-documents', { token: ctx.tech.token, form: form('PASSPORT') })).status, 400);
    const noFile = new FormData();
    noFile.append('type', 'ID');
    assert.equal((await call('POST', '/technicians/verification-documents', { token: ctx.tech.token, form: noFile })).status, 400);
  });

  test('a technician with no profile is told to create one', async () => {
    const email = `onboarding-${Date.now()}@example.com`;
    const reg = await call('POST', '/auth/register', {
      body: { role: 'TECHNICIAN', email, password: PASSWORD, fullName: 'Onboarding Tech', phone: '+2348012345678' },
    });
    assert.equal(reg.status, 201);
    const r = await call('POST', '/technicians/verification-documents', { token: reg.data.accessToken, form: form('ID') });
    assert.equal(r.status, 409);
    assert.equal(r.error.code, 'PROFILE_REQUIRED');
  });

  test('full onboarding: profile, both documents, admin approval, then a quote is allowed', async (t) => {
    if (!admin) return t.skip('ADMIN_EMAIL / ADMIN_PASSWORD are not set in .env');
    const email = `onboarding-${Date.now()}-b@example.com`;
    const reg = await call('POST', '/auth/register', {
      body: { role: 'TECHNICIAN', email, password: PASSWORD, fullName: 'Onboarding Tech', phone: '+2348012345679' },
    });
    const token = reg.data.accessToken;
    const userId = reg.data.user.id;
    const profile = await call('POST', '/technicians/profile', {
      token,
      body: { workshopAddress: '12 Allen Avenue, Ikeja', categoryIds: [ctx.categoryId], serviceAreaIds: [ctx.areaId] },
    });
    assert.equal(profile.status, 201);

    const first = await call('POST', '/technicians/verification-documents', { token, form: form('ID') });
    if (first.status === 502) return t.skip('Cloudinary is not configured, so real uploads cannot be tested');
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await call('POST', '/technicians/verification-documents', { token, form: form('PROOF_OF_ADDRESS') });
    assert.equal(second.status, 201);
    assert.equal(second.data.profile.verificationStatus, 'PENDING');

    const queue = await call('GET', '/admin/verifications', { token: admin.token });
    assert.equal(queue.status, 200);
    const approve = await call('POST', `/admin/verifications/${userId}/approve`, { token: admin.token, body: {} });
    assert.equal(approve.status, 200, JSON.stringify(approve.body));
    const me = await call('GET', '/technicians/profile', { token });
    assert.equal(me.data.profile.verificationStatus, 'APPROVED');
    assert.equal((await call('POST', '/technicians/verification-documents', { token, form: form('ID') })).error.code, 'ALREADY_APPROVED');
  });
});
