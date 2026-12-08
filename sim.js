/*
 * Drone Delivery Break-even Optimization: simulation engine.
 *
 * A direct implementation of the stochastic MDP in Chen, Hu & Solak (2021),
 * "Improved delivery policies for future drone-based delivery systems"
 * (EJOR 294(3)), with the profitability metrics (NPV, ROI) of
 * Filiopoulou et al. (2025), "Drone-as-a-Service for last mile delivery".
 *
 *   i ∈ N   service zone, at flight distance s_i from the dock
 *   j ∈ M   product category (share of orders, items per delivery, handling cost)
 *   t ∈ T   decision period of length h inside the operating day
 *   D_it    random order demand: Poisson arrivals per period
 *   a_it    offer rate: every order is offered drone delivery (a = D)
 *   μ_i     service rate: round trips per drone per hour to zone i
 *   Q_t     queue length: orders waiting for a drone at the start of period t
 *   Δ       promised delivery-time threshold
 *   c_w     delay cost per order delivered later than Δ
 *   c_v     variable cost per delivery
 *   c_F     fixed cost per drone per operating day
 *   K       fleet size; K* = fleet that maximizes expected net profit
 *   V_1*    expected net profit per day at the optimal fleet
 *   p^F     flat-rate break-even fee per fulfilled delivery
 *   p^C_ij  break-even fee by zone and category
 *
 * Pure JavaScript, no DOM, so it runs in the browser (window.DroneBE) and in
 * Node (require('./sim.js')) for testing.
 */
(function (root) {
  'use strict';

  // ---------- Random numbers (seeded, so every fleet size sees the same days) ----------
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function poisson(mean, r) {
    if (mean <= 0) return 0;
    if (mean < 30) {
      const L = Math.exp(-mean);
      let k = 0, p = 1;
      do { k++; p *= r(); } while (p > L);
      return k - 1;
    }
    // Normal approximation for large means
    const z = Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
    return Math.max(0, Math.round(mean + Math.sqrt(mean) * z));
  }

  const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

  // ---------- Demand pattern over the day ----------
  // Relative arrival intensity at clock hour x.
  function intensity(profile, x) {
    if (profile === 'peaks') {
      return 0.6 + 1.0 * Math.exp(-(((x - 10) / 1.5) ** 2)) + 0.8 * Math.exp(-(((x - 15) / 1.5) ** 2));
    }
    return 1;
  }

  // Periods t ∈ T: [{start, end}] in minutes from the start of the day, with
  // each period's share of daily demand.
  function periods(p) {
    const open = num(p.startHour, 8) * 60;
    const close = num(p.endHour, 18) * 60;
    const h = Math.max(5, num(p.periodMin, 60));
    const out = [];
    for (let s = open; s < close - 1e-9; s += h) {
      const e = Math.min(close, s + h);
      // integrate intensity over the period (midpoint rule, 1-minute steps)
      let w = 0;
      for (let m = s; m < e; m++) w += intensity(p.profile, (m + 0.5) / 60);
      out.push({ start: s, end: e, w });
    }
    const tot = out.reduce((a, b) => a + b.w, 0) || 1;
    out.forEach((q) => { q.share = q.w / tot; });
    return out;
  }

  // ---------- Service rate μ_i ----------
  // One order per flight (Chen et al.): load at the dock, fly out, unload,
  // fly back, swap the battery. Delivery is complete once unloaded.
  function zoneTimes(p, z) {
    const v = Math.max(1, num(p.speedMph, 45));
    const leg = num(p.vertMin, 0) + (60 * num(z.dist, 0)) / v; // minutes per one-way leg
    const toDoor = num(p.loadMin, 0) + leg + num(p.unloadMin, 0);
    const cycle = toDoor + leg + num(p.swapMin, 0);
    return { leg, toDoor, cycle, flightMin: 2 * leg, mu: cycle > 0 ? 60 / cycle : 0 };
  }

  // ---------- Categories ----------
  function categoryMix(p) {
    const cats = (p.categories || []).filter((c) => num(c.share) > 0);
    const tot = cats.reduce((a, c) => a + num(c.share), 0);
    if (!tot) return { cats: [], items: 1, handling: 0 };
    const norm = cats.map((c) => ({ ...c, w: num(c.share) / tot }));
    return {
      cats: norm,
      items: norm.reduce((a, c) => a + c.w * Math.max(0, num(c.items, 1)), 0) || 1,
      handling: norm.reduce((a, c) => a + c.w * Math.max(0, num(c.handling, 0)), 0),
    };
  }

  // ---------- One operating day ----------
  // Draw the day's orders once (common random numbers across fleet sizes).
  function drawDay(p, T, zones, scale, seed) {
    const r = rng(seed);
    const orders = [];
    zones.forEach((z, zi) => {
      const daily = Math.max(0, num(z.orders, 0)) * scale;
      T.forEach((q) => {
        const n = poisson(daily * q.share, r);
        for (let k = 0; k < n; k++) orders.push({ t: q.start + r() * (q.end - q.start), z: zi });
      });
    });
    orders.sort((a, b) => a.t - b.t);
    return orders;
  }

  // FIFO dispatch to K drones. Orders that arrive keep being served after
  // closing, so every order is fulfilled (a = D); late ones pay c_w.
  function runDay(orders, K, times, T, promise, close) {
    const free = new Array(K).fill(0);
    const nz = times.length;
    const res = {
      n: 0, late: 0, waitSum: 0, leadSum: 0, busyMin: 0, overtimeMin: 0,
      zn: new Array(nz).fill(0), zlate: new Array(nz).fill(0),
      Q: new Array(T.length).fill(0),
    };
    const starts = new Array(orders.length);
    for (let k = 0; k < orders.length; k++) {
      const o = orders[k];
      let best = 0;
      for (let d = 1; d < K; d++) if (free[d] < free[best]) best = d;
      const st = Math.max(o.t, free[best]);
      const tm = times[o.z];
      free[best] = st + tm.cycle;
      starts[k] = st;
      const lead = st - o.t + tm.toDoor;
      res.n++;
      res.zn[o.z]++;
      res.waitSum += st - o.t;
      res.leadSum += lead;
      res.busyMin += tm.cycle;
      if (lead > promise + 1e-9) { res.late++; res.zlate[o.z]++; }
    }
    res.overtimeMin = Math.max(0, Math.max(...free, close) - close);
    // Q_t: orders that have arrived but not yet left the dock at the start of each period
    T.forEach((q, ti) => {
      let c = 0;
      for (let k = 0; k < orders.length; k++) {
        if (orders[k].t >= q.start) break;
        if (starts[k] > q.start) c++;
      }
      res.Q[ti] = c;
    });
    return res;
  }

  // ---------- Economics ----------
  function annuity(r, Y) {
    return r > 0 ? (1 - Math.pow(1 + r, -Y)) / r : Y;
  }

  // Everything that does not depend on the fleet size.
  function prepare(p, scale = 1) {
    const zones = (p.zones || []).filter((z) => num(z.orders) > 0 || num(z.dist) > 0);
    const T = periods(p);
    const times = zones.map((z) => zoneTimes(p, z));
    const mix = categoryMix(p);
    const days = Math.max(1, num(p.daysPerYear, 260));
    const Y = Math.max(1, Math.round(num(p.years, 5)));
    const r = num(p.discountPct, 0) / 100;
    const A = annuity(r, Y);
    const perPilot = Math.max(1, num(p.dronesPerPilot, 1));
    // c_F: fixed cost per drone per operating day
    const cFyr = num(p.droneCost) / A + num(p.droneUpkeep) + num(p.pilotSalary) / perPilot;
    const cF = cFyr / days;
    // System fixed cost per operating day (dock and overhead; not per drone)
    const F0yr = num(p.dockCost) / A + num(p.overheadAnnual);
    const F0 = F0yr / days;
    // c_v by zone: flight cost for the round trip + average handling
    const cvFlight = times.map((tm) => (num(p.flightCostHr) * tm.flightMin) / 60);
    const cv = cvFlight.map((f) => f + mix.handling);
    const noFly = Math.min(days, Math.max(0, num(p.noFlyDays, 0)));
    const fly = 1 - noFly / days; // share of operating days drones can fly
    const reps = Math.max(1, Math.round(num(p.reps, 100)));
    const seed = Math.round(num(p.seed, 1));
    const dayList = [];
    for (let d = 0; d < reps; d++) dayList.push(drawDay(p, T, zones, scale, seed * 100003 + d * 7919));
    const unreachable = zones
      .map((z, i) => ({ z, i }))
      .filter(({ z }) => 2 * num(z.dist) > num(p.rangeMi, Infinity));
    const demand = zones.reduce((a, z) => a + num(z.orders) * scale, 0);
    const minK = Math.max(1, Math.ceil(
      zones.reduce((a, z, i) => a + num(z.orders) * scale * times[i].cycle, 0) /
      Math.max(1, (num(p.endHour, 18) - num(p.startHour, 8)) * 60)));
    return { p, zones, T, times, mix, days, Y, r, A, cF, cFyr, F0, F0yr, cv, cvFlight, fly, noFly, reps, dayList, unreachable, demand, minK, scale };
  }

  // Simulate fleet size K over all sample days and price it out.
  function evaluate(ctx, K) {
    const { p, T, times, days, fly, cv, cF, F0, reps, zones } = ctx;
    const promise = Math.max(1, num(p.promiseMin, 60));
    const close = num(p.endHour, 18) * 60;
    const agg = { n: 0, late: 0, waitSum: 0, leadSum: 0, busyMin: 0, overtimeMin: 0, zn: zones.map(() => 0), zlate: zones.map(() => 0), Q: T.map(() => 0) };
    ctx.dayList.forEach((orders) => {
      const d = runDay(orders, K, times, T, promise, close);
      agg.n += d.n; agg.late += d.late; agg.waitSum += d.waitSum; agg.leadSum += d.leadSum;
      agg.busyMin += d.busyMin; agg.overtimeMin += d.overtimeMin;
      d.zn.forEach((v, i) => { agg.zn[i] += v; agg.zlate[i] += d.zlate[i]; });
      d.Q.forEach((v, i) => { agg.Q[i] += v; });
    });
    const N = agg.n / reps;             // Σ E[min(a, D)] per day
    const L = agg.late / reps;          // late orders per flyable day
    const zn = agg.zn.map((v) => v / reps);
    const zlate = agg.zlate.map((v) => v / reps);
    const varDay = zn.reduce((a, v, i) => a + v * cv[i], 0);
    const cw = num(p.delayCost, 0);
    const courier = num(p.courierPrice, 0);
    // Daily expected cost, averaged over flyable and no-fly days
    const cost = {
      fleet: K * cF,
      system: F0,
      variable: fly * varDay,
      delay: fly * cw * L,
      weather: (1 - fly) * N * courier,
    };
    cost.total = cost.fleet + cost.system + cost.variable + cost.delay + cost.weather;
    const pF = N > 0 ? cost.total / N : Infinity;
    const openMin = (num(p.endHour, 18) - num(p.startHour, 8)) * 60;
    return {
      K, N, L, zn, zlate, cost, pF,
      onTimePct: N ? (100 * (N - L)) / N : 100,
      avgWait: agg.n ? agg.waitSum / agg.n : 0,
      avgLead: agg.n ? agg.leadSum / agg.n : 0,
      util: (agg.busyMin / reps) / (K * openMin),
      overtimeMin: agg.overtimeMin / reps,
      Q: agg.Q.map((v) => v / reps),
      arrivals: T.map((q) => q.share * ctx.demand),
      varDay,
    };
  }

  // Fleet search: K* minimizes expected daily cost, which is the same as
  // maximizing V_1(K) because revenue does not depend on K when every order is served.
  function optimizeFleet(ctx, maxK = 80) {
    const list = [];
    let best = null;
    let worse = 0;
    const lo = Math.max(1, ctx.minK - 1);
    for (let K = lo; K <= maxK; K++) {
      const e = evaluate(ctx, K);
      list.push(e);
      if (!best || e.cost.total < best.cost.total - 1e-9) { best = e; worse = 0; }
      else if (++worse >= 4 && e.L < 0.01 * e.N) break;
    }
    return { best, list };
  }

  function finance(ctx, e, price) {
    const { p, days, Y, r, A } = ctx;
    const capex = e.K * num(p.droneCost) + num(p.dockCost);
    const annualCost = e.cost.total * days;
    const annualCapital = capex / A;
    const opex = annualCost - annualCapital;       // cash operating cost per year
    const revenue = price * e.N * days;
    const net = revenue - opex;                    // yearly net cash flow
    const flows = [-capex];
    for (let t = 1; t <= Y; t++) flows.push(net);
    let npv = -capex;
    const cum = [-capex], dcum = [-capex];
    for (let t = 1; t <= Y; t++) {
      npv += net / Math.pow(1 + r, t);
      cum.push(cum[t - 1] + net);
      dcum.push(dcum[t - 1] + net / Math.pow(1 + r, t));
    }
    const roi = capex > 0 ? (Y * net - capex) / capex : NaN;
    let payback = null;
    if (net > 0) payback = capex / net;
    const V1 = (revenue - annualCost) / days;     // expected net profit per day
    return { capex, annualCost, annualCapital, opex, revenue, net, npv, roi, payback, V1, cum, dcum, price };
  }

  // Break-even fee by zone (p^C_i) and by zone × category (p^C_ij).
  // Variable and delay costs go to the zone that caused them; fixed costs are
  // shared by drone time (a far zone ties a drone up longer).
  function zonePrices(ctx, e) {
    const { p, times, fly, cvFlight, mix } = ctx;
    const cw = num(p.delayCost, 0);
    const courier = num(p.courierPrice, 0);
    const droneMin = e.zn.reduce((a, n, i) => a + n * times[i].cycle, 0) || 1;
    const fixed = e.cost.fleet + e.cost.system;
    return ctx.zones.map((z, i) => {
      const lateRate = e.zn[i] ? e.zlate[i] / e.zn[i] : 0;
      const base = fixed * times[i].cycle / droneMin + fly * (cvFlight[i] + cw * lateRate) + (1 - fly) * courier;
      const byCat = mix.cats.map((c) => ({ name: c.name, items: num(c.items, 1), price: base + fly * num(c.handling, 0) }));
      const avg = base + fly * mix.handling;
      return { name: z.name, dist: num(z.dist), mu: times[i].mu, cycle: times[i].cycle, orders: e.zn[i], onTimePct: e.zn[i] ? 100 * (1 - lateRate) : 100, price: avg, byCat };
    });
  }

  // Full run: optimal or fixed fleet, finance, and the fleet curve.
  function run(p) {
    const ctx = prepare(p, 1);
    const opt = optimizeFleet(ctx, Math.max(30, num(p.fixedK, 0) + 5));
    let chosen = opt.best;
    if (p.fleetMode === 'fixed') {
      const K = Math.max(1, Math.round(num(p.fixedK, 1)));
      chosen = opt.list.find((e) => e.K === K) || evaluate(ctx, K);
    }
    const priceMode = p.priceMode || 'courier';
    const price = priceMode === 'custom' ? num(p.price, 0) : num(p.courierPrice, 0);
    const fin = finance(ctx, chosen, price);
    // ΔV_K: change in daily profit from one more / one fewer drone
    const byK = (K) => opt.list.find((e) => e.K === K) || (K >= 1 ? evaluate(ctx, K) : null);
    const up = byK(chosen.K + 1);
    const down = chosen.K > 1 ? byK(chosen.K - 1) : null;
    const dV = {
      add: up ? chosen.cost.total - up.cost.total : null,
      remove: down ? chosen.cost.total - down.cost.total : null,
    };
    // Fleet curve for the chart: from the smallest workable K to a few past K*
    const curve = opt.list.slice();
    [chosen.K + 1, chosen.K + 2, chosen.K + 3].forEach((K) => { if (!curve.some((e) => e.K === K)) curve.push(evaluate(ctx, K)); });
    curve.sort((a, b) => a.K - b.K);
    return { ctx, opt: opt.best, chosen, fin, dV, curve, zones: zonePrices(ctx, chosen), price };
  }

  // Break-even fee across demand levels, each with its own optimal fleet.
  function demandSweep(p, factors) {
    return factors.map((f) => {
      const ctx = prepare({ ...p, reps: Math.min(40, num(p.reps, 100)) }, f);
      const o = optimizeFleet(ctx);
      return { factor: f, demand: ctx.demand, K: o.best.K, pF: o.best.pF, perItem: o.best.pF / ctx.mix.items, onTimePct: o.best.onTimePct };
    });
  }

  // Demand (orders/day) where p^F falls to the target price, interpolated.
  function crossing(sweep, target) {
    for (let k = 1; k < sweep.length; k++) {
      const a = sweep[k - 1], b = sweep[k];
      if ((a.pF - target) * (b.pF - target) <= 0 && a.pF !== b.pF) {
        return a.demand + ((target - a.pF) / (b.pF - a.pF)) * (b.demand - a.demand);
      }
    }
    return null;
  }

  const api = { rng, poisson, periods, zoneTimes, categoryMix, prepare, evaluate, optimizeFleet, finance, zonePrices, run, demandSweep, crossing, annuity };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DroneBE = api;
})(typeof window !== 'undefined' ? window : globalThis);
