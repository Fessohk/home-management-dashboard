// Tests for date-banded tariff pricing. Run: node test/energy-pricing.test.js
// Uses synthetic fixtures only: no account data, keys, or real usage.
const assert = require("assert");
const https = require("https");
const { mock } = require("node:test");
mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-13T16:00:00Z") });

const {
  getTariffRates,
  rateAt,
  standingChargeForPeriod,
  fetchAllPages,
  ukMidnightToUTC,
  shiftDate,
} = require("../netlify/functions/lib/rates");

// ---- Fixture bands (mirror the published shape; dates/values synthetic) ----
const UNIT_BANDS = [
  // newest first, like the API, including an announced future band and
  // non-direct-debit rows that must be filtered out
  { value_inc_vat: 31.6531, valid_from: "2027-01-01T00:00:00Z", valid_to: null, payment_method: "DIRECT_DEBIT" },
  { value_inc_vat: 33.4227, valid_from: "2027-01-01T00:00:00Z", valid_to: null, payment_method: "NON_DIRECT_DEBIT" },
  { value_inc_vat: 25.3552, valid_from: "2026-09-30T23:00:00Z", valid_to: "2027-01-01T00:00:00Z", payment_method: "DIRECT_DEBIT" },
  { value_inc_vat: 26.7828, valid_from: "2026-09-30T23:00:00Z", valid_to: "2027-01-01T00:00:00Z", payment_method: "NON_DIRECT_DEBIT" },
  { value_inc_vat: 25.096155, valid_from: "2026-06-30T23:00:00Z", valid_to: "2026-09-30T23:00:00Z", payment_method: "DIRECT_DEBIT" },
];
const STANDING_BANDS = [
  { value_inc_vat: 50.0534, valid_from: "2027-01-01T00:00:00Z", valid_to: null, payment_method: "DIRECT_DEBIT" },
  { value_inc_vat: 50.2041, valid_from: "2026-09-30T23:00:00Z", valid_to: "2027-01-01T00:00:00Z", payment_method: "DIRECT_DEBIT" },
  { value_inc_vat: 45.0, valid_from: "2026-06-30T23:00:00Z", valid_to: "2026-09-30T23:00:00Z", payment_method: "DIRECT_DEBIT" },
];

// ---- Mock Octopus API ----
let consumptionHandler = () => [];
https.get = (options, cb) => {
  const path = options.path;
  let payload;
  if (path.includes("/standard-unit-rates/")) payload = { results: UNIT_BANDS, next: null };
  else if (path.includes("/standing-charges/")) payload = { results: STANDING_BANDS, next: null };
  else if (path.includes("/consumption/")) payload = { results: consumptionHandler(path), next: null };
  else throw new Error("unexpected path " + path);
  const res = {
    statusCode: 200,
    on(ev, fn) {
      if (ev === "data") process.nextTick(() => fn(JSON.stringify(payload)));
      if (ev === "end") process.nextTick(fn);
      return this;
    },
  };
  process.nextTick(() => cb(res));
  return { on() {} };
};

process.env.OCTOPUS_API_KEY = "test-key";

function dailyConsumption(daysBack, kwh) {
  const out = [];
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  for (let i = daysBack; i >= 1; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const day = d.toISOString().slice(0, 10);
    out.push({ interval_start: ukMidnightToUTC(day), interval_end: ukMidnightToUTC(shiftDate(day, 1)), consumption: kwh });
  }
  return out;
}

function halfHourly(dateStr, kwhPerSlot) {
  // 48 slots covering the UK day: start 23:00Z previous day (BST) or 00:00Z
  const out = [];
  let t = Date.parse(ukMidnightToUTC(dateStr));
  for (let i = 0; t + i * 1800000 < Date.parse(ukMidnightToUTC(shiftDate(dateStr, 1))); i++) {
    out.push({ interval_start: new Date(t + i * 1800000).toISOString(), consumption: kwhPerSlot });
  }
  return out;
}

async function run() {
  const energy = require("../netlify/functions/energy.js");
  const energyToday = require("../netlify/functions/energy-today.js");

  // 1. Current rate excludes the announced future band
  {
    const { unitRates, standingRates } = await getTariffRates((p) => {
      const d = p.includes("standing") ? { results: STANDING_BANDS } : { results: UNIT_BANDS };
      return Promise.resolve({ ...d, next: null });
    });
    assert.strictEqual(unitRates.length, 3, "NDD rows filtered out");
    const now = rateAt(unitRates, new Date("2026-12-13T16:00:00Z"));
    assert.strictEqual(now.value, 25.3552, "current band, not the future 31.6531");
    // boundary: 23:00Z on 30 Sep is exactly the changeover (UK midnight 1 Oct)
    assert.strictEqual(rateAt(unitRates, "2026-09-30T22:59:59Z").value, 25.096155);
    assert.strictEqual(rateAt(unitRates, "2026-09-30T23:00:00.000Z").value, 25.3552);
    // future band applies once its time comes
    assert.strictEqual(rateAt(unitRates, "2027-06-01T00:00:00Z").value, 31.6531);
    // no published band: null, not a guessed price
    assert.strictEqual(rateAt(unitRates, "2020-01-01T00:00:00Z"), null);
    assert.strictEqual(rateAt(standingRates, "2026-10-15T12:00:00Z").value, 50.2041);
    console.log("ok 1 - band selection: current, boundary, future, unavailable");
  }

  // 2. Standing charge across a band boundary + unavailable window
  {
    const { standingRates } = await getTariffRates((p) =>
      Promise.resolve({ results: p.includes("standing") ? STANDING_BANDS : UNIT_BANDS, next: null }));
    const sc = standingChargeForPeriod(standingRates, "2026-09-14", "2026-12-13");
    // 17 days (Sep 14-30) at 45.0, 73 days (Oct 1-Dec 12) at 50.2041
    assert.strictEqual(sc.days, 90);
    assert.strictEqual(sc.unpriced, 0);
    assert.ok(Math.abs(sc.pence - (17 * 45.0 + 73 * 50.2041)) < 1e-6, "mixed-band total");
    const old = standingChargeForPeriod(standingRates, "2020-01-01", "2020-01-31");
    assert.strictEqual(old.days, 0);
    assert.strictEqual(old.unpriced, 30);
    console.log("ok 2 - standing charge: boundary mix and unavailable window");
  }

  // 3. energy.js: per-day pricing across boundary, unpriced day, totals, standing
  {
    consumptionHandler = (path) => {
      const rows = dailyConsumption(200, 10);
      // a day older than any published band (inside previous window)

      rows.sort((a, b) => a.interval_start.localeCompare(b.interval_start));
      return rows;
    };
    const res = await energy.handler({ queryStringParameters: { period: "3months" } });
    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.elecRate, 25.3552, "elecRate is the in-effect band");
    const sepDay = body.current.find((d) => d.date === "2026-09-25");
    assert.strictEqual(sepDay.gbp, Math.round(10 * 25.096155) / 100, "Sep day at Sep band");
    const octDay = body.current.find((d) => d.date === "2026-10-02");
    assert.strictEqual(octDay.gbp, Math.round(10 * 25.3552) / 100, "Oct day at Oct band");
    const julDay = body.previous.find((d) => d.date === "2026-06-20");
    assert.strictEqual(julDay.gbp, null, "no published band: gbp null, kWh kept");
    assert.strictEqual(julDay.kwh, 10);
    const sumPriced = body.previous.filter((d) => d.gbp !== null).reduce((s, d) => s + d.gbp, 0);
    assert.ok(Math.abs(body.previousTotalGbp - Math.round(sumPriced * 100) / 100) < body.previous.length * 0.005 + 0.01,
      "total excludes unpriced days");
    assert.ok(body.pricing.currentStandingGbp > 0, "standing charge present");
    assert.ok(body.pricing.currentStandingGbp < body.currentTotalGbp, "standing separate from usage");
    assert.strictEqual(body.pricing.paymentMethod, "DIRECT_DEBIT");
    console.log("ok 3 - energy handler: per-day bands, null pricing, standing separate");
  }

  // 4. energy-today.js: viewed-day rate, prev-day rate, weighted 30-day average
  {
    consumptionHandler = (path) => {
      if (path.includes("page_size=100")) {
        // target and previous day calls; distinguish by period_from date
        if (path.includes("period_from=2026-10-04T23:00:00.000Z") && path.includes("period_to=2026-10-05T23:00:00.000Z")) return halfHourly("2026-10-05", 0.5);
        if (path.includes("period_from=2026-10-03T23:00:00.000Z")) return halfHourly("2026-10-04", 0.4);
        return [];
      }
      // 30-day history: Sep 10 - Oct 3 at 0.3/slot
      let rows = [];
      for (let d = 10; d <= 30; d++) rows = rows.concat(halfHourly(`2026-09-${String(d).padStart(2, "0")}`, 0.3));
      for (let d = 1; d <= 3; d++) rows = rows.concat(halfHourly(`2026-10-0${d}`, 0.3));
      return rows;
    };
    const res = await energyToday.handler({ queryStringParameters: { date: "2026-10-05" } });
    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.elecRate, 25.3552);
    assert.strictEqual(body.prevElecRate, 25.3552);
    assert.strictEqual(body.target.totalGbp, Math.round(24 * 25.3552) / 100, "target day at its own band");
    assert.strictEqual(body.prev.totalGbp, Math.round(19.2 * 25.3552) / 100, "prev day at its own band");
    // weighted average spans the Sep/Oct boundary
    const sepDays = 21, octDays = 3;
    const weighted = (sepDays * 25.096155 + octDays * 25.3552) / (sepDays + octDays);
    const expectedAvg = Math.round(14.4 * weighted) / 100;
    assert.ok(Math.abs(body.avgGbp - expectedAvg) < 0.01, `avgGbp ${body.avgGbp} ≈ ${expectedAvg}`);
    assert.notStrictEqual(body.avgGbp, Math.round(14.4 * 31.6531) / 100, "not the future band");
    console.log("ok 4 - energy-today handler: day rates and boundary-weighted average");
  }

  // 5. energy-today.js: day with no published band shows kWh, no invented price
  {
    consumptionHandler = (path) => {
      if (path.includes("page_size=100")) {
        if (path.includes("period_from=2020-01-05T00:00:00.000Z")) return halfHourly("2020-01-05", 0.5);
        if (path.includes("period_from=2020-01-04T00:00:00.000Z")) return halfHourly("2020-01-04", 0.4);
        return [];
      }
      return halfHourly("2020-01-03", 0.3);
    };
    const res = await energyToday.handler({ queryStringParameters: { date: "2020-01-05" } });
    const body = JSON.parse(res.body);
    assert.strictEqual(body.elecRate, null);
    assert.strictEqual(body.target.totalGbp, null);
    assert.strictEqual(body.target.totalKwh, 24, "kWh still shown");
    assert.strictEqual(body.prev.totalGbp, null);
    assert.strictEqual(body.avgGbp, null);
    console.log("ok 5 - energy-today handler: unavailable rate keeps kWh, nulls cost");
  }

  {
    // Rate lookup stays exact at both price and DST boundaries.
    assert.equal(ukMidnightToUTC("2026-10-25"), "2026-10-24T23:00:00.000Z");
    assert.equal(ukMidnightToUTC("2026-10-26"), "2026-10-26T00:00:00.000Z");
    assert.equal(halfHourly("2026-10-25", 1).length, 50);
    assert.equal(halfHourly("2026-03-29", 1).length, 46);
    const pages = await fetchAllPages(async path => path === "/first"
      ? { results: [1], next: "https://api.octopus.energy/second" }
      : { results: [2], next: null }, "/first");
    assert.deepEqual(pages, [1, 2]);
    const rates = await getTariffRates(async path => {
      if (path.includes("standard-unit-rates")) throw Error("Synthetic outage");
      return { results: STANDING_BANDS, next: null };
    });
    assert.deepEqual(rates.unitRates, []);
    assert.equal(rates.standingRates.length, 3);
    console.log("ok 6 - DST day lengths, pagination, independent tariff outage");
  }

  console.log("all tests passed");
}

run().catch((e) => { console.error(e); process.exit(1); });
