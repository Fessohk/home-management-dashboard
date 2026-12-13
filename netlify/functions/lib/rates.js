// Shared Octopus tariff-rate helpers.
//
// Unit rates and standing charges from the public products API are
// date-banded: every entry has valid_from / valid_to (null = open-ended)
// and a payment_method (DIRECT_DEBIT or NON_DIRECT_DEBIT), newest first.
// Taking results[0] is therefore wrong: it can be an announced future rate
// not yet in effect, and the list mixes payment methods. Each reading must
// be priced at the band covering its own start time.

const PRODUCT = "VAR-22-11-01"; // Octopus Flexible
const ELEC_TARIFF = "E-1R-VAR-22-11-01-B"; // single-rate, region B (East Midlands)
// Payment method is assumed until an actual bill confirms it. All displayed
// costs are labelled with this assumption.
const PAYMENT_METHOD = "DIRECT_DEBIT";

// Follows paged Octopus responses. octopusGet takes a path (+ query string).
async function fetchAllPages(octopusGet, path) {
  let results = [];
  let next = path;
  const seen = new Set();
  while (next) {
    if (seen.has(next)) throw new Error("Repeated Octopus page");
    seen.add(next);
    const data = await octopusGet(next);
    if (!Array.isArray(data.results)) throw new Error("Invalid Octopus response");
    results = results.concat(data.results);
    next = data.next
      ? new URL(data.next).pathname + new URL(data.next).search
      : null;
  }
  return results;
}

function parseRate(r) {
  return {
    value: r.value_inc_vat,
    from: new Date(r.valid_from),
    to: r.valid_to ? new Date(r.valid_to) : null,
    paymentMethod: r.payment_method,
  };
}

// Fetches every published unit-rate and standing-charge band for the tariff,
// filtered to one payment method and sorted newest first.
async function getTariffRates(octopusGet, paymentMethod = PAYMENT_METHOD) {
  const base = `/v1/products/${PRODUCT}/electricity-tariffs/${ELEC_TARIFF}`;
  const [unitRaw, standingRaw] = await Promise.all([
    fetchAllPages(octopusGet, `${base}/standard-unit-rates/?page_size=100`).catch(() => []),
    fetchAllPages(octopusGet, `${base}/standing-charges/?page_size=100`).catch(() => []),
  ]);
  const pick = (rows) =>
    rows
      .filter((r) => r.payment_method === paymentMethod && r.valid_from && Number.isFinite(r.value_inc_vat))
      .map(parseRate)
      .sort((a, b) => b.from - a.from);
  return { unitRates: pick(unitRaw), standingRates: pick(standingRaw) };
}

// The band in effect at an instant (Date or ISO string), or null when no
// published band covers it. Announced future bands and expired bands are
// excluded by the bounds check.
function rateAt(rates, instant, end) {
  const t = new Date(instant).getTime();
  const matches = rates.filter(r => r.from.getTime() <= t &&
    (r.to === null || (t < r.to.getTime() && (!end || Date.parse(end) <= r.to.getTime()))));
  return matches.length === 1 ? matches[0] : null;
}

// Standing charge total (pence, inc VAT) for the UK calendar days in
// [fromDate, toDate), where both are "YYYY-MM-DD". Each day is priced at the
// band covering that UK calendar day. Days with no published band are counted in `unpriced`.
function standingChargeForPeriod(standingRates, fromDate, toDate) {
  const start = Date.parse(fromDate + "T12:00:00Z");
  const end = Date.parse(toDate + "T12:00:00Z");
  let pence = 0;
  let days = 0;
  let unpriced = 0;
  for (let t = start; t < end; t += 86400000) {
    const day = new Date(t).toISOString().slice(0, 10);
    const r = rateAt(standingRates, ukMidnightToUTC(day), ukMidnightToUTC(shiftDate(day, 1)));
    if (r) {
      pence += r.value;
      days++;
    } else {
      unpriced++;
    }
  }
  return { pence, days, unpriced };
}

function ukDate(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(date));
}

function shiftDate(day, days) {
  return new Date(Date.parse(day + "T12:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}

function ukMidnightToUTC(day) {
  const midnight = Date.parse(day + "T00:00:00Z");
  const bst = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", timeZoneName: "shortOffset",
  }).formatToParts(new Date(midnight)).some(p => p.type === "timeZoneName" && p.value === "GMT+1");
  return new Date(midnight - (bst ? 3600000 : 0)).toISOString();
}

module.exports = {
  ukDate,
  shiftDate,
  ukMidnightToUTC,
  PRODUCT,
  ELEC_TARIFF,
  PAYMENT_METHOD,
  fetchAllPages,
  getTariffRates,
  rateAt,
  standingChargeForPeriod,
};
