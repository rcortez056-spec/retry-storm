(function () {
  'use strict';

  var Sim = window.RetryStormSim;
  var host = document.getElementById('charts');
  var lenIn = document.getElementById('len');
  var cliIn = document.getElementById('cli');
  var penIn = document.getElementById('pen');
  var hint = document.getElementById('hint');

  var COLORS = {
    load: '#ff8a3d',
    loadFill: 'rgba(255,138,61,0.35)',
    good: '#34d6c1',
    cap: '#f1f5ff',
    out: 'rgba(255,70,90,0.16)',
    grid: '#26324d',
    text: '#94a3c2'
  };

  var seed = 1;
  var results = [];
  var cards = [];
  var progress = 1;
  var raf = 0;

  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function build() {
    host.textContent = '';
    cards = Sim.STRATEGIES.map(function (s) {
      var card = document.createElement('section');
      card.className = 'card';
      var h = document.createElement('h2');
      h.textContent = s.label;
      var blurb = document.createElement('p');
      blurb.className = 'blurb';
      blurb.textContent = s.blurb;
      var canvas = document.createElement('canvas');
      canvas.setAttribute('role', 'img');
      var stats = document.createElement('dl');
      stats.className = 'stats';
      var cells = {};
      [
        ['peak', 'Peak load'],
        ['amp', 'Tries per request'],
        ['rec', 'Settled after'],
        ['ok', 'Completed']
      ].forEach(function (pair) {
        var box = document.createElement('div');
        var dt = document.createElement('dt');
        dt.textContent = pair[1];
        var dd = document.createElement('dd');
        box.appendChild(dt);
        box.appendChild(dd);
        stats.appendChild(box);
        cells[pair[0]] = dd;
      });
      card.appendChild(h);
      card.appendChild(blurb);
      card.appendChild(canvas);
      card.appendChild(stats);
      host.appendChild(card);
      return { canvas: canvas, cells: cells };
    });
  }

  function size(canvas) {
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth;
    var h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, w: w, h: h };
  }

  function draw(card, r, yMax, frac) {
    var s = size(card.canvas);
    var ctx = s.ctx;
    var w = s.w;
    var h = s.h;
    var padL = 38;
    var padR = 8;
    var padT = 8;
    var padB = 20;
    var iw = w - padL - padR;
    var ih = h - padT - padB;
    var n = r.load.length;
    var secs = r.params.duration;
    function X(i) { return padL + (i / (n - 1)) * iw; }
    function Y(v) { return padT + ih - (Math.min(v, yMax) / yMax) * ih; }

    ctx.clearRect(0, 0, w, h);
    ctx.font = '11px ui-monospace, Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';

    // gridlines and y labels
    var step = yMax > 800 ? 400 : yMax > 400 ? 200 : 100;
    ctx.strokeStyle = COLORS.grid;
    ctx.fillStyle = COLORS.text;
    ctx.lineWidth = 1;
    ctx.textAlign = 'right';
    for (var v = 0; v <= yMax; v += step) {
      var y = Math.round(Y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.fillText(String(v), padL - 6, y);
    }
    // x labels
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (var t = 0; t <= secs; t += 10) {
      ctx.fillText(t + 's', padL + (t / secs) * iw, h - padB + 5);
    }

    // outage band
    var o0 = padL + (r.params.outageStart / secs) * iw;
    var o1 = padL + ((r.params.outageStart + r.params.outageLength) / secs) * iw;
    ctx.fillStyle = COLORS.out;
    ctx.fillRect(o0, padT, o1 - o0, ih);

    var last = Math.max(1, Math.floor((n - 1) * frac));

    // load area + line
    ctx.beginPath();
    ctx.moveTo(X(0), Y(0));
    for (var i = 0; i <= last; i++) ctx.lineTo(X(i), Y(r.load[i]));
    ctx.lineTo(X(last), Y(0));
    ctx.closePath();
    ctx.fillStyle = COLORS.loadFill;
    ctx.fill();
    ctx.beginPath();
    for (var j = 0; j <= last; j++) {
      if (j === 0) ctx.moveTo(X(j), Y(r.load[j]));
      else ctx.lineTo(X(j), Y(r.load[j]));
    }
    ctx.strokeStyle = COLORS.load;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // completed attempts
    ctx.beginPath();
    for (var k = 0; k <= last; k++) {
      if (k === 0) ctx.moveTo(X(k), Y(r.good[k]));
      else ctx.lineTo(X(k), Y(r.good[k]));
    }
    ctx.strokeStyle = COLORS.good;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // capacity
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = COLORS.cap;
    ctx.lineWidth = 1.2;
    var cy = Y(r.params.capacity);
    ctx.beginPath();
    ctx.moveTo(padL, cy);
    ctx.lineTo(w - padR, cy);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function fill(card, r) {
    var c = card.cells;
    c.peak.textContent = r.peak + '/s';
    c.peak.className = r.peak > r.params.capacity * 1.5 ? 'bad' : '';
    c.amp.textContent = r.amplification.toFixed(2) + 'x';
    c.amp.className = r.amplification > 2 ? 'bad' : r.amplification < 1.2 ? 'ok' : '';
    if (r.recoverySeconds === null) {
      c.rec.textContent = 'never';
      c.rec.className = 'bad';
    } else {
      c.rec.textContent = r.recoverySeconds.toFixed(1) + ' s';
      c.rec.className = r.recoverySeconds < 2 ? 'ok' : '';
    }
    c.ok.textContent = Math.round(r.successRate * 100) + '%';
    c.ok.className = '';
    card.canvas.setAttribute(
      'aria-label',
      r.label + ': peak ' + r.peak + ' attempts per second against a capacity of ' + r.params.capacity + '. ' +
        (r.recoverySeconds === null ? 'The server never settled.' : 'The server settled ' + r.recoverySeconds.toFixed(1) + ' seconds after the outage.') +
        ' ' + Math.round(r.successRate * 100) + ' percent of requests completed.'
    );
  }

  function currentParams() {
    return {
      outageLength: Number(lenIn.value),
      clients: Number(cliIn.value),
      overloadPenalty: penIn.checked,
      seed: seed
    };
  }

  function yMaxFor(list) {
    var m = 0;
    list.forEach(function (r) {
      if (r.peak > m) m = r.peak;
    });
    return Math.max(400, Math.ceil((m * 1.05) / 200) * 200);
  }

  function describe(list) {
    var stuck = list.filter(function (r) {
      return r.recoverySeconds === null;
    });
    var budget = list[list.length - 1];
    var others = list.slice(0, -1);
    var bestOther = others.reduce(function (a, b) {
      return b.successRate > a.successRate ? b : a;
    });
    var when =
      budget.recoverySeconds === null
        ? null
        : budget.recoverySeconds < 0.1
          ? 'right after the outage ended'
          : budget.recoverySeconds.toFixed(1) + ' s after the outage';
    var cost =
      budget.successRate < bestOther.successRate
        ? ' It completed fewer requests than ' + bestOther.label.toLowerCase() + ' (' + Math.round(budget.successRate * 100) + '% against ' + Math.round(bestOther.successRate * 100) + '%).'
        : '';
    if (stuck.length && when) {
      hint.textContent =
        stuck.length + ' of 4 rules never let the server settle: their own retries kept it overloaded. The budget settled ' + when + '.' + cost;
    } else if (!stuck.length) {
      hint.textContent = 'Everything settled this time. The budget kept the peak lowest (' + budget.peak + '/s).' + cost;
    } else {
      hint.textContent = stuck.length + ' of 4 rules never settled.' + cost;
    }
  }

  function render(frac) {
    var yMax = yMaxFor(results);
    results.forEach(function (r, i) {
      draw(cards[i], r, yMax, frac);
    });
  }

  function animate() {
    cancelAnimationFrame(raf);
    if (reduceMotion) {
      progress = 1;
      render(1);
      return;
    }
    var start = performance.now();
    var dur = 3200;
    function tick(now) {
      progress = Math.min(1, (now - start) / dur);
      render(progress);
      if (progress < 1) raf = requestAnimationFrame(tick);
    }
    raf = requestAnimationFrame(tick);
  }

  function run(playAnimation) {
    document.getElementById('o-len').textContent = lenIn.value + ' s';
    document.getElementById('o-cli').textContent = cliIn.value;
    results = Sim.simulateAll(currentParams());
    results.forEach(function (r, i) {
      fill(cards[i], r);
    });
    describe(results);
    if (playAnimation) animate();
    else render(1);
  }

  lenIn.addEventListener('input', function () { run(false); });
  cliIn.addEventListener('input', function () { run(false); });
  penIn.addEventListener('change', function () { run(true); });
  document.getElementById('replay').addEventListener('click', function () { run(true); });
  document.getElementById('reseed').addEventListener('click', function () {
    seed = (seed % 9999) + 1 + Math.floor(Math.random() * 50);
    run(true);
  });
  window.addEventListener('resize', function () {
    if (results.length) render(progress);
  });

  build();
  run(true);
})();
