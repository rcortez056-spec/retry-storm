'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Sim = require('../examples/sim.js');

const byId = (list, id) => list.find((r) => r.id === id);

test('same seed, same result', () => {
  const a = Sim.simulate({ seed: 3 }, 'jitter');
  const b = Sim.simulate({ seed: 3 }, 'jitter');
  assert.deepEqual(a.load, b.load);
  assert.deepEqual(a.totals, b.totals);
});

test('a different seed changes the run', () => {
  const a = Sim.simulate({ seed: 3 }, 'jitter');
  const b = Sim.simulate({ seed: 4 }, 'jitter');
  assert.notDeepEqual(a.load, b.load);
});

test('every strategy sees the same new requests', () => {
  const all = Sim.simulateAll({ seed: 5 });
  const counts = new Set(all.map((r) => r.totals.requests));
  assert.equal(counts.size, 1);
});

test('series have one point per step', () => {
  const r = Sim.simulate({ duration: 30, stepMs: 100 }, 'naive');
  assert.equal(r.load.length, 300);
  assert.equal(r.good.length, 300);
});

test('with no outage every strategy completes everything with almost no retries', () => {
  for (const r of Sim.simulateAll({ outageLength: 0 })) {
    assert.equal(r.totals.abandoned, 0, r.id);
    assert.ok(r.amplification < 1.02, r.id + ' amplification ' + r.amplification);
    assert.ok(r.successRate > 0.99, r.id);
  }
});

test('during an outage, retries multiply load unless a budget holds them back', () => {
  const all = Sim.simulateAll({ outageLength: 10, seed: 1 });
  assert.ok(byId(all, 'naive').amplification > 3);
  assert.ok(byId(all, 'jitter').amplification > 3);
  assert.ok(byId(all, 'budget').amplification < 1.15);
  assert.ok(byId(all, 'budget').peak < byId(all, 'naive').peak / 2);
});

test('with the overload penalty on, only the budget lets the server recover', () => {
  const all = Sim.simulateAll({ outageLength: 10, overloadPenalty: true, seed: 1 });
  assert.equal(byId(all, 'naive').recoverySeconds, null);
  assert.equal(byId(all, 'backoff').recoverySeconds, null);
  assert.equal(byId(all, 'jitter').recoverySeconds, null);
  assert.ok(byId(all, 'budget').recoverySeconds !== null && byId(all, 'budget').recoverySeconds < 5);
});

test('with the penalty off, everyone recovers, and jitter beats no jitter', () => {
  const all = Sim.simulateAll({ outageLength: 10, overloadPenalty: false, seed: 1 });
  for (const r of all) assert.ok(r.recoverySeconds !== null, r.id + ' should recover');
  assert.ok(byId(all, 'jitter').recoverySeconds < byId(all, 'backoff').recoverySeconds);
});

test('the budget trades completed requests for a calmer server when the penalty is off', () => {
  const all = Sim.simulateAll({ outageLength: 10, overloadPenalty: false, seed: 1 });
  assert.ok(byId(all, 'budget').successRate < byId(all, 'backoff').successRate);
  assert.ok(byId(all, 'budget').peak < byId(all, 'backoff').peak);
});

test('request totals add up', () => {
  for (const r of Sim.simulateAll({ seed: 9 })) {
    const t = r.totals;
    assert.equal(t.succeeded + t.abandoned + t.unfinished, t.requests, r.id);
  }
});

test('unknown strategy is an error', () => {
  assert.throws(() => Sim.simulate({}, 'magic'), /unknown strategy/);
});
