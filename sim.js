/*
 * Axio drone delivery cost & break-even simulation engine.
 *
 * Pure JavaScript, no DOM access, so it runs in the browser (window.AxioSim)
 * and in Node (require('./sim.js')) for testing.
 *
 * Pipeline:
 *   1. buildRoutes()   facilities + specimens/day  ->  origin/destination routes
 *   2. hopGraph()      every facility is a landing/charging site, plus any
 *                      midpoint docks; long trips hop site to site
 *   3. prepare()       precompute distances and per-replication demand; specimens
 *                      are batched into flights (batchSpecimens)
 *   4. simulateDay()   minute-step discrete-event simulation of one operating day
 *   5. evaluateFleet() run many replications for one fleet size and aggregate
 *   6. courierModel()  what a medical courier would charge for the same specimens
 *   7. economics()     capital, operating costs, break-even price per specimen, NPV, ROI
 *
 * Demand is specimens collected at each facility (specimens/day). Every specimen
 * shares one delivery promise and batching hold. Specimens waiting on the same
 * route are batched into one flight: a flight is called when the container is
 * full or the oldest waiting specimen reaches the hold time.
 *
 * Delivery success: each simulated day draws a drone success rate (mean ± spread);
 * a failed flight delivers none of its specimens and each pays a penalty. The
 * courier gets the same treatment with its own, usually wider, spread (traffic).
 *
 * Units are metric throughout: km, km/h, kg, g, kWh, minutes.
 *
 * Distances: every flight leg is "effective km" = straight-line km x the
 * route detour factor + takeoff/landing time converted to km at cruise
 * speed. Battery use, flight time and costs are all driven by effective km.
 */
(function (root) {
  'use strict';

  const R_KM = 6371.0; // mean Earth radius, km

  function dist(a, b) {
    const toR = Math.PI / 180;
    const dLat = (b.lat - a.lat) * toR;
    const dLng = (b.lng - a.lng) * toR;
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
    return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  // Standard normal draw (Box–Muller).
  function normal(r) {
    return Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
  }
  // One day's delivery success rate (0..1): mean ± day-to-day spread (std dev, in % points), clipped to 0–100%.
  function dayRate(meanPct, sdPct, r) {
    const m = Math.min(100, Math.max(0, Number(meanPct)));
    const sd = Math.max(0, Number(sdPct) || 0);
    const v = isFinite(m) ? m + sd * normal(r) : 100;
    return Math.min(100, Math.max(0, v)) / 100;
  }

  // Small seeded PRNG so runs are reproducible and every fleet size sees the
  // same demand (common random numbers -> smoother comparisons).
  function rng(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function poisson(lambda, r) {
    if (lambda <= 0) return 0;
    const L = Math.exp(-lambda);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= r();
    } while (p > L);
    return k - 1;
  }

  // Gamma(k, 1) by Marsaglia–Tsang, used for Beta draws.
  function gamma(k, r) {
    if (k < 1) return gamma(k + 1, r) * Math.pow(r() || 1e-12, 1 / k);
    const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
    for (;;) {
      let x, v;
      do {
        // Box–Muller normal
        x = Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
        v = 1 + c * x;
      } while (v <= 0);
      v = v * v * v;
      const u = r() || 1e-12;
      if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
    }
  }
  function beta(a, b, r) {
    const x = gamma(a, r), y = gamma(b, r);
    return x / (x + y);
  }

  const gauss = (m, mu, sd) => Math.exp(-((m - mu) ** 2) / (2 * sd * sd));

  /* ---- Parameter helpers (shared by the engine and the UI) ---- */

  // Every specimen shares one delivery promise and one batching hold:
  // hold = max minutes a specimen waits for others to fill its flight,
  // promise = target minutes from collected to delivered.
  // (Kept as a one-element list so the dispatch and scoring code stays general.)
  function classesOf(p) {
    return [{
      name: 'Specimen',
      share: 1,
      promise: Math.max(1, Number(p.promiseMin) || 120),
      hold: Math.max(0, Number(p.holdMin) || 0),
      surcharge: 0,
      courier: 'run',
    }];
  }

  // Specimens one flight can carry: container slots, limited by payload weight.
  function specimenCapacity(p) {
    const slots = Math.max(1, Math.floor(Number(p.containerSlots) || 1));
    const g = Number(p.specimenWeightG) || 0;
    const kg = (Number(p.maxPayloadKg) || 0) - (Number(p.packagingKg) || 0);
    if (g <= 0) return slots;
    return Math.max(kg > 0 ? 1 : 0, Math.min(slots, Math.floor((kg * 1000) / g + 1e-9)));
  }

  /*
   * Group one route's specimen arrivals (sorted by time) into flights. A flight is
   * called when the container is full, or when the oldest specimen waiting
   * reaches its class hold time (hold 0 = fly at once).
   *   arr: [{t, c}]   holds: minutes per class   cap: specimens per flight
   * Returns [{t, cls, specimens}] (cls is always 0: every specimen shares one promise).
   */
  function batchSpecimens(arr, cap, holds) {
    const out = [];
    let cur = null;
    const close = (t) => { out.push({ t, cls: cur.c, specimens: cur.v }); cur = null; };
    for (const a of arr) {
      if (cur && a.t > cur.dl) close(cur.dl);
      if (!cur) cur = { v: [], dl: Infinity, c: a.c };
      cur.v.push(a);
      cur.dl = Math.min(cur.dl, a.t + (holds[a.c] || 0));
      if (a.c < cur.c) cur.c = a.c;
      if (cur.v.length >= cap || cur.dl <= a.t + 1e-9) close(a.t);
    }
    if (cur) close(cur.dl);
    return out;
  }

  // Takeoff + landing time on each leg, expressed as range-equivalent km.
  function legOverheadKm(p) {
    return ((Number(p.takeoffMin) || 0) + (Number(p.landingMin) || 0)) * (p.speedKmh / 60);
  }
  // Effective km for one flight leg between two points that are `d` straight-line km apart.
  function legKm(d, p) {
    if (d < 0.02) return 0; // same site: no flight
    return d * Math.max(1, Number(p.detourFactor) || 1) + legOverheadKm(p);
  }

  // Weather: share of operating days with a no-fly window.
  function weatherDays(p) {
    return Math.max(0, (Number(p.rainDays) || 0) * ((Number(p.adversePct) || 0) / 100));
  }
  function weatherShare(p) {
    const days = Math.max(1, Number(p.daysPerYear) || 1);
    return Math.min(1, weatherDays(p) / days);
  }

  function packCost(p) {
    return p.packPricing === 'kwh' ? (Number(p.batteryKWh) || 0) * (Number(p.batteryPerKWh) || 0) : Number(p.batteryPackCost) || 0;
  }

  // Relative demand by minute of day (m = minutes after midnight).
  const PROFILES = {
    flat: { label: 'Flat (even all day)', fn: () => 1 },
    business: {
      label: 'Business hours (10am & 2:30pm peaks)',
      fn: (m) => 0.35 + gauss(m, 600, 75) + 0.85 * gauss(m, 870, 80),
    },
    morning: { label: 'Morning rush (8:30am peak)', fn: (m) => 0.3 + 1.4 * gauss(m, 510, 90) },
    afternoon: { label: 'Afternoon rush (3:30pm peak)', fn: (m) => 0.3 + 1.4 * gauss(m, 930, 100) },
  };

  function profileWeights(kind, start, end) {
    const f = (PROFILES[kind] || PROFILES.flat).fn;
    const w = [];
    let s = 0;
    for (let m = start; m < end; m++) {
      const v = f(m + 0.5);
      w.push(v);
      s += v;
    }
    return w.map((v) => v / s);
  }

  /*
   * Where do each facility's specimens go? (facility.specimens = specimens collected per day)
   *  - facility.dest set to another facility id -> all go there
   *  - clinic/pharmacy with labs/hubs present    -> nearest hub
   *  - hub (lab)                                 -> clinics, weighted by their volume
   *  - no hubs at all                            -> other facilities, weighted by volume
   */
  function buildRoutes(facilities) {
    const hubs = facilities.map((_, i) => i).filter((i) => facilities[i].type === 'hub');
    const routes = [];
    facilities.forEach((f, i) => {
      const n = Math.max(0, Number(f.specimens) || 0);
      if (!n) return;
      if (f.dest && f.dest !== 'auto') {
        const j = facilities.findIndex((g) => g.id === f.dest);
        if (j >= 0 && j !== i) {
          routes.push({ o: i, d: j, specimens: n });
          return;
        }
      }
      if (f.type !== 'hub' && hubs.length) {
        let best = -1;
        let bd = Infinity;
        hubs.forEach((h) => {
          if (h === i) return;
          const d = dist(f, facilities[h]);
          if (d < bd) {
            bd = d;
            best = h;
          }
        });
        if (best >= 0) {
          routes.push({ o: i, d: best, specimens: n });
          return;
        }
      }
      let pool = facilities
        .map((_, j) => j)
        .filter((j) => j !== i && (f.type === 'hub' ? facilities[j].type !== 'hub' : true));
      if (!pool.length) pool = facilities.map((_, j) => j).filter((j) => j !== i);
      if (!pool.length) return;
      const ws = pool.map((j) => Math.max(0.1, Number(facilities[j].specimens) || 0));
      const tot = ws.reduce((a, b) => a + b, 0);
      pool.forEach((j, k) => routes.push({ o: i, d: j, specimens: (n * ws[k]) / tot }));
    });
    return routes;
  }

  function usableRange(p) {
    return p.rangeKm * (1 - p.reservePct / 100);
  }

  /*
   * Flight network. Every facility (lab, clinic, hospital, pharmacy) is a landing
   * and charging site, and so is every midpoint dock the user places. A drone can
   * fly any leg that fits on one usable charge; longer trips hop through other
   * sites, recharging (or swapping) on the ground at each stop.
   *   nodes: [{lat, lng}] = facilities followed by midpoint docks
   * Returns effective km per leg, shortest flyable km between any two
   * sites, and the site-by-site path (null when no chain of legs connects them).
   */
  function hopGraph(nodes, p) {
    const N = nodes.length;
    const usable = usableRange(p);
    const legM = nodes.map((a) => nodes.map((b) => legKm(dist(a, b), p)));
    const D = legM.map((row) => row.map((v) => (v <= usable + 1e-9 ? v : Infinity)));
    const nxt = D.map((row) => row.map((v, j) => (isFinite(v) ? j : -1)));
    for (let k = 0; k < N; k++) {
      for (let i = 0; i < N; i++) {
        if (!isFinite(D[i][k])) continue;
        for (let j = 0; j < N; j++) {
          const v = D[i][k] + D[k][j];
          if (v < D[i][j] - 1e-9) { D[i][j] = v; nxt[i][j] = nxt[i][k]; }
        }
      }
    }
    const paths = D.map((row, i) => row.map((_, j) => {
      if (i === j) return [i];
      if (nxt[i][j] < 0) return null;
      const out = [i];
      let u = i;
      while (u !== j) { u = nxt[u][j]; out.push(u); }
      return out;
    }));
    return { legM, pathKm: D, paths };
  }

  /* Precompute everything that does not depend on fleet size. */
  function prepare(facilities, docks, p) {
    const routes = buildRoutes(facilities);
    let journey = null;
    if (p.journey) {
      const hub = facilities.findIndex((f) => f.id === p.journey.hubId);
      const destination = facilities.findIndex((f) => f.id === p.journey.destinationId);
      if (hub < 0 || destination < 0 || hub === destination) throw new Error('Choose a hospital and a different airport for the connected journey.');
      if (routes.some((r) => r.d !== hub || r.o === hub)) throw new Error('Each collecting facility must send its specimens to the hospital in this journey.');
      journey = { hub, destination, transferRoute: routes.length };
      routes.push({ o: hub, d: destination, specimens: 0 });
    }
    const start = Math.round(p.startHour * 60);
    const end = Math.round(p.endHour * 60);
    const hours = (end - start) / 60;
    const weights = profileWeights(p.profile, start, end);
    const classes = classesOf(p);
    const cumShare = [];
    classes.reduce((a, c, i) => (cumShare[i] = a + c.share), 0);
    // Sites = facilities (each is its own dock) followed by midpoint docks.
    const nodes = facilities.map((f) => ({ lat: f.lat, lng: f.lng, name: f.name, facility: true }))
      .concat(docks.map((d) => ({ lat: d.lat, lng: d.lng, name: d.name || 'Midpoint dock', facility: false })));
    const G = hopGraph(nodes, p);
    const rInfo = routes.map((r) => {
      const straight = dist(facilities[r.o], facilities[r.d]);
      const path = G.paths[r.o][r.d];
      const dox = G.pathKm[r.o][r.d]; // loaded km, through any relay stops
      const back = G.pathKm[r.d][r.o]; // empty km to bring the drone back
      return { o: r.o, d: r.d, specimensPerDay: r.specimens, straight, dox, back, path, stops: path ? path.length - 2 : 0, feasible: !!path };
    });
    // Specimens collected at each site -> initial drone positioning.
    const nodeDemand = nodes.map(() => 0);
    rInfo.forEach((r) => { nodeDemand[r.o] += r.specimensPerDay; });
    const cap = specimenCapacity(p);
    const holds = classes.map((c) => c.hold);
    const pickClass = (r) => {
      const u = r();
      for (let i = 0; i < cumShare.length; i++) if (u < cumShare[i]) return i;
      return cumShare.length - 1;
    };
    // Four-parameter Beta: period volume = mean x (lo + (hi-lo) x B) / E[lo + (hi-lo) x B]
    const bA = Math.max(0.1, Number(p.betaAlpha) || 3);
    const bB = Math.max(0.1, Number(p.betaBeta) || 3);
    const spread = Math.min(1, Math.max(0, (Number(p.betaSpreadPct) || 0) / 100));
    const bLo = 1 - spread, bHi = 1 + spread;
    const bMean = bLo + (bHi - bLo) * (bA / (bA + bB));
    const period = Math.max(5, Math.round(Number(p.periodMin) || 30));

    const cache = {};
    function requests(rep) {
      if (cache[rep]) return cache[rep];
      const r = rng((p.seed || 1) * 7919 + rep * 104729);
      const out = [];
      rInfo.forEach((ri, idx) => {
        const arrivals = [];
        if (p.demandModel === 'scheduled') {
          // Spread the configured daily volume over hourly dispatches. Each
          // dispatch represents a ready payload, so no extra batching wait is added.
          if (cap < 1) throw new Error('Payload capacity must be at least one specimen.');
          const slots = Math.max(1, Math.ceil((end - start) / 60));
          const total = Math.max(0, Math.round(ri.specimensPerDay));
          for (let h = 0; h < slots; h++) {
            const t = start + h * 60;
            // Center sparse connected-network demand across the day; otherwise
            // one daily specimen appears only at the final hour and cannot
            // reasonably make the hospital transfer before closing.
            const offset = journey ? 0.5 : 0;
            let remaining = Math.floor((h + 1) * total / slots + offset) - Math.floor(h * total / slots + offset);
            while (remaining > 0) {
              const count = Math.min(cap, remaining);
              const specimens = Array.from({ length: count }, () => ({ t, c: 0 }));
              out.push({ t, route: idx, pri: 0, cls: 0, specimens });
              remaining -= count;
            }
          }
          return;
        } else if (p.demandModel === 'beta') {
          for (let m0 = 0; m0 < weights.length; m0 += period) {
            const m1 = Math.min(weights.length, m0 + period);
            let w = 0;
            for (let m = m0; m < m1; m++) w += weights[m];
            const mean = ri.specimensPerDay * w;
            const x = mean > 0 ? (mean * (bLo + (bHi - bLo) * beta(bA, bB, r))) / bMean : 0;
            const n = Math.floor(x) + (r() < x - Math.floor(x) ? 1 : 0);
            const ts = [];
            for (let q = 0; q < n; q++) ts.push(start + m0 + r() * (m1 - m0));
            ts.sort((a, b) => a - b);
            for (const t of ts) arrivals.push({ t, c: pickClass(r) });
          }
        } else {
          for (let m = 0; m < weights.length; m++) {
            const n = poisson(ri.specimensPerDay * weights[m], r);
            const inMin = [];
            for (let q = 0; q < n; q++) inMin.push(start + m + r());
            inMin.sort((a, b) => a - b);
            for (const t of inMin) arrivals.push({ t, c: pickClass(r) });
          }
        }
        // Batch the route's specimens into flights.
        for (const f of batchSpecimens(arrivals, cap, holds)) out.push({ t: f.t, route: idx, pri: f.cls, cls: f.cls, specimens: f.specimens });
      });
      out.sort((a, b) => a.t - b.t);
      // Each flight gets its own uniform draw for delivery success, fixed per simulated day,
      // so every fleet size sees the same failures (common random numbers).
      const fr = rng((p.seed || 1) * 6151 + rep * 3571 + 17);
      for (const q of out) q.u = fr();
      cache[rep] = out;
      return out;
    }

    // Weather: an evenly spread share of simulated days gets a no-fly window
    // (no launches) of groundedHours at a random time inside operating hours.
    const wShare = weatherShare(p);
    const groundMin = Math.max(0, (Number(p.groundedHours) || 0) * 60);
    function weather(rep) {
      if (wShare <= 0 || groundMin <= 0) return null;
      if (Math.floor((rep + 1) * wShare + 1e-9) <= Math.floor(rep * wShare + 1e-9)) return null;
      const r = rng((p.seed || 1) * 31 + rep * 977 + 5);
      const len = Math.min(groundMin, end - start);
      const a = start + r() * (end - start - len);
      return { a, b: a + len };
    }

    // Drone delivery success rate for a simulated day: mean ± day-to-day spread.
    function droneRate(rep) {
      return dayRate(p.droneSuccessPct == null ? 100 : p.droneSuccessPct, p.droneSuccessSdPct, rng((p.seed || 1) * 433 + rep * 1361 + 29));
    }

    return {
      facilities, docks, nodes, p, classes, routes: rInfo, journey, droneRate, legM: G.legM, pathKm: G.pathKm, paths: G.paths,
      nodeDemand, start, end, hours, cap, requests, weather,
    };
  }

  /*
   * One operating day with n drones. Minute time-step, continuous flight times.
   * Drones are based at facilities (each facility is its own dock). A delivery
   * flies from wherever the drone is parked to the pickup, then to the dropoff,
   * and the drone parks and charges there. Idle drones away from their home
   * site fly back once their battery allows. Trips too long for one charge hop
   * through other facilities or midpoint docks, recharging at each stop.
   */
  function simulateDay(ctx, n, rep, record) {
    const { p, nodes, legM, paths, routes, start, end } = ctx;
    const speed = p.speedKmh / 60; // km per minute
    const cap = p.rangeKm;
    const reserve = (cap * p.reservePct) / 100;
    // Battery: recharge on a pad (linear), or swap for a charged pack (fixed time on a pad).
    const swap = p.rechargeMode === 'swap';
    const swapMin = Math.max(0.5, Number(p.swapMin) || 0.5);
    const chargeRate = cap / Math.max(1, p.chargeMin); // km of range per minute on a pad
    const chargeMinEff = swap ? swapMin : p.chargeMin;
    const pads = Math.max(1, Math.round(p.padsPerDock));
    const W = end - start;
    // A specimen stays at its origin unless the complete delivery, including
    // unloading, fits within this operating window.
    const hardEnd = end;
    const reqs = ctx.requests(rep);

    const count = nodes.map(() => 0);
    const drones = [];
    // Every site that launches demand gets one drone first, then the rest by demand share.
    const seeded = nodes.map((_, k) => k).filter((k) => ctx.nodeDemand[k] > 0).sort((a, b) => ctx.nodeDemand[b] - ctx.nodeDemand[a]);
    for (let i = 0; i < n; i++) {
      let best = 0;
      if (i < seeded.length) best = seeded[i];
      else {
        let bv = -1;
        nodes.forEach((_, k) => {
          const v = (ctx.nodeDemand[k] + 0.01 * (nodes[k].facility ? 1 : 0)) / (count[k] + 1);
          if (v > bv) { bv = v; best = k; }
        });
      }
      count[best]++;
      drones.push({ id: i, start: best, at: best, home: best, batt: cap, flying: false, onPad: false, freeAt: 0, missions: 0 });
    }
    const padUse = nodes.map(() => 0);
    const busy = new Float64Array(W);
    const charging = new Float64Array(W);
    const waits = [];
    const leads = [];
    const missions = record ? [] : null;
    const classes = ctx.classes;
    const nC = classes.length;
    const nR = routes.length;
    const H = Math.ceil(W / 60);
    const wx = ctx.weather(rep);
    const okRate = ctx.droneRate(rep); // share of flights delivered successfully today
    // Per-day tallies for the operational and cost outputs.
    const T = {
      deliveries: 0, specimens: 0, failed: 0, failedFlights: 0, delKm: 0, delTripMin: 0, battPct: 0, repoKm: 0, leadMin: 0,
      retainedAtHospital: 0,
      dftMin: 0, sysMin: 0, chargeMinNeeded: 0, relayStops: 0,
      // per class (counted in specimens): delivered, within promise, minutes late, lost (never delivered), collected -> delivered minutes
      cDel: new Float64Array(nC), cOnTime: new Float64Array(nC), cLateMin: new Float64Array(nC), cLost: new Float64Array(nC), cLead: new Float64Array(nC),
      cFail: new Float64Array(nC), // specimens on a flight that failed (not delivered)
      cRetained: new Float64Array(nC),
      // per route: flights, specimens, effective km, drone-minutes, specimens on time, specimen-minutes late, specimens lost
      rDel: new Float64Array(nR), rSpecimens: new Float64Array(nR), rKm: new Float64Array(nR), rBusy: new Float64Array(nR),
      rOnTime: new Float64Array(nR), rLateMin: new Float64Array(nR), rLead: new Float64Array(nR), rLost: new Float64Array(nR), rFail: new Float64Array(nR), rRetained: new Float64Array(nR),
      // per hour: flights waiting for a drone at the top of the hour, flights requested in the hour
      hQueue: new Float64Array(H), hReq: new Float64Array(H),
    };
    for (const q of reqs) { const h = Math.floor((q.t - start) / 60); if (h >= 0 && h < H) T.hReq[h]++; }
    let unservable = 0;
    let ri = 0;
    let queue = [];
    const pendingTransfer = [];
    const transferRandom = rng((p.seed || 1) * 9931 + rep * 1907 + 31);
    const byPriority = (a, b) => a.pri - b.pri || a.t - b.t;
    // Lost demand (MDP c_ij): requests the drones can never serve (no feasible route).
    function lose(q) {
      for (const v of q.specimens) T.cLost[v.c]++;
      T.rLost[q.route] += q.specimens.length;
    }
    function retain(q) {
      for (const v of q.specimens) T.cRetained[v.c]++;
      if (ctx.journey && q.route === ctx.journey.transferRoute) T.retainedAtHospital += q.specimens.length;
      T.rRetained[q.route] += q.specimens.length;
    }

    function addBusy(a, b) {
      const lo = Math.max(a, start), hi = Math.min(b, end);
      for (let m = Math.floor(lo); m < hi; m++) {
        const ov = Math.min(hi, m + 1) - Math.max(lo, m);
        if (ov > 0) busy[m - start] += ov;
      }
    }

    /*
     * Fly site to site along `pth`, starting at time s.t with battery s.b.
     * pick = index in pth of the pickup site (-1 for an empty repositioning flight):
     * the drone lands there, loads for pickupMin, then carries on.
     * Before a leg that would cut into the reserve, the drone recharges on the
     * ground (or swaps a pack) at that site, enough to finish the whole trip when
     * one charge allows; charging overlaps loading at the pickup. A drone cannot
     * charge where it is parked before setting off: it stays on its pad until it
     * has enough for the first leg (s.gap = how much more it needs).
     */
    function fly(pth, s, segs, pick) {
      let left = 0;
      for (let i = 0; i + 1 < pth.length; i++) left += legM[pth[i]][pth[i + 1]];
      for (let i = 0; i < pth.length; i++) {
        let ground = 0;
        if (i === pick) {
          s.tp = s.t;
          s.t += p.pickupMin;
          ground = p.pickupMin;
          s.dep = null;
        }
        if (i + 1 >= pth.length) break;
        const u = pth[i], v = pth[i + 1], L = legM[u][v];
        if (L <= 0) continue;
        if (s.b - L < reserve - 1e-9) {
          if (i === 0 && pick !== 0) { s.gap = L + reserve - s.b; return false; }
          const target = swap ? cap : Math.min(cap, left + reserve);
          const need = swap ? swapMin : Math.max(0, target - s.b) / chargeRate;
          s.t += Math.max(0, need - ground);
          s.chg += need;
          s.b = target;
          if (i !== pick) s.stops++;
        }
        if (s.dep == null) s.dep = s.t;
        if (segs) segs.push({ a: u, b: v, t0: s.t, t1: s.t + L / speed });
        s.t += L / speed;
        s.b -= L;
        s.km += L;
        left -= L;
      }
      return true;
    }
    // Plan a delivery for drone d starting at time t0: its site -> pickup -> dropoff.
    function plan(d, r, t0, segs) {
      const pa = paths[d.at][r.o];
      if (!pa) return null;
      const pth = pa.concat(r.path.slice(1));
      const s = { b: d.batt, t: t0, km: 0, chg: 0, stops: 0, dep: null, gap: 0, tp: t0 };
      if (!fly(pth, s, segs, pa.length - 1)) return { ok: false, gap: s.gap };
      return { ok: true, tp: s.tp, tpd: s.dep == null ? s.t : s.dep, tx: s.t, txd: s.t + p.dropoffMin, b: s.b, km: s.km, chg: s.chg, stops: s.stops };
    }

    for (let t = start; t < hardEnd; t++) {
      // 1. drones finishing their flight are parked at their site
      for (const d of drones) if (d.flying && d.freeAt <= t) d.flying = false;

      // 2. release full drones from pads, give free pads to lowest-battery drones
      for (const d of drones) if (!d.flying && d.onPad && d.batt >= cap - 1e-9) { d.onPad = false; padUse[d.at]--; }
      for (let k = 0; k < nodes.length; k++) {
        if (padUse[k] >= pads) continue;
        const waiting = drones.filter((d) => !d.flying && !d.onPad && d.at === k && d.batt < cap - 1e-9);
        waiting.sort((a, b) => a.batt - b.batt);
        for (const d of waiting) { if (padUse[k] >= pads) break; d.onPad = true; padUse[k]++; }
      }

      // 3. requests arriving during [t, t+1); oldest first
      let added = false;
      while (ri < reqs.length && reqs[ri].t < t + 1) { queue.push(reqs[ri++]); added = true; }
      // Consolidate only specimens that have actually arrived at the hospital.
      // The next airport dispatch is on the hour, with capacity-limited batches.
      if (ctx.journey && (t - start) % 60 === 0) {
        const ready = pendingTransfer.filter((v) => v.arrived <= t + 1e-9);
        for (const v of ready) pendingTransfer.splice(pendingTransfer.indexOf(v), 1);
        while (ready.length) {
          queue.push({ t, route: ctx.journey.transferRoute, pri: 0, cls: 0, u: transferRandom(), specimens: ready.splice(0, ctx.cap) });
          added = true;
        }
      }
      if (added && queue.length > 1) queue.sort(byPriority);
      if (t >= start && t < end && (t - start) % 60 === 0) T.hQueue[(t - start) / 60] += queue.length;

      // Weather no-fly window: nothing launches (flights already airborne finish).
      const grounded = wx && t >= wx.a && t < wx.b;

      // 4. dispatch, oldest request first, to the drone that gets the
      //    package to the dropoff soonest. A request no drone can serve yet reserves the
      //    parked drone closest to having enough charge, so long routes that need a
      //    fuller battery are not starved by a stream of short ones.
      const reserved = new Set();
      if (queue.length && !grounded) {
        const keep = [];
        for (const q of queue) {
          const r = routes[q.route];
          if (!r.feasible) { unservable++; lose(q); continue; }
          const t0 = Math.max(t, q.t);
          let best = null, bestPl = null;
          let hold = null, holdGap = Infinity;
          for (const d of drones) {
            if (d.flying || reserved.has(d)) continue;
            const pl = plan(d, r, t0, null);
            if (!pl) continue;
            if (!pl.ok) { if (pl.gap < holdGap) { holdGap = pl.gap; hold = d; } continue; }
            if (pl.txd > end + 1e-9) continue;
            if (!bestPl || pl.tx < bestPl.tx - 1e-9 || (Math.abs(pl.tx - bestPl.tx) < 1e-9 && d.batt > best.batt)) { best = d; bestPl = pl; }
          }
          if (!best) { if (hold) reserved.add(hold); keep.push(q); continue; }
          const d = best;
          const segs = missions ? [] : null;
          const pl = segs ? plan(d, r, t0, segs) : bestPl;
          if (d.onPad) { d.onPad = false; padUse[d.at]--; }
          if (missions) missions.push({ drone: d.id, kind: 'delivery', stage: ctx.journey ? (q.route === ctx.journey.transferRoute ? 'final' : 'inbound') : 'single', from: d.at, to: r.d, o: r.o, x: r.d, req: q.t, cls: q.cls, n: q.specimens.length, failed: q.u != null && q.u >= okRate, t0, tp: pl.tp, tpd: pl.tpd, tx: pl.tx, txd: pl.txd, tr: pl.txd, segs });
          T.deliveries++;
          T.specimens += q.specimens.length;
          T.delKm += pl.km;
          T.delTripMin += pl.txd - t0;
          T.battPct += (100 * pl.km) / cap;
          T.relayStops += pl.stops;
          // charging time used en route, plus topping the drone back up at the dropoff
          T.chargeMinNeeded += pl.chg + (swap ? swapMin : ((cap - pl.b) / cap) * chargeMinEff);
          T.dftMin += pl.tx - pl.tpd; // loaded flight: takeoff + cruise + descent (+ relay stops)
          T.sysMin += pl.txd - pl.tp; // load + loaded flight + unload
          T.rDel[q.route]++;
          T.rSpecimens[q.route] += q.specimens.length;
          T.rKm[q.route] += pl.km;
          T.rBusy[q.route] += pl.txd - t0;
          // Delivery success: a failed flight (aborted, damaged or rejected on arrival) delivers
          // none of its specimens; the drone still flew the trip.
          const failed = q.u != null && q.u >= okRate;
          if (failed) {
            T.failed += q.specimens.length;
            T.failedFlights++;
            T.rFail[q.route] += q.specimens.length;
            for (const v of q.specimens) T.cFail[v.c]++;
          }
          // Service is scored per specimen: collected -> delivered against the delivery promise.
          const inbound = ctx.journey && q.route !== ctx.journey.transferRoute;
          if (inbound && !failed) for (const v of q.specimens) pendingTransfer.push({ ...v, arrived: pl.txd });
          for (const v of failed ? [] : q.specimens) {
            const c = v.c;
            // Compare both modes from specimen readiness through completed unloading.
            const lead = pl.txd - v.t;
            const late = Math.max(0, lead - classes[c].promise);
            if (!inbound) { T.leadMin += lead; T.cDel[c]++; T.cLead[c] += lead; }
            T.rLead[q.route] += lead;
            if (late <= 1e-9) { if (!inbound) T.cOnTime[c]++; T.rOnTime[q.route]++; }
            if (!inbound) T.cLateMin[c] += late;
            T.rLateMin[q.route] += late;
            if (!inbound) leads.push(lead);
          }
          d.batt = pl.b;
          d.flying = true;
          d.freeAt = pl.txd;
          d.at = r.d;
          d.missions++;
          waits.push(pl.tp - q.t);
          addBusy(t0, pl.txd);
        }
        queue = keep;
      }

      // 4b. reposition: an idle drone parked away from its home site flies back once it can
      for (const d of drones) {
        if (grounded) break;
        if (d.flying || d.at === d.home || reserved.has(d)) continue;
        const pth = paths[d.at][d.home];
        if (!pth) { d.home = d.at; continue; } // unreachable home: adopt this site
        const segs = missions ? [] : null;
        const s = { b: d.batt, t, km: 0, chg: 0, stops: 0, dep: null, gap: 0 };
        if (!fly(pth, s, segs, -1)) continue; // charge here first
        if (d.onPad) { d.onPad = false; padUse[d.at]--; }
        if (missions) missions.push({ drone: d.id, kind: 'reposition', from: d.at, to: d.home, t0: t, tr: s.t, segs });
        T.repoKm += s.km;
        T.chargeMinNeeded += s.chg;
        d.batt = s.b;
        d.flying = true;
        d.freeAt = s.t;
        d.at = d.home;
        addBusy(t, s.t);
      }

      // 5. charge (or swap) for this minute
      for (const d of drones) {
        if (d.flying || !d.onPad) { d.swapLeft = undefined; continue; }
        if (swap) {
          if (d.swapLeft === undefined) d.swapLeft = swapMin;
          const used = Math.min(1, d.swapLeft);
          d.swapLeft -= 1;
          if (d.swapLeft <= 1e-9) { d.batt = cap; d.swapLeft = undefined; }
          if (t >= start && t < end) charging[t - start] += used;
          continue;
        }
        const add = Math.min(chargeRate, cap - d.batt);
        d.batt += add;
        if (t >= start && t < end) charging[t - start] += add / chargeRate;
      }

      if (t >= end && ri >= reqs.length && queue.length === 0) break;
    }
    for (const q of queue) retain(q);
    if (ctx.journey && pendingTransfer.length) retain({ route: ctx.journey.transferRoute, specimens: pendingTransfer });

    const busySum = busy.reduce((a, b) => a + b, 0);
    const chargeSum = charging.reduce((a, b) => a + b, 0);
    return {
      tally: T,
      weather: wx,
      successRate: okRate,
      requests: reqs.length,
      specimensRequested: reqs.reduce((a, q) => a + q.specimens.length, 0),
      served: waits.length,
      unservable,
      unserved: queue.length + unservable,
      waits,
      leads,
      util: n ? busySum / (n * W) : 0,
      chargeFrac: n ? chargeSum / (n * W) : 0,
      busy,
      missions,
      drones: record ? drones.map((d) => ({ id: d.id, start: d.start, home: d.home, missions: d.missions })) : null,
    };
  }

  function quantile(sorted, q) {
    if (!sorted.length) return NaN;
    const i = (sorted.length - 1) * q;
    const lo = Math.floor(i), hi = Math.ceil(i);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
  }

  /* Aggregate `reps` simulated days for fleet size n. */
  function evaluateFleet(ctx, n, reps, targetWait) {
    const W = ctx.end - ctx.start;
    const H = Math.ceil(W / 60);
    const nC = ctx.classes.length, nR = ctx.routes.length;
    const busyAvg = new Float64Array(W);
    let total = 0, totalSpecimens = 0, within = 0, withinAll = 0, unservable = 0, unserved = 0, util = 0, chg = 0;
    const A = { deliveries: 0, specimens: 0, failed: 0, failedFlights: 0, delKm: 0, delTripMin: 0, battPct: 0, repoKm: 0, leadMin: 0, dftMin: 0, sysMin: 0, chargeMinNeeded: 0, relayStops: 0, retainedAtHospital: 0 };
    const sumArr = (k, len) => { if (!A[k]) A[k] = new Float64Array(len); return A[k]; };
    const wxAgg = { days: 0, onTime: 0, offered: 0 };
    const clearAgg = { days: 0, onTime: 0, offered: 0, flights: 0 };
    let allWaits = [], allLeads = [];
    const dayRates = [];
    for (let r = 0; r < reps; r++) {
      const s = simulateDay(ctx, n, r, false);
      total += s.requests;
      totalSpecimens += s.specimensRequested;
      unservable += s.unservable;
      unserved += s.unserved;
      util += s.util;
      chg += s.chargeFrac;
      const T = s.tally;
      dayRates.push(s.successRate);
      for (const k in T) {
        if (typeof T[k] === 'number') A[k] += T[k];
        else { const a = sumArr(k, T[k].length); for (let i = 0; i < a.length; i++) a[i] += T[k][i]; }
      }
      let dv = 0, dOn = 0, dLost = 0;
      for (let c = 0; c < nC; c++) { dv += T.cDel[c]; dOn += T.cOnTime[c]; dLost += T.cLost[c] + T.cFail[c] + T.cRetained[c]; }
      const g = s.weather ? wxAgg : clearAgg;
      g.days++; g.onTime += dOn; g.offered += dv + dLost;
      // The service goal is scored on clear days only: no fleet size fixes a no-fly window.
      for (const w of s.waits) if (w <= targetWait + 1e-9) withinAll++;
      if (!s.weather) {
        for (const w of s.waits) if (w <= targetWait + 1e-9) within++;
        clearAgg.flights += s.requests;
      }
      allWaits = allWaits.concat(s.waits);
      allLeads = allLeads.concat(s.leads);
      for (let m = 0; m < W; m++) busyAvg[m] += s.busy[m] / reps;
    }
    allWaits.sort((a, b) => a - b);
    allLeads.sort((a, b) => a - b);
    const servable = total;
    const hourly = [];
    for (let h = 0; h * 60 < W; h++) {
      let s = 0, c = 0;
      for (let m = h * 60; m < Math.min(W, (h + 1) * 60); m++) { s += busyAvg[m]; c++; }
      hourly.push(c ? s / c : 0);
    }
    const speed = ctx.p.speedKmh / 60;

    // Per-class service, in specimens. A lost or failed specimen counts as late (it never arrived).
    const byClass = ctx.classes.map((c, i) => ({
      name: c.name,
      promise: c.promise,
      specimensPerDay: A.cDel[i] / reps,
      lostPerDay: A.cLost[i] / reps,
      retainedPerDay: A.cRetained[i] / reps,
      failedPerDay: A.cFail[i] / reps,
      onTimePct: A.cDel[i] + A.cLost[i] + A.cFail[i] + A.cRetained[i] ? (100 * A.cOnTime[i]) / (A.cDel[i] + A.cLost[i] + A.cFail[i] + A.cRetained[i]) : 100,
      avgLeadMin: A.cDel[i] ? A.cLead[i] / A.cDel[i] : NaN,
      lateHrPerDay: A.cLateMin[i] / 60 / reps,
    }));
    const vOn = A.cOnTime.reduce((a, b) => a + b, 0);
    const vLost = A.cLost.reduce((a, b) => a + b, 0);
    const vRetained = A.cRetained.reduce((a, b) => a + b, 0);
    const vFail = A.cFail.reduce((a, b) => a + b, 0);
    const vDel = A.cDel.reduce((a, b) => a + b, 0);
    const onTimePct = vDel + vLost + vFail + vRetained ? (100 * vOn) / (vDel + vLost + vFail + vRetained) : 100;

    // Per-route results (for per-route charges and the route table).
    const byRoute = ctx.routes.map((r, i) => ({
      o: r.o, d: r.d, straightKm: r.straight, feasible: r.feasible,
      flightsPerDay: A.rDel[i] / reps,
      specimensPerDay: A.rSpecimens[i] / reps,
      kmPerDay: A.rKm[i] / reps,
      busyMinPerDay: A.rBusy[i] / reps,
      lateHrPerDay: A.rLateMin[i] / 60 / reps,
      lostPerDay: A.rLost[i] / reps,
      retainedPerDay: A.rRetained[i] / reps,
      failedPerDay: A.rFail[i] / reps,
      avgLeadMin: A.rSpecimens[i] > A.rFail[i] ? A.rLead[i] / (A.rSpecimens[i] - A.rFail[i]) : NaN,
      onTimePct: A.rSpecimens[i] + A.rLost[i] + A.rRetained[i] ? (100 * A.rOnTime[i]) / (A.rSpecimens[i] + A.rLost[i] + A.rRetained[i]) : NaN,
    }));

    // Queue workload Q_t (backlog in drone-hours per available drone-hour) and the
    // analytic "drones needed" per hour = flights requested per hour / flights per drone-hour.
    const cycleMin = A.deliveries ? (A.delTripMin + A.chargeMinNeeded) / A.deliveries : NaN;
    const svcMin = A.deliveries ? A.delTripMin / A.deliveries : NaN;
    const queueWork = [], needHourly = [];
    for (let h = 0; h < H; h++) {
      const q = A.hQueue[h] / reps, req = A.hReq[h] / reps;
      queueWork.push(n && isFinite(svcMin) ? (q * svcMin) / (n * 60) : 0);
      needHourly.push(isFinite(cycleMin) ? (req * cycleMin) / 60 : 0);
    }
    const rate = (g) => (g.offered ? (100 * g.onTime) / g.offered : NaN);

    return {
      n,
      // operational
      flightsPerDay: A.deliveries / reps,
      flightsOfferedPerDay: total / reps,
      flightsPerDronePerDay: n ? A.deliveries / reps / n : 0,
      specimensPerDay: ctx.journey ? vDel / reps : (A.specimens - A.failed) / reps, // unique final deliveries in a journey
      specimensCarriedPerDay: A.specimens / reps,
      specimensOfferedPerDay: totalSpecimens / reps,
      specimensPerFlight: A.deliveries ? A.specimens / A.deliveries : NaN,
      fillPct: A.deliveries ? (100 * A.specimens) / A.deliveries / Math.max(1, ctx.cap) : NaN,
      specimenCapacity: ctx.cap,
      avgRoundTripMin: A.deliveries ? A.delTripMin / A.deliveries : NaN,
      avgDftMin: A.deliveries ? A.dftMin / A.deliveries : NaN,
      avgSysMin: A.deliveries ? A.sysMin / A.deliveries : NaN,
      avgBatteryPct: A.deliveries ? A.battPct / A.deliveries : NaN,
      avgTripKm: A.deliveries ? A.delKm / A.deliveries : NaN,
      relayStopsPerFlight: A.deliveries ? A.relayStops / A.deliveries : 0,
      cycleMin,
      deliveryKmPerDay: A.delKm / reps,
      repoKmPerDay: A.repoKm / reps,
      flightHoursPerDay: (A.delKm + A.repoKm) / speed / 60 / reps,
      avgTransitMin: ctx.journey ? (vDel ? A.leadMin / vDel : NaN) : A.specimens - A.failed ? A.leadMin / (A.specimens - A.failed) : NaN,
      requestsPerDay: total / reps,
      pctWithin: ctx.p.goalType === 'ontime'
        ? (clearAgg.days ? (clearAgg.offered ? rate(clearAgg) : 100) : onTimePct)
        : clearAgg.days ? (clearAgg.flights ? (100 * within) / clearAgg.flights : 100) : servable ? (100 * withinAll) / servable : 100,
      pickupPct: clearAgg.days ? (clearAgg.flights ? (100 * within) / clearAgg.flights : 100) : servable ? (100 * withinAll) / servable : 100,
      serviceUsesClearDays: clearAgg.days > 0,
      onTimePct,
      violationPct: 100 - onTimePct,
      byClass,
      byRoute,
      lostPerDay: vLost / reps,
      retainedPerDay: vRetained / reps,
      retainedAtHospitalPerDay: A.retainedAtHospital / reps,
      failedPerDay: vFail / reps,
      failedFlightsPerDay: A.failedFlights / reps,
      // Delivery success: share of carried specimens delivered, and the spread of the daily rate drawn
      successPct: A.specimens ? 100 * (1 - A.failed / A.specimens) : NaN,
      successDayMinPct: dayRates.length ? 100 * Math.min(...dayRates) : NaN,
      successDayMaxPct: dayRates.length ? 100 * Math.max(...dayRates) : NaN,
      lateHrPerDay: A.cLateMin.reduce((a, b) => a + b, 0) / 60 / reps,
      weatherDaysSimulated: wxAgg.days,
      onTimeWeatherPct: rate(wxAgg),
      onTimeClearPct: rate(clearAgg),
      unservablePct: total ? (100 * unservable) / total : 0,
      unservedPerDay: unserved / reps,
      medianWait: quantile(allWaits, 0.5),
      p95Wait: quantile(allWaits, 0.95),
      medianLead: quantile(allLeads, 0.5),
      util: util / reps,
      chargeFrac: chg / reps,
      hourlyBusy: hourly,
      queueWork,
      needHourly,
    };
  }
  /* Rough lower bound on fleet size from workload alone (for display). */
  function workloadEstimate(ctx) {
    const p = ctx.p;
    const speed = p.speedKmh / 60;
    let mins = 0, perDay = 0;
    // Flights per route, from the batched demand of the first few simulated days.
    const k = 3;
    const fl = ctx.routes.map(() => 0);
    for (let rep = 0; rep < k; rep++) for (const q of ctx.requests(rep)) fl[q.route] += 1 / k;
    ctx.routes.forEach((r, i) => {
      if (!r.feasible) return;
      // loaded trip, then the empty flight back to the pickup site
      const km = r.dox + (isFinite(r.back) ? r.back : r.dox);
      const flightMin = km / speed + p.pickupMin + p.dropoffMin;
      const chargeMin = p.rechargeMode === 'swap' ? Number(p.swapMin) || 0 : (km / p.rangeKm) * p.chargeMin;
      mins += fl[i] * (flightMin + chargeMin);
      perDay += fl[i];
    });
    return { droneMinutesPerDay: mins, flightsPerDay: perDay, minDrones: mins / (ctx.end - ctx.start) };
  }

  /*
   * Medical courier benchmark for the same specimens, from expected volumes, so it
   * scales with demand exactly as the drones' workload does. Per facility that
   * collects specimens:
   *   scheduled runs/day = max(min runs, ceil(specimens/day ÷ specimens per run))
   *   cost/day = runs × ($ per run + $ per road km × road km)
   *            + every specimen × $ handling per specimen
   *            + failed specimens × failed-delivery penalty
   * Road km = straight-line km × road factor; drive minutes = road km / road speed.
   * Delivery success: each day's success rate is drawn as mean ± day-to-day spread
   * (traffic jams give the courier a wider spread than the drones), clipped to 0–100%.
   * Failed specimens = specimens × (1 − average daily rate) and each pays the penalty.
   */
  function courierModel(ctx) {
    const { p, facilities, routes, classes } = ctx;
    const num = (v) => Number(v) || 0;
    const opMin = Math.max(1, ctx.end - ctx.start);
    const roadF = Math.max(1, num(p.courierRoadFactor) || 1);
    const perRun = Math.max(1, num(p.courierSpecimensPerRun) || 1);
    const minRuns = Math.max(0, Math.round(num(p.courierMinRuns)));
    const roadSpeed = Math.max(0.1, num(p.courierRoadSpeedKmh) || 40);
    // Daily success rates over a fixed set of seeded days (same draws every run).
    const nDays = 365;
    const r = rng((p.seed || 1) * 977 + 41);
    const rates = [];
    for (let d = 0; d < nDays; d++) rates.push(dayRate(p.courierSuccessPct == null ? 100 : p.courierSuccessPct, p.courierSuccessSdPct, r));
    const okRate = rates.reduce((a, b) => a + b, 0) / nDays;
    const sorted = rates.slice().sort((a, b) => a - b);
    const sites = [];
    // Representative seeded demand, grouped by origin and destination. The
    // courier model remains an approximation, not a multi-stop optimizer.
    const requests = ctx.requests(0);
    routes.forEach((route, routeIndex) => {
      const i = route.o, f = facilities[i];
      const specimens = route.specimensPerDay;
      if (!(specimens > 0)) return;
      const roadKm = route.straight * roadF;
      const transit = roadKm / roadSpeed * 60;
      const plannedRuns = Math.max(minRuns, Math.ceil(specimens / perRun - 1e-9));
      const handlingMin = Math.max(0, num(p.pickupMin)) + Math.max(0, num(p.dropoffMin));
      const latestPickup = ctx.end - transit - handlingMin;
      const items = requests.filter((q) => q.route === routeIndex)
        .flatMap((q) => q.specimens.map((v) => ({ ready: q.t, t: v.t, c: v.c })))
        .sort((a, b) => a.ready - b.ready);
      const selected = [];
      let runs = 0, next = 0;
      if (latestPickup >= ctx.start && plannedRuns > 0) {
        for (let k = 0; k < plannedRuns; k++) {
          const pickup = plannedRuns === 1 ? latestPickup : ctx.start + (latestPickup - ctx.start) * k / (plannedRuns - 1);
          let count = 0;
          while (next < items.length && items[next].ready <= pickup + 1e-9 && count < perRun) {
            selected.push({ ...items[next], delivered: pickup + handlingMin + transit });
            next++; count++;
          }
          if (count) runs++;
        }
      }
      const carried = selected.length;
      const retained = items.length - carried;
      const runCost = runs * (num(p.courierRate) + num(p.courierPerKm) * roadKm);
      const handling = carried * num(p.courierPerSpecimen);
      const failed = carried * (1 - okRate);
      // MDP c_e: specimens still waiting at closing pay the end-of-day penalty (same rule as drones).
      const penalty = failed * num(p.failPenalty) + retained * num(p.endOfDayPenalty);
      const gap = runs ? opMin / runs : Infinity; // runs spread evenly over operating hours
      const avgLeadMin = carried ? selected.reduce((sum, item) => sum + item.delivered - item.t, 0) / carried : NaN;
      sites.push({ i, d: route.d, name: f.name, specimens: carried, offered: items.length, retained, selected, runs, roadKm, transitMin: transit, avgLeadMin, gap, runCost, handling, failed, penalty, cost: runCost + handling + penalty });
    });
    const sum = (k) => sites.reduce((a, q) => a + q[k], 0);
    const carried = sum('specimens');
    const failedPerDay = sum('failed');
    const specimensPerDay = carried - failedPerDay; // delivered successfully
    const perDay = sum('cost');
    // Score delivery times only for items actually collected by an eligible run;
    // retained items remain at the medical facility and count as undelivered.
    const byClass = classes.map((c) => {
      let on = 0, lead = 0, v = 0;
      sites.forEach((q) => {
        for (const item of q.selected) {
          const duration = item.delivered - item.t;
          if (duration <= c.promise) on++;
          lead += duration;
        }
        v += q.offered;
      });
      return { name: c.name, onTimePct: v ? (100 * on * okRate) / v : NaN, leadMin: carried ? lead / carried : NaN };
    });
    const onTimePct = classes.reduce((a, c, i) => a + c.share * (isFinite(byClass[i].onTimePct) ? byClass[i].onTimePct : 0), 0);
    const leadMin = classes.reduce((a, c, i) => a + c.share * (isFinite(byClass[i].leadMin) ? byClass[i].leadMin : 0), 0);
    return {
      sites, specimensPerDay, carriedPerDay: carried, retainedPerDay: sum('retained'), perDay,
      // Courier price per specimen delivered, failure penalties included
      perSpecimen: specimensPerDay > 0 ? perDay / specimensPerDay : NaN,
      runsPerDay: sum('runs'),
      parts: { runs: sum('runCost'), handling: sum('handling'), penalties: sum('penalty') },
      failedPerDay,
      successPct: 100 * okRate,
      successDayMinPct: 100 * sorted[0],
      successP10Pct: 100 * sorted[Math.floor(0.1 * (nDays - 1))],
      byClass, onTimePct, leadMin,
    };
  }

  // Partition the same seeded requests by origin; no request can appear in both modes.
  function partitionDemand(ctx, droneSiteIds) {
    const ids = new Set(droneSiteIds);
    function portion(drone) {
      const selected = ctx.routes.map((r) => ids.has(ctx.facilities[r.o].id) === drone);
      const routes = ctx.routes.map((r, i) => Object.assign({}, r, { specimensPerDay: selected[i] ? r.specimensPerDay : 0 }));
      const nodeDemand = ctx.nodes.map(() => 0);
      routes.forEach((r) => { nodeDemand[r.o] += r.specimensPerDay; });
      return Object.assign({}, ctx, { routes, nodeDemand, requests: (rep) => ctx.requests(rep).filter((q) => selected[q.route]) });
    }
    return { drone: portion(true), ground: portion(false) };
  }

  // A site-assigned hybrid; no automatic backup or multi-stop optimization.
  function hybridModel(ctx, n, reps, droneSiteIds, docksTotal) {
    const split = partitionDemand(ctx, droneSiteIds);
    const ground = courierModel(split.ground);
    const hasDroneDemand = split.drone.routes.some((r) => r.specimensPerDay > 0);
    let drone = null, droneCostPerDay = 0;
    if (hasDroneDemand) {
      drone = evaluateFleet(split.drone, n, reps, ctx.p.targetWait);
      const used = sitesUsed(split.drone);
      const econ = economics(ctx.p, drone, {
        drones: n, docksTotal, docksCapex: ctx.p.existingDocksCapex ? docksTotal : 0,
        padSites: used.padSites, courier: ground,
      });
      droneCostPerDay = (econ.capRecovery + econ.opex + econ.penaltyYr + econ.overheadYr) / Math.max(1, Number(ctx.p.daysPerYear) || 1);
    }
    const delivered = (drone ? drone.specimensPerDay : 0) + ground.specimensPerDay;
    const perDay = droneCostPerDay + ground.perDay;
    const droneOffered = drone ? drone.specimensOfferedPerDay : 0;
    const groundOffered = ground.sites.reduce((sum, site) => sum + site.offered, 0);
    const offered = droneOffered + groundOffered;
    const onTimePct = offered ? ((drone ? drone.onTimePct * droneOffered : 0) + ground.onTimePct * groundOffered) / offered : NaN;
    return { drone, ground, droneCostPerDay, perDay, delivered, perSpecimen: delivered ? perDay / delivered : NaN,
      onTimePct,
      retained: (drone ? drone.retainedPerDay : 0) + ground.retainedPerDay,
      failed: (drone ? drone.failedPerDay : 0) + ground.failedPerDay };
  }

  // One ground vehicle serves the same arriving specimens and the hospital
  // transfer. Routes and traffic are estimated; no multi-stop optimizer.
  function groundJourney(ctx, reps) {
    const { p, routes, facilities, journey, start, end } = ctx;
    const total = { offered: 0, delivered: 0, failed: 0, retainedClinic: 0, retainedHospital: 0, onTime: 0, lead: 0, trips: 0, cost: 0 };
    const roadFactor = Math.max(1, Number(p.courierRoadFactor) || 1);
    const speed = Math.max(0.1, Number(p.courierRoadSpeedKmh) || 40);
    const capacity = Math.max(1, Math.floor(Number(p.courierSpecimensPerRun) || 1));
    const road = (a, b) => dist(facilities[a], facilities[b]) * roadFactor;
    for (let rep = 0; rep < reps; rep++) {
      const requests = ctx.requests(rep);
      const arrivals = requests.flatMap((q) => q.specimens.map((v) => ({ ...v, ready: q.t, route: q.route })));
      const queue = [], hub = [], events = [];
      let cursor = 0, free = start, at = journey.hub;
      const random = rng((p.seed || 1) * 2081 + rep * 5381 + 67);
      const rate = dayRate(p.courierSuccessPct == null ? 100 : p.courierSuccessPct, p.courierSuccessSdPct, rng((p.seed || 1) * 977 + rep * 1361 + 41));
      total.offered += arrivals.length;
      arrivals.sort((a, b) => a.ready - b.ready);
      for (let t = start; t < end; t++) {
        while (cursor < arrivals.length && arrivals[cursor].ready < t + 1) queue.push(arrivals[cursor++]);
        for (let i = events.length - 1; i >= 0; i--) {
          const event = events[i];
          if (event.done > t + 1e-9) continue;
          events.splice(i, 1);
          if (event.failed) total.failed += event.items.length;
          else if (event.route === journey.transferRoute) {
            total.delivered += event.items.length;
            for (const v of event.items) { const lead = event.done - v.t; total.lead += lead; if (lead <= p.promiseMin + 1e-9) total.onTime++; }
          } else for (const v of event.items) hub.push(v);
        }
        if ((t - start) % 60 === 0 && hub.length) while (hub.length) queue.push({ ready: t, route: journey.transferRoute, batch: hub.splice(0, capacity) });
        if (t < free || !queue.length) continue;
        queue.sort((a, b) => a.ready - b.ready);
        const qi = queue.findIndex((q) => {
          const r = routes[q.route];
          return Math.max(t, q.ready) + (road(at, r.o) + road(r.o, r.d)) * 60 / speed + Math.max(0, Number(p.pickupMin) || 0) + Math.max(0, Number(p.dropoffMin) || 0) <= end + 1e-9;
        });
        if (qi < 0) continue;
        const first = queue.splice(qi, 1)[0], route = routes[first.route];
        const items = first.batch || [first];
        if (!first.batch) {
          for (let i = queue.length - 1; i >= 0 && items.length < capacity; i--) {
            if (!queue[i].batch && queue[i].route === first.route && queue[i].ready <= t + 1e-9) items.push(queue.splice(i, 1)[0]);
          }
        }
        const km = road(at, route.o) + road(route.o, route.d);
        free = Math.max(t, first.ready) + km * 60 / speed + Math.max(0, Number(p.pickupMin) || 0) + Math.max(0, Number(p.dropoffMin) || 0);
        at = route.d;
        const failed = random() >= rate;
        total.trips++;
        total.cost += (Number(p.courierRate) || 0) + km * (Number(p.courierPerKm) || 0) + items.length * (Number(p.courierPerSpecimen) || 0) + (failed ? items.length * (Number(p.failPenalty) || 0) : 0);
        events.push({ done: free, items, route: first.route, failed });
      }
      // Dispatches are only made when unloading completes by closing.
      for (const event of events) {
        if (event.failed) total.failed += event.items.length;
        else if (event.route === journey.transferRoute) {
          total.delivered += event.items.length;
          for (const v of event.items) { const lead = event.done - v.t; total.lead += lead; if (lead <= p.promiseMin + 1e-9) total.onTime++; }
        } else hub.push(...event.items);
      }
      total.retainedHospital += hub.length;
      for (const q of queue) if (q.batch) total.retainedHospital += q.batch.length; else total.retainedClinic++;
      total.retainedClinic += arrivals.length - cursor;
    }
    const per = (n) => n / reps;
    return { offered: per(total.offered), delivered: per(total.delivered), failed: per(total.failed),
      retainedClinic: per(total.retainedClinic), retainedHospital: per(total.retainedHospital), trips: per(total.trips),
      costPerDay: per(total.cost), costPerSpecimen: total.delivered ? total.cost / total.delivered : NaN,
      leadMin: total.delivered ? total.lead / total.delivered : NaN, onTimePct: total.offered ? 100 * total.onTime / total.offered : NaN };
  }

  function journeyModel(facilities, docks, p, config) {
    const params = Object.assign({}, p, { journey: { hubId: config.hubId, destinationId: config.destinationId } });
    const ctx = prepare(facilities, docks, params);
    const reps = Math.max(1, Math.min(50, Math.round(Number(config.reps) || 20)));
    const drones = Math.max(1, Math.round(Number(config.drones) || 1));
    const drone = evaluateFleet(ctx, drones, reps, params.targetWait);
    const used = sitesUsed(ctx);
    // The final airport and hospital are used whenever a transfer is possible.
    const extraPads = new Set([ctx.journey.hub, ctx.journey.destination]);
    ctx.routes.filter((r) => r.specimensPerDay > 0 && r.feasible).forEach((r) => r.path.forEach((i) => extraPads.add(i)));
    const pads = [...extraPads].filter((i) => i < facilities.length).length;
    drone.econ = economics(params, drone, { drones, docksTotal: docks.length, docksCapex: params.existingDocksCapex ? docks.length : 0, padSites: Math.max(used.padSites, pads) });
    const ground = groundJourney(ctx, reps);
    return { ctx, drone, ground, replay: simulateDay(ctx, drones, 0, true), reps };
  }

  // Independent single-route scenario. Each requested payload becomes one or
  // more drone-sized batches; ground has one vehicle which returns to origin.
  function storyModel(facilities, p, config) {
    const origin = facilities.find((f) => f.id === config.originId);
    const destination = facilities.find((f) => f.id === config.destinationId);
    if (!origin || !destination || origin.id === destination.id) throw new Error('Choose two different locations.');
    const trips = config.mode === 'urgent' ? 1 : Math.max(1, Math.min(500, Math.round(Number(config.trips) || 1)));
    const payload = Math.max(1, Math.min(1000, Math.round(Number(config.payload) || 1)));
    const drones = Math.max(1, Math.min(100, Math.round(Number(config.drones) || 1)));
    const deadline = Math.max(1, Number(config.deadline) || 60);
    const reps = Math.max(1, Math.min(50, Math.round(Number(config.reps) || 20)));
    const params = Object.assign({}, p, { promiseMin: deadline, demandModel: 'scheduled' });
    const sites = facilities.map((f) => Object.assign({}, f, { specimens: f.id === origin.id ? trips * payload : 0, dest: f.id === origin.id ? destination.id : f.dest }));
    const mids = Array.isArray(config.docks) ? config.docks : [];
    const ctx = prepare(sites, mids, params);
    const routeIndex = ctx.routes.findIndex((r) => sites[r.o].id === origin.id && sites[r.d].id === destination.id);
    if (routeIndex < 0) throw new Error('The selected route could not be built.');
    ctx.requests = (rep) => {
      const out = [], rand = rng((params.seed || 1) * 6151 + rep * 3571 + 17);
      for (let k = 0; k < trips; k++) {
        const readyHour = config.readyHour == null ? params.startHour : Number(config.readyHour);
        const t = config.mode === 'urgent' ? Math.min(ctx.end - 1, Math.max(ctx.start, readyHour * 60)) : ctx.start + k * (ctx.end - ctx.start) / trips;
        let left = payload;
        while (left > 0) {
          const count = Math.min(ctx.cap, left);
          out.push({ t, route: routeIndex, pri: 0, cls: 0, u: rand(), specimens: Array.from({ length: count }, () => ({ t, c: 0 })) });
          left -= count;
        }
      }
      return out;
    };
    const drone = evaluateFleet(ctx, drones, reps, params.targetWait);
    const used = sitesUsed(ctx);
    drone.econ = economics(params, drone, { drones, docksTotal: used.midsUsed, docksCapex: params.existingDocksCapex ? used.midsUsed : 0, padSites: used.padSites });
    const roadKm = ctx.routes[routeIndex].straight * Math.max(1, Number(params.courierRoadFactor) || 1);
    const travel = 60 * roadKm / Math.max(0.1, Number(params.courierRoadSpeedKmh) || 40);
    const capacity = Math.max(1, Math.floor(Number(params.courierSpecimensPerRun) || 1));
    const days = Math.max(1, Number(params.daysPerYear) || 1);
    const ground = { delivered: 0, retained: 0, failed: 0, within: 0, leadSum: 0, runs: 0, cost: 0 };
    for (let rep = 0; rep < reps; rep++) {
      const items = ctx.requests(rep).flatMap((q) => q.specimens).sort((a, b) => a.t - b.t);
      const rate = dayRate(params.courierSuccessPct == null ? 100 : params.courierSuccessPct, params.courierSuccessSdPct, rng((params.seed || 1) * 977 + rep * 1361 + 41));
      const rand = rng((params.seed || 1) * 2081 + rep * 5381 + 67);
      let next = 0, available = ctx.start;
      while (next < items.length) {
        const pickup = Math.max(available, items[next].t);
        const deliveredAt = pickup + Math.max(0, Number(params.pickupMin) || 0) + travel + Math.max(0, Number(params.dropoffMin) || 0);
        if (deliveredAt > ctx.end + 1e-9) break;
        const selected = [];
        while (next < items.length && items[next].t <= pickup + 1e-9 && selected.length < capacity) selected.push(items[next++]);
        const failed = rand() >= rate;
        ground.runs++;
        ground.cost += (Number(params.courierRate) || 0) + (Number(params.courierPerKm) || 0) * roadKm * 2 + selected.length * (Number(params.courierPerSpecimen) || 0);
        if (failed) { ground.failed += selected.length; ground.cost += selected.length * (Number(params.failPenalty) || 0); }
        else for (const item of selected) {
          const lead = deliveredAt - item.t;
          ground.delivered++; ground.leadSum += lead;
          if (lead <= deadline + 1e-9) ground.within++;
        }
        available = deliveredAt + travel;
      }
      ground.retained += items.length - next;
    }
    const groundDelivered = ground.delivered / reps;
    return {
      origin: origin.name, destination: destination.name, trips, payload, drones, deadline, reps,
      distanceKm: ctx.routes[routeIndex].straight, roadKm, roadTravelMin: travel,
      demand: trips * payload, ctx,
      drone: { delivered: drone.specimensPerDay, retained: drone.retainedPerDay, failed: drone.failedPerDay,
        onTimePct: drone.onTimePct, leadMin: drone.avgTransitMin, trips: drone.flightsPerDay,
        costPerDay: (drone.econ.capRecovery + drone.econ.opex + drone.econ.penaltyYr + drone.econ.overheadYr) / days,
        costPerSpecimen: drone.econ.costPerSpecimen },
      ground: { delivered: groundDelivered, retained: ground.retained / reps, failed: ground.failed / reps,
        onTimePct: 100 * ground.within / (trips * payload * reps), leadMin: ground.delivered ? ground.leadSum / ground.delivered : NaN,
        trips: ground.runs / reps, costPerDay: ground.cost / reps,
        costPerSpecimen: groundDelivered ? ground.cost / reps / groundDelivered : NaN },
    };
  }


  /*
   * Costs, pricing and returns for one fleet / site layout. Prices are per specimen.
   *   ev        evaluateFleet() result (per-day operational averages)
   *   x.drones  fleet size;  x.docksTotal, x.docksCapex  midpoint dock counts
   *   x.padSites  facilities fitted with a landing pad + charger (they act as docks)
   *   x.courier   courierModel() result for the same demand (the benchmark)
   * Cash flows: year 0 = capital outlay, years 1..Y = revenue - operating costs - service penalties
   * - overhead (Axio's own costs outside capex and drone operations: staff, rent, etc.).
   */
  // MDP c_ij per lost specimen: the courier's price per specimen for the same network
  // (the fallback that carries it instead) plus any extra lost-specimen cost.
  function lostDemandCost(p, courier) {
    const fallback = courier && isFinite(courier.perSpecimen) ? courier.perSpecimen : 0;
    return fallback + (Number(p.lostSpecimenCost) || 0);
  }

  function economics(p, ev, x) {
    const days = Math.max(1, Number(p.daysPerYear) || 1);
    const Y = Math.max(1, Math.round(p.years || 5));
    const r = (Number(p.discountPct) || 0) / 100;
    const opHours = Math.max(0, p.endHour - p.startHour);
    const markup = (Number(p.markupPct) || 0) / 100;
    const num = (v) => Number(v) || 0;

    // Capital expenses
    const pack = packCost(p);
    const capDrones = x.drones * num(p.droneCost);
    const capSpares = x.drones * num(p.sparePacksPerDrone) * pack;
    const capMidDocks = x.docksCapex * (num(p.dockCost) + num(p.dockSetupCost));
    const capPads = (x.padSites || 0) * num(p.facilityPadCost);
    const capDocks = capMidDocks + capPads;
    const capex = capDrones + capSpares + capDocks;

    let annuity = 0;
    for (let t = 1; t <= Y; t++) annuity += 1 / (1 + r) ** t;
    const capRecovery = capex / annuity; // equivalent annual capital cost

    // Flight variable costs, per day. Battery use is counted in full-charge equivalents.
    const km = ev.deliveryKmPerDay + ev.repoKmPerDay;
    const cycles = km / Math.max(1e-9, p.rangeKm);
    const energy = cycles * num(p.batteryKWh) * num(p.electricityPerKWh);
    const batteryWear = cycles * (pack / Math.max(1, num(p.batteryCycles)));
    const maintenance = ev.flightHoursPerDay * num(p.maintPerFlightHr);
    const varPerDay = energy + batteryWear + maintenance;

    // Annual operating costs
    const pilots = Math.ceil(x.drones / Math.max(1, num(p.dronesPerPilot)));
    const service = x.drones * num(p.serviceAnnual);
    const annual = {
      variable: varPerDay * days,
      service,
      repairs: (num(p.repairPct) / 100) * (maintenance * days + service),
      insurance: x.drones * num(p.insurancePerDrone),
      staff: p.pilotPay === 'salary' ? pilots * num(p.pilotSalary) : pilots * opHours * num(p.pilotHourly) * days,
      dockUpkeep: x.docksTotal * num(p.dockUpkeep) + (x.padSites || 0) * num(p.facilityPadUpkeep),
    };
    const opex = annual.variable + annual.service + annual.repairs + annual.insurance + annual.staff + annual.dockUpkeep;

    // Service penalties, per specimen: hours past the promise, specimens never picked up (lost),
    // and specimens on a flight that failed to deliver.
    // MDP cost terms:
    //   c_w  delay: specimen-hours past the promise tau x late cost
    //   c_ij lost demand: specimens drones cannot serve are sent by courier (courier $/specimen)
    //        plus any extra lost-specimen cost; failed drone deliveries pay the failure penalty
    //   c_e  end of day: specimens still waiting at closing x end-of-day penalty
    const lostUnit = lostDemandCost(p, x.courier);
    const penalties = {
      delay: ev.lateHrPerDay * num(p.delayCostPerHr) * days,
      lost: ev.lostPerDay * lostUnit * days,
      failed: (ev.failedPerDay || 0) * num(p.failPenalty) * days,
      endOfDay: (ev.retainedPerDay || 0) * num(p.endOfDayPenalty) * days,
    };
    const penaltyYr = penalties.delay + penalties.lost + penalties.failed + penalties.endOfDay;

    // Overhead: every other business cost, entered as one annual figure.
    const overheadYr = Math.max(0, num(p.overheadAnnual));

    // Volume and benchmark
    const specimensYr = ev.specimensPerDay * days;
    const flightsYr = ev.flightsPerDay * days;
    const courier = x.courier || null;
    const courierPerSpecimen = courier ? courier.perSpecimen : NaN;
    const courierYr = courier ? courier.perDay * days : NaN;

    // Flat break-even price (p_F): the price per delivered specimen at which NPV = 0.
    const costYr = capRecovery + opex + penaltyYr + overheadYr; // everything the price has to recover each year
    const breakEven = specimensYr ? costYr / specimensYr : NaN;
    const breakEvenPerFlight = flightsYr ? costYr / flightsYr : NaN;
    const breakEvenPerHour = opHours ? costYr / (opHours * days) : NaN; // per hour of service

    // Calculated per-route charge (p_C): variable costs follow each route's flight km,
    // fixed costs follow its share of drone time, penalties follow its own late/lost specimens.
    const fixedYr = capRecovery + opex - annual.variable + overheadYr; // overhead shared by drone time too
    const delKm = ev.byRoute.reduce((a, q) => a + q.kmPerDay, 0) || 1;
    const busyMin = ev.byRoute.reduce((a, q) => a + q.busyMinPerDay, 0) || 1;
    const routes = ev.byRoute.map((q) => {
      const cost = annual.variable * (q.kmPerDay / delKm)
        + fixedYr * (q.busyMinPerDay / busyMin)
        + (q.lateHrPerDay * num(p.delayCostPerHr) + q.lostPerDay * lostUnit + (q.failedPerDay || 0) * num(p.failPenalty) + (q.retainedPerDay || 0) * num(p.endOfDayPenalty)) * days;
      // per specimen delivered on this route
      const v = (q.specimensPerDay - (q.failedPerDay || 0)) * days;
      const be = v ? cost / v : NaN;
      return Object.assign({}, q, { costYr: cost, breakEven: be, price: be * (1 + markup) });
    });

    // Base price per specimen under the chosen pricing policy
    let price, baseRevenue;
    if (p.pricing === 'route') {
      baseRevenue = routes.reduce((a, q) => a + (isFinite(q.price) ? q.price * (q.specimensPerDay - (q.failedPerDay || 0)) * days : 0), 0);
      price = specimensYr ? baseRevenue / specimensYr : NaN;
    } else {
      price = p.pricing === 'custom' ? num(p.pricePerSpecimen)
        : p.pricing === 'costplus' ? breakEven * (1 + markup)
        : courierPerSpecimen;
      baseRevenue = (isFinite(price) ? price : 0) * specimensYr;
    }
    const revenue = baseRevenue;
    const net = revenue - opex - penaltyYr - overheadYr; // operating cash flow per year
    const npv = -capex + net * annuity;
    // ROI on capital: (Y years of net cash - capital) / capital
    const roi = capex ? (net * Y - capex) / capex : NaN;
    // ROI on total investment (Friedlob & Plewa form): (income - (capex + opex)) / (capex + opex)
    const totalCost = capex + (opex + penaltyYr + overheadYr) * Y;
    const roiTotal = totalCost ? (revenue * Y - totalCost) / totalCost : NaN;
    const payback = net > 0 ? capex / net : Infinity;
    const cum = [-capex], cumDisc = [-capex];
    let discPayback = Infinity;
    for (let t = 1; t <= Y; t++) {
      cum.push(cum[t - 1] + net);
      cumDisc.push(cumDisc[t - 1] + net / (1 + r) ** t);
      if (!isFinite(discPayback) && cumDisc[t] >= 0) discPayback = t - 1 + -cumDisc[t - 1] / (cumDisc[t] - cumDisc[t - 1]);
    }

    // Cost rates comparable to the source models
    const droneHours = x.drones * opHours * days;
    const droneCapShare = capex ? (capDrones + capSpares) / capex : 0;
    const fixedPerDroneHr = droneHours
      ? (capRecovery * droneCapShare + annual.insurance + annual.service + annual.repairs + annual.staff) / droneHours : NaN;
    const TCo = capRecovery + annual.insurance + annual.service + annual.repairs + annual.staff + annual.dockUpkeep; // fixed
    const TCe = annual.variable; // energy, battery wear, flight-hour maintenance
    const Tp = revenue - TCo - TCe - penaltyYr - overheadYr; // annual profit after capital recovery and overhead

    return {
      capex, capDrones, capSpares, capDocks, capMidDocks, capPads, pilots, packCost: pack, capRecovery,
      variablePerDay: varPerDay,
      variablePerFlight: ev.flightsPerDay ? varPerDay / ev.flightsPerDay : NaN,
      variableParts: { energy: energy * days, batteryWear: batteryWear * days, maintenance: maintenance * days },
      annual, opex, penalties, penaltyYr, overheadYr, overheadPerSpecimen: specimensYr ? overheadYr / specimensYr : NaN, specimensYr, flightsYr, courier, courierYr, courierPerSpecimen,
      price, revenue, net, breakEven, breakEvenPerFlight, breakEvenPerHour,
      costPerSpecimen: specimensYr ? costYr / specimensYr : NaN, opexPerSpecimen: specimensYr ? opex / specimensYr : NaN,
      routes, npv, roi, roiTotal, payback, discPayback, years: Y, cum, cumDisc,
      fixedPerDroneHr, TCo, TCe, Tp,
      netPerDay: net / days, profitPerDay: Tp / days,
      volumeHorizon: specimensYr * Y,
      weatherDays: weatherDays(p), lostUnit,
      courierLeadMin: courier ? courier.leadMin : NaN,
    };
  }

  /*
   * Smallest fleet that meets the service goal (or the fixed fleet), searched upward
   * from half the workload estimate. onStep(n, frac) is called after each fleet size
   * and may return a promise (the UI uses it to repaint). Returns the sweep and pick.
   */
  async function solveFleet(ctx, p, reps, econFor, onStep) {
    const maxN = Math.max(1, Math.round(p.maxDrones || 60));
    const est = workloadEstimate(ctx);
    const sweep = [];
    let need = null;
    const n0 = Math.max(1, Math.floor(est.minDrones * 0.5));
    const fixedN = p.fleetMode === 'fixed' ? Math.max(1, Math.round(p.fixedDrones) || 1) : null;
    if (fixedN) {
      // Use labeled comparison points rather than evaluating every integer to
      // keep the interactive chart practical for large selected fleets.
      const points = [...new Set([1, 3, 5, 8, 10, 15, 20, 30, 50, 75, 100, fixedN])].sort((a, b) => a - b);
      for (let i = 0; i < points.length; i++) {
        const e = evaluateFleet(ctx, points[i], reps, p.targetWait);
        e.econ = econFor(e);
        sweep.push(e);
        if (onStep) await onStep(points[i], (i + 1) / points.length * 0.97);
      }
      return { sweep, need: null, pick: sweep.find((e) => e.n === fixedN), est, fixed: true, sampled: true };
    }
    const lo = fixedN ? Math.max(1, Math.min(n0, fixedN - 3)) : n0;
    const hi = fixedN ? Math.max(maxN, fixedN) : maxN;
    for (let n = lo; n <= hi; n++) {
      const e = evaluateFleet(ctx, n, reps, p.targetWait);
      e.econ = econFor(e);
      sweep.push(e);
      const ok = e.pctWithin >= p.targetPct && e.unservedPerDay < 0.05;
      if (ok && need === null) need = n;
      if (onStep) await onStep(n, Math.min(0.97, (n - lo + 1) / Math.max(8, (fixedN || est.minDrones) * 1.6)));
      if (fixedN && n < fixedN) continue;
      if (need !== null && n >= need + 3 && (!fixedN || n >= fixedN + 10)) break;
      if (fixedN && n >= fixedN + 10 && need === null) break;
      // plateau: no improvement for a while and far beyond workload estimate
      if (!fixedN && need === null && sweep.length > 8 && n > est.minDrones * 4) {
        const last = sweep.slice(-5);
        if (last[last.length - 1].pctWithin - last[0].pctWithin < 0.3) break;
      }
    }
    const pick = fixedN ? sweep.find((e) => e.n === fixedN)
      : need !== null ? sweep.find((e) => e.n === need) : sweep.reduce((a, b) => (b.pctWithin > a.pctWithin + 0.05 ? b : a));
    return { sweep, need, pick, est, fixed: !!fixedN };
  }

  // Facilities on a flown route get a landing pad + charger; midpoint docks count only
  // when a route actually stops there.
  function sitesUsed(ctx) {
    const pads = new Set(), mids = new Set();
    const nf = ctx.facilities.length;
    ctx.routes.forEach((r) => {
      if (!r.feasible || !r.specimensPerDay) return;
      r.path.forEach((k) => (k < nf ? pads.add(k) : mids.add(k)));
    });
    return { padSites: pads.size, midsUsed: mids.size };
  }

  // Copy of the facilities with every volume scaled so the total is `total` specimens/day.
  function scaleDemand(facilities, total) {
    const cur = facilities.reduce((a, f) => a + Math.max(0, Number(f.specimens) || 0), 0);
    const k = cur > 0 ? total / cur : 0;
    return facilities.map((f) => Object.assign({}, f, { specimens: Math.max(0, Number(f.specimens) || 0) * k }));
  }

  // Report only tested ties and brackets; simulations can be discontinuous, so
  // interpolating an exact break-even point would be misleading.
  function comparisonCrossings(points) {
    const out = [];
    const sign = (p) => Number.isFinite(p.a) && Number.isFinite(p.b)
      ? Math.abs(p.a - p.b) < 1e-9 ? 0 : Math.sign(p.a - p.b) : null;
    points.forEach((p, i) => {
      const s = sign(p);
      if (s === 0) out.push({ kind: 'tie', x: p.x });
      if (i && s !== null && s !== 0) {
        const prev = sign(points[i - 1]);
        if (prev !== null && prev !== 0 && prev !== s) out.push({ kind: 'bracket', from: points[i - 1].x, to: p.x });
      }
    });
    return out;
  }

  const api = {
    lostDemandCost,
    dist, rng, normal, dayRate, PROFILES, buildRoutes, hopGraph, prepare, simulateDay, evaluateFleet, economics,
    courierModel, partitionDemand, hybridModel, storyModel, journeyModel, comparisonCrossings, solveFleet, sitesUsed, scaleDemand, specimenCapacity, batchSpecimens,
    workloadEstimate, usableRange, quantile, classesOf, legKm, legOverheadKm, weatherDays, weatherShare, packCost,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AxioSim = api;
})(typeof self !== 'undefined' ? self : this);
