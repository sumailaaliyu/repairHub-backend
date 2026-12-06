import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { call, loginAll, newJob, moveTo } from './helpers.js';

let ctx;
let enabled = true;

before(async () => {
  ctx = await loginAll();
  const probe = await call('GET', `/reviews?technicianId=${ctx.tech.user.id}`, { token: ctx.customer.token });
  enabled = probe.status !== 503;
});

const off = (t) => {
  if (enabled) return false;
  t.skip('Reviews are off: run npm run migrate -- --with-optional');
  return true;
};

async function completedJob() {
  const id = await newJob(ctx);
  await moveTo(ctx, id, 'READY');
  const done = await call('POST', `/jobs/${id}/complete`, { token: ctx.tech.token, body: { paymentMethod: 'CASH' } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return id;
}

const review = (id, body, who = 'customer') => call('POST', `/jobs/${id}/review`, { token: ctx[who].token, body });
const summaryOf = async () =>
  (await call('GET', `/reviews?technicianId=${ctx.tech.user.id}&limit=100`, { token: ctx.customer.token })).data.summary;

describe('reviews', () => {
  test('a customer reviews a completed job once', async (t) => {
    if (off(t)) return;
    const notDone = await newJob(ctx);
    assert.equal((await review(notDone, { rating: 5 })).error.code, 'INVALID_STATE');

    const id = await completedJob();
    for (const rating of [0, 6, 2.5, 'five']) {
      assert.equal((await review(id, { rating })).status, 400, `rating ${rating}`);
    }
    assert.equal((await review(id, { rating: 5 }, 'tech')).status, 403);
    assert.equal((await review(id, { rating: 5, comment: 'x'.repeat(1001) })).status, 400);

    const ok = await review(id, { rating: 5, comment: 'Quick and honest, my phone feels new' });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.review.rating, 5);
    assert.equal(ok.data.review.jobId, id);

    const again = await review(id, { rating: 1 });
    assert.equal(again.status, 409);
    assert.equal(again.error.code, 'ALREADY_REVIEWED');
  });

  test('both sides can read the review of their job, strangers cannot', async (t) => {
    if (off(t)) return;
    const withReview = await completedJob();
    await review(withReview, { rating: 4, comment: 'Good work' });
    const without = await completedJob();

    const c = await call('GET', `/jobs/${withReview}/review`, { token: ctx.customer.token });
    assert.equal(c.data.review.rating, 4);
    const tc = await call('GET', `/jobs/${withReview}/review`, { token: ctx.tech.token });
    assert.equal(tc.data.review.comment, 'Good work');
    assert.equal((await call('GET', `/jobs/${withReview}/review`, { token: ctx.other.token })).status, 404);

    const none = await call('GET', `/jobs/${without}/review`, { token: ctx.customer.token });
    assert.equal(none.status, 200);
    assert.equal(none.data.review, null);
    assert.equal((await call('GET', '/jobs/not-a-uuid/review', { token: ctx.customer.token })).status, 404);
  });

  test("a technician's list and average update with each review", async (t) => {
    if (off(t)) return;
    const before = await summaryOf();
    const id = await completedJob();
    assert.equal((await review(id, { rating: 3, comment: 'Took longer than quoted' })).status, 201);
    const after = await summaryOf();

    assert.equal(after.count, before.count + 1);
    const expected = before.count ? (before.average * before.count + 3) / (before.count + 1) : 3;
    assert.ok(Math.abs(after.average - expected) < 0.011, `average ${after.average} should be about ${expected}`);

    const list = await call('GET', `/reviews?technicianId=${ctx.tech.user.id}&limit=5`, { token: ctx.other.token });
    assert.equal(list.status, 200);
    assert.ok(list.data.items.length >= 1);
    const latest = list.data.items[0];
    assert.equal(latest.comment, 'Took longer than quoted');
    assert.equal(latest.reviewer.firstName, 'Demo');
    assert.ok(!('jobId' in latest), 'the public list must not expose the job id');
    assert.equal(list.data.meta.limit, 5);
  });

  test('the list needs a valid technician and a sign in', async (t) => {
    if (off(t)) return;
    assert.equal((await call('GET', '/reviews', { token: ctx.customer.token })).status, 400);
    assert.equal((await call('GET', '/reviews?technicianId=nope', { token: ctx.customer.token })).status, 400);
    assert.equal((await call('GET', '/reviews?technicianId=11111111-1111-4111-8111-111111111111', { token: ctx.customer.token })).status, 404);
    assert.equal((await call('GET', `/reviews?technicianId=${ctx.tech.user.id}`)).status, 401);
  });
});
