const https = require("https");
const {
  ukDate, ukMidnightToUTC, shiftDate,
  PRODUCT,
  ELEC_TARIFF,
  PAYMENT_METHOD,
  getTariffRates,
  rateAt,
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
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(new Error("Octopus data unavailable"));
        try { resolve(JSON.parse(data)); }
        catch { reject(new Error("Invalid Octopus response")); }
      });
    }).on("error", reject);
  });
}

exports.handler = async function (event) {
  try {
    const MPAN = process.env.MPAN;
    const ELEC_SERIAL = "Z17N039347";

    const now = new Date();
    const todayUK = ukDate(now);
    const requestedDate = event.queryStringParameters?.date || null;
    const targetDateStr = requestedDate || todayUK;
    const isToday = targetDateStr === todayUK;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDateStr) || !Number.isFinite(Date.parse(targetDateStr)) || shiftDate(targetDateStr, 0) !== targetDateStr) {
      return { statusCode: 400, body: JSON.stringify({ error: "Invalid date" }) };
    }
    const prevDateStr = shiftDate(targetDateStr, -1);
    const nextDateStr = shiftDate(targetDateStr, 1);
    const thirtyDaysAgoStr = shiftDate(targetDateStr, -31);

    const targetFrom = ukMidnightToUTC(targetDateStr);
    const targetTo = ukMidnightToUTC(nextDateStr);
    const prevFrom = ukMidnightToUTC(prevDateStr);
    const prevTo = ukMidnightToUTC(targetDateStr);
    const historyFrom = ukMidnightToUTC(thirtyDaysAgoStr);
    const historyTo = ukMidnightToUTC(prevDateStr);

    const toUKTime = (isoStr) => new Date(isoStr).toLocaleTimeString("en-GB", {
      timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hour12: false,
    });

    const [targetRaw, prevRaw, historyRaw, rateRaw] = await Promise.all([
      octopusGet(`/v1/electricity-meter-points/${MPAN}/meters/${ELEC_SERIAL}/consumption/?period_from=${targetFrom}&period_to=${targetTo}&page_size=100&order_by=period`),
      octopusGet(`/v1/electricity-meter-points/${MPAN}/meters/${ELEC_SERIAL}/consumption/?period_from=${prevFrom}&period_to=${prevTo}&page_size=100&order_by=period`),
      octopusGet(`/v1/electricity-meter-points/${MPAN}/meters/${ELEC_SERIAL}/consumption/?period_from=${historyFrom}&period_to=${historyTo}&page_size=1500&order_by=period`),
      getTariffRates(octopusGet),
    ]);

    const { unitRates, standingRates } = rateRaw;
    const dayRate = (from, to) => rateAt(unitRates, from, to)?.value ?? null;
    const elecRate = dayRate(targetFrom, targetTo);
    const prevElecRate = dayRate(prevFrom, prevTo);
    const readSlots = (rows, from, to) => {
      const readings = new Map();
      for (const r of rows || []) {
        const t = Date.parse(r.interval_start);
        if (!Number.isFinite(t) || t < Date.parse(from) || t >= Date.parse(to) || !Number.isFinite(r.consumption)) continue;
        const end = new Date(t + 1800000).toISOString();
        const band = rateAt(unitRates, t, end);
        readings.set(t, { time: toUKTime(r.interval_start), intervalStart: r.interval_start,
          kwh: r.consumption, gbp: band ? r.consumption * band.value / 100 : null });
      }
      return [...readings.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
    };
    const validSlots = readSlots(targetRaw.results, targetFrom, targetTo);
    const prevSlots = readSlots(prevRaw.results, prevFrom, prevTo);
    const history = readSlots(historyRaw.results, historyFrom, historyTo);
    const round2 = (n) => Math.round(n * 100) / 100;
    const totalGbp = slots => slots.length && slots.every(r => r.gbp !== null) ? round2(slots.reduce((s, r) => s + r.gbp, 0)) : null;
    const standingForDay = day => {
      const pence = rateAt(standingRates, ukMidnightToUTC(day), ukMidnightToUTC(shiftDate(day, 1)))?.value;
      return pence == null ? null : round2(pence / 100);
    };

    // Build 30-day average profile by half-hour slot
    const slotTotals = {};
    const slotCounts = {};
    const dowSlotTotals = {}; // day-of-week profiles
    const dowSlotCounts = {};

    history.forEach(r => {
      const time = r.time;
      const dow = new Date(r.intervalStart).toLocaleDateString("en-GB", { timeZone: "Europe/London", weekday: "long" });

      if (!(time in slotTotals)) { slotTotals[time] = 0; slotCounts[time] = 0; }
      slotTotals[time] += r.kwh;
      slotCounts[time]++;

      if (!dowSlotTotals[dow]) { dowSlotTotals[dow] = {}; dowSlotCounts[dow] = {}; }
      if (!(time in dowSlotTotals[dow])) { dowSlotTotals[dow][time] = 0; dowSlotCounts[dow][time] = 0; }
      dowSlotTotals[dow][time] += r.kwh;
      dowSlotCounts[dow][time]++;
    });

    const avgProfile = {};
    Object.keys(slotTotals).forEach(t => {
      avgProfile[t] = Math.round((slotTotals[t] / slotCounts[t]) * 1000) / 1000;
    });

    const dayOfWeekProfiles = {};
    Object.keys(dowSlotTotals).forEach(dow => {
      dayOfWeekProfiles[dow] = {};
      Object.keys(dowSlotTotals[dow]).forEach(t => {
        dayOfWeekProfiles[dow][t] = Math.round((dowSlotTotals[dow][t] / dowSlotCounts[dow][t]) * 1000) / 1000;
      });
    });

    const historyCosts = {};
    const historyUnpriced = new Set();
    for (const r of history) {
      if (r.gbp === null) historyUnpriced.add(r.time);
      else historyCosts[r.time] = (historyCosts[r.time] || 0) + r.gbp;
    }
    const avgProfileGbp = Object.fromEntries(Object.keys(avgProfile).map(time => [time,
      historyUnpriced.has(time) ? null : (historyCosts[time] || 0) / slotCounts[time]]));
    const avgGbp = history.length && !historyUnpriced.size
      ? round2(Object.values(avgProfileGbp).reduce((s, v) => s + v, 0)) : null;

    const targetTotalKwh = Math.round(validSlots.reduce((s, r) => s + r.kwh, 0) * 100) / 100;
    const prevTotalKwh = Math.round(prevSlots.reduce((s, r) => s + r.kwh, 0) * 100) / 100;
    const avgDayTotal = Math.round(Object.values(avgProfile).reduce((s, v) => s + v, 0) * 100) / 100;
    const latestTime = validSlots.length ? validSlots[validSlots.length - 1].time : null;

    const avgToNow = Math.round(validSlots.reduce((s, slot) => s + (avgProfile[slot.time] || 0), 0) * 100) / 100;
    const estimate = avgToNow > 0 && targetTotalKwh > 0
      ? Math.round((targetTotalKwh * (avgDayTotal / avgToNow)) * 100) / 100
      : null;

    const describe = (slots, from, to, day) => ({
      slots,
      totalGbp: totalGbp(slots),
      expectedSlots: (Date.parse(to) - Date.parse(from)) / 1800000,
      unpricedSlots: slots.filter(r => r.gbp === null).length,
      standingGbp: standingForDay(day),
      date: day,
    });

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        date: targetDateStr,
        isToday,
        elecRate,
        target: {
          ...describe(validSlots, targetFrom, targetTo, targetDateStr),
          totalKwh: targetTotalKwh,
          latestTime,
          avgToNow,
          estimate,
          estimateGbp: estimate !== null && elecRate !== null ? round2(estimate * elecRate / 100) : null,
        },
        prev: {
          ...describe(prevSlots, prevFrom, prevTo, prevDateStr),
          totalKwh: prevTotalKwh,
          avgDayTotal,
          avgGbp,
        },
        avgProfile,
        avgProfileGbp,
        dayOfWeekProfiles,
        avgDayTotal,
        avgGbp,
        prevElecRate,
        pricing: {
          product: PRODUCT,
          tariff: ELEC_TARIFF,
          paymentMethod: PAYMENT_METHOD,
        },
      }),
    };
  } catch (err) {
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
