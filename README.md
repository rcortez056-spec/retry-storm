# retry-storm

![tests](https://github.com/rcortez056-spec/retry-storm/actions/workflows/tests.yml/badge.svg)

Retry with backoff, jitter and a shared retry budget. One file, no dependencies. Plus a simulator that shows why the budget part matters.

## The problem

A service has a bad ten seconds. Every client that fails tries again. Each failed request becomes three, four, six requests, all aimed at a server that is already struggling. When the server comes back it is hit by the pile-up of everything that was waiting, falls over again, and the clients retry again. The outage was ten seconds. The recovery takes much longer, or never happens until someone turns the traffic off.

Plain exponential backoff helps less than people expect, because clients that failed together also wait together and come back together. Jitter spreads them out. A **retry budget** goes one step further: it limits how much extra load retries are allowed to add, no matter how many clients are failing at once.

## Use it

```js
const { retry, RetryBudget, RetryError } = require('./examples/retry-storm.js');

// One budget per dependency, shared by everything that calls it.
const budget = new RetryBudget({ ratio: 0.1 }); // retries up to ~10% of recent traffic

try {
  const user = await retry(({ attempt }) => fetchUser(id), {
    retries: 4,            // 1 try + up to 4 retries
    baseDelay: 100,        // ms
    maxDelay: 10000,       // ms
    jitter: 'full',        // 'none' | 'full' | 'equal' | 'decorrelated'
    budget,
    retryOn: (err) => err.status !== 400, // do not retry errors that will never work
    signal: abortController.signal
  });
} catch (err) {
  if (err instanceof RetryError) {
    console.log(err.reason, err.attempts, err.cause); // 'max-attempts' | 'budget' | 'aborted'
  } else {
    throw err; // retryOn said no: this is your original error
  }
}
```

**What gets thrown.** If `retryOn` says an error is not worth retrying, you get your own error back untouched. If retrying stops because it ran out of attempts, the budget said no, or you aborted, you get a `RetryError` with `.reason`, `.attempts` and the last error as `.cause`.

**`createRetrier(defaults)`** bakes in options and one shared budget, so you cannot forget to share it:

```js
const callApi = createRetrier({ retries: 3, jitter: 'full' });
await callApi(() => fetchUser(1));
await callApi(() => fetchOrders(1)); // draws from the same budget
```

**`RetryBudget`** allows `floor(minPerSecond * windowSeconds + ratio * newRequestsInWindow)` retries over a sliding window (defaults: 1 per second floor, 10% ratio, 10 s window). `budget.stats()` shows requests, retries used and what is left.

**Retry-After.** If an error has a numeric `retryAfterMs`, the wait is raised to at least that, capped at `maxDelay`. To read it from somewhere else, pass `retryAfter: (err) => ms`.

Everything that touches time or randomness can be injected (`sleep`, `random`, and the budget's `now`), which is how the tests run exactly and instantly.

## The simulator

Live: https://retry-storm-examples.vercel.app/ or open `examples/index.html`. Four groups of the same clients send the same traffic to a server that goes down for a few seconds. The only difference is the retry rule:

1. Retry immediately
2. Backoff, no jitter
3. Backoff + full jitter
4. Jitter + a shared retry budget

You get a chart per rule (attempts per second reaching the server against its capacity), plus peak load, tries per request, how long the server took to settle after the outage, and what share of requests completed. Sliders change the outage length and the number of clients.

The simulator calls the library's own `backoffDelay()` and `RetryBudget` on a virtual clock. It does not call `retry()` itself, because that one sleeps in real time.

### How the simulation works

Time moves in 100 ms steps over 60 seconds. Each client sends a new request about once a second. Each step, the server completes up to its capacity (200 attempts per second) and every other attempt fails. During the outage it completes nothing. A failed attempt is retried by its rule, up to 6 retries, then abandoned. The random draws are seeded, so a run can be repeated, and all four rules see the same new requests.

The one assumption that changes the story: **while the last second of load is above capacity, the server completes only half as much.** That stands in for what overloaded servers really do (queues grow, caches go cold, threads thrash), and it is what makes a retry storm stick. With it on, which is the default, the first three rules never settle after a 10 second outage, and the budget settles right away. With it off, all four settle, and the picture is more honest about the trade-off: backoff with jitter settles in a few seconds and completes more requests than the budget does, because the budget gives up on requests sooner. What the budget still buys you is a much lower peak and about 1.0x tries per request instead of 2x.

I picked the defaults (120 clients, capacity 200, the 50% penalty) to make the effect visible. They are illustrative, not measured from anything. Change them with the sliders and the checkbox, or pass your own to `simulate()` in `examples/sim.js`.

### What the simulator caught while I was building it

My first version applied the slowdown to any single 100 ms step where arrivals went over capacity. Ordinary random bursts at 60% utilisation were enough to start a retry storm with no outage at all, so every rule looked broken. That was my model being twitchy, not a real finding. I changed it to degrade only after a full second of load above capacity, and added a test that a run with no outage keeps every rule at about 1.0x tries per request with nothing abandoned.

## Tests

```
npm test
```

42 tests on Node's built-in runner, run in CI on Node 18, 20 and 22. Library tests cover every jitter mode, the budget window and shared use, `retry()` success and giving up, `retryOn`, Retry-After, abort (before an attempt and while waiting), and `createRetrier`. Simulator tests cover repeatability, identical traffic across rules, request totals adding up, and the behaviours described above.

## Honest limits

- **The simulation is a toy.** One server, independent clients, a fixed outage, a hand-picked overload rule. Real systems have timeouts, queues, load balancers, many dependencies and clients that are not independent. The charts illustrate a mechanism. They do not predict how your system will behave.
- **Settled means one thing here.** "Settled after" is the first moment load stays under capacity for three straight seconds after the outage. It is a simple definition, not an industry standard.
- **The budget is per process.** It does not coordinate across processes or machines. A fleet of 50 servers each with a 10% budget still adds up to roughly 10% of total traffic, but nothing enforces that globally.
- **The budget gives up on real requests.** That is its job, and the simulator shows the cost. If those requests matter more than the server's health, a budget is the wrong tool.
- **Only retry things that are safe to repeat.** The library has no idea whether your operation is idempotent. Retrying a payment that half-succeeded is on you.
- **There is no circuit breaker and no hedging.** A breaker that stops calling a dead service entirely is a different, complementary tool. Not built here.
- **HTTP headers are not parsed.** `Retry-After` is read only from a numeric `retryAfterMs` on the error, or from a function you supply.
- **Timer precision is Node's.** Delays are `setTimeout` delays, so they can run a few milliseconds late.
- **Tested with injected clocks, not against a real flaky network.** The one real-timer test checks a short wait end to end. It has not been run against a live service under load.
- **Only checked in headless Chrome** for the page, at desktop and phone widths.

## Layout

```
examples/
  index.html        the simulator page
  app.js            page behaviour (DOM built with textContent only)
  style.css
  retry-storm.js    the library
  sim.js            the seeded simulation (uses the library)
test/
  retry-storm.test.js
  sim.test.js
```

The library lives in `examples/` so the page can load it when this folder is deployed on its own. The page ships with a Content Security Policy that blocks network requests, and a headless browser run showed none.

## License

MIT. See [LICENSE](LICENSE).
