/* Axio Drone Economics: UI layer (map, inputs, results, replay). Engine lives in sim.js. */
(function () {
  'use strict';
  const S = window.AxioSim;
  const STORE_KEY = 'axio-drone-econ-v4';
  const OLD_KEYS = ['axio-drone-econ-v3', 'axio-drone-econ-v2'];
  const KM_TO_M = 1000;
  const MI_TO_KM = 1.609344; // only used to upgrade setups saved in miles

  // Sample network around Spartanburg, SC (names from axio-ui mock data; coordinates approximate).
  // specimens = specimens collected per day. Cost figures are placeholders, not quotes.
  // Units are metric: km, km/h, kg, g, kWh.
  const SAMPLE = {
    facilities: [
      { id: 'f1', name: 'Spartanburg Regional', type: 'hub', specimens: 12, lat: 34.9686, lng: -81.9465 },
      { id: 'f2', name: 'Example Lab', type: 'hub', specimens: 6, lat: 34.933, lng: -81.987 },
      { id: 'f3', name: 'Example Pharmacy', type: 'clinic', specimens: 24, lat: 34.998, lng: -81.901 },
      { id: 'f4', name: 'GSP', type: 'clinic', specimens: 12, lat: 34.8957, lng: -82.2189 },
      { id: 'f5', name: 'Pharmacy 2', type: 'clinic', specimens: 18, lat: 34.915, lng: -82.05 },
      { id: 'f6', name: 'Lab 1', type: 'hub', specimens: 6, lat: 35.045, lng: -82.01 },
      { id: 'f7', name: 'Clinic 3', type: 'clinic', specimens: 24, lat: 34.87, lng: -81.96 },
      { id: 'f8', name: 'Clinic 4', type: 'clinic', specimens: 12, lat: 35.01, lng: -82.13 },
    ],
    // Every facility is its own dock. Midpoint docks are optional extra sites for
    // routes too long to fly on one charge.
    docks: [],
    params: {
      // Capital expenses
      droneCost: 30000, sparePacksPerDrone: 1, dockCost: 50000, dockSetupCost: 10000, insurancePerDrone: 3000, existingDocksCapex: true,
      facilityPadCost: 15000,
      // Drone and flight
      speedKmh: 80, detourFactor: 1.1, takeoffMin: 1, landingMin: 1, pickupMin: 3, dropoffMin: 2,
      // Payload: specimens per flight = container slots, limited by (max payload - packaging) / specimen weight
      containerSlots: 20, maxPayloadKg: 2.5, packagingKg: 1, specimenWeightG: 15,
      // Battery
      rangeKm: 48, reservePct: 20, rechargeMode: 'charge', chargeMin: 45, swapMin: 5, padsPerDock: 4,
      // Demand
      demandUnit: 'day', daysPerYear: 260, startHour: 7, endHour: 19, profile: 'business',
      demandModel: 'poisson', betaAlpha: 3, betaBeta: 3, betaSpreadPct: 100, periodMin: 30,
      // Delivery promise (collected -> delivered, min) and max batching hold (min), same for every specimen
      promiseMin: 120, holdMin: 45,
      // Weather: affected days = rain days x % moderate/heavy
      rainDays: 120, adversePct: 61, groundedHours: 2,
      // Courier benchmark (scales with demand: runs grow with volume)
      courierRate: 45, courierPerKm: 0.78, courierPerSpecimen: 0, courierMinRuns: 2, courierSpecimensPerRun: 10,
      courierRoadSpeedKmh: 40, courierRoadFactor: 1.3,
      // Delivery success rate: mean % and day-to-day spread (std dev, % points). Traffic gives the courier more spread.
      droneSuccessPct: 99, droneSuccessSdPct: 0.5, courierSuccessPct: 97, courierSuccessSdPct: 3, failPenalty: 50,
      // Operating cost rates
      batteryKWh: 0.8, electricityPerKWh: 0.15, packPricing: 'pack', batteryPackCost: 1500, batteryPerKWh: 300, batteryCycles: 500,
      maintPerFlightHr: 8, serviceAnnual: 500, repairPct: 10, dockUpkeep: 5000, facilityPadUpkeep: 1500,
      pilotPay: 'salary', pilotHourly: 45, pilotSalary: 55000, dronesPerPilot: 20,
      // Service penalties
      delayCostPerHr: 0, lostSpecimenCost: 50,
      // Overhead: Axio's other costs (staff, rent, software, admin...), $ per year
      // ~$75k/yr: part-time ops/compliance staff (~$40k), fleet software (~$10k), office, legal and accounting (~$25k)
      overheadAnnual: 75000,
      // Pricing and finance
      pricing: 'courier', pricePerSpecimen: 15, markupPct: 15, discountPct: 8, years: 5,
      // Fleet and service goal
      goalType: 'pickup', targetWait: 20, targetPct: 95, fleetMode: 'auto', fixedDrones: 12,
      reps: 20, maxDrones: 60, seed: 1,
      // Demand sweep (total specimens/day across all facilities)
      sweepMin: 25, sweepMax: 500, sweepSteps: 12, sweepReps: 8, sweepPrice: 15,
    },
  };

  // Upgrade older setups:
  //  - demand used to be deliveries per hour (one package per flight); each old delivery
  //    becomes one specimen, so specimens/day = deliveries/hr x hours
  //  - "vial" fields are now "specimen" fields
  //  - miles and mph are now km and km/h
  //  - priority classes are replaced by one delivery promise and batching hold
  function migrate(s) {
    const old = s.params || {};
    const hrs = Math.max(1, (old.endHour || 19) - (old.startHour || 7));
    // vial -> specimen, on facility and parameter keys
    const renameKeys = (o) => Object.keys(o).forEach((k) => {
      const nk = k.replace(/vial/g, 'specimen').replace(/Vial/g, 'Specimen');
      if (nk !== k) { if (o[nk] == null) o[nk] = o[k]; delete o[k]; }
    });
    renameKeys(old);
    s.facilities.forEach((f) => {
      renameKeys(f);
      f.id = f.id || uid('f');
      f.type = f.type === 'hub' ? 'hub' : 'clinic';
      if (f.specimens == null) {
        const perHr = f.rate != null ? Number(f.rate) : f.daily != null ? Number(f.daily) / hrs : 0;
        f.specimens = Math.round((Number(perHr) || 0) * hrs * 10) / 10;
      }
      f.specimens = Math.max(0, Number(f.specimens) || 0);
      delete f.rate;
      delete f.daily;
    });
    // Facilities now act as their own docks, so a saved dock sitting on a facility is dropped.
    s.docks = (s.docks || [])
      .map((d) => Object.assign({ id: uid('d'), name: 'Midpoint dock' }, d))
      .filter((d) => !s.facilities.some((f) => S.dist(f, d) < 0.08));
    if (old.demandUnit === 'hr') old.demandUnit = 'day';
    if (old.pricePerDelivery != null && old.pricePerSpecimen == null) old.pricePerSpecimen = old.pricePerDelivery;
    if (old.lostDeliveryCost != null && old.lostSpecimenCost == null) old.lostSpecimenCost = old.lostDeliveryCost;
    // Imperial -> metric
    const r2 = (v) => Math.round(v * 100) / 100;
    if (old.speedMph != null && old.speedKmh == null) old.speedKmh = Math.round(Number(old.speedMph) * MI_TO_KM);
    if (old.rangeMi != null && old.rangeKm == null) old.rangeKm = Math.round(Number(old.rangeMi) * MI_TO_KM * 2) / 2;
    if (old.courierPerMile != null && old.courierPerKm == null) old.courierPerKm = r2(Number(old.courierPerMile) / MI_TO_KM);
    // Priority classes -> one promise and hold (taken from the class with the largest share)
    if (Array.isArray(old.classes) && old.classes.length && old.promiseMin == null) {
      const main = old.classes.slice().sort((a, b) => (Number(b.share) || 0) - (Number(a.share) || 0))[0];
      old.promiseMin = Number(main.promise) || 120;
      old.holdMin = main.hold != null ? Number(main.hold) || 0 : 45;
    }
    ['pricePerDelivery', 'lostDeliveryCost', 'courierRunsPerDay', 'maxHoldMin', 'newDocks', 'payload', 'payloadKg', 'tareKg',
      'speedMph', 'rangeMi', 'courierPerMile', 'classes', 'courierStatRate', 'courierStatResponseMin'].forEach((k) => delete old[k]);
    s.params = Object.assign(clone(SAMPLE.params), old);
    if (s.journey) {
      const hub = s.facilities.find((f) => f.id === s.journey.hubId);
      if (hub && !hub.dest) hub.dest = s.journey.destinationId;
    }
    if (s.params.syntheticScenario && !s.params.noLossPolicy) {
      Object.assign(s.params, { droneSuccessPct: 100, droneSuccessSdPct: 0,
        courierSuccessPct: 100, courierSuccessSdPct: 0, failPenalty: 0,
        lostSpecimenCost: 0, noLossPolicy: true });
    }
    if (s.params.syntheticScenario && !s.params.longtailSpeedReviewed) {
      if (Number(s.params.speedKmh) === 80) s.params.speedKmh = 72;
      s.params.longtailSpeedReviewed = true;
    }
    if (s.params.syntheticScenario && !s.params.hybridBusinessAssumptions) {
      s.params.dronesPerPilot = 20;
      s.params.delayCostPerHr = 0;
      s.params.hybridBusinessAssumptions = true;
    }
    return s;
  }

  const clone = (o) => JSON.parse(JSON.stringify(o));
  const uid = (p) => p + Math.random().toString(36).slice(2, 8);
  function spartanburgScenario() {
    const s = clone(SAMPLE);
    // Airport is approximately located; medical sites are synthetic.
    const pts = [
      ['Airport — Spartanburg Downtown Memorial', 'hub', 34.9157, -81.9565],
      ['Main hospital (synthetic)', 'clinic', 34.9686, -81.9465],
      ['Medical facility 1 (synthetic)', 'clinic', 34.933, -81.987],
      ['Medical facility 2 (synthetic)', 'clinic', 34.998, -81.901],
      ['Medical facility 3 (synthetic)', 'clinic', 34.915, -82.05],
      ['Medical facility 4 (synthetic)', 'clinic', 35.045, -82.01],
      ['Medical facility 5 (synthetic)', 'clinic', 34.87, -81.96],
      ['Medical facility 6 (synthetic)', 'clinic', 35.01, -82.13],
    ];
    s.facilities = pts.map(([name, type, lat, lng], i) => ({
      id: `s${i}`, name, type, lat, lng, specimens: i ? 120 : 0,
      ...(i ? { dest: 's0' } : {}),
    }));
    s.downstream = { name: 'Receiving lab — Burlington (approximate)', lat: 36.0957, lng: -79.4378, fromId: 's0' };
    Object.assign(s.params, {
      startHour: 8, endHour: 20, daysPerYear: 312, profile: 'flat', speedKmh: 72,
      demandModel: 'scheduled', containerSlots: 10, holdMin: 0,
      pickupMin: 3, dropoffMin: 2, padsPerDock: 4,
      fleetMode: 'auto', fixedDrones: 5, sparePacksPerDrone: 0,
      courierSpecimensPerRun: 10, courierRate: 45, courierPerKm: 0.78,
      syntheticScenario: true, noLossPolicy: true, longtailSpeedReviewed: true, hybridBusinessAssumptions: true,
      dronesPerPilot: 20, delayCostPerHr: 0,
      droneSuccessPct: 100, droneSuccessSdPct: 0, courierSuccessPct: 100,
      courierSuccessSdPct: 0, failPenalty: 0, lostSpecimenCost: 0,
      // Weather: 120 rain days a year, 61% moderate/heavy (about 73 affected days),
      // each with 1.2 grounded hours.
      rainDays: 120, adversePct: 61, groundedHours: 1.2,
    });
    return s;
  }
  function simpleScenario() {
    const s = spartanburgScenario();
    s.facilities = [
      { id: 'airport', name: 'Airport', type: 'hub', specimens: 0, lat: 34.9157, lng: -81.9565 },
      { id: 'hospital', name: 'Hospital', type: 'clinic', specimens: 120, lat: 34.9686, lng: -81.9465, dest: 'airport' },
      { id: 'clinic', name: 'Clinic', type: 'clinic', specimens: 120, lat: 35.47, lng: -81.9565, dest: 'airport' },
    ];
    s.docks = [{ id: 'midpoint', name: 'Charging station', lat: 35.19, lng: -81.9565 }];
    s.downstream = { name: 'Lab direction (approximate)', lat: 36.0957, lng: -79.4378, fromId: 'airport' };
    return s;
  }
  function journeyScenario() {
    const s = spartanburgScenario();
    s.facilities = [
      { id: 'airport', name: 'Airport', type: 'hub', specimens: 0, lat: 34.9157, lng: -81.9565 },
      { id: 'hospital', name: 'Hospital', type: 'hub', specimens: 0, lat: 34.9686, lng: -81.9465, dest: 'airport' },
      { id: 'clinic1', name: 'Clinic 1', type: 'clinic', specimens: 62, lat: 34.998, lng: -81.901, dest: 'hospital' },
      { id: 'clinic2', name: 'Clinic 2', type: 'clinic', specimens: 39, lat: 34.940, lng: -82.05, dest: 'hospital' },
      { id: 'clinic3', name: 'Clinic 3', type: 'clinic', specimens: 49, lat: 35.035, lng: -81.995, dest: 'hospital' },
    ];
    s.docks = [];
    s.downstream = { name: 'Lab direction (approximate)', lat: 36.0957, lng: -79.4378, fromId: 'airport' };
    s.journey = { hubId: 'hospital', destinationId: 'airport' };
    return s;
  }
  // Existing saved scenarios remain intact; new setups use the guided journey.
  let state = load() || journeyScenario();
  let result = null;
  let currentTab = 'investor';
  let storyMode = 'frequent';
  let mode = 'select';
  let selectedFac = null;
  let stale = false;
  let running = false;

  function load() {
    try {
      let raw = localStorage.getItem(STORE_KEY);
      for (const k of OLD_KEYS) if (!raw) raw = localStorage.getItem(k);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (!s || !Array.isArray(s.facilities)) return null;
      return migrate(s);
    } catch (e) { return null; }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
  }
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, d = 0) => (isFinite(v) ? Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }) : '–');
  const money = (v) => (isFinite(v) ? (v < 0 ? '−$' : '$') + Math.round(Math.abs(v)).toLocaleString() : '–');
  const money2 = (v) => (isFinite(v) ? (v < 0 ? '−$' : '$') + Math.abs(v).toFixed(2) : '–');
  const kmoney = (v) => {
    if (!isFinite(v)) return '–';
    const a = Math.abs(v), sg = v < 0 ? '−$' : '$';
    return a >= 1e6 ? sg + (a / 1e6).toFixed(2) + 'M' : a >= 1e4 ? sg + Math.round(a / 1e3) + 'k' : sg + Math.round(a).toLocaleString();
  };
  const perYear = () => Math.max(1, Number(state.params.daysPerYear) || 1);
  const yearly = () => state.params.demandUnit === 'yr';
  const shownVolume = (f) => (yearly() ? Math.round(f.specimens * perYear()) : Math.round(f.specimens * 10) / 10);
  const totalSpecimens = () => state.facilities.reduce((a, f) => a + (Number(f.specimens) || 0), 0);

  /* Docks = facilities served. Rollout order: the busiest lab/hub first (so clinics
     always have a lab to send to), then every other facility by volume. */
  function rolloutOrder() {
    const idx = state.facilities.map((_, i) => i);
    const vol = (i) => Number(state.facilities[i].specimens) || 0;
    const byVol = idx.slice().sort((a, b) => vol(b) - vol(a) || a - b);
    const hub = byVol.find((i) => state.facilities[i].type === 'hub');
    return hub === undefined ? byVol : [hub].concat(byVol.filter((i) => i !== hub));
  }
  function docksCount() {
    const n = state.facilities.length;
    const d = state.params.docksServed;
    if (d == null || !isFinite(d)) return n;
    return Math.max(Math.min(2, n), Math.min(n, Math.round(d)));
  }
  function servedIds() {
    return new Set(rolloutOrder().slice(0, docksCount()).map((i) => state.facilities[i].id));
  }
  // Served facilities, in their original order.
  const servedFacilities = () => { const ids = servedIds(); return state.facilities.filter((f) => ids.has(f.id)); };
  const servedSpecimens = () => servedFacilities().reduce((a, f) => a + (Number(f.specimens) || 0), 0);
  function hhmm(min) {
    const h = Math.floor(min / 60) % 24, m = Math.floor(min % 60);
    const ap = h < 12 ? 'am' : 'pm';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')}${ap}`;
  }

  /* ---------------- Map ---------------- */
  const map = L.map('map', { zoomControl: true, attributionControl: true });
  // Free basemaps, no API key. OSM tiles require a Referer header, so serve the
  // page over http://localhost if they show "Access blocked" when opened as a file.
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    referrerPolicy: 'strict-origin-when-cross-origin',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  });
  const gray = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 16,
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
  });
  // Keep both providers available. Some embedded browsers may block OSM tiles;
  // the user can switch to the gray layer using the map controls.
  osm.addTo(map);
  L.control.layers({ 'OpenStreetMap': osm, 'Light gray (Esri)': gray }, null, { position: 'bottomright' }).addTo(map);

  const layers = {
    routes: L.layerGroup().addTo(map),
    reach: L.layerGroup(),
    facilities: L.layerGroup().addTo(map),
    docks: L.layerGroup().addTo(map),
    drones: L.layerGroup().addTo(map),
    downstream: L.layerGroup().addTo(map),
  };
  const facMarkers = {};

  function fitAll() {
    const pts = state.facilities.map((f) => [f.lat, f.lng]).concat(state.docks.map((d) => [d.lat, d.lng]));
    if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.15));
    else map.setView([34.95, -82.0], 11);
  }

  function facIcon(f) {
    const size = Math.round(14 + Math.min(16, Math.sqrt(Math.max(0, f.specimens) / 12) * 5));
    return L.divIcon({
      className: '',
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      html: `<div class="fac-pin ${f.type === 'hub' ? 'hub' : ''} ${f._off ? 'off' : ''}" data-q=""></div><div class="fac-label">${esc(f.name)}</div>`,
    });
  }
  function dockIcon() {
    return L.divIcon({ className: '', iconSize: [16, 16], iconAnchor: [8, 8], html: '<div class="dock-pin"></div>' });
  }

  function drawFacilities() {
    layers.facilities.clearLayers();
    for (const k in facMarkers) delete facMarkers[k];
    const ids = servedIds();
    state.facilities.forEach((f) => {
      const off = !ids.has(f.id);
      const m = L.marker([f.lat, f.lng], { icon: facIcon(Object.assign({}, f, { _off: off })), draggable: true, zIndexOffset: off ? 300 : 500 })
        .bindTooltip(`${esc(f.name)}<br>${f.type === 'hub' ? 'Lab / hub' : 'Clinic / pharmacy'} · ${fmt(f.specimens, 1)} specimens/day · ${fmt(f.specimens * perYear())}/yr<br><span class="muted">${off ? 'Not served: outside the dock count' : 'Drone pad + charger on site'}</span>`, { direction: 'top', offset: [0, -10] });
      m.on('dragend', () => {
        const p = m.getLatLng();
        f.lat = p.lat; f.lng = p.lng;
        changed();
      });
      m.on('click', () => selectFac(f.id));
      m.addTo(layers.facilities);
      facMarkers[f.id] = m;
    });
    drawDownstream();
  }

  function drawDownstream() {
    layers.downstream.clearLayers();
    const panel = $('downstream-panel');
    panel.hidden = !state.downstream;
    if (!state.downstream) return;
    const d = state.downstream;
    $('downstream-name').value = d.name;
    const marker = L.marker([d.lat, d.lng], { draggable: true })
      .bindTooltip(`${esc(d.name)} — fixed-wing destination; excluded from cost comparison`);
    marker.on('dragend', () => { const pt = marker.getLatLng(); d.lat = pt.lat; d.lng = pt.lng; save(); drawDownstream(); });
    marker.addTo(layers.downstream);
    const origin = state.facilities.find((f) => f.id === d.fromId);
    if (origin) L.polyline([[origin.lat, origin.lng], [d.lat, d.lng]], { color: '#2f6fdb', weight: 2, dashArray: '8 8', interactive: false }).addTo(layers.downstream);
  }

  function drawDocks() {
    layers.docks.clearLayers();
    state.docks.forEach((d) => {
      const m = L.marker([d.lat, d.lng], { icon: dockIcon(), draggable: true, zIndexOffset: 800 })
        .bindTooltip(`${esc(d.name)} (midpoint dock)`, { direction: 'top', offset: [0, -8] });
      m.on('dragend', () => { const p = m.getLatLng(); d.lat = p.lat; d.lng = p.lng; changed(); });
      m.addTo(layers.docks);
    });
    drawReach();
  }

  function drawReach() {
    layers.reach.clearLayers();
    // One leg on one usable charge (every site can recharge), after takeoff/landing and the route detour.
    const pr = state.params;
    const r = Math.max(0, (S.usableRange(pr) - S.legOverheadKm(pr)) / Math.max(1, Number(pr.detourFactor) || 1)) * KM_TO_M;
    state.facilities.forEach((f) => L.circle([f.lat, f.lng], { radius: r, color: '#3a3a3a', weight: 1, fillOpacity: 0.03, dashArray: '4 4', interactive: false }).addTo(layers.reach));
    state.docks.forEach((d) => L.circle([d.lat, d.lng], { radius: r, color: '#2f6fdb', weight: 1, fillOpacity: 0.04, dashArray: '4 4', interactive: false }).addTo(layers.reach));
  }

  // Sites drones can land and charge at: every facility, then the midpoint docks.
  const siteNodes = () => state.facilities.map((f) => ({ lat: f.lat, lng: f.lng, name: f.name })).concat(state.docks);

  function drawRoutes() {
    layers.routes.clearLayers();
    const served = servedFacilities();
    const routes = S.buildRoutes(served);
    const nodes = served.map((f) => ({ lat: f.lat, lng: f.lng, name: f.name })).concat(state.docks);
    const G = S.hopGraph(nodes, state.params);
    routes.forEach((r) => {
      const a = served[r.o], b = served[r.d];
      const path = G.paths[r.o][r.d];
      const w = Math.max(1, Math.min(6, r.specimens / 6));
      if (!path) {
        // Too far for one charge and no chain of sites in range: needs a midpoint dock.
        L.polyline([[a.lat, a.lng], [b.lat, b.lng]], { color: '#d64545', weight: 2, opacity: 0.7, dashArray: '6 6', interactive: false }).addTo(layers.routes);
        return;
      }
      L.polyline(path.map((k) => [nodes[k].lat, nodes[k].lng]), {
        color: '#555', weight: w, opacity: 0.28, interactive: false,
      }).addTo(layers.routes);
    });
    if (state.journey) {
      const a = served.findIndex((f) => f.id === state.journey.hubId), b = served.findIndex((f) => f.id === state.journey.destinationId);
      if (a >= 0 && b >= 0) {
        const path = G.paths[a][b];
        L.polyline(path ? path.map((k) => [nodes[k].lat, nodes[k].lng]) : [[served[a].lat, served[a].lng], [served[b].lat, served[b].lng]],
          { color: path ? '#315d4b' : '#d64545', weight: 3, opacity: 0.65, dashArray: path ? null : '6 6', interactive: false }).addTo(layers.routes);
      }
    }
  }

  map.on('click', (e) => {
    if (mode === 'facility') {
      const n = state.facilities.length + 1;
      const f = { id: uid('f'), name: `Facility ${n}`, type: 'clinic', specimens: 12, lat: e.latlng.lat, lng: e.latlng.lng, ...(state.journey ? { dest: state.journey.hubId } : {}) };
      state.facilities.push(f);
      selectedFac = f.id;
      changed();
    } else if (mode === 'dock') {
      state.docks.push({ id: uid('d'), name: `Midpoint dock ${state.docks.length + 1}`, lat: e.latlng.lat, lng: e.latlng.lng });
      changed();
    }
  });

  document.querySelectorAll('#mode-seg button').forEach((b) =>
    b.addEventListener('click', () => {
      mode = b.dataset.mode;
      document.querySelectorAll('#mode-seg button').forEach((x) => x.classList.toggle('on', x === b));
      const wrap = document.querySelector('.map-wrap');
      wrap.classList.remove('mode-select', 'mode-facility', 'mode-dock');
      wrap.classList.add('mode-' + mode);
    })
  );
  function expandMap(expanded) {
    document.querySelector('.map-wrap').classList.toggle('expanded', expanded);
    $('map-expand').textContent = expanded ? 'Restore map' : 'Expand map';
    $('map-expand').setAttribute('aria-pressed', String(expanded));
    requestAnimationFrame(() => map.invalidateSize({ pan: false }));
  }
  $('map-expand').addEventListener('click', () => expandMap(!document.querySelector('.map-wrap').classList.contains('expanded')));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.querySelector('.map-wrap').classList.contains('expanded')) expandMap(false);
  });
  $('tg-routes').addEventListener('change', (e) => (e.target.checked ? layers.routes.addTo(map) : layers.routes.remove()));
  $('tg-reach').addEventListener('change', (e) => (e.target.checked ? layers.reach.addTo(map) : layers.reach.remove()));
  $('show-us').addEventListener('click', () => map.setView([39.5, -98.35], 4));
  $('show-sites').addEventListener('click', fitAll);
  $('map-osm').addEventListener('click', () => { map.removeLayer(gray); if (!map.hasLayer(osm)) osm.addTo(map); });
  $('map-gray').addEventListener('click', () => { map.removeLayer(osm); if (!map.hasLayer(gray)) gray.addTo(map); });
  $('downstream-name').addEventListener('change', (e) => { if (state.downstream) { state.downstream.name = e.target.value; save(); drawDownstream(); } });

  /* ---------------- Sidebar ---------------- */
  function renderFacilities() {
    const list = $('fac-list');
    const total = totalSpecimens();
    const served = servedIds();
    $('fac-total').textContent = `${state.facilities.length} sites · ${fmt(total * perYear())} specimens/yr`;
    syncDemandSlider();
    if (!state.facilities.length) {
      list.innerHTML = '<div class="empty-line">Choose “+ Facility” on the map and click to add sites.</div>';
      return;
    }
    const share = (f) => (total > 0 ? Math.round((1000 * (Number(f.specimens) || 0)) / total) / 10 : 0);
    list.innerHTML =
      `<div class="fac-head"><span>Name</span><span>Type</span><span title="Share of total specimens collected at this facility">Share %</span><span>${yearly() ? 'Specimens/yr' : 'Specimens/day'}</span><span></span></div>` +
      state.facilities
        .map(
          (f) => `<div class="fac-row ${f.id === selectedFac ? 'sel' : ''} ${served.has(f.id) ? '' : 'off'}" data-id="${f.id}" title="${served.has(f.id) ? '' : 'Not served at the current dock count'}">
        <input type="text" data-k="name" value="${esc(f.name)}" aria-label="Facility name" />
        <select data-k="type" aria-label="Facility type">
          <option value="clinic" ${f.type !== 'hub' ? 'selected' : ''}>Clinic</option>
          <option value="hub" ${f.type === 'hub' ? 'selected' : ''}>Lab/hub</option>
        </select>
        <input type="number" min="0" max="100" step="1" data-k="share" value="${share(f)}" aria-label="Share of total specimens, %" title="Change this facility's share of total demand; the other facilities make up the rest in their current proportions, and the total stays the same" />
        <input type="number" min="0" step="${yearly() ? 100 : 1}" data-k="specimens" value="${shownVolume(f)}" aria-label="${yearly() ? 'Specimens per year' : 'Specimens per day'}" title="Enter a custom amount for this facility; the total changes to match" />
        <button class="icon-btn" data-del="${f.id}" title="Remove">×</button>
        <label class="fac-destination">Destination
          <select data-k="dest" aria-label="Destination for ${esc(f.name)}">
            <option value="auto" ${!f.dest || f.dest === 'auto' ? 'selected' : ''}>Automatic</option>
            ${state.facilities.filter((g) => g.id !== f.id).map((g) => `<option value="${esc(g.id)}" ${f.dest === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
          </select>
        </label>
      </div>`
        )
        .join('');
    list.querySelectorAll('.fac-row').forEach((row) => {
      const f = state.facilities.find((x) => x.id === row.dataset.id);
      row.querySelectorAll('[data-k]').forEach((inp) =>
        inp.addEventListener('change', () => {
          const k = inp.dataset.k;
          if (k === 'specimens') {
            const v = Math.max(0, Number(inp.value) || 0);
            f.specimens = yearly() ? Math.round((v / perYear()) * 1000) / 1000 : v;
          } else if (k === 'share') setShare(f, Number(inp.value));
          else {
            f[k] = inp.value;
            if (k === 'dest' && state.journey && f.id === state.journey.hubId) state.journey.destinationId = inp.value;
          }
          changed();
        })
      );
      row.addEventListener('focusin', () => { if (selectedFac !== f.id) { selectedFac = f.id; row.parentNode.querySelectorAll('.fac-row').forEach((r) => r.classList.toggle('sel', r === row)); map.panTo([f.lat, f.lng]); } });
      row.querySelector('[data-del]').addEventListener('click', () => {
        state.facilities = state.facilities.filter((x) => x.id !== f.id);
        state.facilities.forEach((x) => { if (x.dest === f.id) x.dest = 'auto'; });
        changed();
      });
    });
  }

  /* Set one facility's share of total demand (%). The total stays the same; the other
     facilities make up the rest in proportion to their current volumes (evenly if all are 0). */
  function setShare(f, pct) {
    const total = totalSpecimens();
    pct = Math.min(100, Math.max(0, Number(pct) || 0));
    if (!(total > 0)) return;
    const others = state.facilities.filter((g) => g !== f);
    const otherTot = others.reduce((a, g) => a + (Number(g.specimens) || 0), 0);
    const rest = total * (1 - pct / 100);
    const round = (v) => Math.round(v * 1000) / 1000;
    f.specimens = round(total * (pct / 100));
    others.forEach((g) => {
      g.specimens = round(otherTot > 0 ? ((Number(g.specimens) || 0) / otherTot) * rest : rest / Math.max(1, others.length));
    });
  }

  /* Total demand slider: rescales every facility's specimens/day, keeping their shares. */
  function syncDemandSlider() {
    const t = totalSpecimens();
    const sl = $('demand-slider'), num = $('demand-total');
    if (document.activeElement !== sl) sl.max = String(Math.max(1000, Math.ceil((t * 2) / 100) * 100));
    sl.value = String(Math.round(t));
    if (document.activeElement !== num) num.value = String(Math.round(t));
    $('demand-year').textContent = `${fmt(t * perYear())} specimens/yr`;
  }
  function setTotalDemand(total) {
    total = Math.max(0, Number(total) || 0);
    const cur = totalSpecimens();
    if (!state.facilities.length) return;
    if (cur > 0) state.facilities.forEach((f) => { f.specimens = Math.round((Number(f.specimens) || 0) * (total / cur) * 10) / 10; });
    else state.facilities.forEach((f) => { f.specimens = Math.round((total / state.facilities.length) * 10) / 10; });
  }
  $('demand-slider').addEventListener('input', (e) => {
    setTotalDemand(e.target.value);
    $('demand-total').value = e.target.value;
    renderFacilities();
  });
  $('demand-slider').addEventListener('change', () => changed());
  $('demand-total').addEventListener('change', (e) => { setTotalDemand(e.target.value); changed(); });

  function selectFac(id) {
    selectedFac = id;
    renderFacilities();
    const row = document.querySelector(`.fac-row[data-id="${id}"]`);
    if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function renderDocks() {
    const el = $('dock-list');
    el.innerHTML =
      (state.docks.length
        ? state.docks
            .map(
              (d) => `<div class="dock-row" data-id="${d.id}"><i class="dock-swatch"></i>
          <input type="text" value="${esc(d.name)}" aria-label="Dock name" />
          <button class="icon-btn" title="Remove">×</button></div>`
            )
            .join('')
        : '<div class="empty-line">None. Use “+ Midpoint dock” on the map to add a stop between sites that are too far apart for one charge.</div>');
    el.querySelectorAll('.dock-row').forEach((row) => {
      const d = state.docks.find((x) => x.id === row.dataset.id);
      row.querySelector('input').addEventListener('change', (e) => { d.name = e.target.value; save(); drawDocks(); });
      row.querySelector('button').addEventListener('click', () => { state.docks = state.docks.filter((x) => x !== d); changed(); });
    });
  }

  function bindParams() {
    const sel = $('profile-select');
    sel.innerHTML = Object.entries(S.PROFILES).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
    document.querySelectorAll('[data-param]').forEach((inp) => {
      const k = inp.dataset.param;
      setInput(inp);
      inp.addEventListener('change', () => {
        if (inp.type === 'checkbox') { state.params[k] = inp.checked; changed(true); return; }
        if (k === 'containerSlots' && state.params.demandModel === 'scheduled') {
          const before = Math.max(1, Number(state.params.containerSlots) || 1);
          const after = Math.max(1, Number(inp.value) || 1);
          const factor = after / before;
          state.facilities.forEach((f) => { f.specimens = Math.round((Number(f.specimens) || 0) * factor * 10) / 10; });
          state.params.courierSpecimensPerRun = Math.max(1, Math.round((Number(state.params.courierSpecimensPerRun) || 1) * factor));
          document.querySelectorAll('[data-param="courierSpecimensPerRun"]').forEach(setInput);
        }
        state.params[k] = inp.tagName === 'SELECT' && isNaN(Number(inp.value)) ? inp.value : inp.type === 'number' ? (k === 'courierRate' && inp.value.trim() === '' ? null : Number(inp.value)) : inp.value;
        document.querySelectorAll(`[data-param="${k}"]`).forEach((other) => { if (other !== inp) setInput(other); });
        changed(true);
      });
    });
  }

  function setInput(inp) {
    const v = state.params[inp.dataset.param];
    if (inp.type === 'checkbox') inp.checked = !!v;
    else inp.value = v;
  }

  /* Hints and inputs that only apply to the chosen option */
  function refreshHints() {
    const p = state.params;
    const wd = S.weatherDays(p);
    const hours = Math.max(0.01, Number(p.endHour) - Number(p.startHour));
    const pct = 100 * S.weatherShare(p) * Math.min(hours, Number(p.groundedHours) || 0) / hours;
    if (document.activeElement !== $('weather-percent')) $('weather-percent').value = String(Math.round(pct * 10) / 10);
    if (document.activeElement !== $('courier-boxes')) $('courier-boxes').value = String(Math.round((Number(p.courierSpecimensPerRun) || 0) / Math.max(1, Number(p.containerSlots) || 1) * 100) / 100);
    $('weather-hint').textContent = `${fmt(wd)} affected days a year (${fmt(100 * S.weatherShare(p))}% of operating days), each with ${p.groundedHours} h grounded.`;
    const oh = Math.max(0, Number(p.overheadAnnual) || 0);
    const ohEl = $('overhead-hint');
    if (ohEl) ohEl.textContent = oh
      ? `${money(oh / 12)} a month · ${money2(oh / Math.max(1, Number(p.daysPerYear) || 1))} per operating day · about ${money2(oh / Math.max(1, totalSpecimens() * (Number(p.daysPerYear) || 1)))} per specimen at today's demand.`
      : 'Not set: results leave out the operator’s own business costs.';
    const sEl = $('success-hint');
    if (sEl) {
      const tot = totalSpecimens();
      const dF = tot * (1 - Math.min(100, Math.max(0, Number(p.droneSuccessPct) || 0)) / 100);
      const cF = tot * (1 - Math.min(100, Math.max(0, Number(p.courierSuccessPct) || 0)) / 100);
      sEl.textContent = `At today's demand that's about ${fmt(dF, 1)} failed drone deliveries and ${fmt(cF, 1)} failed courier deliveries a day, each costing ${money2(Number(p.failPenalty) || 0)}. A wider spread means worse bad days (and, because no day can beat 100%, a slightly lower average).`;
    }
    const cap = S.specimenCapacity(p);
    const byWeight = Number(p.specimenWeightG) > 0 ? Math.floor(((Number(p.maxPayloadKg) - Number(p.packagingKg)) * 1000) / Number(p.specimenWeightG)) : Infinity;
    $('payload-hint').textContent = `Up to ${fmt(cap)} specimens per flight${byWeight < Number(p.containerSlots) ? ` (payload weight limits it below the ${p.containerSlots} slots)` : ''}.`;
    const off = (param, dis) => document.querySelectorAll(`[data-param="${param}"]`).forEach((i) => { i.disabled = dis; i.closest('label').classList.toggle('off', dis); });
    off('chargeMin', p.rechargeMode === 'swap');
    off('swapMin', p.rechargeMode !== 'swap');
    off('batteryPackCost', p.packPricing === 'kwh');
    off('batteryPerKWh', p.packPricing !== 'kwh');
    off('pilotHourly', p.pilotPay === 'salary');
    off('pilotSalary', p.pilotPay !== 'salary');
    off('pricePerSpecimen', p.pricing !== 'custom');
    off('markupPct', !(p.pricing === 'costplus' || p.pricing === 'route'));
    off('fixedDrones', p.fleetMode !== 'fixed');
    off('targetWait', p.goalType === 'ontime');
    $('beta-box').classList.toggle('off', p.demandModel !== 'beta');
    if (p.demandModel === 'beta' && !$('beta-box').dataset.seen) { $('beta-box').open = true; $('beta-box').dataset.seen = '1'; }
  }

  function changed(paramsOnly) {
    save();
    refreshHints();
    renderFacilities();
    if (!paramsOnly) {
      drawFacilities();
      renderFacilities();
      renderDocks();
    }
    drawRoutes(); // range and detour change which routes need relay stops
    drawDocks();
    syncControls();
    if (currentTab === 'stories') renderScenarioStory();
    scheduleRun(); // everything recalculates live
  }

  /* ---------------- Optimization ---------------- */
  const tick = () => new Promise((r) => setTimeout(r, 0));

  function setProgress(frac, text) {
    $('progress').hidden = false;
    $('progress-bar').style.width = Math.round(frac * 100) + '%';
    $('progress-text').textContent = text;
  }

  function validate(p) {
    const errs = [];
    if (!state.facilities.length) errs.push('Add at least one facility.');
    if (state.facilities.length < 2) errs.push('Deliveries need at least two facilities.');
    if (!(p.endHour > p.startHour)) errs.push('End hour must be after start hour.');
    if (!(p.speedKmh > 0 && p.rangeKm > 0 && p.chargeMin > 0)) errs.push('Speed, range and charge time must be positive.');
    if (!(p.courierRoadSpeedKmh > 0)) errs.push('Estimated road speed must be positive.');
    if (!(Number(p.promiseMin) > 0)) errs.push('The delivery promise must be above 0 minutes.');
    if (!state.facilities.some((f) => Number(f.specimens) > 0)) errs.push('Set specimens per day for at least one facility.');
    if (S.specimenCapacity(p) < 1) errs.push('The payload limit leaves no room for a specimen: raise max payload or lower packaging / specimen weight.');
    return errs;
  }

  // Everything the engine needs for one demand level: network, courier benchmark, costing.
  function setupFor(fac, mids, p) {
    const ctx = S.prepare(fac, mids, p);
    const used = S.sitesUsed(ctx);
    const courier = S.courierModel(ctx);
    const econFor = (e) => S.economics(p, e, {
      drones: e.n,
      docksTotal: mids.length,
      docksCapex: p.existingDocksCapex ? mids.length : 0,
      padSites: used.padSites,
      courier,
    });
    return { ctx, used, courier, econFor };
  }
  const facForRun = () => servedFacilities().map((f) => Object.assign({}, f, { specimens: Number(f.specimens) || 0 }));
  const midsForRun = () => state.docks.map((d) => ({ lat: d.lat, lng: d.lng, name: d.name }));

  let runTimer = null, runPending = false, runGen = 0;
  function scheduleRun(delay = 300) {
    clearTimeout(runTimer);
    setStatus('Recalculating…', true);
    if (state.journey) { $('journey-status').textContent = 'Recalculating connected journey…'; $('journey-output').hidden = true; }
    runTimer = setTimeout(() => { if (running) runPending = true; else run(); }, delay);
  }
  async function run() {
    if (running) { runPending = true; return; }
    const gen = ++runGen;
    const p = Object.assign({}, state.params);
    const errs = validate(p);
    if (errs.length) { alertBox(errs.join(' ')); invError(errs.join(' ')); if (state.journey) $('journey-status').textContent = errs.join(' '); setStatus(''); return; }
    running = true;
    setStatus('Recalculating…', true);
    stopReplay();
    $('run-btn').disabled = true;
    $('run-btn').textContent = 'Running…';
    try {
      const fac = facForRun();
      const mids = midsForRun();
      const reps = Math.max(1, Math.round(p.reps));

      setProgress(0.02, 'Building the flight network…');
      await tick();
      const { ctx, used, courier, econFor } = setupFor(fac, mids, p);
      const fs = await S.solveFleet(ctx, p, reps, econFor, async (n, f) => {
        setProgress(f, `Simulating ${n} drone${n === 1 ? '' : 's'} × ${reps} days`);
        await tick();
      });
      const best = Object.assign({ ctx, courier, padSites: used.padSites, midsUsed: used.midsUsed }, fs);

      // Start with a small, editable set of the longest origin routes. These are
      // illustrative assignments, not an optimized dispatch policy.
      if (!Array.isArray(state.hybridDroneSites)) {
        state.hybridDroneSites = [...ctx.routes].sort((a, b) => b.straight - a.straight)
          .slice(0, Math.min(3, ctx.routes.length)).map((r) => ctx.facilities[r.o].id);
        save();
      }
      setProgress(0.97, 'Comparing the hybrid operation…');
      await tick();
      const hybridSweep = fs.sweep.map((e) => ({ n: e.n, ...S.hybridModel(ctx, e.n, reps, state.hybridDroneSites, mids.length) }));
      best.hybridSweep = hybridSweep;
      best.hybrid = hybridSweep.find((h) => h.n === fs.pick.n);

      // Fixed fleet, common scheduled demand levels; plot actual delivered
      // volume so a capacity ceiling cannot masquerade as additional output.
      const baselineDemand = fac.reduce((sum, f) => sum + Math.max(0, Number(f.specimens) || 0), 0);
      const volumePoints = [];
      const volumeReps = Math.min(reps, 8);
      for (const factor of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2]) {
        const offered = Math.max(1, Math.round(baselineDemand * factor));
        setProgress(0.98, `Comparing volume at ${offered} specimens/day…`);
        await tick();
        const setup = setupFor(S.scaleDemand(fac, offered), mids, p);
        const drone = S.evaluateFleet(setup.ctx, fs.pick.n, volumeReps, p.targetWait);
        drone.econ = setup.econFor(drone);
        volumePoints.push({ offered, drone, ground: setup.courier,
          hybrid: S.hybridModel(setup.ctx, fs.pick.n, volumeReps, state.hybridDroneSites, mids.length) });
      }
      best.volumePoints = volumePoints;

      setProgress(0.99, 'Recording a sample day for replay…');
      await tick();
      const replay = S.simulateDay(ctx, best.pick.n, 0, true);

      if (gen !== runGen) return;
      result = { p, best, replay, routes: ctx.routes, fac, mids, midN: mids.length, totalSpecimens: totalSpecimens(), gen };
      stale = false;
      renderResults();
      renderInvestor();
      renderJourney();
      if (currentTab === 'stories') renderScenarioStory();
      syncControls();
      if (p.courierRate != null) breakevenVolume(gen);
    } catch (err) {
      console.error(err);
      alertBox(err.message || String(err));
      invError(err.message || String(err));
    } finally {
      running = false;
      $('run-btn').disabled = false;
      $('run-btn').textContent = 'Rerun simulation';
      $('progress').hidden = true;
      if (runPending) { runPending = false; scheduleRun(0); } else setStatus('');
    }
  }

  /* ---------------- Demand sweep ---------------- */
  // Re-runs the fleet search at several total demand levels (facility shares kept), so
  // price and returns can be read off for any demand, and demand for any price.
  let sweepRes = null;
  async function runSweep() {
    if (running) return;
    const p = Object.assign({}, state.params);
    const errs = validate(p);
    if (errs.length) { alertBox(errs.join(' ')); return; }
    const lo = Math.max(1, Number(p.sweepMin) || 1);
    const hi = Math.max(lo + 1, Number(p.sweepMax) || lo + 1);
    const steps = Math.min(30, Math.max(3, Math.round(Number(p.sweepSteps) || 10)));
    const reps = Math.max(1, Math.round(Number(p.sweepReps) || 8));
    running = true;
    $('sweep-btn').disabled = true;
    $('run-btn').disabled = true;
    try {
      const base = facForRun();
      if (!base.some((f) => f.specimens > 0)) base.forEach((f) => { f.specimens = 1; });
      const mids = midsForRun();
      const levels = [];
      for (let i = 0; i < steps; i++) levels.push(Math.round(lo + ((hi - lo) * i) / (steps - 1)));
      const pts = [];
      for (let i = 0; i < levels.length; i++) {
        const tot = levels[i];
        setSweepProgress(i / levels.length, `${tot} specimens/day (${i + 1} of ${levels.length})`);
        await tick();
        const { ctx, courier, econFor } = setupFor(S.scaleDemand(base, tot), mids, p);
        const fs = await S.solveFleet(ctx, p, reps, econFor, async (n, f) => {
          setSweepProgress((i + f) / levels.length, `${tot} specimens/day: ${n} drone${n === 1 ? '' : 's'}`);
          await tick();
        });
        const e = fs.pick;
        pts.push({ total: tot, e, x: e.econ, courier, met: fs.fixed ? e.pctWithin >= p.targetPct : fs.need !== null });
      }
      sweepRes = { p, pts, reps, idx: nearestIdx(pts, totalSpecimens()) };
      renderSweep();
    } catch (err) {
      console.error(err);
      alertBox(err.message || String(err));
    } finally {
      running = false;
      $('sweep-btn').disabled = false;
      $('run-btn').disabled = false;
      $('sweep-progress').hidden = true;
    }
  }
  function setSweepProgress(f, text) {
    $('sweep-progress').hidden = false;
    $('sweep-bar').style.width = Math.round(Math.min(1, f) * 100) + '%';
    $('sweep-text').textContent = text;
  }
  function nearestIdx(pts, v) {
    let k = 0;
    pts.forEach((q, i) => { if (Math.abs(q.total - v) < Math.abs(pts[k].total - v)) k = i; });
    return k;
  }
  // First demand level where f(point) changes from negative to >= 0, linearly interpolated.
  function crossing(pts, f) {
    const v = pts.map(f);
    if (v[0] >= 0) return { at: pts[0].total, from: true };
    for (let i = 1; i < v.length; i++) {
      if (isFinite(v[i]) && isFinite(v[i - 1]) && v[i] >= 0 && v[i - 1] < 0) {
        const t = -v[i - 1] / (v[i] - v[i - 1]);
        return { at: pts[i - 1].total + t * (pts[i].total - pts[i - 1].total) };
      }
    }
    return null;
  }

  function alertBox(msg) {
    $('results-empty').hidden = true;
    $('results-body').hidden = false;
    const w = $('coverage-warn');
    w.hidden = false;
    w.textContent = msg;
  }

  /* ---------------- Results ---------------- */
  let fleetChart = null;
  let cashChart = null;
  let costChart = null;
  let workChart = null;
  const C = { ink: '#1a1a1a', gray: '#3a3a3a', blue: '#2f6fdb', lightBlue: '#9ab6e8', green: '#3f9d5a', red: '#d64545', amber: '#f0b429', rule: '#eee' };

  function kpiHtml(list) {
    return list
      .map(
        (k) => `<div class="kpi ${k.hero ? 'hero' : ''}"><div class="k-label">${esc(k.label)}</div>
        <div class="k-value ${k.cls || ''}">${esc(k.value)}</div><div class="k-sub">${esc(k.sub)}</div>
        ${k.bar ? `<div class="util-bar">${k.bar.map(([v, c]) => `<i style="width:${Math.max(0, v * 100)}%;background:${c}"></i>`).join('')}</div>` : ''}</div>`
      )
      .join('');
  }

  function renderResults() {
    const { p, best, fac, midN } = result;
    $('results-empty').hidden = true;
    $('results-body').hidden = false;
    $('stale-banner').hidden = true;

    const e = best.pick;
    const x = e.econ;
    const met = best.fixed ? e.pctWithin >= p.targetPct : best.need !== null;
    const goalText = p.goalType === 'ontime'
      ? `${p.targetPct}% of specimens delivered within ${p.promiseMin} min`
      : `${p.targetPct}% of flights with a drone at pickup within ${p.targetWait} min`;
    const warn = $('coverage-warn');
    const bad = best.ctx.routes.filter((r) => !r.feasible);
    const msgs = [];
    const serviceDays = e.serviceUsesClearDays ? 'on clear days' : 'across simulated days (no clear days were simulated)';
    if (p.syntheticScenario) msgs.push('Synthetic scenario: operating costs and vehicle specifications are placeholders. Courier routing is estimated and does not yet optimize multi-site vehicle routes.');
    if (p.courierRate == null) msgs.push('Courier charge has not been entered. Courier comparisons, prices and return metrics are provisional.');
    if (best.fixed && !met) msgs.push(`The fixed fleet of ${e.n} drones misses the service goal (${goalText}) ${serviceDays}: ${fmt(e.pctWithin, 1)}%.`);
    if (!best.fixed && !met) msgs.push(`No fleet up to ${fmt(e.n)} drones met the service goal (${goalText}). Showing the best result found, so costs below may be understated.`);
    if (bad.length) {
      const names = bad.slice(0, 4).map((r) => `${fac[r.o].name} → ${fac[r.d].name}`).join(', ');
      msgs.push(`${bad.length} route${bad.length > 1 ? 's are' : ' is'} longer than one usable charge allows, with no facility or midpoint dock in range to stop and recharge at (${names}${bad.length > 4 ? '…' : ''}). ${fmt(e.unservablePct, 1)}% of requested flights cannot be served; their specimens remain at the origin. Add a midpoint dock between them (shown as red dashed lines on the map).`);
    }
    warn.hidden = !msgs.length;
    warn.textContent = msgs.join(' ');

    const midText = midN ? ` + <b>${midN} midpoint dock${midN === 1 ? '' : 's'}</b>${best.midsUsed < midN ? ` (${best.midsUsed} on a flown route)` : ''}` : '';
    $('setup-line').innerHTML = `${best.fixed ? 'Fixed setup' : met ? 'Recommended setup' : 'Best setup found'}: <b>${e.n} drones</b> based at <b>${best.padSites} facilit${best.padSites === 1 ? 'y' : 'ies'}</b> acting as docks${midText}, delivering <b>${fmt(e.specimensPerDay)} specimens/day</b> on <b>${fmt(e.flightsPerDay)} flights</b> (${fmt(e.specimensPerFlight, 1)} specimens each).`;

    // Operational
    const idle = Math.max(0, 1 - e.util - e.chargeFrac);
    const routesFlown = e.byRoute.filter((q) => q.flightsPerDay > 0);
    const vSum = routesFlown.reduce((a, q) => a + q.specimensPerDay, 0) || 1;
    const avgDist = routesFlown.reduce((a, q) => a + q.straightKm * q.specimensPerDay, 0) / vSum;
    const needAvg = e.needHourly.reduce((a, b) => a + b, 0) / Math.max(1, e.needHourly.length);
    const needPeak = Math.max(0, ...e.needHourly);
    const peakH = e.needHourly.indexOf(needPeak);
    $('kpi-ops').innerHTML = kpiHtml([
      {
        label: 'Avg trip time per flight', value: `${fmt(e.avgRoundTripMin, 1)} min`,
        sub: `drone's site → pickup → dropoff, then parks there · ${fmt(e.avgTripKm, 1)} effective km${e.relayStopsPerFlight > 0.005 ? ` · ${fmt(e.relayStopsPerFlight, 2)} recharge stops/flight` : ''}`,
      },
      { label: 'Drone air flight time (DFT)', value: `${fmt(e.avgDftMin, 1)} min`, sub: `loaded leg: takeoff ${p.takeoffMin} + cruise + descent ${p.landingMin} min` },
      { label: 'Total drone system time (Dt)', value: `${fmt(e.avgSysMin, 1)} min`, sub: `loading ${p.pickupMin} + DFT + unloading ${p.dropoffMin} min` },
      {
        label: 'Battery usage per flight', value: `${fmt(e.avgBatteryPct)}%`,
        sub: `of a full charge · reserve kept ${p.reservePct}%`,
        bar: [[Math.min(1, e.avgBatteryPct / 100), C.gray], [Math.max(0, 1 - e.avgBatteryPct / 100), '#e5e5e5']],
      },
      {
        label: `% of work hours ${p.rechargeMode === 'swap' ? 'swapping batteries' : 'charging'}`, value: `${fmt(e.chargeFrac * 100)}%`,
        sub: `${fmt(e.util * 100)}% flying/handling · ${fmt(idle * 100)}% idle`,
        bar: [[e.util, C.gray], [e.chargeFrac, C.lightBlue], [idle, '#e5e5e5']],
      },
      { label: 'Specimens per flight', value: fmt(e.specimensPerFlight, 1), sub: `payload filling rate ${fmt(e.fillPct)}% of ${fmt(e.specimenCapacity)} slots · ${fmt(e.flightsPerDay)} flights/day` },
      { label: 'Flights per drone', value: `${fmt(e.flightsPerDronePerDay, 1)} / day`, sub: `${fmt(e.specimensPerDay)} specimens/day across ${e.n} drones` },
      { label: 'Avg distance pickup → lab', value: `${fmt(avgDist, 1)} km`, sub: `straight line, specimen-weighted · flown × ${p.detourFactor} detour` },
      { label: 'Drones needed in the air', value: `${fmt(needAvg, 1)} avg`, sub: `peak ${fmt(needPeak, 1)} at ${hhmm(p.startHour * 60 + peakH * 60)} · from hourly demand ÷ flights per drone-hour` },
    ]);

    // Service level and weather
    const courierLead = x.courierLeadMin;
    const cc = best.courier;
    $('kpi-svc').innerHTML = kpiHtml([
      {
        label: 'Specimens on time', value: `${fmt(e.onTimePct, 1)}%`, cls: e.onTimePct >= p.targetPct ? 'good' : 'bad',
        sub: `within ${p.promiseMin} min · violation rate ${fmt(e.violationPct, 1)}% · ${fmt(e.retainedPerDay, 1)} remain at origin + ${fmt(e.failedPerDay, 1)} failed/day · courier ≈ ${fmt(cc.onTimePct)}%`,
      },
      {
        label: 'Drone delivery success', value: `${fmt(e.successPct, 2)}%`, cls: e.successPct >= cc.successPct ? 'good' : 'bad',
        sub: `${fmt(e.failedPerDay, 1)} failed specimens/day (${fmt(e.failedFlightsPerDay, 2)} flights) · daily rate ${fmt(e.successDayMinPct, 1)}–${fmt(e.successDayMaxPct, 1)}%`,
      },
      {
        label: 'Courier delivery success', value: `${fmt(cc.successPct, 2)}%`, cls: cc.successPct > e.successPct ? 'good' : 'bad',
        sub: `${fmt(cc.failedPerDay, 1)} failed specimens/day · worst 1 day in 10: ${fmt(cc.successP10Pct, 1)}% · worst day ${fmt(cc.successDayMinPct, 1)}% (traffic)`,
      },
      {
        label: p.goalType === 'ontime' ? (e.serviceUsesClearDays ? 'Service goal (clear days)' : 'Service goal (all simulated days)') : `Drone at pickup within ${p.targetWait} min`,
        value: `${fmt(e.pctWithin, 1)}%`, cls: e.pctWithin >= p.targetPct ? 'good' : 'bad',
        sub: `goal ${p.targetPct}% · 95th pct pickup wait ${fmt(e.p95Wait, 1)} min`,
      },
      {
        label: 'Weather-affected days', value: `${fmt(x.weatherDays)} / yr`,
        sub: e.weatherDaysSimulated ? `on-time ${fmt(e.onTimeWeatherPct, 1)}% on those days vs ${fmt(e.onTimeClearPct, 1)}% clear` : 'no weather days simulated',
      },
      {
        label: 'Specimen collected → delivered', value: `${fmt(e.avgTransitMin)} min`,
        sub: isFinite(courierLead) ? `courier ≈ ${fmt(courierLead)} min · includes estimated road travel, waiting and handling · ${fmt(courierLead - e.avgTransitMin)} min difference` : 'average, includes batching and waiting for a drone',
      },
    ]);

    // Expenses
    const capMidN = p.existingDocksCapex ? midN : 0;
    $('kpi-exp').innerHTML = kpiHtml([
      {
        label: 'Capital expenses', value: money(x.capex),
        sub: `${e.n} drones ${kmoney(x.capDrones)} + spare packs ${kmoney(x.capSpares)} + ${best.padSites} facility pads ${kmoney(x.capPads)}${capMidN ? ` + ${capMidN} midpoint dock${capMidN === 1 ? '' : 's'} ${kmoney(x.capMidDocks)}` : ''}`,
      },
      { label: 'Variable cost per flight (c_v)', value: money2(x.variablePerFlight), sub: `${money(x.annual.variable)} / yr · energy, battery wear, maintenance` },
      { label: 'Fixed cost per drone-hour (c_F)', value: money2(x.fixedPerDroneHr), sub: 'drone capital, insurance, service, repairs, pilots' },
      { label: 'Total operating costs', value: `${money(x.opex)} / yr`, sub: `${money2(x.opexPerSpecimen)} per specimen · ${x.pilots} remote pilot${x.pilots === 1 ? '' : 's'}` },
      { label: 'Fixed operating costs (TC_o)', value: `${kmoney(x.TCo)} / yr`, sub: `incl. ${kmoney(x.capRecovery)} / yr equivalent capital` },
      { label: 'Service penalties', value: `${money(x.penaltyYr)} / yr`, sub: `late ${money(x.penalties.delay)} · lost ${money(x.penalties.lost)} · failed deliveries ${money(x.penalties.failed)} (courier would pay ${money(cc.parts.penalties * p.daysPerYear)})` },
      { label: 'Overhead', value: `${money(x.overheadYr)} / yr`, sub: x.overheadYr ? `${money2(x.overheadPerSpecimen)} per specimen · staff, rent and other costs outside capex and operations` : 'none entered · add the operator’s other costs in the Overhead cost input' },
    ]);

    // Pricing and break-even
    const priceName = priceLabel(p);
    const priceNote = `at ${priceName} ${money2(x.price)}/specimen`;
    const beGood = x.breakEven <= x.courierPerSpecimen;
    const rc = x.routes.filter((q) => q.specimensPerDay > 0 && isFinite(q.breakEven));
    const rMin = rc.length ? Math.min(...rc.map((q) => q.breakEven)) : NaN;
    const rMax = rc.length ? Math.max(...rc.map((q) => q.breakEven)) : NaN;
    $('kpi-be').innerHTML = kpiHtml([
      { hero: true, label: 'Flat break-even price per specimen (p_F)', value: money2(x.breakEven), sub: `courier costs ${money2(x.courierPerSpecimen)}/specimen · ${beGood ? 'drones are cheaper' : 'courier is cheaper'}` },
      { label: 'Break-even per flight / per hour', value: `${money2(x.breakEvenPerFlight)} · ${money(x.breakEvenPerHour)}`, cls: 'small-v', sub: `per flight (${fmt(e.specimensPerFlight, 1)} specimens) · per hour of service across the network` },
      { label: 'Calculated charge by route (p_C)', value: rc.length ? `${money2(rMin)}–${money2(rMax)}` : '–', cls: 'small-v', sub: 'break-even per specimen on each route, before markup' },
      { label: 'Average base price charged', value: money2(x.price), sub: `per specimen delivered, ${priceName}` },
      {
        label: 'Courier cost per specimen', value: money2(x.courierPerSpecimen),
        sub: `${money(cc.perDay)}/day · ${fmt(cc.runsPerDay)} scheduled runs · ${fmt(cc.retainedPerDay)} specimens remain at origin`,
      },
      { label: 'Drone cost per specimen', value: money2(x.costPerSpecimen), sub: `capital + operating + penalties${x.overheadYr ? ' + overhead' : ''} · ${fmt(e.specimensPerDay)} specimens/day delivered` },
    ]);

    // Profit and returns
    $('kpi-profit').innerHTML = kpiHtml([
      { label: `${x.years}-year NPV`, value: kmoney(x.npv), cls: x.npv >= 0 ? 'good' : 'bad', sub: `${priceNote} · ${p.discountPct}% discount rate` },
      { label: `ROI on capital (${x.years} yrs)`, value: `${fmt(x.roi * 100)}%`, cls: x.roi >= 0 ? 'good' : 'bad', sub: `on total cost: ${fmt(x.roiTotal * 100)}%` },
      { label: 'Break-even point', value: isFinite(x.payback) ? `${fmt(x.payback, 1)} yrs` : 'never', cls: isFinite(x.payback) && x.payback <= x.years ? 'good' : 'bad', sub: isFinite(x.discPayback) ? `discounted: ${fmt(x.discPayback, 1)} yrs` : 'not within the investment period, discounted' },
      { label: 'Expected net profit per day', value: money(x.profitPerDay), cls: x.profitPerDay >= 0 ? 'good' : 'bad', sub: `after capital recovery · operating cash ${money(x.netPerDay)}/day` },
      { label: 'Expected total profit (T_p)', value: `${kmoney(x.Tp)} / yr`, cls: x.Tp >= 0 ? 'good' : 'bad', sub: `revenue ${kmoney(x.revenue)} − TC_o − TC_e ${kmoney(x.TCe)} − penalties${x.overheadYr ? ` − overhead ${kmoney(x.overheadYr)}` : ''}` },
      { label: `${x.years}-year delivered volume`, value: `${fmt(x.volumeHorizon)}`, cls: 'small-v', sub: `specimens · ${fmt(x.specimensYr)} / yr` },
    ]);

    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    Chart.defaults.color = '#666';

    // Cumulative cash flow
    if (cashChart) cashChart.destroy();
    const yrs = x.cum.map((_, i) => (i === 0 ? 'Start' : `Yr ${i}`));
    $('cash-sub').textContent = `${money(x.net)} net per year ${priceNote}`;
    cashChart = new Chart($('cash-chart'), {
      type: 'bar',
      data: {
        labels: yrs,
        datasets: [
          { type: 'line', label: 'Discounted (NPV)', data: x.cumDisc, borderColor: C.blue, backgroundColor: C.blue, pointRadius: 3, borderWidth: 2, tension: 0.2 },
          { label: 'Cumulative cash', data: x.cum, backgroundColor: x.cum.map((v) => (v >= 0 ? C.green : '#9a9a9a')), borderRadius: 3, maxBarThickness: 36 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        scales: { x: { grid: { display: false } }, y: { grid: { color: C.rule }, ticks: { callback: (v) => kmoney(v) } } },
        plugins: { legend: { labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${money(c.parsed.y)}` } } },
      },
    });

    // Annual operating cost breakdown (plus penalties)
    if (costChart) costChart.destroy();
    const parts = [
      ['Remote pilots', x.annual.staff, C.gray],
      ['Maintenance', x.variableParts.maintenance, C.blue],
      ['Battery wear', x.variableParts.batteryWear, C.blue],
      ['Energy', x.variableParts.energy, C.blue],
      ['Scheduled service', x.annual.service, '#9a9a9a'],
      ['Unplanned repairs', x.annual.repairs, '#9a9a9a'],
      ['Drone insurance', x.annual.insurance, '#9a9a9a'],
      ['Pad / dock upkeep', x.annual.dockUpkeep, '#9a9a9a'],
      ['Late penalties', x.penalties.delay, C.red],
      ['Lost specimens', x.penalties.lost, C.red],
      ['Failed deliveries', x.penalties.failed, C.red],
      ...(x.overheadYr ? [['Overhead', x.overheadYr, C.ink]] : []),
    ];
    $('cost-sub').textContent = `${money(x.opex)} / yr operating + ${money(x.penaltyYr)} penalties${x.overheadYr ? ` + ${money(x.overheadYr)} overhead` : ''}`;
    costChart = new Chart($('cost-chart'), {
      type: 'bar',
      data: {
        labels: parts.map((q) => q[0]),
        datasets: [{ label: '$ / yr', data: parts.map((q) => q[1]), backgroundColor: parts.map((q) => q[2]), borderRadius: 3, maxBarThickness: 18 }],
      },
      options: {
        indexAxis: 'y', responsive: true, maintainAspectRatio: false,
        scales: { x: { grid: { color: C.rule }, ticks: { callback: (v) => kmoney(v) } }, y: { grid: { display: false } } },
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${money(c.parsed.x)} / yr (${fmt((100 * c.parsed.x) / (x.opex + x.penaltyYr + (x.overheadYr || 0)))}%)` } } },
      },
    });

    // Workload through the day
    if (workChart) workChart.destroy();
    const hours = e.hourlyBusy.map((_, h) => hhmm(p.startHour * 60 + h * 60).replace(':00', ''));
    $('work-sub').textContent = `peak Q_t ${fmt(Math.max(0, ...e.queueWork), 2)} · fleet ${e.n}`;
    workChart = new Chart($('work-chart'), {
      type: 'bar',
      data: {
        labels: hours,
        datasets: [
          { label: 'Drones busy (simulated)', data: e.hourlyBusy, backgroundColor: C.lightBlue, borderRadius: 3, maxBarThickness: 28, yAxisID: 'y', order: 3 },
          { type: 'line', label: 'Drones needed (analytic)', data: e.needHourly, borderColor: C.ink, backgroundColor: C.ink, pointRadius: 2.5, borderWidth: 2, tension: 0.25, yAxisID: 'y', order: 1 },
          { type: 'line', label: 'Queue workload Q_t', data: e.queueWork, borderColor: C.red, backgroundColor: C.red, borderDash: [5, 4], pointRadius: 2, borderWidth: 1.5, tension: 0.25, yAxisID: 'y2', order: 2 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: {
          x: { grid: { display: false } },
          y: { beginAtZero: true, title: { display: true, text: 'Drones' }, grid: { color: C.rule } },
          y2: { beginAtZero: true, position: 'right', title: { display: true, text: 'Q_t (workload units)' }, grid: { display: false } },
        },
        plugins: { legend: { labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 2)}` } } },
      },
    });

    // Calculated charge per route (with any relay stops on the way)
    const nodes = best.ctx.nodes;
    x.routes.forEach((q, i) => {
      const ri = best.ctx.routes[i];
      q.stops = ri.stops;
      q.via = ri.path ? ri.path.slice(1, -1).map((k) => nodes[k].name).join(', ') : '';
    });
    const rrows = x.routes
      .filter((q) => q.flightsPerDay > 0 || !q.feasible)
      .sort((a, b) => (b.breakEven || 0) - (a.breakEven || 0))
      .map((q) => `<tr>
        <td>${esc(fac[q.o].name)} → ${esc(fac[q.d].name)}</td>
        <td>${fmt(q.straightKm, 1)} km</td>
        <td>${fmt(q.specimensPerDay, 1)}</td>
        <td>${fmt(q.flightsPerDay, 1)}</td>
        <td>${q.feasible ? fmt(q.onTimePct, 1) + '%' : 'out of range'}</td>
        <td>${q.feasible ? (q.stops ? `${q.stops} (${esc(q.via)})` : 'direct') : '–'}</td>
        <td>${money2(q.breakEven)}</td>
        <td>${p.pricing === 'route' ? money2(q.price) : money2(x.price)}</td></tr>`)
      .join('');
    $('route-sub').textContent = `flat break-even ${money2(x.breakEven)}/specimen · ${p.pricing === 'route' ? 'charging per route' : 'charging a flat price'}`;
    $('route-table').innerHTML = `<thead><tr><th>Route</th><th>Distance</th><th>Specimens/day</th><th>Flights/day</th><th>On time</th><th>Recharge stops</th><th>Charge / specimen</th><th>Price / specimen</th></tr></thead><tbody>${rrows}</tbody>`;

    // Fleet vs service and break-even
    const sw = best.sweep;
    if (fleetChart) fleetChart.destroy();
    fleetChart = new Chart($('fleet-chart'), {
      type: 'line',
      data: {
        labels: sw.map((q) => q.n),
        datasets: [
          {
            label: p.goalType === 'ontime' ? (e.serviceUsesClearDays ? '% specimens on time (clear days)' : '% specimens on time (all simulated days)') : `% flights with drone at pickup ≤ ${p.targetWait} min`, data: sw.map((q) => ({ x: q.n, y: q.pctWithin })), yAxisID: 'y', borderColor: C.ink, backgroundColor: C.ink, tension: 0.25,
            pointRadius: sw.map((q) => (q.n === e.n ? 6 : 2.5)), pointBackgroundColor: sw.map((q) => (q.n === e.n ? C.green : C.ink)), borderWidth: 2,
          },
          { label: `Goal ${p.targetPct}%`, data: sw.map((q) => ({ x: q.n, y: p.targetPct })), yAxisID: 'y', borderColor: C.red, borderDash: [5, 4], pointRadius: 0, borderWidth: 1.25 },
          { label: 'Break-even $/specimen', data: sw.map((q) => ({ x: q.n, y: q.econ.breakEven })), yAxisID: 'y2', borderColor: C.blue, backgroundColor: C.blue, tension: 0.25, pointRadius: 2.5, borderWidth: 2 },
          { label: 'Courier $/specimen', data: sw.map((q) => ({ x: q.n, y: x.courierPerSpecimen })), yAxisID: 'y2', borderColor: C.amber, borderDash: [5, 4], pointRadius: 0, borderWidth: 1.25 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: {
          x: { type: 'linear', title: { display: true, text: 'Drones in fleet' }, grid: { display: false } },
          y: { min: 0, max: 100, position: 'left', ticks: { callback: (v) => v + '%' }, grid: { color: C.rule } },
          y2: { position: 'right', beginAtZero: true, ticks: { callback: (v) => '$' + v }, grid: { display: false } },
        },
        plugins: {
          legend: { labels: { boxWidth: 12, boxHeight: 2 } },
          tooltip: { callbacks: { label: (c) => (c.dataset.yAxisID === 'y2' ? `${c.dataset.label}: ${money2(c.parsed.y)}` : `${c.dataset.label}: ${fmt(c.parsed.y, 1)}%`) } },
        },
      },
    });
    $('fleet-note').textContent = best.fixed
      ? `Fleet fixed at ${e.n} drones. The curve shows what other fleet sizes would deliver.`
      : met
        ? `${e.n} drones is the smallest fleet that meets the service goal ${serviceDays}. Smaller fleets look cheaper per specimen but leave flights waiting; larger ones add capital, insurance and pilots for little service gain.`
        : 'The goal line was never reached. A plateau means charging capacity or range, not fleet size, is the limit.';

    renderSweep();
    setupReplay();
  }

  /* ---------------- Demand sweep results ---------------- */
  let sweepChart = null;
  function priceLabel(p) {
    return { courier: 'courier-matched', custom: 'custom flat', costplus: `break-even + ${p.markupPct}%`, route: `per-route + ${p.markupPct}%` }[p.pricing] || '';
  }

  // Sweep inputs live in the results card; they don't make the main run stale.
  [['sweep-min', 'sweepMin'], ['sweep-max', 'sweepMax'], ['sweep-steps', 'sweepSteps'], ['sweep-price', 'sweepPrice']].forEach(([id, k]) => {
    const el = $(id);
    el.value = state.params[k] != null ? state.params[k] : '';
    el.addEventListener('change', () => {
      state.params[k] = Number(el.value) || 0;
      save();
      if (k === 'sweepPrice' && sweepRes) renderSweep();
    });
  });
  function syncSweepInputs() {
    [['sweep-min', 'sweepMin'], ['sweep-max', 'sweepMax'], ['sweep-steps', 'sweepSteps'], ['sweep-price', 'sweepPrice']].forEach(([id, k]) => { $(id).value = state.params[k] != null ? state.params[k] : ''; });
  }

  function renderSweep() {
    if (!sweepRes) {
      $('sweep-body').hidden = true;
      $('sweep-sub').textContent = 'Reruns the fleet search at several total demand levels, keeping each facility’s share.';
      return;
    }
    $('sweep-body').hidden = false;
    const { pts, p, reps } = sweepRes;
    const target = Number(state.params.sweepPrice) || 0;
    $('sweep-sub').textContent = `${pts.length} demand levels · ${reps} simulated days each · ${priceLabel(p)} pricing`;
    const lo = fmt(pts[0].total), hi = fmt(pts[pts.length - 1].total);
    const say = (c, yes, from, never) => (c ? (c.from ? from : yes(`<b>${fmt(c.at)} specimens/day</b>`)) : never);
    const cheaper = crossing(pts, (q) => q.x.courierPerSpecimen - q.x.breakEven);
    const profit = crossing(pts, (q) => q.x.npv);
    const atPrice = target > 0 ? crossing(pts, (q) => target - q.x.breakEven) : null;
    const lines = [
      say(cheaper, (v) => `Drones cost less per specimen than the courier above about ${v}.`,
        `Drones cost less per specimen than the courier at every level tested (${lo}–${hi} specimens/day).`,
        `Drones never cost less per specimen than the courier between ${lo} and ${hi} specimens/day.`),
      say(profit, (v) => `With ${priceLabel(p)} pricing, the ${p.years}-year NPV turns positive above about ${v}.`,
        `With ${priceLabel(p)} pricing, the ${p.years}-year NPV is positive at every level tested.`,
        `With ${priceLabel(p)} pricing, the ${p.years}-year NPV stays negative from ${lo} to ${hi} specimens/day.`),
    ];
    if (target > 0) {
      lines.push(say(atPrice, (v) => `Charging ${money2(target)} a specimen breaks even (NPV = 0) above about ${v}.`,
        `Charging ${money2(target)} a specimen breaks even at every level tested.`,
        `Charging ${money2(target)} a specimen doesn’t break even anywhere from ${lo} to ${hi} specimens/day.`));
    }
    $('sweep-answer').innerHTML = lines.map((l) => `<li>${l}</li>`).join('');

    const sl = $('sweep-slider');
    sl.min = '0';
    sl.max = String(pts.length - 1);
    sl.value = String(sweepRes.idx);
    drawSweepChart();
    renderSweepPoint();
  }

  function drawSweepChart() {
    const { pts, p, idx } = sweepRes;
    const target = Number(state.params.sweepPrice) || 0;
    if (sweepChart) sweepChart.destroy();
    const ds = [
      { label: 'Drone break-even $/specimen', data: pts.map((q) => q.x.breakEven), yAxisID: 'y', borderColor: C.blue, backgroundColor: C.blue, tension: 0.25, borderWidth: 2, pointRadius: pts.map((_, i) => (i === idx ? 6 : 2.5)), order: 1 },
      { label: 'Courier $/specimen', data: pts.map((q) => q.x.courierPerSpecimen), yAxisID: 'y', borderColor: C.amber, backgroundColor: C.amber, borderDash: [5, 4], tension: 0.25, borderWidth: 2, pointRadius: pts.map((_, i) => (i === idx ? 6 : 2)), order: 1 },
    ];
    if (p.pricing !== 'courier') ds.push({ label: 'Price charged $/specimen', data: pts.map((q) => q.x.price), yAxisID: 'y', borderColor: C.ink, backgroundColor: C.ink, tension: 0.25, borderWidth: 1.5, pointRadius: 0, order: 1 });
    if (target > 0) ds.push({ label: `Target ${money2(target)}/specimen`, data: pts.map(() => target), yAxisID: 'y', borderColor: C.red, borderDash: [2, 3], borderWidth: 1.25, pointRadius: 0, order: 1 });
    ds.push({ type: 'bar', label: `${p.years}-yr NPV`, data: pts.map((q) => q.x.npv), yAxisID: 'y2', backgroundColor: pts.map((q, i) => (i === idx ? (q.x.npv >= 0 ? C.green : C.red) : q.x.npv >= 0 ? 'rgba(63,157,90,0.28)' : 'rgba(214,69,69,0.22)')), borderRadius: 3, maxBarThickness: 26, order: 3 });
    sweepChart = new Chart($('sweep-chart'), {
      type: 'line',
      data: { labels: pts.map((q) => fmt(q.total)), datasets: ds },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        onClick: (_, els) => { if (els.length) { sweepRes.idx = els[0].index; $('sweep-slider').value = String(sweepRes.idx); drawSweepChart(); renderSweepPoint(); } },
        scales: {
          x: { title: { display: true, text: 'Total demand (specimens/day)' }, grid: { display: false } },
          y: { beginAtZero: true, position: 'left', title: { display: true, text: '$ per specimen' }, ticks: { callback: (v) => '$' + v }, grid: { color: C.rule } },
          y2: { position: 'right', title: { display: true, text: 'NPV' }, ticks: { callback: (v) => kmoney(v) }, grid: { display: false } },
        },
        plugins: {
          legend: { labels: { boxWidth: 12, boxHeight: 2 } },
          tooltip: { callbacks: { label: (c) => (c.dataset.yAxisID === 'y2' ? `${c.dataset.label}: ${kmoney(c.parsed.y)}` : `${c.dataset.label}: ${money2(c.parsed.y)}`) } },
        },
      },
    });
  }

  function renderSweepPoint() {
    const { pts, p, idx } = sweepRes;
    const q = pts[idx], x = q.x, e = q.e, cc = q.courier;
    $('sweep-val').textContent = `${fmt(q.total)} specimens/day`;
    $('kpi-sweep').innerHTML = kpiHtml([
      { label: 'Fleet', value: `${e.n} drones`, cls: q.met ? '' : 'bad', sub: `${q.met ? 'meets' : 'misses'} the service goal · ${fmt(e.flightsPerDay)} flights/day, ${fmt(e.specimensPerFlight, 1)} specimens each` },
      { hero: true, label: 'Drone break-even per specimen', value: money2(x.breakEven), sub: `${money2(x.breakEvenPerFlight)}/flight · ${money(x.breakEvenPerHour)}/hr of service` },
      { label: 'Courier per specimen', value: money2(x.courierPerSpecimen), cls: x.breakEven <= x.courierPerSpecimen ? 'good' : 'bad', sub: `${fmt(cc.runsPerDay)} runs/day · ${fmt(cc.successPct, 1)}% success · ${x.breakEven <= x.courierPerSpecimen ? 'drones are cheaper' : 'courier is cheaper'}` },
      { label: 'Price charged per specimen', value: money2(x.price), sub: priceLabel(p) },
      { label: `${x.years}-year NPV`, value: kmoney(x.npv), cls: x.npv >= 0 ? 'good' : 'bad', sub: `ROI on capital ${fmt(x.roi * 100)}% · payback ${isFinite(x.payback) ? fmt(x.payback, 1) + ' yrs' : 'never'}` },
      { label: 'Net profit per day', value: money(x.profitPerDay), cls: x.profitPerDay >= 0 ? 'good' : 'bad', sub: `after capital recovery · specimens on time ${fmt(e.onTimePct, 1)}% vs courier ≈ ${fmt(cc.onTimePct)}%` },
    ]);
  }

  $('sweep-slider').addEventListener('input', (ev) => {
    if (!sweepRes) return;
    sweepRes.idx = Number(ev.target.value);
    drawSweepChart();
    renderSweepPoint();
  });
  $('sweep-apply').addEventListener('click', () => {
    if (!sweepRes || running) return;
    setTotalDemand(sweepRes.pts[sweepRes.idx].total);
    changed();
    run();
  });

  /* ---------------- Replay ---------------- */
  let rp = null;
  let raf = null;
  const replayHud = $('replay-hud');
  let hudDrag = null;
  function moveReplayHud(left, top) {
    const bounds = replayHud.parentElement.getBoundingClientRect();
    const hud = replayHud.getBoundingClientRect();
    replayHud.style.left = `${Math.max(0, Math.min(bounds.width - hud.width, left))}px`;
    replayHud.style.top = `${Math.max(0, Math.min(bounds.height - hud.height, top))}px`;
    replayHud.style.right = 'auto';
    replayHud.style.bottom = 'auto';
  }
  replayHud.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    const hud = replayHud.getBoundingClientRect();
    const bounds = replayHud.parentElement.getBoundingClientRect();
    hudDrag = { x: event.clientX, y: event.clientY, left: hud.left - bounds.left, top: hud.top - bounds.top };
    replayHud.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  replayHud.addEventListener('pointermove', (event) => {
    if (hudDrag) moveReplayHud(hudDrag.left + event.clientX - hudDrag.x, hudDrag.top + event.clientY - hudDrag.y);
  });
  replayHud.addEventListener('pointerup', () => { hudDrag = null; });
  replayHud.addEventListener('pointercancel', () => { hudDrag = null; });
  replayHud.addEventListener('keydown', (event) => {
    const offsets = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
    if (!offsets[event.key]) return;
    const hud = replayHud.getBoundingClientRect();
    const bounds = replayHud.parentElement.getBoundingClientRect();
    moveReplayHud(hud.left - bounds.left + offsets[event.key][0], hud.top - bounds.top + offsets[event.key][1]);
    event.preventDefault();
  });

  function setupReplay(replayResult = result) {
    stopReplay();
    const { replay, best, p, fac } = replayResult;
    const nodes = best.ctx.nodes;
    const missions = replay.missions;
    const byDrone = replay.drones.map(() => []);
    missions.forEach((m) => byDrone[m.drone].push(m));
    const t0 = p.startHour * 60;
    const t1 = Math.max(p.endHour * 60, ...missions.map((m) => m.tr));
    layers.drones.clearLayers();
    const markers = replay.drones.map(() =>
      L.circleMarker([0, 0], { radius: 6, weight: 1.5, color: '#fff', fillOpacity: 1, fillColor: '#9a9a9a' }).addTo(layers.drones)
    );
    rp = { t: t0, t0, t1, byDrone, markers, nodes, fac, missions, journey: !!best.ctx.journey, starts: replay.drones.map((d) => d.start), playing: false };
    const sl = $('time-slider');
    sl.min = t0; sl.max = t1; sl.value = t0;
    const dl = missions.filter((m) => m.kind === 'delivery');
    const final = rp.journey ? dl.filter((m) => m.stage === 'final') : dl;
    $('replay-sub').textContent = `${replay.drones.length} drones · ${dl.length} flights · ${final.filter((m) => !m.failed).reduce((a, m) => a + m.n, 0)} specimens to ${rp.journey ? 'airport' : 'destination'}`;
    $('replay-title').textContent = rp.journey ? 'Connected journey replay: one simulated drone day' : 'Network replay: one simulated day of drone flights';
    $('replay-hud').hidden = true;
    $('replay-bar').hidden = false;
    document.querySelector('.main').classList.add('has-replay');
    drawFrame();
  }

  const lerp = (a, b, f) => [a.lat + (b.lat - a.lat) * f, a.lng + (b.lng - a.lng) * f];
  const frac = (t, a, b) => (b > a ? Math.min(1, Math.max(0, (t - a) / (b - a))) : 1);

  // Where drone i is at time t: flying a leg, on the ground at a site (loading,
  // unloading or recharging at a relay stop), or parked at a site.
  function droneState(i, t) {
    const ms = rp.byDrone[i];
    const N = rp.nodes;
    let at = rp.starts[i];
    for (const m of ms) {
      if (t < m.t0) break;
      if (t < m.tr) {
        const s = m.kind === 'reposition' ? 'returning' : t < m.tp ? 'to-pickup' : 'loaded';
        let pos = N[m.from];
        for (const g of m.segs) {
          if (t < g.t0) break;
          if (t < g.t1) return { pos: lerp(N[g.a], N[g.b], frac(t, g.t0, g.t1)), s };
          pos = N[g.b];
        }
        return { pos: [pos.lat, pos.lng], s };
      }
      at = m.to;
    }
    return { pos: [N[at].lat, N[at].lng], s: 'parked' };
  }

  const COLORS = { 'to-pickup': '#f0b429', loaded: '#3f9d5a', returning: '#2f6fdb', parked: '#9a9a9a' };

  function drawFrame() {
    if (!rp) return;
    const t = rp.t;
    const counts = { 'to-pickup': 0, loaded: 0, returning: 0, parked: 0 };
    rp.markers.forEach((mk, i) => {
      const st = droneState(i, t);
      counts[st.s]++;
      mk.setLatLng(st.pos);
      mk.setStyle({ fillColor: COLORS[st.s], radius: st.s === 'parked' ? 4.5 : 6.5 });
    });
    // waiting requests per facility
    const waiting = {};
    let waitingTotal = 0;
    rp.missions.forEach((m) => {
      if (m.kind === 'delivery' && m.req <= t && t < m.tp) { waiting[m.o] = (waiting[m.o] || 0) + m.n; waitingTotal += m.n; }
    });
    rp.fac.forEach((f, i) => {
      const mk = facMarkers[f.id];
      const el = mk && mk.getElement() && mk.getElement().querySelector('.fac-pin');
      if (!el) return;
      const q = waiting[i] || 0;
      el.classList.toggle('wait', q > 0);
      el.dataset.q = q ? String(q) : '';
    });
    const done = rp.missions.reduce((a, m) => a + (m.kind === 'delivery' && (!rp.journey || m.stage === 'final') && !m.failed && m.txd <= t ? m.n : 0), 0);
    const failedSoFar = rp.missions.reduce((a, m) => a + (m.kind === 'delivery' && m.failed && m.txd <= t ? m.n : 0), 0);
    $('clock').textContent = hhmm(t);
    $('time-slider').value = t;
    replayHud.innerHTML = `<span class="hud-hint">Drag to move</span><b>${hhmm(t)}</b>${counts['to-pickup'] + counts.loaded + counts.returning} flying · ${counts.parked} parked<br>${waitingTotal} specimen${waitingTotal === 1 ? '' : 's'} on assigned flights waiting for pickup<br>${done} specimen${done === 1 ? '' : 's'} ${rp.journey ? 'delivered to airport' : 'delivered'} so far${failedSoFar ? ` · ${failedSoFar} failed` : ''}`;
  }

  function clearWaitBadges() {
    Object.values(facMarkers).forEach((mk) => {
      const el = mk.getElement() && mk.getElement().querySelector('.fac-pin');
      if (el) { el.classList.remove('wait'); el.dataset.q = ''; }
    });
  }

  function stopReplay() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    if (rp) rp.playing = false;
    $('play-btn').textContent = 'Play';
  }

  function play() {
    if (!rp) return;
    if (rp.playing) { stopReplay(); return; }
    if (rp.t >= rp.t1) rp.t = rp.t0;
    rp.playing = true;
    replayHud.hidden = false;
    $('play-btn').textContent = 'Pause';
    let last = performance.now();
    const step = (now) => {
      if (!rp || !rp.playing) return;
      const dt = (now - last) / 1000;
      last = now;
      rp.t = Math.min(rp.t1, rp.t + dt * Number($('speed-select').value));
      drawFrame();
      if (rp.t >= rp.t1) { stopReplay(); return; }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  $('play-btn').addEventListener('click', play);
  $('time-slider').addEventListener('input', (e) => { if (!rp) return; rp.t = Number(e.target.value); drawFrame(); });

  /* ---------------- Optimal break-even metrics and shared controls ---------------- */
  // Bottom line for an investor: the drone break-even price per specimen (the price at
  // which NPV = 0, the same figure as p_F in Advanced Analytics) against the courier's
  // break-even price per specimen (what the courier costs, failure penalties included).
  // The difference is the cost saved per specimen. NPV, ROI and payback price every
  // specimen at the courier's rate.
  function investorNumbers(x, p) {
    const Y = x.years;
    const r = (Number(p.discountPct) || 0) / 100;
    let annuity = 0;
    for (let t = 1; t <= Y; t++) annuity += 1 / (1 + r) ** t;
    // Rounded to cents so the headline arithmetic adds up exactly as displayed.
    const r2 = (q) => Math.round(q * 100) / 100;
    const be = r2(x.breakEven), cp = r2(x.courierPerSpecimen), price = r2(x.price);
    const netYr = cp * x.specimensYr - x.opex - x.penaltyYr - (x.overheadYr || 0);
    return {
      Y, be, cp, price, saved: r2(cp - be), netYr, netMo: netYr / 12, capex: x.capex,
      npv: -x.capex + netYr * annuity,
      roi: x.capex ? (netYr * Y - x.capex) / x.capex : NaN,
      paybackMo: netYr > 0 ? x.capex / (netYr / 12) : Infinity,
    };
  }

  function setStatus(text, busy) {
    const el = $('tb-status');
    el.textContent = text;
    el.classList.toggle('busy', !!busy);
    $('view-investor').classList.toggle('inv-loading', !!busy && !!result);
  }
  function invError(msg) {
    const el = $('inv-error');
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  const infoTip = (tip, cls = '') => `<span class="info ${cls}" tabindex="0" role="note" data-tip="${esc(tip)}">i</span>`;
  function tileHtml(t) {
    return `<div class="inv-tile" ${t.id ? `id="${t.id}"` : ''}>
      <div class="t-label"><span>${esc(t.label)}</span>${infoTip(t.tip, 'tip-left')}</div>
      <div class="t-value ${t.cls || ''}">${esc(t.value)}</div>
      <div class="t-sub">${esc(t.sub)}</div></div>`;
  }

  let invChart = null;
  let throughputChart = null;
  let storyCostChart = null;
  let deliveryTimeChart = null;
  let deliveryCoverageChart = null;
  let routeTimeChart = null;
  let volumeCostChart = null;
  function renderThroughput(best, p) {
    const e = best.pick;
    const sweep = best.sweep;
    const hybrid = best.hybrid;
    const hybridSites = $('hybrid-sites');
    const origins = [...new Set(best.ctx.routes.map((r) => r.o))];
    hybridSites.innerHTML = origins.map((i) => {
      const f = best.ctx.facilities[i];
      return `<label><input type="checkbox" data-hybrid-site="${esc(f.id)}" ${state.hybridDroneSites.includes(f.id) ? 'checked' : ''} /> ${esc(f.name)}</label>`;
    }).join('');
    hybridSites.querySelectorAll('[data-hybrid-site]').forEach((input) => input.addEventListener('change', () => {
      const id = input.dataset.hybridSite;
      state.hybridDroneSites = state.hybridDroneSites.filter((s) => s !== id);
      if (input.checked) state.hybridDroneSites.push(id);
      changed(true);
    }));
    const rows = [
      ['All ground', 0, best.courier.specimensPerDay, best.courier.retainedPerDay, best.courier.failedPerDay, best.courier.perSpecimen, best.courier.onTimePct],
      ['Hybrid', hybrid.drone ? hybrid.drone.specimensPerDay : 0, hybrid.ground.specimensPerDay, hybrid.retained, hybrid.failed, hybrid.perSpecimen, hybrid.onTimePct],
      ['All drone', e.specimensPerDay, 0, e.retainedPerDay, e.failedPerDay, e.econ.costPerSpecimen, e.onTimePct],
    ];
    $('hybrid-table').innerHTML = '<thead><tr><th>Operation</th><th>Drone specimens/day</th><th>Ground specimens/day</th><th>Remain at origin/day</th><th>Failed/day</th><th>Within promise</th><th>Cost/delivered specimen</th></tr></thead><tbody>' + rows.map((r) =>
      `<tr><th scope="row">${r[0]}</th><td>${fmt(r[1], 1)}</td><td>${fmt(r[2], 1)}</td><td>${fmt(r[3], 1)}</td><td>${fmt(r[4], 1)}</td><td>${fmt(r[6], 1)}%</td><td>${p.courierRate == null && r[0] !== 'All drone' ? 'Not entered' : money2(r[5])}</td></tr>`).join('') + '</tbody>';
    const ground = best.courier;
    const ds = hybrid.drone ? hybrid.drone.specimensPerDay : 0;
    const weightedLead = hybrid.delivered ? ((ds ? ds * hybrid.drone.avgTransitMin : 0) + (hybrid.ground.specimensPerDay ? hybrid.ground.specimensPerDay * hybrid.ground.leadMin : 0)) / hybrid.delivered : NaN;
    const service = [
      ['All ground', ground.specimensPerDay, ground.retainedPerDay, ground.failedPerDay, ground.leadMin, ground.onTimePct],
      ['Hybrid', hybrid.delivered, hybrid.retained, hybrid.failed, weightedLead, hybrid.onTimePct],
      ['All drone', e.specimensPerDay, e.retainedPerDay, e.failedPerDay, e.avgTransitMin, e.onTimePct],
    ];
    $('service-table').innerHTML = '<thead><tr><th>Operation</th><th>Average ready-to-unloaded time</th><th>Within promise</th><th>Delivered/day</th><th>Remain at origin/day</th><th>Failed/day</th></tr></thead><tbody>' + service.map((r) =>
      `<tr><th scope="row">${r[0]}</th><td>${fmt(r[4], 1)} min</td><td>${fmt(r[5], 1)}%</td><td>${fmt(r[1], 1)}</td><td>${fmt(r[2], 1)}</td><td>${fmt(r[3], 1)}</td></tr>`).join('') + '</tbody>';
    if (deliveryTimeChart) deliveryTimeChart.destroy();
    deliveryTimeChart = new Chart($('delivery-time-chart'), {
      type: 'bar', data: { labels: service.map((r) => r[0]), datasets: [{ label: 'Average minutes', data: service.map((r) => isFinite(r[4]) ? r[4] : null), backgroundColor: [C.ink, C.green, C.blue], borderRadius: 4 }] },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, title: { display: true, text: 'Minutes per delivered specimen' } } } },
    });
    if (deliveryCoverageChart) deliveryCoverageChart.destroy();
    deliveryCoverageChart = new Chart($('delivery-coverage-chart'), {
      type: 'bar', data: { labels: service.map((r) => r[0]), datasets: [
        { label: 'Delivered', data: service.map((r) => r[1]), backgroundColor: C.blue },
        { label: 'At origin', data: service.map((r) => r[2]), backgroundColor: C.amber },
        { label: 'Failed', data: service.map((r) => r[3]), backgroundColor: C.red },
      ] },
      options: { responsive: true, maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, title: { display: true, text: 'Specimens per day' } } } },
    });
    const routeData = best.ctx.routes.map((route, i) => ({ route, drone: e.byRoute[i], ground: ground.sites.find((s) => s.i === route.o && s.d === route.d) }));
    if (routeTimeChart) routeTimeChart.destroy();
    routeTimeChart = new Chart($('route-time-chart'), {
      type: 'bar', data: { labels: routeData.map((q) => `${best.ctx.facilities[q.route.o].name} → ${best.ctx.facilities[q.route.d].name}`), datasets: [
        { label: 'Ground', data: routeData.map((q) => q.ground && isFinite(q.ground.avgLeadMin) ? q.ground.avgLeadMin : null), backgroundColor: C.ink },
        { label: 'Drone', data: routeData.map((q) => isFinite(q.drone.avgLeadMin) ? q.drone.avgLeadMin : null), backgroundColor: C.blue },
      ] },
      options: { responsive: true, maintainAspectRatio: false, indexAxis: 'y', scales: { x: { beginAtZero: true, title: { display: true, text: 'Average minutes per delivered specimen' } } } },
    });
    $('volume-summary').textContent = `${fmt(e.n)} drones held constant · ${best.volumePoints.length} demand levels · ${Math.min(Math.max(1, Math.round(Number(p.reps) || 1)), 8)} simulated days per level`;
    if (volumeCostChart) volumeCostChart.destroy();
    const vp = best.volumePoints;
    volumeCostChart = new Chart($('volume-cost-chart'), {
      type: 'line', data: { datasets: [
        { label: 'All ground', borderColor: C.ink, backgroundColor: C.ink, data: vp.map((q) => ({ x: q.ground.specimensPerDay, y: p.courierRate == null ? null : q.ground.perSpecimen, offered: q.offered, retained: q.ground.retainedPerDay })) },
        { label: 'Hybrid', borderColor: C.green, backgroundColor: C.green, data: vp.map((q) => ({ x: q.hybrid.delivered, y: p.courierRate == null ? null : q.hybrid.perSpecimen, offered: q.offered, retained: q.hybrid.retained })) },
        { label: 'All drone', borderColor: C.blue, backgroundColor: C.blue, data: vp.map((q) => ({ x: q.drone.specimensPerDay, y: q.drone.econ.costPerSpecimen, offered: q.offered, retained: q.drone.retainedPerDay })) },
      ].map((d) => Object.assign({ borderWidth: 2, pointRadius: 4, tension: 0 }, d)) },
      options: { responsive: true, maintainAspectRatio: false,
        plugins: { tooltip: { callbacks: { afterLabel: (item) => `Demand input: ${fmt(item.raw.offered)} / day; at origin: ${fmt(item.raw.retained, 1)} / day` } } },
        scales: { x: { type: 'linear', beginAtZero: true, title: { display: true, text: 'Delivered specimens / day' } }, y: { beginAtZero: true, title: { display: true, text: '$ per delivered specimen' }, ticks: { callback: (v) => '$' + v } } } },
    });
    $('throughput-summary').textContent = `${fmt(e.n)} drones: ${fmt(e.flightsPerDay, 1)} trips/day · ${fmt(e.specimensPerDay, 1)} specimens/day · ${fmt(e.retainedPerDay, 1)} remain at origin`;
    const delta = e.econ.costPerSpecimen - best.courier.perSpecimen;
    $('story-comparison').textContent = p.courierRate != null && isFinite(delta)
      ? `${delta === 0 ? 'Drone and vehicle unit costs are equal.' : `Drone delivery is ${money2(Math.abs(delta))} per specimen ${delta > 0 ? 'more expensive' : 'less expensive'} than the modeled vehicle option.`} Drones deliver ${fmt(e.specimensPerDay)} per day; the vehicle model delivers ${fmt(best.courier.specimensPerDay)}.`
      : 'Enter a courier charge to compare unit costs.';
    const keyFleets = new Set([5, 10, 15, 20, 100, e.n]);
    $('story-table').innerHTML = '<thead><tr><th>Drones</th><th>Trips / day</th><th>Specimens / day</th><th>Remain at origin</th><th>Drone cost / specimen</th></tr></thead><tbody>' +
      sweep.filter((q) => keyFleets.has(q.n)).map((q) => `<tr><td>${fmt(q.n)}</td><td>${fmt(q.flightsPerDay, 1)}</td><td>${fmt(q.specimensPerDay, 1)}</td><td>${fmt(q.retainedPerDay, 1)}</td><td>${money2(q.econ.costPerSpecimen)}</td></tr>`).join('') + '</tbody>';
    if (throughputChart) throughputChart.destroy();
    throughputChart = new Chart($('throughput-chart'), {
      type: 'line',
      data: {
        labels: sweep.map((q) => q.n),
        datasets: [
          { label: 'Delivered specimens / day', data: sweep.map((q) => ({ x: q.n, y: q.specimensPerDay })), yAxisID: 'specimens', borderColor: C.blue, backgroundColor: C.blue, borderWidth: 2, pointRadius: sweep.map((q) => q.n === e.n ? 6 : 2) },
          { label: 'Completed trips / day', data: sweep.map((q) => ({ x: q.n, y: q.flightsPerDay })), yAxisID: 'trips', borderColor: C.ink, backgroundColor: C.ink, borderWidth: 2, pointRadius: sweep.map((q) => q.n === e.n ? 6 : 2) },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: {
          x: { type: 'linear', title: { display: true, text: 'Drones in fleet' }, grid: { display: false } },
          specimens: { beginAtZero: true, position: 'left', title: { display: true, text: 'Specimens / day' } },
          trips: { beginAtZero: true, position: 'right', title: { display: true, text: 'Trips / day' }, grid: { display: false } },
        },
      },
    });
    if (storyCostChart) storyCostChart.destroy();
    storyCostChart = new Chart($('story-cost-chart'), {
      type: 'line',
      data: { datasets: [
        { label: 'Drone cost / specimen', data: sweep.map((q) => ({ x: q.n, y: q.econ.costPerSpecimen })), borderColor: C.blue, backgroundColor: C.blue, borderWidth: 2, pointRadius: sweep.map((q) => q.n === e.n ? 6 : 2) },
        { label: 'Hybrid cost / specimen', data: best.hybridSweep.map((q) => ({ x: q.n, y: p.courierRate == null ? null : q.perSpecimen })), borderColor: C.green, backgroundColor: C.green, borderWidth: 2, pointRadius: best.hybridSweep.map((q) => q.n === e.n ? 6 : 2) },
        { label: 'Vehicle cost / specimen', data: sweep.map((q) => ({ x: q.n, y: p.courierRate == null ? null : best.courier.perSpecimen })), borderColor: C.ink, backgroundColor: C.ink, borderWidth: 2, borderDash: [5, 4], pointRadius: 0 },
      ] },
      options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: { x: { type: 'linear', title: { display: true, text: 'Drones in fleet' }, grid: { display: false } },
          y: { beginAtZero: true, title: { display: true, text: '$ / delivered specimen' }, ticks: { callback: (v) => '$' + v } } } },
    });
  }
  function renderInvestor() {
    if (!result) return;
    invError('');
    const { p, best, fac } = result;
    const e = best.pick, x = e.econ;
    const v = investorNumbers(x, p);
    const docks = fac.length;
    const ok = v.saved > 0;
    const scenarioNotice = $('scenario-notice');
    scenarioNotice.hidden = !p.syntheticScenario;
    renderThroughput(best, p);

    if (p.courierRate == null) {
      $('hl-be').textContent = money2(x.costPerSpecimen);
      $('hl-courier').textContent = 'Not entered';
      $('hl-saved').textContent = '–';
      $('hl-saved').className = '';
      $('inv-verdict').className = 'verdict';
      $('inv-verdict').textContent = `${fmt(e.n)} drones · ${docks} sites · ${fmt(e.specimensPerDay)} specimens/day delivered · ${fmt(e.retainedPerDay)} remain at origin. Enter a courier charge to compare costs.`;
      $('inv-tiles').innerHTML = '';
      document.querySelector('.inv-chart').hidden = true;
      $('inv-foot').textContent = 'Synthetic scenario: operating costs, speed, range, service targets and charging time include unverified placeholders. Fixed-wing cost is excluded.';
      return;
    }
    document.querySelector('.inv-chart').hidden = false;

    $('hl-be').textContent = money2(v.be);
    $('hl-courier').textContent = money2(v.cp);
    const m = $('hl-saved');
    m.textContent = money2(v.saved);
    m.className = isFinite(v.saved) ? (ok ? 'good' : 'bad') : '';
    $('inv-verdict').className = 'verdict ' + (ok ? 'good' : 'bad');
    $('inv-verdict').innerHTML = `<span class="v-icon" aria-hidden="true">${ok ? '✓' : '✕'}</span>
      <span>${ok ? 'Drone unit cost is lower in this estimate' : 'Drone unit cost is higher in this estimate'}; delivery coverage may differ</span>
      <span class="v-note">${fmt(e.n)} drones · ${docks} docks · ${fmt(e.specimensPerDay)} specimens/day delivered · ${fmt(e.retainedPerDay)} remain at origin</span>`;

    const payMo = Math.ceil(v.paybackMo);
    $('inv-tiles').innerHTML = [
      { label: `NPV (${v.Y}-year)`, value: kmoney(v.npv), cls: v.npv > 0 ? 'good' : 'bad',
        sub: `What ${v.Y} years of profit are worth today, after the upfront spend.`,
        tip: `Net present value: −upfront investment (${kmoney(v.capex)}) + ${v.Y} years of net cash flow, every specimen priced at the courier's ${money2(v.cp)}, discounted at ${fmt(p.discountPct, 1)}% a year. Above zero means the project beats the cost of money.` },
      { label: 'ROI', value: isFinite(v.roi) ? `${fmt(v.roi * 100)}%` : '–', cls: v.roi > 0 ? 'good' : 'bad',
        sub: `Profit over ${v.Y} years for every dollar invested up front.`,
        tip: `(${v.Y} years of net cash flow − upfront investment) ÷ upfront investment. Net cash flow is ${kmoney(v.netYr)} a year at courier pricing; upfront investment is ${kmoney(v.capex)} for drones, spare batteries and docks.` },
      { label: 'Payback period', value: isFinite(v.paybackMo) ? `${fmt(payMo)} mo` : 'Never', cls: isFinite(v.paybackMo) && v.paybackMo <= v.Y * 12 ? 'good' : 'bad',
        sub: 'Months until we earn back the upfront investment.',
        tip: `Upfront investment ÷ monthly net cash flow (${money(v.netMo)} a month at courier pricing), not discounted.${isFinite(v.paybackMo) && v.paybackMo > v.Y * 12 ? ` That is past the ${v.Y}-year investment period.` : ''}` },
      { id: 'tile-bev', label: 'Breakeven volume', value: '…', cls: 'pending',
        sub: `Specimens per day needed to profit with ${fmt(e.n)} drones and ${docks} docks.`,
        tip: 'The lowest daily volume, spread over the served facilities in their current shares, at which total cost per specimen drops below the courier price per specimen. Each volume is re-simulated with the same drones and docks.' },
    ].map(tileHtml).join('');

    const capNote = `Upfront investment ${kmoney(v.capex)}: drones and spare batteries ${kmoney(x.capDrones + x.capSpares)}, docks ${kmoney(x.capDocks)}.`;
    $('inv-foot').textContent = `${capNote} Drone: ${fmt(e.specimensPerDay)} delivered and ${fmt(e.retainedPerDay)} remain at origin per day. Courier estimate: ${fmt(best.courier.specimensPerDay)} delivered and ${fmt(best.courier.retainedPerDay)} remain at origin per day. Cost comparisons may cover different delivered volumes. Service goal ${best.fixed ? (e.pctWithin >= p.targetPct ? 'met' : 'not met') : best.need !== null ? 'met' : 'not met'} at this fleet size. Full detail is under Advanced Analytics.`;

    drawInvestorChart(v);
  }

  function drawInvestorChart(v) {
    if (invChart) invChart.destroy();
    const green = C.green, red = C.red;
    const capMo = 240;
    let H = v.Y * 12;
    if (isFinite(v.paybackMo) && v.paybackMo > H) H = Math.min(capMo, Math.ceil((v.paybackMo + 6) / 12) * 12);
    const pts = [];
    for (let mo = 0; mo <= H; mo++) pts.push({ x: mo, y: -v.capex + v.netMo * mo });
    const pay = isFinite(v.paybackMo) && v.paybackMo <= H ? v.paybackMo : null;
    if (pay !== null) { pts.push({ x: pay, y: 0 }); pts.sort((a, b) => a.x - b.x); }
    const payLabel = pay !== null ? `Payback: month ${Math.ceil(pay)}` : null;
    $('inv-cash-sub').textContent = `${money(v.netMo)} net per month at courier pricing` +
      (pay === null ? (isFinite(v.paybackMo) ? ` · payback after month ${capMo}` : ' · never pays back') : '');

    const ys = pts.map((q) => q.y);
    const zeroLine = {
      id: 'zeroLine',
      afterDatasetsDraw(chart) {
        const { ctx, chartArea: a, scales } = chart;
        const y0 = scales.y.getPixelForValue(0);
        ctx.save();
        ctx.strokeStyle = '#1a1a1a';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([5, 4]);
        ctx.beginPath(); ctx.moveTo(a.left, y0); ctx.lineTo(a.right, y0); ctx.stroke();
        ctx.setLineDash([]);
        if (pay !== null) {
          const px = scales.x.getPixelForValue(pay);
          ctx.font = `500 12.5px ${Chart.defaults.font.family}`;
          const w = ctx.measureText(payLabel).width;
          let tx = px - w / 2;
          tx = Math.max(a.left + 4, Math.min(a.right - w - 4, tx));
          const ty = y0 - 16;
          ctx.fillStyle = 'rgba(255,255,255,0.92)';
          ctx.fillRect(tx - 6, ty - 13, w + 12, 20);
          ctx.fillStyle = '#1a1a1a';
          ctx.fillText(payLabel, tx, ty + 1);
        }
        ctx.restore();
      },
    };

    invChart = new Chart($('inv-cash-chart'), {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Cumulative cash flow', data: pts, borderWidth: 2, pointRadius: 0, pointHoverRadius: 4, tension: 0,
            pointHoverBackgroundColor: '#1a1a1a',
            segment: { borderColor: (c) => ((c.p0.parsed.y + c.p1.parsed.y) / 2 >= 0 ? green : red) },
            borderColor: red,
            fill: { target: { value: 0 }, above: 'rgba(63,157,90,0.18)', below: 'rgba(214,69,69,0.14)' },
          },
          {
            label: 'Payback', data: pay !== null ? [{ x: pay, y: 0 }] : [], showLine: false, fill: false,
            pointRadius: 6, pointHoverRadius: 7, pointBackgroundColor: '#1a1a1a', pointBorderColor: '#fff', pointBorderWidth: 2,
          },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        scales: {
          x: {
            type: 'linear', min: 0, max: H,
            title: { display: true, text: 'Months since launch' },
            grid: { display: false },
            ticks: { stepSize: H <= 36 ? 3 : H <= 72 ? 6 : 12, callback: (val) => (val % 12 === 0 && val > 0 ? `${val} (yr ${val / 12})` : val) },
          },
          y: {
            suggestedMin: Math.min(0, ...ys), suggestedMax: Math.max(0, ...ys),
            title: { display: true, text: 'Cumulative USD' },
            grid: { color: C.rule }, ticks: { callback: (val) => kmoney(val) },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            filter: (c) => c.datasetIndex === 0,
            callbacks: {
              title: (items) => (items.length ? `Month ${fmt(items[0].parsed.x, Number.isInteger(items[0].parsed.x) ? 0 : 1)}` : ''),
              label: (c) => `Cumulative cash: ${money(c.parsed.y)}`,
            },
          },
        },
      },
      plugins: [zeroLine],
    });
  }

  // Lowest total specimens/day (served facilities keep their shares) where cost per specimen
  // falls below the courier's price, re-simulated with the same drones and docks.
  async function breakevenVolume(gen) {
    const show = (value, cls, sub) => {
      const t = $('tile-bev');
      if (!t || gen !== runGen) return;
      const el = t.querySelector('.t-value');
      el.textContent = value;
      el.className = 't-value ' + (cls || '');
      if (sub) t.querySelector('.t-sub').textContent = sub;
    };
    const { p, best, fac, mids } = result;
    const n = best.pick.n;
    const cur = fac.reduce((a, f) => a + (Number(f.specimens) || 0), 0);
    if (!(cur > 0)) { show('–'); return; }
    const reps = Math.max(2, Math.min(5, Math.round(p.reps) || 5));
    const marginAt = (tot) => {
      const { ctx, econFor } = setupFor(S.scaleDemand(fac, tot), mids, p);
      const x = econFor(S.evaluateFleet(ctx, n, reps, p.targetWait));
      return x.courierPerSpecimen - x.costPerSpecimen;
    };
    const lo = Math.max(1, cur * 0.05), hi = cur * 6, steps = 12;
    const levels = [];
    for (let i = 0; i < steps; i++) levels.push(lo * (hi / lo) ** (i / (steps - 1)));
    const ms = [];
    let k = -1;
    for (let i = 0; i < levels.length; i++) {
      await tick();
      if (gen !== runGen) return;
      ms.push(marginAt(levels[i]));
      if (ms[i] >= 0) { k = i; break; }
    }
    const subNow = (txt) => `${txt} with ${fmt(n)} drones and ${fac.length} docks (now ${fmt(best.pick.specimensPerDay)}/day).`;
    if (k === -1) { show('Not reached', 'bad', subNow(`Still unprofitable at ${fmt(hi)} specimens/day`)); return; }
    if (k === 0) { show(`≤ ${fmt(lo)}/day`, 'good', subNow('Specimens per day needed to profit')); return; }
    let a = levels[k - 1], b = levels[k];
    for (let j = 0; j < 5; j++) {
      await tick();
      if (gen !== runGen) return;
      const mid = (a + b) / 2;
      if (marginAt(mid) >= 0) b = mid; else a = mid;
    }
    show(`${fmt(Math.ceil(b))}/day`, cur >= b ? 'good' : 'bad', subNow('Specimens per day needed to profit'));
  }

  // Docks and drones: one set of inputs shared by both tabs.
  function syncControls() {
    const n = state.facilities.length, p = state.params;
    const dIn = $('ctl-docks'), fIn = $('ctl-drones');
    dIn.min = String(Math.min(2, n)); dIn.max = String(n);
    if (document.activeElement !== dIn) dIn.value = String(docksCount());
    $('ctl-docks-sub').textContent = `of ${n} facilities · ${fmt(servedSpecimens())} specimens/day`;
    const sub = $('ctl-drones-sub');
    const best = result && result.best;
    if (p.fleetMode === 'fixed') {
      if (document.activeElement !== fIn) fIn.value = String(Math.max(1, Math.round(p.fixedDrones) || 1));
      const need = best && best.fixed ? best.need : null;
      const html = (need !== null && need !== undefined ? `Recommended ${need} · ` : best ? 'Fixed fleet · ' : '') +
        '<button class="btn link" id="ctl-auto">Use recommended</button>';
      if (sub.innerHTML !== html) sub.innerHTML = html; // don't swap the link out mid-click
    } else {
      if (document.activeElement !== fIn) fIn.value = best ? String(best.pick.n) : '';
      sub.textContent = !best ? 'Finding recommended…' : best.need !== null ? 'Recommended (meets service goal)' : 'Best found (misses goal)';
    }
    const storyFleet = $('story-fleet');
    const storyValue = p.fleetMode === 'fixed' ? Math.max(1, Math.round(p.fixedDrones) || 1) : best ? best.pick.n : 1;
    storyFleet.max = String(Math.max(100, storyValue));
    if (document.activeElement !== storyFleet) storyFleet.value = String(storyValue);
    $('story-fleet-value').textContent = String(storyValue);
    refreshHints();
  }
  function setDocks(v) {
    const n = state.facilities.length;
    v = Math.round(Number(v));
    if (!isFinite(v)) return syncControls();
    const next = v >= n ? null : Math.max(Math.min(2, n), v);
    if (next === (state.params.docksServed == null ? null : docksCount())) return syncControls();
    state.params.docksServed = next;
    changed();
  }
  function setDrones(v) {
    v = Math.round(Number(v));
    if (!isFinite(v) || v < 1) return syncControls();
    v = Math.min(200, v);
    if (state.params.fleetMode === 'fixed' && Math.round(state.params.fixedDrones) === v) return syncControls();
    state.params.fleetMode = 'fixed';
    state.params.fixedDrones = Math.min(200, v);
    document.querySelectorAll('[data-param="fleetMode"],[data-param="fixedDrones"]').forEach(setInput);
    changed(true);
  }
  $('ctl-docks').addEventListener('change', (e) => setDocks(e.target.value));
  // Delegated, so the link still works if the drones field commits on the same click.
  $('ctl-drones-sub').addEventListener('click', (e) => {
    if (e.target.id !== 'ctl-auto') return;
    state.params.fleetMode = 'auto';
    document.querySelectorAll('[data-param="fleetMode"]').forEach(setInput);
    changed(true);
  });
  $('ctl-drones').addEventListener('change', (e) => setDrones(e.target.value));
  document.querySelectorAll('.st-btn').forEach((b) => b.addEventListener('click', () => {
    const d = Number(b.dataset.d);
    if (b.dataset.step === 'docks') setDocks(docksCount() + d);
    else setDrones((Number($('ctl-drones').value) || (result ? result.best.pick.n : 1)) + d);
  }));

  /* ---------------- Connected clinic-to-airport journey ---------------- */
  let journeyChart = null;
  let lastJourneyMode = null;
  function showJourneyState() {
    $('journey-card').hidden = !state.journey;
    updateJourneyToggle();
    document.querySelectorAll('.legacy-journey').forEach((el) => { el.hidden = !state.journey; });
    const active = !!state.journey;
    if (active !== lastJourneyMode) { $('single-route-details').open = !active; lastJourneyMode = active; }
    if (state.journey) {
      $('journey-demand').value = String(Math.round(totalSpecimens()));
      $('journey-fleet').value = String(result?.best?.pick?.n || Number(state.params.fixedDrones) || 5);
    }
  }
  function renderJourney() {
    showJourneyState();
    if (!state.journey || !result) return;
    try {
      const { fac, mids, p, best } = result;
      const config = { ...state.journey, drones: best.pick.n, reps: Math.min(20, Number(p.reps) || 20) };
      const run = S.journeyModel(fac, mids, p, config), d = run.drone, g = run.ground;
      $('journey-status').textContent = 'Connected journey updated.';
      $('journey-error').hidden = true; $('journey-output').hidden = false;
      const kpi = (name, cost, delivered, clinic, hub, failed, time, trips) =>
        `<div class="story-kpi"><small>${name} · COST PER SPECIMEN TO AIRPORT</small><strong>${money2(cost)}</strong><span>${fmt(delivered, 1)} delivered · ${fmt(clinic, 1)} at clinics · ${fmt(hub, 1)} at hospital · ${fmt(failed, 1)} failed / day</span><span>${isFinite(time) ? fmt(time, 1) + ' min average from readiness to airport' : 'No airport deliveries'} · ${fmt(trips, 1)} trips / day across both legs</span></div>`;
      $('journey-kpis').innerHTML = kpi('DRONE', d.econ.costPerSpecimen, d.specimensPerDay, Math.max(0, d.retainedPerDay - d.retainedAtHospitalPerDay), d.retainedAtHospitalPerDay, d.failedPerDay, d.avgTransitMin, d.flightsPerDay)
        + kpi('GROUND', g.costPerSpecimen, g.delivered, g.retainedClinic, g.retainedHospital, g.failed, g.leadMin, g.trips);
      const demand = fac.reduce((sum, f) => sum + Math.max(0, Number(f.specimens) || 0), 0);
      const levels = [...new Set([0.1, 0.25, 0.5, 0.75, 1, 1.5, 2].map((v) => Math.min(10000, Math.max(1, Math.round(demand * v)))))].sort((a, b) => a - b);
      const samples = levels.map((level) => {
        const r = level === Math.round(demand) ? run : S.journeyModel(S.scaleDemand(fac, level), mids, p, config);
        return { x: r.drone.specimensOfferedPerDay, a: r.drone.econ.costPerSpecimen, b: r.ground.costPerSpecimen,
          drone: r.drone.specimensPerDay, ground: r.ground.delivered };
      });
      if (journeyChart) journeyChart.destroy();
      journeyChart = new Chart($('journey-chart'), { type: 'line', data: { datasets: [
        { label: 'Drone', data: samples.map((s) => ({ x: s.x, y: Number.isFinite(s.a) ? s.a : null, delivered: s.drone })), borderColor: C.blue, backgroundColor: C.blue, pointRadius: 4, borderWidth: 2 },
        { label: 'Ground courier', data: samples.map((s) => ({ x: s.x, y: Number.isFinite(s.b) ? s.b : null, delivered: s.ground })), borderColor: C.ink, backgroundColor: C.ink, pointRadius: 4, borderWidth: 2 },
      ] }, options: { responsive: true, maintainAspectRatio: false, parsing: false,
        scales: { x: { type: 'linear', title: { display: true, text: 'Unique specimens requested per day' } }, y: { beginAtZero: true, title: { display: true, text: 'Cost per specimen delivered to airport ($)' } } },
        plugins: { tooltip: { callbacks: { label: (item) => `${item.dataset.label}: ${money2(item.raw.y)} per delivered specimen; ${fmt(item.raw.delivered, 1)} delivered/day` } } } } });
      const crossings = S.comparisonCrossings(samples), brackets = crossings.filter((c) => c.kind === 'bracket'), ties = crossings.filter((c) => c.kind === 'tie');
      const comparable = samples.filter((s) => Number.isFinite(s.a) && Number.isFinite(s.b));
      $('journey-cutoff').textContent = brackets.length ? `Cost order changes between ${brackets.map((c) => `${fmt(c.from)} and ${fmt(c.to)}`).join('; ')} requested specimens/day.`
        : ties.length ? `Costs match at ${ties.map((c) => fmt(c.x)).join(', ')} tested specimens/day.` : comparable.length < 2 ? 'Too few comparable delivery outcomes to identify a crossover.' : 'No cost crossover found at the tested volumes.';
      setupReplay({ replay: run.replay, best: { ctx: run.ctx }, p, fac });
    } catch (err) {
      $('journey-status').textContent = 'Connected journey needs attention.';
      $('journey-error').hidden = false; $('journey-error').textContent = err.message || String(err);
      $('journey-output').hidden = true;
    }
  }
  $('journey-demand').addEventListener('change', (e) => { setTotalDemand(Math.max(1, Math.min(10000, Number(e.target.value) || 1))); changed(); });
  $('journey-fleet').addEventListener('change', (e) => setDrones(e.target.value));

  /* ---------------- Scenario stories ---------------- */
  const scenarioLayer = L.layerGroup();
  let scenarioChartA = null, scenarioChartB = null, scenarioCutoffChart = null;
  function renderScenarioCutoff(s, cfg, params, urgent) {
    // Hold the selected fleet, payload and route fixed while varying demand or
    // the delivery deadline. Include the current setting as an actual sample.
    const limit = urgent ? 1440 : Math.max(1, Math.min(500, Math.floor(10000 / cfg.payload)));
    const selected = urgent ? cfg.deadline : cfg.trips;
    const values = [...new Set([0.25, 0.5, 0.75, 1, 1.25, 1.5, 2]
      .map((factor) => Math.max(1, Math.min(limit, Math.round(selected * factor))))
      .concat([selected]))].sort((a, b) => a - b);
    const samples = values.map((v) => {
      const run = v === selected ? s : S.storyModel(state.facilities, params, {
        ...cfg, docks: midsForRun(), mode: storyMode, reps: s.reps,
        ...(urgent ? { deadline: v } : { trips: v }),
      });
      return { x: urgent ? v : run.demand, a: urgent ? run.drone.onTimePct : run.drone.costPerSpecimen,
        b: urgent ? run.ground.onTimePct : run.ground.costPerSpecimen, drone: run.drone, ground: run.ground };
    });
    const points = (mode, key) => samples.map((p) => ({ x: p.x, y: Number.isFinite(p[key]) ? p[key] : null,
      delivered: p[mode].delivered, retained: p[mode].retained }));
    if (scenarioCutoffChart) scenarioCutoffChart.destroy();
    scenarioCutoffChart = new Chart($('scenario-cutoff-chart'), {
      type: 'line', data: { datasets: [
        { label: 'Drone', data: points('drone', 'a'), borderColor: C.blue, backgroundColor: C.blue, pointRadius: 4, borderWidth: 2, tension: 0 },
        { label: 'Ground courier', data: points('ground', 'b'), borderColor: C.ink, backgroundColor: C.ink, pointRadius: 4, borderWidth: 2, tension: 0 },
      ] },
      options: { responsive: true, maintainAspectRatio: false, parsing: false,
        scales: { x: { type: 'linear', title: { display: true, text: urgent ? 'Deadline (minutes)' : 'Requested specimens per day' } },
          y: { beginAtZero: true, ...(urgent ? { max: 100 } : {}), title: { display: true, text: urgent ? 'Requests delivered on time (%)' : 'Cost per delivered specimen ($)' } } },
        plugins: { tooltip: { callbacks: { label: (item) => {
          const r = item.raw;
          return `${item.dataset.label}: ${urgent ? `${fmt(r.y, 1)}% on time` : money2(r.y) + ' per delivered specimen'}; ${fmt(r.delivered, 1)} delivered, ${fmt(r.retained, 1)} at origin`;
        } } } } },
    });
    const crossings = S.comparisonCrossings(samples);
    $('scenario-cutoff-title').textContent = urgent ? 'Deadline performance as time allowed changes' : 'Cost per specimen as volume changes';
    $('scenario-cutoff-chart').setAttribute('aria-label', urgent ? 'Percentage delivered on time by deadline for drones and ground couriers' : 'Drone and ground courier cost per delivered specimen at different requested daily volumes');
    $('scenario-cutoff-explanation').textContent = urgent ? `The route, one-payload request, and ${fmt(cfg.drones)}-drone fleet stay fixed. Compare the share of requests delivered within each deadline.` : `The route, payload size, and ${fmt(cfg.drones)}-drone fleet stay fixed. Each point changes the number of requested payloads per day.`;
    if (urgent) {
      const better = samples.find((p) => Number.isFinite(p.a) && Number.isFinite(p.b) && p.a > p.b + 1e-9);
      $('scenario-cutoff-result').textContent = better ? `First tested deadline with a higher drone on-time share: ${fmt(better.x)} minutes.` : 'The drone on-time share is not higher at any tested deadline.';
      $('scenario-cutoff-note').textContent = 'Points are simulated outcomes under the current weather and success assumptions, not measured reliability. One payload is modeled independently of other traffic.';
    } else {
      const brackets = crossings.filter((c) => c.kind === 'bracket');
      const ties = crossings.filter((c) => c.kind === 'tie');
      const comparable = samples.filter((p) => Number.isFinite(p.a) && Number.isFinite(p.b));
      const current = samples.find((p) => p.x === s.demand);
      const now = current && Number.isFinite(current.a) && Number.isFinite(current.b)
        ? `At ${fmt(s.demand)} requested per day, drone cost is ${money2(current.a)} and courier cost is ${money2(current.b)} per delivered specimen. ` : '';
      const describeBracket = (c) => {
        const from = samples.find((p) => p.x === c.from), to = samples.find((p) => p.x === c.to);
        return `${from.a > from.b ? 'higher' : 'lower'} at ${fmt(c.from)} and ${to.a > to.b ? 'higher' : 'lower'} at ${fmt(c.to)}`;
      };
      const finding = brackets.length ? `Drone cost is ${brackets.slice(0, 3).map(describeBracket).join('; ')} requested specimens/day.`
        : ties.length ? `Costs match at ${ties.slice(0, 3).map((c) => fmt(c.x)).join(', ')} tested specimens/day.`
        : comparable.length >= 2 ? 'No cost crossover was found at the tested volumes.' : 'There are too few comparable points to identify a cost crossover.';
      $('scenario-cutoff-result').textContent = now + finding;
      $('scenario-cutoff-note').textContent = 'Points are tested scenarios, not an exact optimized cutoff. Each cost divides by that mode’s delivered specimens; the modes can deliver different amounts. Hover over a point for delivered and retained volume. These are synthetic estimates.';
    }
  }
  function scenarioConfigs() {
    if (!state.storyScenarios) {
      const fac = state.facilities;
      const hospital = fac.find((f) => /hospital/i.test(f.name)) || fac.find((f) => Number(f.specimens) > 0) || fac[0];
      const airport = fac.find((f) => /airport/i.test(f.name)) || fac.find((f) => f.type === 'hub' && f.id !== hospital?.id) || fac.find((f) => f.id !== hospital?.id);
      const clinic = fac.find((f) => f.id !== hospital?.id && f.id !== airport?.id && Number(f.specimens) > 0) || hospital;
      const rate = state.params.courierRate == null ? 45 : Number(state.params.courierRate);
      state.storyScenarios = {
        frequent: { originId: hospital?.id, destinationId: airport?.id, trips: 12, payload: 10, drones: 1, deadline: 120, readyHour: state.params.startHour, courierRate: Math.max(75, rate), price: null },
        urgent: { originId: clinic?.id, destinationId: hospital?.id, trips: 1, payload: 1, drones: 1, deadline: 60, readyHour: state.params.startHour, courierRate: rate, price: null },
      };
      save();
    }
    return state.storyScenarios;
  }
  function renderScenarioStory() {
    if (currentTab !== 'stories') return;
    const configs = scenarioConfigs(), cfg = configs[storyMode];
    if (!cfg) return;
    document.querySelectorAll('[data-story-mode]').forEach((button) => {
      const selected = button.dataset.storyMode === storyMode;
      button.classList.toggle('active', selected); button.setAttribute('aria-pressed', String(selected));
    });
    const urgent = storyMode === 'urgent';
    $('scenario-title').textContent = urgent ? 'Time-critical delivery' : 'Volume of mission-critical cargo';
    $('scenario-description').textContent = urgent ? 'One payload is ready at the selected time. Compare delivery against the deadline.' : 'Payloads arrive evenly across the operating day. Compare daily cost and capacity.';
    $('scenario-trips-label').hidden = urgent;
    $('scenario-hour-label').hidden = !urgent;
    const choices = state.facilities.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('');
    $('scenario-origin').innerHTML = choices; $('scenario-destination').innerHTML = choices;
    $('scenario-origin').value = cfg.originId || ''; $('scenario-destination').value = cfg.destinationId || '';
    for (const [id, key] of [['scenario-trips', 'trips'], ['scenario-payload', 'payload'], ['scenario-drones', 'drones'], ['scenario-deadline', 'deadline'], ['scenario-hour', 'readyHour'], ['scenario-courier-rate', 'courierRate'], ['scenario-price', 'price']]) $(id).value = cfg[key] == null ? '' : cfg[key];
    try {
      if (!(Number.isInteger(cfg.drones) && cfg.drones >= 1 && cfg.drones <= 100)) throw new Error('Enter a fleet size from 1 to 100.');
      if (!(Number.isInteger(cfg.payload) && cfg.payload >= 1 && cfg.payload <= 1000)) throw new Error('Enter 1 to 1,000 specimens per payload.');
      if (!urgent && !(Number.isInteger(cfg.trips) && cfg.trips >= 1 && cfg.trips <= 500)) throw new Error('Enter 1 to 500 requested payloads per day.');
      if (!urgent && cfg.trips * cfg.payload > 10000) throw new Error('This single-route story supports up to 10,000 specimens per day.');
      if (!(Number.isFinite(cfg.deadline) && cfg.deadline >= 1)) throw new Error('Enter a positive deadline.');
      if (!(Number.isFinite(cfg.courierRate) && cfg.courierRate >= 0)) throw new Error('Enter a nonnegative courier charge.');
      if (cfg.price != null && !(Number.isFinite(cfg.price) && cfg.price >= 0)) throw new Error('Customer price must be nonnegative.');
      if (urgent && (!Number.isInteger(cfg.readyHour) || cfg.readyHour < state.params.startHour || cfg.readyHour >= state.params.endHour)) throw new Error('The request time must fall within the shared operating hours.');
      const params = Object.assign({}, state.params, { courierRate: cfg.courierRate });
      const s = S.storyModel(state.facilities, params, { ...cfg, docks: midsForRun(), mode: storyMode, reps: Math.min(20, Number(params.reps) || 20) });
      $('scenario-error').hidden = true; $('scenario-output').hidden = false;
      $('scenario-result-title').textContent = `${s.origin} → ${s.destination}`;
      $('scenario-result-sub').textContent = `${fmt(s.distanceKm, 1)} km straight line · ${fmt(s.demand)} specimen${s.demand === 1 ? '' : 's'} requested · ${fmt(s.drones)} drone${s.drones === 1 ? '' : 's'} and one vehicle · ${fmt(s.reps)} simulated days`;
      const kpi = (name, q) => urgent
        ? `<div class="story-kpi"><small>${name} · within ${fmt(s.deadline)} min</small><strong>${fmt(q.onTimePct, 1)}%</strong><span>Average delivered: ${isFinite(q.leadMin) ? `${fmt(q.leadMin, 1)} min` : 'no deliveries'} · ${fmt(q.retained, 1)} at origin per day · ${money2(q.costPerSpecimen)} per delivered specimen</span></div>`
        : `<div class="story-kpi"><small>${name} · cost per delivered specimen</small><strong>${money2(q.costPerSpecimen)}</strong><span>${fmt(q.delivered, 1)} delivered · ${fmt(q.retained, 1)} at origin per day</span></div>`;
      $('scenario-kpis').innerHTML = kpi('DRONE', s.drone) + kpi('GROUND', s.ground);
      $('scenario-chart-title-a').textContent = urgent ? 'Average delivery time' : 'Cost per operating day';
      $('scenario-chart-title-b').textContent = urgent ? 'Deadline outcomes' : 'Specimens per day';
      $('scenario-chart-a').setAttribute('aria-label', urgent ? 'Average drone and ground delivery time' : 'Drone and ground cost per operating day');
      $('scenario-chart-b').setAttribute('aria-label', urgent ? 'Specimens delivered within the deadline, delivered late, retained or failed' : 'Specimens delivered, retained or failed per day');
      const a = urgent ? [s.drone.leadMin, s.ground.leadMin] : [s.drone.costPerDay, s.ground.costPerDay];
      if (scenarioChartA) scenarioChartA.destroy();
      scenarioChartA = new Chart($('scenario-chart-a'), { type: 'bar', data: { labels: ['Drone', 'Ground'], datasets: [{ label: urgent ? 'Average minutes, delivered only' : 'Estimated cost / day', data: a.map((v) => isFinite(v) ? v : null), backgroundColor: [C.blue, C.ink], borderRadius: 5 }] }, options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, title: { display: true, text: urgent ? 'Minutes' : '$ / day' } } } } });
      const q = [s.drone, s.ground];
      const datasets = urgent ? [
        { label: 'Within deadline', data: q.map((v) => s.demand * v.onTimePct / 100), backgroundColor: C.green },
        { label: 'Delivered after deadline', data: q.map((v) => Math.max(0, v.delivered - s.demand * v.onTimePct / 100)), backgroundColor: C.blue },
      ] : [{ label: 'Delivered', data: q.map((v) => v.delivered), backgroundColor: C.blue }];
      datasets.push({ label: 'At origin', data: q.map((v) => v.retained), backgroundColor: C.amber }, { label: 'Failed', data: q.map((v) => v.failed), backgroundColor: C.red });
      if (scenarioChartB) scenarioChartB.destroy();
      scenarioChartB = new Chart($('scenario-chart-b'), { type: 'bar', data: { labels: ['Drone', 'Ground'], datasets }, options: { responsive: true, maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, title: { display: true, text: 'Specimens per day' } } } } });
      renderScenarioCutoff(s, cfg, params, urgent);
      const price = cfg.price == null ? null : Number(cfg.price);
      $('scenario-detail').textContent = `Drone: ${fmt(s.drone.trips, 1)} trips/day; ground: ${fmt(s.ground.trips, 1)} trips/day. Ground driving distance is estimated at ${fmt(s.roadKm, 1)} km (${fmt(s.roadTravelMin, 1)} minutes each way).` + (price == null ? ' Customer price is optional and separate from cost.' : ` At ${money2(price)} per specimen, estimated daily customer billings are ${money2(s.drone.delivered * price)} for drone and ${money2(s.ground.delivered * price)} for ground, before costs.`);
      const route = s.ctx.routes.find((r) => s.ctx.facilities[r.o].id === cfg.originId && s.ctx.facilities[r.d].id === cfg.destinationId);
      $('scenario-suggestions').textContent = !route?.feasible ? 'This drone route is out of range. Try adding or moving a charging stop, then compare again.' : s.drone.retained > 0 ? 'Some requested specimens remain at the origin. Try a different fleet size or route and compare both coverage and cost.' : urgent ? 'Try a different route, fleet size, or deadline to see how delivery time and deadline performance change.' : 'Try changing fleet size or payload volume. Compare delivered quantities as well as cost per specimen.';
      scenarioLayer.clearLayers();
      const origin = state.facilities.find((f) => f.id === cfg.originId), dest = state.facilities.find((f) => f.id === cfg.destinationId);
      if (origin && dest) {
        const points = route?.path ? route.path.map((i) => [s.ctx.nodes[i].lat, s.ctx.nodes[i].lng]) : [[origin.lat, origin.lng], [dest.lat, dest.lng]];
        L.polyline(points, { color: route?.feasible ? '#2f6fdb' : '#d64545', weight: 5, opacity: 0.9, dashArray: '8 7', interactive: false }).addTo(scenarioLayer);
      }
      if ($('single-route-details').open) { if (!map.hasLayer(scenarioLayer)) scenarioLayer.addTo(map); }
      else map.removeLayer(scenarioLayer);
    } catch (err) {
      $('scenario-error').hidden = false; $('scenario-error').textContent = err.message || String(err);
      $('scenario-output').hidden = true; scenarioLayer.clearLayers();
    }
  }
  document.querySelectorAll('[data-story-mode]').forEach((b) => b.addEventListener('click', () => { storyMode = b.dataset.storyMode; renderScenarioStory(); }));
  $('single-route-details').addEventListener('toggle', () => {
    if ($('single-route-details').open) {
      renderScenarioStory();
      [scenarioChartA, scenarioChartB, scenarioCutoffChart].forEach((chart) => chart && chart.resize());
    } else map.removeLayer(scenarioLayer);
  });
  $('scenario-run').addEventListener('click', () => { renderScenarioStory(); $('scenario-result-title').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  for (const [id, key] of [['scenario-origin', 'originId'], ['scenario-destination', 'destinationId'], ['scenario-trips', 'trips'], ['scenario-payload', 'payload'], ['scenario-drones', 'drones'], ['scenario-deadline', 'deadline'], ['scenario-hour', 'readyHour'], ['scenario-courier-rate', 'courierRate'], ['scenario-price', 'price']]) {
    $(id).addEventListener('change', (event) => {
      const value = event.target.value;
      scenarioConfigs()[storyMode][key] = key === 'originId' || key === 'destinationId' ? value : value.trim() === '' && key === 'price' ? null : Number(value);
      save(); renderScenarioStory();
    });
  }

  // Tabs under the shared map.
  function showTab(name) {
    currentTab = name;
    showJourneyState();
    $('flow-intro').hidden = name !== 'stories';
    document.querySelector('.tb-controls').hidden = name === 'stories';
    document.documentElement.style.setProperty('--topbar-h', document.querySelector('.topbar').offsetHeight + 'px');
    document.querySelectorAll('.tabs [role=tab]').forEach((b) => {
      const on = b.dataset.tab === name;
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
    });
    $('view-investor').hidden = name !== 'investor';
    $('results').hidden = name !== 'advanced';
    $('view-stories').hidden = name !== 'stories';
    if (name === 'stories') {
      renderScenarioStory();
    } else {
      map.removeLayer(scenarioLayer);
      if ($('tg-routes').checked && !map.hasLayer(layers.routes)) layers.routes.addTo(map);
      if (!map.hasLayer(layers.drones)) layers.drones.addTo(map);
      if (rp) { $('replay-bar').hidden = false; document.querySelector('.main').classList.add('has-replay'); }
    }
    if (name === 'advanced') {
      [cashChart, costChart, workChart, fleetChart, sweepChart].forEach((c) => c && c.resize());
    } else if (invChart) invChart.resize();
  }
  function initTabs() {
    const tabs = Array.from(document.querySelectorAll('.tabs [role=tab]'));
    tabs.forEach((b, i) => {
      b.addEventListener('click', () => showTab(b.dataset.tab));
      b.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const nb = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        nb.focus(); showTab(nb.dataset.tab);
      });
    });
    const setH = () => document.documentElement.style.setProperty('--topbar-h', document.querySelector('.topbar').offsetHeight + 'px');
    setH();
    window.addEventListener('resize', setH);
    showTab('investor');
  }

  /* ---------------- Import / export ---------------- */
  $('export-btn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'mission-critical-cargo-setup.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  });
  $('import-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const s = JSON.parse(await file.text());
      if (!Array.isArray(s.facilities)) throw new Error('missing facilities');
      state = migrate(s);
      resetAll();
    } catch (err) {
      alertBox('Could not import that file: ' + err.message);
    }
    e.target.value = '';
  });
  $('reset-btn').addEventListener('click', () => { state = clone(SAMPLE); resetAll(); });
  $('simple-btn').addEventListener('click', () => { state = simpleScenario(); resetAll(); });
  const JOURNEY_SNAPSHOTS_KEY = STORE_KEY + '-network-toggle';
  function readJourneySnapshots() {
    try { const value = JSON.parse(localStorage.getItem(JOURNEY_SNAPSHOTS_KEY) || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; } catch (_) { return {}; }
  }
  function updateJourneyToggle() {
    const previous = readJourneySnapshots().previous;
    $('journey-btn').textContent = state.journey ? (previous ? 'Back to previous network' : 'Open original sample') : 'Open 3-clinic journey';
  }
  $('journey-btn').addEventListener('click', () => {
    const snapshots = readJourneySnapshots();
    const activeJourney = !!state.journey;
    snapshots[activeJourney ? 'journey' : 'previous'] = clone(state);
    try { localStorage.setItem(JOURNEY_SNAPSHOTS_KEY, JSON.stringify(snapshots)); }
    catch (_) { $('journey-switch-status').hidden = false; $('journey-switch-status').textContent = 'Could not save this network for return. Export the setup before switching.'; return; }
    const next = activeJourney ? snapshots.previous || clone(SAMPLE) : snapshots.journey || journeyScenario();
    state = migrate(clone(next));
    $('journey-switch-status').hidden = true;
    resetAll();
  });
  $('scenario-btn').addEventListener('click', () => { state = spartanburgScenario(); resetAll(); });

  function resetAll() {
    runGen++;
    result = null;
    sweepRes = null;
    stopReplay();
    rp = null;
    layers.drones.clearLayers();
    clearWaitBadges();
    $('results-empty').hidden = false;
    $('results-body').hidden = true;
    $('replay-hud').hidden = true;
    $('replay-bar').hidden = true;
    document.querySelector('.main').classList.remove('has-replay');
    document.querySelectorAll('[data-param]').forEach(setInput);
    syncSweepInputs();
    refreshHints();
    save();
    drawFacilities();
    drawRoutes();
    drawDocks();
    renderFacilities();
    renderDocks();
    fitAll();
    showJourneyState();
    syncControls();
    scheduleRun(0);
  }

  $('run-btn').addEventListener('click', run);
  $('story-fleet').addEventListener('input', (e) => { $('story-fleet-value').textContent = e.target.value; });
  $('story-fleet').addEventListener('change', (e) => setDrones(e.target.value));
  $('weather-percent').addEventListener('change', (e) => {
    const pct = Math.min(100, Math.max(0, Number(e.target.value) || 0));
    const p = state.params;
    p.rainDays = p.daysPerYear;
    p.adversePct = 100;
    p.groundedHours = Math.max(0, p.endHour - p.startHour) * pct / 100;
    document.querySelectorAll('[data-param="rainDays"], [data-param="adversePct"], [data-param="groundedHours"]').forEach(setInput);
    changed(true);
  });
  $('courier-boxes').addEventListener('change', (e) => {
    state.params.courierSpecimensPerRun = Math.max(1, Number(e.target.value) || 1) * Math.max(1, Number(state.params.containerSlots) || 1);
    document.querySelectorAll('[data-param="courierSpecimensPerRun"]').forEach(setInput);
    changed(true);
  });
  $('sweep-btn').addEventListener('click', runSweep);

  /* ---------------- Init ---------------- */
  // Put location editing first and tuck the more detailed model inputs away.
  const sidebar = document.querySelector('.sidebar');
  const network = document.createElement('section');
  network.className = 'network-editor';
  network.innerHTML = '<h2>Locations &amp; routes</h2><p>Use the map buttons to add a location. Drag a marker to move it; use × below to remove it.</p><div id="network-facilities"></div><h2>Charging stops</h2><div id="network-docks"></div>';
  sidebar.insertBefore(network, sidebar.querySelector('.group-label'));
  network.querySelector('#network-facilities').appendChild($('fac-list'));
  network.querySelector('#network-docks').appendChild($('dock-list'));
  const assumptions = document.createElement('details');
  assumptions.className = 'assumptions';
  assumptions.innerHTML = '<summary>Detailed inputs &amp; assumptions</summary>';
  sidebar.insertBefore(assumptions, sidebar.querySelector('.group-label'));
  Array.from(sidebar.children).filter((el) => el.classList.contains('group-label') || el.classList.contains('panel')).forEach((el) => assumptions.appendChild(el));
  bindParams();
  refreshHints();
  drawFacilities();
  drawRoutes();
  drawDocks();
  renderFacilities();
  renderDocks();
  fitAll();
  initTabs();
  syncControls();
  scheduleRun(0);
})();
