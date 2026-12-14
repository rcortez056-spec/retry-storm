/*
 * A small, seeded simulation of clients retrying against a server that has an
 * outage. It uses the real backoffDelay() and RetryBudget from retry-storm.js
 * on a virtual clock. It is a toy model, not a measurement of any real system.
 * The model and its assumptions are written out in the README.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./retry-storm.js'));
  else root.RetryStormSim = factory(root.RetryStorm);
})(typeof self !== 'undefined' ? self : this, function (RS) {
  'use strict';

  var STRATEGIES = [
    { id: 'naive', label: 'Retry immediately', blurb: 'Fail, try again on the next tick, up to 6 times.' },
    { id: 'backoff', label: 'Backoff, no jitter', blurb: 'Wait 100 ms, 200 ms, 400 ms and so on. Everyone waits the same time.' },
    { id: 'jitter', label: 'Backoff + full jitter', blurb: 'Same waits, but each client picks a random time up to that limit.' },
    { id: 'budget', label: 'Jitter + retry budget', blurb: 'Jitter, and all clients share one cap on retries: about 10% of recent traffic.' }
  ];

  var DEFAULTS = {
    clients: 120, // each sends one new request per second on average
    ratePerClient: 1,
    capacity: 200, // attempts per second the server can complete when healthy
    outageStart: 5, // seconds
    outageLength: 10,
    duration: 60,
    stepMs: 100,
    overloadPenalty: true, // while the last second's load is above capacity, the server completes only half as much
    retries: 6,
    seed: 1
  };

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function params(p) {
    var o = {};
    Object.keys(DEFAULTS).forEach(function (k) {
      o[k] = p && p[k] != null ? p[k] : DEFAULTS[k];
    });
    return o;
  }

  function simulate(p, strategyId) {
    var o = params(p);
    var strat = STRATEGIES.filter(function (s) {
      return s.id === strategyId;
    })[0];
    if (!strat) throw new Error('unknown strategy: ' + strategyId);

    var dt = o.stepMs;
    var steps = Math.round((o.duration * 1000) / dt);
    var perSecond = Math.round(1000 / dt);
    var arrivals = mulberry32(o.seed); // same new requests for every strategy
    var chance = mulberry32(o.seed + 1000003); // server choices and jitter
    var pNew = (o.ratePerClient * dt) / 1000;
    var capStep = (o.capacity * dt) / 1000;
    var outStart = o.outageStart * 1000;
    var outEnd = outStart + o.outageLength * 1000;

    var clock = 0;
    var budget = strat.id === 'budget' ? new RS.RetryBudget({ ratio: 0.1, minPerSecond: 1, windowMs: 10000, now: function () { return clock; } }) : null;
    var jitterMode = strat.id === 'backoff' ? 'none' : 'full';
    var backoff = { baseDelay: 100, maxDelay: 10000, factor: 2, jitter: jitterMode };

    var due = [];
    for (var i = 0; i < steps + 1; i++) due.push([]);

    var attemptsPerStep = new Array(steps).fill(0);
    var successesPerStep = new Array(steps).fill(0);
    var totals = { requests: 0, attempts: 0, succeeded: 0, abandoned: 0 };

    var recent = 0; // attempts in the last second, before this step
    for (var s = 0; s < steps; s++) {
      clock = s * dt;
      var batch = [];
      if (s > 0) {
        recent += attemptsPerStep[s - 1];
        if (s - 1 - perSecond >= 0) recent -= attemptsPerStep[s - 1 - perSecond];
      }

      for (var c = 0; c < o.clients; c++) {
        if (arrivals() < pNew) {
          batch.push({ n: 0, prev: backoff.baseDelay });
          totals.requests++;
          if (budget) budget.recordRequest();
        }
      }
      var waiting = due[s];
      for (var w = 0; w < waiting.length; w++) batch.push(waiting[w]);

      var A = batch.length;
      var inOutage = clock >= outStart && clock < outEnd;
      var served = 0;
      if (!inOutage) {
        var degraded = o.overloadPenalty && recent > o.capacity;
        served = Math.min(A, Math.floor(degraded ? capStep * 0.5 : capStep));
      }
      // Pick which attempts get served (partial shuffle).
      for (var k = 0; k < served; k++) {
        var j = k + Math.floor(chance() * (A - k));
        var tmp = batch[k];
        batch[k] = batch[j];
        batch[j] = tmp;
      }

      attemptsPerStep[s] = A;
      successesPerStep[s] = served;
      totals.attempts += A;
      totals.succeeded += served;

      for (var f = served; f < A; f++) {
        var r = batch[f];
        r.n++;
        if (r.n - 1 >= o.retries) {
          totals.abandoned++;
          continue;
        }
        if (budget && !budget.tryAcquire()) {
          totals.abandoned++;
          continue;
        }
        var delay = strat.id === 'naive' ? 0 : RS.backoffDelay(r.n, backoff, r.prev, chance);
        r.prev = delay;
        var ahead = Math.max(1, Math.round(delay / dt));
        if (s + ahead < due.length) due[s + ahead].push(r);
      }
      // Served attempts: count the attempt on the request object is not needed again.
    }

    // One-second rolling sums, sampled every step.
    var load = new Array(steps);
    var good = new Array(steps);
    var la = 0;
    var lg = 0;
    for (var t = 0; t < steps; t++) {
      la += attemptsPerStep[t];
      lg += successesPerStep[t];
      if (t >= perSecond) {
        la -= attemptsPerStep[t - perSecond];
        lg -= successesPerStep[t - perSecond];
      }
      load[t] = la;
      good[t] = lg;
    }

    var peak = 0;
    for (var q = 0; q < steps; q++) if (load[q] > peak) peak = load[q];

    // Recovered: load back at or under capacity for 3 straight seconds after the outage.
    var recovery = null;
    var need = perSecond * 3;
    var from = Math.ceil(outEnd / dt);
    for (var a = from; a + need <= steps; a++) {
      var okRun = true;
      for (var b = a; b < a + need; b++) {
        if (load[b] > o.capacity) {
          okRun = false;
          break;
        }
      }
      if (okRun) {
        recovery = Math.max(0, (a * dt - outEnd) / 1000);
        break;
      }
    }

    var unfinished = totals.requests - totals.succeeded - totals.abandoned;
    return {
      id: strat.id,
      label: strat.label,
      blurb: strat.blurb,
      params: o,
      load: load, // attempts in the last second, per step
      good: good, // completed attempts in the last second, per step
      peak: peak,
      recoverySeconds: recovery, // null: never settled within the run
      totals: {
        requests: totals.requests,
        attempts: totals.attempts,
        succeeded: totals.succeeded,
        abandoned: totals.abandoned,
        unfinished: Math.max(0, unfinished)
      },
      amplification: totals.requests ? totals.attempts / totals.requests : 0,
      successRate: totals.requests ? totals.succeeded / totals.requests : 0
    };
  }

  function simulateAll(p) {
    return STRATEGIES.map(function (s) {
      return simulate(p, s.id);
    });
  }

  return { simulate: simulate, simulateAll: simulateAll, STRATEGIES: STRATEGIES, DEFAULTS: DEFAULTS };
});
