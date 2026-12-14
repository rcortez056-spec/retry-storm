'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { retry, createRetrier, RetryBudget, RetryError, backoffDelay } = require('../examples/retry-storm.js');

// A clock and a sleep that never really wait, so every test is exact.
function fakes() {
  const f = { t: 0, slept: [] };
  f.now = () => f.t;
  f.sleep = async (ms) => {
    f.slept.push(ms);
    f.t += ms;
  };
  return f;
}

const fails = (n, err = new Error('boom')) => {
  let calls = 0;
  const fn = async () => {
    calls++;
    if (calls <= n) throw err;
    return 'ok';
  };
  fn.calls = () => calls;
  return fn;
};

// ---- backoffDelay ------------------------------------------------------

test('no jitter doubles each time and stops at maxDelay', () => {
  const o = { baseDelay: 100, maxDelay: 1000, factor: 2, jitter: 'none' };
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, o)), [100, 200, 400, 800, 1000, 1000]);
});

test('full jitter spans zero to the exponential value', () => {
  const o = { baseDelay: 100, maxDelay: 10000, jitter: 'full' };
  assert.equal(backoffDelay(3, o, 0, () => 0), 0);
  assert.equal(backoffDelay(3, o, 0, () => 0.5), 200);
  assert.ok(backoffDelay(3, o, 0, () => 0.999999) < 400);
});

test('equal jitter spans half to all of the exponential value', () => {
  const o = { baseDelay: 100, maxDelay: 10000, jitter: 'equal' };
  assert.equal(backoffDelay(3, o, 0, () => 0), 200);
  assert.equal(backoffDelay(3, o, 0, () => 1), 400);
});

test('decorrelated jitter grows from the previous delay and respects the cap', () => {
  const o = { baseDelay: 100, maxDelay: 1000, jitter: 'decorrelated' };
  assert.equal(backoffDelay(1, o, 100, () => 0), 100);
  assert.equal(backoffDelay(1, o, 100, () => 1), 300);
  assert.equal(backoffDelay(5, o, 900, () => 1), 1000);
});

test('same seed of randomness gives the same delays', () => {
  const o = { baseDelay: 50, jitter: 'full' };
  const mk = () => {
    let s = 7;
    return () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  };
  const a = [1, 2, 3].map((n) => backoffDelay(n, o, 0, mk()));
  const b = [1, 2, 3].map((n) => backoffDelay(n, o, 0, mk()));
  assert.deepEqual(a, b);
});

test('bad backoff options are rejected', () => {
  assert.throws(() => backoffDelay(1, { baseDelay: -1 }), TypeError);
  assert.throws(() => backoffDelay(1, { baseDelay: 100, maxDelay: 50 }), TypeError);
  assert.throws(() => backoffDelay(1, { factor: 0.5 }), TypeError);
  assert.throws(() => backoffDelay(1, { jitter: 'wild' }), TypeError);
});

// ---- RetryBudget -------------------------------------------------------

test('budget with only a floor allows that many retries per window', () => {
  const f = fakes();
  const b = new RetryBudget({ ratio: 0, minPerSecond: 0.3, windowMs: 10000, now: f.now });
  assert.deepEqual([b.tryAcquire(), b.tryAcquire(), b.tryAcquire(), b.tryAcquire()], [true, true, true, false]);
});

test('each request adds a share of a retry', () => {
  const f = fakes();
  const b = new RetryBudget({ ratio: 0.1, minPerSecond: 0, windowMs: 10000, now: f.now });
  assert.equal(b.tryAcquire(), false);
  for (let i = 0; i < 30; i++) b.recordRequest();
  assert.deepEqual([b.tryAcquire(), b.tryAcquire(), b.tryAcquire(), b.tryAcquire()], [true, true, true, false]);
});

test('old requests and retries fall out of the window', () => {
  const f = fakes();
  const b = new RetryBudget({ ratio: 0, minPerSecond: 0.2, windowMs: 10000, now: f.now });
  assert.equal(b.tryAcquire(), true);
  assert.equal(b.tryAcquire(), true);
  assert.equal(b.tryAcquire(), false);
  f.t += 10001;
  assert.equal(b.tryAcquire(), true);
});

test('stats report requests, retries and what is left', () => {
  const f = fakes();
  const b = new RetryBudget({ ratio: 0.5, minPerSecond: 0, windowMs: 1000, now: f.now });
  for (let i = 0; i < 10; i++) b.recordRequest();
  b.tryAcquire();
  b.tryAcquire();
  assert.deepEqual(b.stats(), { requests: 10, retries: 2, allowance: 5, remaining: 3 });
});

test('budget survives many entries and compaction', () => {
  const f = fakes();
  const b = new RetryBudget({ ratio: 1, minPerSecond: 0, windowMs: 1000, now: f.now });
  for (let i = 0; i < 5000; i++) {
    f.t += 10;
    b.recordRequest();
    b.tryAcquire();
  }
  const s = b.stats();
  assert.ok(s.requests <= 101 && s.requests >= 99, 'about 100 requests in a 1000 ms window, got ' + s.requests);
});

test('bad budget options are rejected', () => {
  assert.throws(() => new RetryBudget({ ratio: -1 }), TypeError);
  assert.throws(() => new RetryBudget({ windowMs: 0 }), TypeError);
});

// ---- retry -------------------------------------------------------------

test('first try success never sleeps', async () => {
  const f = fakes();
  const fn = fails(0);
  assert.equal(await retry(fn, { sleep: f.sleep }), 'ok');
  assert.equal(fn.calls(), 1);
  assert.deepEqual(f.slept, []);
});

test('succeeds on the third try and waits the backoff in between', async () => {
  const f = fakes();
  const fn = fails(2);
  const out = await retry(fn, { jitter: 'none', baseDelay: 100, sleep: f.sleep });
  assert.equal(out, 'ok');
  assert.equal(fn.calls(), 3);
  assert.deepEqual(f.slept, [100, 200]);
});

test('gives up after retries + 1 attempts with a RetryError that keeps the cause', async () => {
  const f = fakes();
  const boom = new Error('db down');
  const fn = fails(99, boom);
  await assert.rejects(retry(fn, { retries: 3, sleep: f.sleep }), (e) => {
    assert.ok(e instanceof RetryError && e instanceof Error);
    assert.equal(e.reason, 'max-attempts');
    assert.equal(e.attempts, 4);
    assert.equal(e.cause, boom);
    return true;
  });
  assert.equal(fn.calls(), 4);
});

test('retries: 0 means one attempt only', async () => {
  const f = fakes();
  const fn = fails(1);
  await assert.rejects(retry(fn, { retries: 0, sleep: f.sleep }), RetryError);
  assert.equal(fn.calls(), 1);
});

test('retryOn false rethrows the original error untouched', async () => {
  const f = fakes();
  const bad = new Error('400 bad request');
  const fn = fails(5, bad);
  await assert.rejects(retry(fn, { retryOn: (e) => e.message !== '400 bad request', sleep: f.sleep }), (e) => e === bad);
  assert.equal(fn.calls(), 1);
});

test('the function is told which attempt it is on', async () => {
  const f = fakes();
  const seen = [];
  await retry(
    async ({ attempt }) => {
      seen.push(attempt);
      if (attempt < 3) throw new Error('x');
    },
    { sleep: f.sleep }
  );
  assert.deepEqual(seen, [1, 2, 3]);
});

test('onRetry sees the attempt, the delay and the error', async () => {
  const f = fakes();
  const events = [];
  await retry(fails(2), { jitter: 'none', baseDelay: 10, sleep: f.sleep, onRetry: (e) => events.push([e.attempt, e.delay, e.error.message]) });
  assert.deepEqual(events, [[1, 10, 'boom'], [2, 20, 'boom']]);
});

test('a server Retry-After hint raises the wait but not past maxDelay', async () => {
  const f = fakes();
  const err = Object.assign(new Error('429'), { retryAfterMs: 5000 });
  await retry(fails(1, err), { jitter: 'none', baseDelay: 100, maxDelay: 8000, sleep: f.sleep });
  assert.deepEqual(f.slept, [5000]);
  const f2 = fakes();
  const big = Object.assign(new Error('429'), { retryAfterMs: 60000 });
  await retry(fails(1, big), { jitter: 'none', baseDelay: 100, maxDelay: 8000, sleep: f2.sleep });
  assert.deepEqual(f2.slept, [8000]);
});

test('a custom retryAfter reader works', async () => {
  const f = fakes();
  const err = Object.assign(new Error('429'), { headers: { 'retry-after': '2' } });
  await retry(fails(1, err), { jitter: 'none', baseDelay: 10, sleep: f.sleep, retryAfter: (e) => Number(e.headers['retry-after']) * 1000 });
  assert.deepEqual(f.slept, [2000]);
});

test('budget: refused retry throws RetryError with reason budget', async () => {
  const f = fakes();
  const budget = new RetryBudget({ ratio: 0, minPerSecond: 0, now: f.now });
  const fn = fails(5);
  await assert.rejects(retry(fn, { budget, sleep: f.sleep }), (e) => e.reason === 'budget' && e.attempts === 1 && e.cause.message === 'boom');
  assert.equal(fn.calls(), 1);
});

test('budget: successes do not spend retries', async () => {
  const f = fakes();
  const budget = new RetryBudget({ ratio: 0, minPerSecond: 0.1, windowMs: 10000, now: f.now });
  for (let i = 0; i < 20; i++) await retry(fails(0), { budget, sleep: f.sleep });
  assert.equal(budget.stats().retries, 0);
});

test('budget is shared: one struggling caller leaves less for the next', async () => {
  const f = fakes();
  const budget = new RetryBudget({ ratio: 0, minPerSecond: 0.2, windowMs: 10000, now: f.now }); // 2 retries
  const a = fails(2);
  assert.equal(await retry(a, { budget, sleep: f.sleep }), 'ok'); // uses both
  await assert.rejects(retry(fails(1), { budget, sleep: f.sleep }), (e) => e.reason === 'budget');
});

test('max attempts is checked before the budget is spent', async () => {
  const f = fakes();
  const budget = new RetryBudget({ ratio: 0, minPerSecond: 1, now: f.now });
  await assert.rejects(retry(fails(9), { retries: 1, budget, sleep: f.sleep }), (e) => e.reason === 'max-attempts');
  assert.equal(budget.stats().retries, 1);
});

test('an already aborted signal stops before the first attempt', async () => {
  const ac = new AbortController();
  ac.abort();
  const fn = fails(0);
  await assert.rejects(retry(fn, { signal: ac.signal }), (e) => e.reason === 'aborted' && e.attempts === 0);
  assert.equal(fn.calls(), 0);
});

test('aborting while waiting stops the retry and keeps the last error', async () => {
  const ac = new AbortController();
  const boom = new Error('boom');
  const p = retry(fails(5, boom), { signal: ac.signal, baseDelay: 5000, maxDelay: 5000, jitter: 'none' });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(p, (e) => e.reason === 'aborted' && e.cause === boom);
});

test('real timers work end to end', async () => {
  const t0 = Date.now();
  const out = await retry(fails(2), { baseDelay: 5, maxDelay: 20, jitter: 'none' });
  assert.equal(out, 'ok');
  assert.ok(Date.now() - t0 >= 14, 'should have waited about 5 + 10 ms');
});

test('bad options reject instead of throwing synchronously', async () => {
  await assert.rejects(retry('nope'), TypeError);
  await assert.rejects(retry(fails(0), { retries: -1 }), TypeError);
  await assert.rejects(retry(fails(0), { retries: 1.5 }), TypeError);
  await assert.rejects(retry(fails(0), { jitter: 'wild' }), TypeError);
});

// ---- createRetrier -----------------------------------------------------

test('createRetrier shares one budget across calls and exposes it', async () => {
  const f = fakes();
  const budget = new RetryBudget({ ratio: 0, minPerSecond: 0.1, windowMs: 10000, now: f.now }); // 1 retry
  const r = createRetrier({ budget, sleep: f.sleep, retries: 5 });
  assert.equal(r.budget, budget);
  assert.equal(await r(fails(1)), 'ok');
  await assert.rejects(r(fails(1)), (e) => e.reason === 'budget');
});

test('createRetrier makes its own budget when none is given, and calls can override options', async () => {
  const f = fakes();
  const r = createRetrier({ sleep: f.sleep, jitter: 'none', baseDelay: 10 });
  assert.ok(r.budget instanceof RetryBudget);
  await r(fails(1), { baseDelay: 50 });
  assert.deepEqual(f.slept, [50]);
});
