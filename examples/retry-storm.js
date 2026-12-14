/*
 * retry-storm: retry with backoff, jitter and a shared retry budget.
 * One file, no dependencies. Works in Node 18+ and in the browser.
 *
 *   const { retry, RetryBudget } = require('./retry-storm.js');
 *   const budget = new RetryBudget({ ratio: 0.1 });
 *   const data = await retry(() => fetchSomething(), { retries: 4, budget });
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RetryStorm = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var JITTERS = ['none', 'full', 'equal', 'decorrelated'];

  // ---- errors -----------------------------------------------------------

  // Thrown when retrying stops without a success and the last error was
  // retryable: out of attempts, budget refused, or the caller aborted.
  // `cause` is the last error from your function.
  function RetryError(message, info) {
    this.name = 'RetryError';
    this.message = message;
    this.reason = info.reason; // 'max-attempts' | 'budget' | 'aborted'
    this.attempts = info.attempts;
    this.cause = info.cause;
    if (Error.captureStackTrace) Error.captureStackTrace(this, RetryError);
    else this.stack = new Error(message).stack;
  }
  RetryError.prototype = Object.create(Error.prototype);
  RetryError.prototype.constructor = RetryError;

  // ---- backoff ----------------------------------------------------------

  // Delay in ms before retry number `retryNumber` (1 for the first retry).
  // `prev` is the previous delay, used only by 'decorrelated'.
  // `random` is a function returning [0, 1); injectable so tests are exact.
  function backoffDelay(retryNumber, opts, prev, random) {
    var o = withDefaults(opts);
    random = random || Math.random;
    var exp = Math.min(o.maxDelay, o.baseDelay * Math.pow(o.factor, retryNumber - 1));
    switch (o.jitter) {
      case 'none':
        return exp;
      case 'equal':
        return exp / 2 + (random() * exp) / 2;
      case 'decorrelated':
        var last = prev > 0 ? prev : o.baseDelay;
        var hi = Math.max(o.baseDelay, last * 3);
        return Math.min(o.maxDelay, o.baseDelay + random() * (hi - o.baseDelay));
      default:
        return random() * exp; // full jitter
    }
  }

  function withDefaults(opts) {
    opts = opts || {};
    var o = {
      baseDelay: opts.baseDelay == null ? 100 : opts.baseDelay,
      maxDelay: opts.maxDelay == null ? 10000 : opts.maxDelay,
      factor: opts.factor == null ? 2 : opts.factor,
      jitter: opts.jitter == null ? 'full' : opts.jitter
    };
    if (!(o.baseDelay >= 0) || !isFinite(o.baseDelay)) throw new TypeError('baseDelay must be a number >= 0');
    if (!(o.maxDelay >= o.baseDelay) || !isFinite(o.maxDelay)) throw new TypeError('maxDelay must be a number >= baseDelay');
    if (!(o.factor >= 1) || !isFinite(o.factor)) throw new TypeError('factor must be a number >= 1');
    if (JITTERS.indexOf(o.jitter) === -1) throw new TypeError('jitter must be one of: ' + JITTERS.join(', '));
    return o;
  }

  // ---- retry budget -----------------------------------------------------

  // Caps retries as a share of recent traffic, so when a dependency is down
  // the extra load you add stays small instead of multiplying.
  //
  // Over a sliding window, retries allowed =
  //     floor(minPerSecond * windowSeconds + ratio * first attempts in window)
  //
  // The budget is per object, so share one object between everything that
  // talks to the same dependency. It lives in one process; it does not
  // coordinate across processes or machines.
  function RetryBudget(options) {
    options = options || {};
    this.ratio = options.ratio == null ? 0.1 : options.ratio;
    this.minPerSecond = options.minPerSecond == null ? 1 : options.minPerSecond;
    this.windowMs = options.windowMs == null ? 10000 : options.windowMs;
    this.now = options.now || Date.now;
    if (!(this.ratio >= 0)) throw new TypeError('ratio must be a number >= 0');
    if (!(this.minPerSecond >= 0)) throw new TypeError('minPerSecond must be a number >= 0');
    if (!(this.windowMs > 0)) throw new TypeError('windowMs must be a number > 0');
    this._req = { ts: [], head: 0 };
    this._ret = { ts: [], head: 0 };
  }

  function prune(q, cutoff) {
    while (q.head < q.ts.length && q.ts[q.head] <= cutoff) q.head++;
    if (q.head > 1024 && q.head * 2 > q.ts.length) {
      q.ts = q.ts.slice(q.head);
      q.head = 0;
    }
  }

  function size(q) {
    return q.ts.length - q.head;
  }

  RetryBudget.prototype._tidy = function () {
    var cutoff = this.now() - this.windowMs;
    prune(this._req, cutoff);
    prune(this._ret, cutoff);
  };

  // Call once per new request (its first attempt, not its retries).
  RetryBudget.prototype.recordRequest = function () {
    this._tidy();
    this._req.ts.push(this.now());
  };

  // Ask to spend one retry. Returns true and counts it, or false.
  RetryBudget.prototype.tryAcquire = function () {
    this._tidy();
    if (size(this._ret) >= this._allowance()) return false;
    this._ret.ts.push(this.now());
    return true;
  };

  RetryBudget.prototype._allowance = function () {
    return Math.floor(this.minPerSecond * (this.windowMs / 1000) + this.ratio * size(this._req));
  };

  RetryBudget.prototype.stats = function () {
    this._tidy();
    var allowance = this._allowance();
    var used = size(this._ret);
    return { requests: size(this._req), retries: used, allowance: allowance, remaining: Math.max(0, allowance - used) };
  };

  // ---- retry ------------------------------------------------------------

  function defaultSleep(ms, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) return reject(signal.reason);
      var timer = setTimeout(function () {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  function normalize(fn, options) {
    if (typeof fn !== 'function') throw new TypeError('retry() needs a function');
    options = options || {};
    var o = withDefaults(options);
    o.retries = options.retries == null ? 3 : options.retries;
    if (!(o.retries >= 0) || Math.floor(o.retries) !== o.retries) throw new TypeError('retries must be an integer >= 0');
    o.retryOn = options.retryOn || function () { return true; };
    o.retryAfter =
      options.retryAfter ||
      function (err) {
        return err && typeof err.retryAfterMs === 'number' ? err.retryAfterMs : 0;
      };
    o.onRetry = options.onRetry || null;
    o.budget = options.budget || null;
    o.signal = options.signal || null;
    o.sleep = options.sleep || defaultSleep;
    o.random = options.random || Math.random;
    return o;
  }

  // Run fn(), retrying when it throws or rejects.
  //
  // Throws the original error when retryOn says it is not worth retrying.
  // Throws a RetryError (with the last error as .cause) when it gives up.
  function retry(fn, options) {
    var o;
    try {
      o = normalize(fn, options);
    } catch (e) {
      return Promise.reject(e);
    }
    return run(fn, o);
  }

  async function run(fn, o) {
    if (o.budget) o.budget.recordRequest();
    var attempt = 0;
    var prev = o.baseDelay;
    for (;;) {
      if (o.signal && o.signal.aborted) {
        throw new RetryError('aborted before attempt ' + (attempt + 1), {
          reason: 'aborted',
          attempts: attempt,
          cause: o.signal.reason
        });
      }
      attempt++;
      try {
        return await fn({ attempt: attempt, signal: o.signal });
      } catch (err) {
        if (!o.retryOn(err, attempt)) throw err;
        if (attempt > o.retries) {
          throw new RetryError('gave up after ' + attempt + ' attempts', {
            reason: 'max-attempts',
            attempts: attempt,
            cause: err
          });
        }
        if (o.budget && !o.budget.tryAcquire()) {
          throw new RetryError('retry budget used up after ' + attempt + ' attempt' + (attempt === 1 ? '' : 's'), {
            reason: 'budget',
            attempts: attempt,
            cause: err
          });
        }
        var delay = backoffDelay(attempt, o, prev, o.random);
        prev = delay;
        var hint = o.retryAfter(err);
        if (hint > 0) delay = Math.min(o.maxDelay, Math.max(delay, hint));
        if (o.onRetry) o.onRetry({ attempt: attempt, delay: delay, error: err });
        try {
          await o.sleep(delay, o.signal);
        } catch (sleepErr) {
          if (o.signal && o.signal.aborted) {
            throw new RetryError('aborted while waiting to retry', {
              reason: 'aborted',
              attempts: attempt,
              cause: err
            });
          }
          throw sleepErr;
        }
      }
    }
  }

  // A retry function with defaults baked in and ONE budget shared by every
  // call made through it. If you pass no budget, it creates one.
  function createRetrier(defaults) {
    defaults = defaults || {};
    var shared = defaults.budget || new RetryBudget();
    var run = function (fn, overrides) {
      return retry(fn, Object.assign({}, defaults, { budget: shared }, overrides));
    };
    run.budget = shared;
    return run;
  }

  return {
    retry: retry,
    createRetrier: createRetrier,
    RetryBudget: RetryBudget,
    RetryError: RetryError,
    backoffDelay: backoffDelay,
    JITTERS: JITTERS.slice()
  };
});
