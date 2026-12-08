/* Drone Delivery Break-even Optimization: user interface. The model lives in sim.js. */
(function () {
  'use strict';
  const S = window.DroneBE;
  const STORE_KEY = 'drone-breakeven-v1';
  const $ = (id) => document.getElementById(id);

  // Example setup: a hospital dock serving three clinics. Placeholder values, not quotes.
  const EXAMPLE = {
    zones: [
      { name: 'Clinic A', dist: 3.5, orders: 20 },
      { name: 'Clinic B', dist: 6, orders: 12 },
      { name: 'Clinic C', dist: 4.5, orders: 16 },
    ],
    categories: [
      { name: 'Specimen vials', share: 60, items: 8, handling: 0.5 },
      { name: 'Medications', share: 30, items: 2, handling: 0.5 },
      { name: 'IV bags', share: 10, items: 2, handling: 1.5 },
    ],
    startHour: 7, endHour: 19, periodMin: 60, daysPerYear: 260, profile: 'peaks',
    speedMph: 45, vertMin: 1.5, loadMin: 3, unloadMin: 2, swapMin: 5, rangeMi: 25, noFlyDays: 12,
    promiseMin: 60, delayCost: 25,
    droneCost: 30000, droneUpkeep: 3500, pilotSalary: 55000, dronesPerPilot: 20,
    flightCostHr: 15,
    dockCost: 60000, overheadAnnual: 75000,
    fleetMode: 'optimal', fixedK: 3,
    courierPrice: 35, priceMode: 'courier', price: 35, years: 5, discountPct: 8,
    reps: 100, seed: 1,
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY));
      if (s && Array.isArray(s.zones)) return Object.assign(clone(EXAMPLE), s);
    } catch (e) { /* ignore */ }
    return clone(EXAMPLE);
  }
  let P = load();
  const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(P)); } catch (e) { /* ignore */ } };

  // ---------- Formatting ----------
  const fmt = (v, d = 0) => (Number.isFinite(v) ? v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
  const money = (v, d = 2) => (Number.isFinite(v) ? (v < 0 && Math.abs(v) >= 0.5 / 10 ** d ? '−$' : '$') + fmt(Math.abs(v), d) : '–');
  const kmoney = (v) => {
    if (!Number.isFinite(v)) return '–';
    const a = Math.abs(v), sg = v < 0 ? '−' : '';
    if (a >= 1e6) return `${sg}$${fmt(a / 1e6, 2)}M`;
    if (a >= 1e4) return `${sg}$${fmt(a / 1e3, 0)}k`;
    return `${sg}$${fmt(a, 0)}`;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- Inputs ----------
  function bindInputs() {
    document.querySelectorAll('[data-p]').forEach((el) => {
      const k = el.dataset.p;
      el.value = P[k];
      el.addEventListener('input', () => {
        P[k] = el.tagName === 'SELECT' ? el.value : el.value === '' ? '' : Number(el.value);
        changed();
      });
    });
  }

  function renderTables() {
    const zb = $('zone-table').querySelector('tbody');
    zb.innerHTML = P.zones.map((z, i) => `<tr>
      <td><input type="text" data-z="${i}" data-k="name" value="${esc(z.name)}" aria-label="Zone name" /></td>
      <td><input type="number" min="0" step="0.5" data-z="${i}" data-k="dist" value="${z.dist}" aria-label="Distance from dock, miles" /></td>
      <td><input type="number" min="0" step="1" data-z="${i}" data-k="orders" value="${z.orders}" aria-label="Orders per day" /></td>
      <td class="calc" id="mu-${i}">–</td>
      <td><button class="x" data-delz="${i}" aria-label="Remove zone" ${P.zones.length < 2 ? 'disabled' : ''}>×</button></td></tr>`).join('');
    const cb = $('cat-table').querySelector('tbody');
    cb.innerHTML = P.categories.map((c, i) => `<tr>
      <td><input type="text" data-c="${i}" data-k="name" value="${esc(c.name)}" aria-label="Category name" /></td>
      <td><input type="number" min="0" max="100" step="5" data-c="${i}" data-k="share" value="${c.share}" aria-label="Share of orders, percent" /></td>
      <td><input type="number" min="1" step="1" data-c="${i}" data-k="items" value="${c.items}" aria-label="Items per delivery" /></td>
      <td><input type="number" min="0" step="0.25" data-c="${i}" data-k="handling" value="${c.handling}" aria-label="Handling cost per delivery" /></td>
      <td><button class="x" data-delc="${i}" aria-label="Remove category" ${P.categories.length < 2 ? 'disabled' : ''}>×</button></td></tr>`).join('');
  }
  function bindTables() {
    const onInput = (e) => {
      const t = e.target;
      const k = t.dataset.k;
      if (t.dataset.z != null) P.zones[+t.dataset.z][k] = k === 'name' ? t.value : Number(t.value);
      else if (t.dataset.c != null) P.categories[+t.dataset.c][k] = k === 'name' ? t.value : Number(t.value);
      else return;
      changed();
    };
    const onClick = (e) => {
      const t = e.target;
      if (t.dataset.delz != null) { P.zones.splice(+t.dataset.delz, 1); renderTables(); changed(); }
      if (t.dataset.delc != null) { P.categories.splice(+t.dataset.delc, 1); renderTables(); changed(); }
    };
    ['zone-table', 'cat-table'].forEach((id) => { $(id).addEventListener('input', onInput); $(id).addEventListener('click', onClick); });
    $('add-zone').addEventListener('click', () => { P.zones.push({ name: `Zone ${P.zones.length + 1}`, dist: 4, orders: 10 }); renderTables(); changed(); });
    $('add-cat').addEventListener('click', () => { P.categories.push({ name: `Category ${P.categories.length + 1}`, share: 10, items: 1, handling: 0.5 }); renderTables(); changed(); });
  }

  function toggles() {
    $('fixedK-wrap').hidden = P.fleetMode !== 'fixed';
    $('price-wrap').hidden = P.priceMode !== 'custom';
  }

  function validate() {
    const e = [];
    if (!(P.endHour > P.startHour)) e.push('Closing hour must be after opening hour.');
    if (!(P.speedMph > 0)) e.push('Cruise speed must be above 0.');
    if (!(P.daysPerYear > 0)) e.push('Operating days must be above 0.');
    if (!P.zones.some((z) => Number(z.orders) > 0)) e.push('Add at least one zone with orders.');
    const far = P.zones.filter((z) => 2 * Number(z.dist) > Number(P.rangeMi));
    if (far.length) e.push(`${far.map((z) => esc(z.name)).join(', ')} ${far.length > 1 ? 'are' : 'is'} beyond one battery's round-trip range (${P.rangeMi} mi). Move the dock, use a longer-range drone, or remove the zone.`);
    if (!P.categories.some((c) => Number(c.share) > 0)) e.push('Give at least one product category a share above 0%.');
    return e;
  }

  // ---------- Run ----------
  let timer = null;
  function changed() {
    toggles();
    save();
    clearTimeout(timer);
    timer = setTimeout(compute, 200);
  }

  let R = null, SW = null;
  function compute() {
    const errs = validate();
    $('errors').hidden = !errs.length;
    $('errors').innerHTML = errs.map((x) => `<p>${x}</p>`).join('');
    // μ_i column and input-side readouts are shown even when there's an error
    P.zones.forEach((z, i) => { const c = $(`mu-${i}`); if (c) c.textContent = fmt(S.zoneTimes(P, z).mu, 2); });
    if (errs.length) { document.querySelector('.results').classList.add('dim'); return; }
    document.querySelector('.results').classList.remove('dim');
    R = S.run(P);
    const factors = [0.1, 0.2, 0.3, 0.4, 0.5, 0.65, 0.8, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5];
    SW = S.demandSweep(P, factors);
    render();
  }

  // ---------- Colors (validated reference palette, light mode) ----------
  const C = {
    drone: '#257de0', courier: '#f47230',
    fleet: '#257de0', system: '#6a4ce2', variable: '#00b894', delay: '#f2a600', weather: '#ee7fac',
    ink: '#1a1a1a', muted: '#666666', grid: '#ececec',
  };
  const COST_PARTS = [
    { k: 'fleet', label: 'Drones', html: 'Drones K·c<sub>F</sub>', note: (x) => `${x.K} drones × ${money(R.ctx.cF)} per drone per day` },
    { k: 'system', label: 'Dock + overhead', html: 'Dock + overhead c<sub>0</sub>', note: () => `${kmoney(R.ctx.F0yr)} a year ÷ ${fmt(R.ctx.days)} days` },
    { k: 'variable', label: 'Flights + handling', html: 'Flights + handling c<sub>v</sub>', note: (x) => `${fmt(x.N, 1)} deliveries × ${money(x.varDay / (x.N || 1))} on flyable days` },
    { k: 'delay', label: 'Late orders', html: 'Late orders c<sub>w</sub>', note: (x) => `${fmt(x.L, 1)} late a day × ${money(Number(P.delayCost))}` },
    { k: 'weather', label: 'No-fly days by courier', html: 'No-fly days by courier', note: () => `${fmt(R.ctx.noFly)} days a year at ${money(Number(P.courierPrice))} per delivery` },
  ];

  // ---------- Render ----------
  function render() {
    const x = R.chosen, ctx = R.ctx, fin = R.fin;
    const items = ctx.mix.items;
    const courier = Number(P.courierPrice) || 0;
    const cheaper = x.pF < courier;

    // Hero
    $('h-pF').textContent = money(x.pF);
    $('h-pF-sub').textContent = `per delivery · ${money(x.pF / items)} per item`;
    $('h-courier').textContent = money(courier);
    $('h-courier-sub').textContent = `per delivery · ${money(courier / items)} per item`;
    $('h-pF').className = cheaper ? 'good' : 'bad';
    const be = S.crossing(SW, courier);
    const fleetTxt = P.fleetMode === 'fixed' ? `With ${x.K} drones` : `With the optimal fleet of ${x.K} drone${x.K > 1 ? 's' : ''}`;
    let v = `${fleetTxt}, delivering ${fmt(ctx.demand)} orders a day costs ${money(x.pF)} per delivery, `;
    v += cheaper
      ? `<b>${money(courier - x.pF)} less than the courier</b> (${fmt(100 * (courier - x.pF) / courier, 0)}% cheaper).`
      : `<b>${money(x.pF - courier)} more than the courier</b>.`;
    if (be != null) v += ` With the fleet sized optimally at each volume, drones break even with the courier at about <b>${fmt(be)} orders a day</b>.`;
    else if (SW.every((s) => s.pF < courier)) v += ` Drones are cheaper at every volume tested, down to ${fmt(SW[0].demand)} orders a day.`;
    else v += ` Drones stay above the courier price at every volume tested, up to ${fmt(SW[SW.length - 1].demand)} orders a day.`;
    $('verdict').innerHTML = v;

    // Tiles
    const priceTxt = P.priceMode === 'custom' ? `at your ${money(R.price)} price` : `charging the courier's ${money(R.price)}`;
    const tiles = [
      { k: P.fleetMode === 'fixed' ? 'Fleet size K' : 'Optimal fleet K*', v: fmt(x.K), s: P.fleetMode === 'fixed' ? `optimal would be ${R.opt.K}` : `utilization ${fmt(100 * x.util, 0)}%` },
      { k: `On time within ${P.promiseMin} min`, v: `${fmt(x.onTimePct, 1)}%`, s: `average wait for a drone ${fmt(x.avgWait, 1)} min` },
      { k: 'Net profit per day V₁*', v: money(fin.V1, 0), s: priceTxt, cls: fin.V1 >= 0 ? 'good' : 'bad' },
      { k: `${ctx.Y}-year NPV`, v: kmoney(fin.npv), s: `${fmt(Number(P.discountPct), 1)}% discount rate`, cls: fin.npv >= 0 ? 'good' : 'bad' },
      { k: 'ROI', v: Number.isFinite(fin.roi) ? `${fmt(100 * fin.roi, 0)}%` : '–', s: `over ${ctx.Y} years on ${kmoney(fin.capex)} invested`, cls: fin.roi >= 0 ? 'good' : 'bad' },
      { k: 'Payback', v: fin.payback != null ? `${fmt(fin.payback, 1)} yrs` : 'Never', s: fin.payback != null && fin.payback > ctx.Y ? 'longer than the investment period' : 'undiscounted', cls: fin.payback != null && fin.payback <= ctx.Y ? 'good' : 'bad' },
    ];
    $('tiles').innerHTML = tiles.map((t) => `<div class="tile"><span class="tk">${t.k}</span><b class="${t.cls || ''}">${t.v}</b><span class="ts">${t.s}</span></div>`).join('');

    // Formula + build
    $('f-cost').textContent = money(x.cost.total, 0);
    $('f-n').textContent = `${fmt(x.N, 1)} deliveries`;
    $('f-pF').textContent = money(x.pF);
    $('build-sub').textContent = `per fulfilled delivery, ${x.K} drones`;
    const parts = COST_PARTS.map((c) => ({ ...c, day: x.cost[c.k], per: x.cost[c.k] / x.N })).filter((c) => c.day > 0.005);
    $('stackbar').setAttribute('aria-label', parts.map((c) => `${c.label} ${money(c.per)}`).join(', '));
    $('stackbar').innerHTML = parts.map((c) => `<span style="flex:${c.per};background:${C[c.k]}" data-tip="${esc(c.label)}: ${money(c.per)} per delivery (${fmt(100 * c.day / x.cost.total, 0)}%)"></span>`).join('');
    $('build-table').innerHTML = `<thead><tr><th>Cost</th><th>How it's figured</th><th class="r">Per day</th><th class="r">Per delivery</th><th class="r">Share</th></tr></thead><tbody>` +
      parts.map((c) => `<tr><td><i class="sw" style="background:${C[c.k]}"></i>${c.html}</td><td class="muted">${c.note(x)}</td><td class="r">${money(c.day, 0)}</td><td class="r">${money(c.per)}</td><td class="r">${fmt(100 * c.day / x.cost.total, 0)}%</td></tr>`).join('') +
      `<tr class="tot"><td>Total</td><td></td><td class="r">${money(x.cost.total, 0)}</td><td class="r">${money(x.pF)}</td><td class="r">100%</td></tr></tbody>`;

    renderInputReadouts();
    renderSweep(be, courier);
    renderFleet();
    renderQueue();
    renderZones();
    renderCash();
    renderGlossary(be);
  }

  function renderInputReadouts() {
    const ctx = R.ctx, x = R.chosen;
    const set = (id, h) => { $(id).innerHTML = h; };
    set('out-zones', `<b>${fmt(ctx.demand)}</b> orders a day across ${ctx.zones.length} zone${ctx.zones.length > 1 ? 's' : ''}, ${fmt(ctx.demand * ctx.days)} a year.`);
    const shareTot = P.categories.reduce((a, c) => a + (Number(c.share) || 0), 0);
    set('out-cats', `Average <b>${fmt(ctx.mix.items, 2)}</b> items and <b>${money(ctx.mix.handling)}</b> handling per delivery.${Math.abs(shareTot - 100) > 0.5 ? ` Shares add to ${fmt(shareTot)}%, so they're scaled to 100%.` : ''}`);
    set('out-day', `<b>${ctx.T.length}</b> periods of ${P.periodMin} min, ${fmt(P.endHour - P.startHour, 1)} hours a day.`);
    const mus = ctx.times.map((t) => t.mu);
    set('out-mu', `Round trip <b>${fmt(Math.min(...ctx.times.map((t) => t.cycle)), 0)}–${fmt(Math.max(...ctx.times.map((t) => t.cycle)), 0)} min</b>, so μ = ${fmt(Math.min(...mus), 2)}–${fmt(Math.max(...mus), 2)} trips per drone per hour. Drones fly ${fmt(100 * ctx.fly, 1)}% of operating days.`);
    set('out-delay', `<b>${fmt(x.L, 1)}</b> late orders a day (${fmt(100 - x.onTimePct, 1)}%) → <b>${money(x.cost.delay, 0)}</b> a day.`);
    set('out-cF', `c<sub>F</sub> = <b>${money(ctx.cF)}</b> per drone per operating day (${kmoney(ctx.cFyr)} a year).`);
    set('out-cv', `c<sub>v</sub> = <b>${money(Math.min(...ctx.cv))}–${money(Math.max(...ctx.cv))}</b> per delivery, by zone.`);
    set('out-c0', `c<sub>0</sub> = <b>${money(ctx.F0, 0)}</b> per operating day (${kmoney(ctx.F0yr)} a year).`);
  }

  // ---------- Charts ----------
  Chart.defaults.font.family = "'Lexend', sans-serif";
  Chart.defaults.font.size = 12;
  Chart.defaults.color = C.muted;
  const charts = {};
  function chart(id, cfg) {
    if (charts[id]) charts[id].destroy();
    charts[id] = new Chart($(id), cfg);
  }
  const axis = (title, extra = {}) => Object.assign({ title: { display: true, text: title, color: C.muted }, grid: { color: C.grid }, border: { display: false } }, extra);
  // Vertical marker lines with labels (a small inline plugin)
  const markers = {
    id: 'markers',
    afterDatasetsDraw(c, _a, opts) {
      const list = (opts && opts.lines) || [];
      const { ctx, chartArea: a, scales: { x } } = c;
      list.forEach((m) => {
        if (m.x == null || m.x < x.min || m.x > x.max) return;
        const px = x.getPixelForValue(m.x);
        ctx.save();
        ctx.strokeStyle = m.color || C.ink;
        ctx.setLineDash(m.dash || [4, 4]);
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = C.ink;
        ctx.font = "500 12px 'Lexend', sans-serif";
        ctx.textAlign = px > (a.left + a.right) / 2 ? 'right' : 'left';
        ctx.fillText(m.label, px + (ctx.textAlign === 'right' ? -6 : 6), a.top + 14 + (m.row || 0) * 16);
        ctx.restore();
      });
    },
  };

  function renderSweep(be, courier) {
    const pts = SW.map((s) => ({ x: s.demand, y: s.pF }));
    const top = Math.max(courier * 1.6, ...SW.slice(2).map((s) => s.pF)) ;
    $('sweep-sub').textContent = be != null ? `break-even at ≈ ${fmt(be)} orders/day` : '';
    chart('sweep-chart', {
      type: 'line',
      data: {
        datasets: [
          { label: 'Drone break-even fee', data: pts, borderColor: C.drone, backgroundColor: C.drone, borderWidth: 2, pointRadius: 3, pointHoverRadius: 6, tension: 0.25 },
          { label: 'Courier price', data: [{ x: SW[0].demand, y: courier }, { x: SW[SW.length - 1].demand, y: courier }], borderColor: C.courier, backgroundColor: C.courier, borderWidth: 2, borderDash: [6, 4], pointRadius: 0 },
        ],
      },
      options: {
        maintainAspectRatio: false,
        interaction: { mode: 'nearest', intersect: false, axis: 'x' },
        scales: {
          x: axis('Orders per day', { type: 'linear', min: 0 }),
          y: axis('$ per delivery', { min: 0, suggestedMax: top, max: Math.ceil(top / 5) * 5, ticks: { callback: (v) => `$${v}` } }),
        },
        plugins: {
          legend: { position: 'top', align: 'start', labels: { boxWidth: 14, boxHeight: 2 } },
          tooltip: { callbacks: {
            title: (it) => `${fmt(it[0].parsed.x)} orders/day`,
            label: (it) => {
              if (it.datasetIndex === 1) return `Courier ${money(courier)}`;
              const s = SW[it.dataIndex];
              return [`Drone ${money(s.pF)} per delivery (${money(s.perItem)} per item)`, `Optimal fleet ${s.K} · ${fmt(s.onTimePct, 1)}% on time`];
            },
          } },
          markers: { lines: [
            { x: R.ctx.demand, label: `Today: ${fmt(R.ctx.demand)}/day`, color: C.muted },
            ...(be != null ? [{ x: be, label: `Break-even ≈ ${fmt(be)}/day`, color: C.ink, dash: [], row: 1 }] : []),
          ] },
        },
      },
      plugins: [markers],
    });
    $('sweep-table').innerHTML = `<thead><tr><th class="r">Orders/day</th><th class="r">Optimal K*</th><th class="r">p<sup>F</sup> / delivery</th><th class="r">p<sup>F</sup> / item</th><th class="r">On time</th><th class="r">vs. courier</th></tr></thead><tbody>` +
      SW.map((s) => `<tr><td class="r">${fmt(s.demand)}</td><td class="r">${s.K}</td><td class="r">${money(s.pF)}</td><td class="r">${money(s.perItem)}</td><td class="r">${fmt(s.onTimePct, 1)}%</td><td class="r ${s.pF < courier ? 'good' : 'bad'}">${s.pF < courier ? '−' : '+'}${money(Math.abs(courier - s.pF))}</td></tr>`).join('') + '</tbody>';
  }

  function renderFleet() {
    const list = R.curve.filter((e) => e.pF < 4 * R.opt.pF || e.K === R.chosen.K);
    const labels = list.map((e) => (e.K === R.opt.K ? `${e.K} (K*)` : String(e.K)));
    $('fleet-sub').textContent = `K* = ${R.opt.K} at ${money(R.opt.pF)} per delivery`;
    chart('fleet-chart', {
      type: 'bar',
      data: {
        labels,
        datasets: COST_PARTS.map((c) => ({
          label: c.label, data: list.map((e) => e.cost[c.k] / e.N), backgroundColor: C[c.k],
          borderColor: '#fff', borderWidth: { top: 2 }, borderSkipped: false, borderRadius: 0, maxBarThickness: 48,
        })),
      },
      options: {
        maintainAspectRatio: false,
        scales: {
          x: axis('Drones in the fleet (K)', { stacked: true, grid: { display: false } }),
          y: axis('$ per delivery', { stacked: true, ticks: { callback: (v) => `$${v}` } }),
        },
        plugins: {
          legend: { position: 'top', align: 'start', labels: { boxWidth: 12, boxHeight: 12 } },
          tooltip: { mode: 'index', intersect: false, filter: (it) => it.raw > 0.005, callbacks: {
            title: (it) => { const e = list[it[0].dataIndex]; return `${e.K} drones: ${money(e.pF)} per delivery`; },
            label: (it) => `${it.dataset.label}: ${money(it.raw)}`,
            footer: (it) => { const e = list[it[0].dataIndex]; return `${fmt(e.onTimePct, 1)}% on time · wait ${fmt(e.avgWait, 1)} min`; },
          } },
        },
      },
    });
    const best = R.opt;
    $('fleet-table').innerHTML = `<thead><tr><th class="r">K</th><th class="r">p<sup>F</sup> / delivery</th><th class="r">On time</th><th class="r">Avg wait</th><th class="r">Utilization</th><th class="r">Late / day</th><th class="r">ΔV<sub>K</sub> vs. K*</th></tr></thead><tbody>` +
      list.map((e) => `<tr class="${e.K === best.K ? 'hl' : ''}"><td class="r">${e.K}${e.K === best.K ? ' (K*)' : ''}</td><td class="r">${money(e.pF)}</td><td class="r">${fmt(e.onTimePct, 1)}%</td><td class="r">${fmt(e.avgWait, 1)} min</td><td class="r">${fmt(100 * Math.min(1, e.util), 0)}%</td><td class="r">${fmt(e.L, 1)}</td><td class="r">${e.K === best.K ? '–' : money(best.cost.total - e.cost.total, 0) + '/day'}</td></tr>`).join('') + '</tbody>';
  }

  function renderQueue() {
    const x = R.chosen, T = R.ctx.T;
    const lab = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
    const peak = Math.max(...x.Q);
    $('queue-sub').textContent = `${x.K} drones · peak ${fmt(peak, 1)} waiting`;
    chart('queue-chart', {
      type: 'bar',
      data: {
        labels: T.map((q) => lab(q.start)),
        datasets: [
          { label: 'Orders placed in the period', data: x.arrivals, backgroundColor: '#b9d5f6', borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: 'bottom', maxBarThickness: 36 },
          { label: 'Waiting for a drone at its start', data: x.Q, backgroundColor: C.courier, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: 'bottom', maxBarThickness: 36 },
        ],
      },
      options: {
        maintainAspectRatio: false,
        scales: { x: axis('Start of period', { grid: { display: false } }), y: axis('Orders', { min: 0 }) },
        plugins: {
          legend: { position: 'top', align: 'start', labels: { boxWidth: 12, boxHeight: 12 } },
          tooltip: { mode: 'index', intersect: false, callbacks: { label: (it) => `${it.dataset.label}: ${fmt(it.raw, 1)}` } },
        },
      },
    });
  }

  function renderZones() {
    const zs = R.zones, price = R.price;
    $('zone-sub').textContent = `unit profit w at your ${money(price)} price`;
    const head = `<thead><tr><th>Zone</th><th class="r">s<sub>i</sub></th><th class="r">μ<sub>i</sub></th><th class="r">On time</th><th>Category j</th><th class="r">p<sup>C</sup><sub>ij</sub> per delivery</th><th class="r">Per item</th><th class="r">Unit profit w<sub>ij</sub></th></tr></thead>`;
    const body = zs.map((z) => z.byCat.map((c, k) => {
      const w = price - c.price;
      const lead = k === 0
        ? `<td rowspan="${z.byCat.length}"><b>${esc(z.name)}</b><br><span class="muted small">avg ${money(z.price)}</span></td><td class="r" rowspan="${z.byCat.length}">${fmt(z.dist, 1)} mi</td><td class="r" rowspan="${z.byCat.length}">${fmt(z.mu, 2)}/hr</td><td class="r" rowspan="${z.byCat.length}">${fmt(z.onTimePct, 1)}%</td>`
        : '';
      return `<tr class="${k === z.byCat.length - 1 ? 'grp-end' : ''}">${lead}<td>${esc(c.name)}</td><td class="r">${money(c.price)}</td><td class="r">${money(c.price / Math.max(1, c.items))}</td><td class="r ${w >= 0 ? 'good' : 'bad'}">${money(w)}</td></tr>`;
    }).join('')).join('');
    $('zone-out').innerHTML = head + `<tbody>${body}</tbody>`;
  }

  function renderCash() {
    const f = R.fin, Y = R.ctx.Y;
    $('cash-sub').textContent = `${kmoney(f.capex)} upfront, ${kmoney(f.net)} net cash a year`;
    chart('cash-chart', {
      type: 'line',
      data: {
        labels: Array.from({ length: Y + 1 }, (_, i) => `Year ${i}`),
        datasets: [
          { label: 'Cumulative cash', data: f.cum, borderColor: C.drone, backgroundColor: C.drone, borderWidth: 2, pointRadius: 4, pointHoverRadius: 6 },
          { label: `Discounted at ${P.discountPct}% (NPV at the end)`, data: f.dcum, borderColor: C.system, backgroundColor: C.system, borderWidth: 2, borderDash: [6, 4], pointRadius: 4, pointHoverRadius: 6 },
        ],
      },
      options: {
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        scales: { x: axis('', { grid: { display: false } }), y: axis('$', { ticks: { callback: (v) => kmoney(v) } }) },
        plugins: {
          legend: { position: 'top', align: 'start', labels: { boxWidth: 14, boxHeight: 2 } },
          tooltip: { callbacks: { label: (it) => `${it.dataset.label}: ${kmoney(it.raw)}` } },
        },
      },
    });
  }

  function renderGlossary(be) {
    const x = R.chosen, ctx = R.ctx, fin = R.fin;
    const rows = [
      ['i ∈ N', 'Service zone', 'Zones table', ctx.zones.map((z) => z.name).join(', ')],
      ['j ∈ M', 'Product category', 'Categories table', ctx.mix.cats.map((c) => c.name).join(', ')],
      ['t ∈ T', 'Decision period (length h)', 'Operating day', `${ctx.T.length} periods × ${P.periodMin} min`],
      ['D<sub>ijt</sub>', 'Random order demand', 'Orders per day × pattern, Poisson arrivals', `${fmt(ctx.demand)} orders/day`],
      ['a<sub>ijt</sub>', 'Drone-delivery offer rate', 'All orders offered drone delivery (a = D)', 'a = D'],
      ['K*', 'Optimal fleet size', 'Output: fleet with the highest V₁', `${R.opt.K} drones`],
      ['s<sub>i</sub>', 'Dock-to-zone distance', 'Zones table', ctx.zones.map((z) => `${fmt(Number(z.dist), 1)} mi`).join(', ')],
      ['μ<sub>i</sub>', 'Service rate per drone', 'From speed, climb/descent, loading, unloading, battery swap', ctx.times.map((t) => `${fmt(t.mu, 2)}/hr`).join(', ')],
      ['Q<sub>t</sub>', 'Queue length (state)', 'Output: orders waiting each period', `peak ${fmt(Math.max(...x.Q), 1)}`],
      ['Δ', 'Promised delivery-time threshold', 'Delivery promise', `${P.promiseMin} min`],
      ['w<sub>ij</sub>', 'Unit profit', 'Output: your price − cost to deliver one order', `${money(R.price - x.pF)} on average`],
      ['ΔV<sub>K</sub>', 'Opportunity cost of fleet size', 'Output: daily profit change from ±1 drone', `+1: ${R.dV.add != null ? money(R.dV.add, 0) : '–'} · −1: ${R.dV.remove != null ? money(R.dV.remove, 0) : '–'}`],
      ['c<sub>w</sub>', 'Delay cost', 'Cost per late order', money(Number(P.delayCost))],
      ['c<sub>v</sub>', 'Variable cost per delivery', 'Flight cost per hour × flight time + handling', `${money(Math.min(...ctx.cv))}–${money(Math.max(...ctx.cv))}`],
      ['c<sub>F</sub>', 'Fixed cost per drone', 'Drone price (annualized) + upkeep + pilot share', `${money(ctx.cF)} / drone / day`],
      ['c<sub>0</sub>', 'System fixed cost (added)', 'Dock (annualized) + overhead', `${money(ctx.F0, 0)} / day`],
      ['V<sub>1</sub><sup>*</sup>', 'Expected net profit', 'Output: daily net profit at your price', money(fin.V1, 0)],
      ['p<sup>F</sup>', 'Flat-rate break-even charge', 'Output: total cost ÷ fulfilled deliveries', `${money(x.pF)} / delivery · ${money(x.pF / ctx.mix.items)} / item`],
      ['p<sup>C</sup><sub>ij</sub>', 'Break-even charge by category/zone', 'Output: fee by zone and category', `${money(Math.min(...R.zones.flatMap((z) => z.byCat.map((c) => c.price))))}–${money(Math.max(...R.zones.flatMap((z) => z.byCat.map((c) => c.price))))}`],
      ['NPV, ROI', 'Profitability (Filiopoulou et al.)', 'Output: at your price over the investment period', `${kmoney(fin.npv)} · ${Number.isFinite(fin.roi) ? fmt(100 * fin.roi, 0) + '%' : '–'}`],
      ['—', 'Break-even volume', 'Output: orders a day where the break-even fee equals the courier price', be != null ? `≈ ${fmt(be)} orders/day` : 'not within tested range'],
    ];
    $('glossary').innerHTML = `<thead><tr><th>Symbol</th><th>Concept</th><th>In this model</th><th class="r">Current value</th></tr></thead><tbody>` +
      rows.map((r) => `<tr><td class="sym-cell">${r[0]}</td><td>${r[1]}</td><td class="muted">${r[2]}</td><td class="r">${esc(r[3]).replace(/&lt;(\/?)(sub|sup)&gt;/g, '<$1$2>')}</td></tr>`).join('') + '</tbody>';
  }

  // ---------- Hover tips for the stacked bar ----------
  const tip = $('tip');
  document.addEventListener('mousemove', (e) => {
    const t = e.target.closest && e.target.closest('[data-tip]');
    if (!t) { tip.hidden = true; return; }
    tip.textContent = t.dataset.tip;
    tip.hidden = false;
    tip.style.left = `${Math.min(window.innerWidth - tip.offsetWidth - 8, e.clientX + 12)}px`;
    tip.style.top = `${e.clientY + 14}px`;
  });

  // ---------- Setup actions ----------
  $('reset-btn').addEventListener('click', () => { P = clone(EXAMPLE); refreshAll(); });
  $('export-btn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(P, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'drone-breakeven-setup.json';
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('import-input').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    f.text().then((t) => {
      try {
        const s = JSON.parse(t);
        if (!Array.isArray(s.zones)) throw new Error('no zones');
        P = Object.assign(clone(EXAMPLE), s);
        refreshAll();
      } catch (err) {
        $('errors').hidden = false;
        $('errors').innerHTML = '<p>That file is not a saved setup from this model.</p>';
      }
      e.target.value = '';
    });
  });

  function refreshAll() {
    document.querySelectorAll('[data-p]').forEach((el) => { el.value = P[el.dataset.p]; });
    renderTables();
    changed();
  }

  bindInputs();
  renderTables();
  bindTables();
  toggles();
  compute();
})();
