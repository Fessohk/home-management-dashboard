const https = require("https");
const {
  ukDate, shiftDate, ukMidnightToUTC,
  PRODUCT,
  ELEC_TARIFF,
  PAYMENT_METHOD,
  fetchAllPages,
  getTariffRates,
  rateAt,
  standingChargeForPeriod,
} = require("./lib/rates");

function octopusGet(path) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.OCTOPUS_API_KEY;
    const credentials = Buffer.from(`${apiKey}:`).toString("base64");
    const options = {
      hostname: "api.octopus.energy",
      path: path,
      headers: path.startsWith("/v1/products/") ? {} : { Authorization: `Basic ${credentials}` },
    };
    https.get(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error("Octopus data unavailable"));
        try { resolve(JSON.parse(data)); }
        catch { reject(new Error("Invalid Octopus response")); }
      });
    }).on("error", reject);
  });
}

function fetchConsumption(reference, serial, from, to) {
  const path = `/v1/electricity-meter-points/${reference}/meters/${serial}/consumption/?period_from=${ukMidnightToUTC(from)}&period_to=${ukMidnightToUTC(to)}&page_size=200&group_by=day&order_by=period`;
  return fetchAllPages(octopusGet, path);
}

const round2 = (n) => Math.round(n * 100) / 100;

exports.handler = async function (event) {
  try {
    const period = event.queryStringParameters?.period || "month";
    const MPAN = process.env.MPAN;
    const ELEC_SERIAL = "Z17N039347";

    const days = ({ week: 7, month: 30, "3months": 90, year: 365 })[period] || 30;
    const now = new Date();
    const today = ukDate(now);
    const currentFrom = shiftDate(today, -days);
    const previousFrom = shiftDate(currentFrom, -days);
    const [{ unitRates, standingRates }, currentData, previousData] = await Promise.all([
      getTariffRates(octopusGet),
      fetchConsumption(MPAN, ELEC_SERIAL, currentFrom, today),
      fetchConsumption(MPAN, ELEC_SERIAL, previousFrom, currentFrom),
    ]);

    // Rate in effect right now (announced future bands are excluded by rateAt)
    const nowRate = rateAt(unitRates, new Date());
    const elecRate = nowRate ? nowRate.value : null;
    const standingNow = rateAt(standingRates, new Date());
    const standingPencePerDay = standingNow ? standingNow.value : null;

    // Require a whole UK calendar day and one band for the full interval.
    // If an aggregated reading crosses a price change, don't guess its split.
    const summarize = (rows, from, to) => {
      const byDate = new Map();
      for (const r of rows) {
        if (!Number.isFinite(Date.parse(r.interval_start)) || !Number.isFinite(r.consumption)) continue;
        const date = ukDate(r.interval_start);
        if (date < from || date >= to || Date.parse(r.interval_start) !== Date.parse(ukMidnightToUTC(date)) ||
            Date.parse(r.interval_end) !== Date.parse(ukMidnightToUTC(shiftDate(date, 1)))) continue;
        const band = rateAt(unitRates, r.interval_start, r.interval_end);
        byDate.set(date, { date, kwh: r.consumption, gbp: band ? r.consumption * band.value / 100 : null, rate: band?.value ?? null });
      }
      const readings = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
      const priced = readings.filter(d => d.gbp !== null);
      return {
        rows: readings.map(d => ({ ...d, kwh: round2(d.kwh), gbp: d.gbp === null ? null : round2(d.gbp) })),
        kwh: readings.length ? round2(readings.reduce((sum, d) => sum + d.kwh, 0)) : null,
        gbp: priced.length ? round2(priced.reduce((sum, d) => sum + d.gbp, 0)) : null,
        pricedDays: priced.length,
        complete: priced.length === days,
      };
    };
    const current = summarize(currentData, currentFrom, today);
    const previous = summarize(previousData, previousFrom, currentFrom);
    const scCurrent = standingChargeForPeriod(standingRates, currentFrom, today);
    const scPrevious = standingChargeForPeriod(standingRates, previousFrom, currentFrom);
    const ofgemPeriodKwh = round2(2700 / 365 * current.rows.length);

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        elecRate,
        period,
        days,
        current: current.rows,
        previous: previous.rows,
        currentTotalKwh: current.kwh,
        currentTotalGbp: current.gbp,
        previousTotalKwh: previous.kwh,
        previousTotalGbp: previous.gbp,
        ofgemPeriodKwh,
        ofgemPeriodGbp: elecRate === null ? null : round2(ofgemPeriodKwh * elecRate / 100),
        pricing: {
          product: PRODUCT,
          tariff: ELEC_TARIFF,
          paymentMethod: PAYMENT_METHOD,
          unitRateNow: elecRate,
          standingPencePerDay,
          currentStandingGbp: scCurrent.days ? round2(scCurrent.pence / 100) : null,
          previousStandingGbp: scPrevious.days ? round2(scPrevious.pence / 100) : null,
          standingDaysPriced: scCurrent.days,
          pricedDays: current.pricedDays,
          currentComplete: current.complete,
          previousComplete: previous.complete,
          missingReadingDays: days - current.rows.length,
          unpricedDays: current.rows.length - current.pricedDays,
          standingDaysUnpriced: scCurrent.unpriced,
        },
      }),
    };
  } catch (err) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: err.message }),
    };
  }
};
