const express = require('express');
const { z } = require('zod');
const { authenticate, requireMenuAccess } = require('../middleware/auth');
const { loadForecast, forecastCsv, HORIZON_WEEKS, LOOKBACK_DAYS, BASES } = require('../utils/forecast');

const router = express.Router();
router.use(authenticate, requireMenuAccess('future_forecast'));

// Query string -> numbers; the look-back is one of the four fixed windows.
const querySchema = z.object({
  horizon: z.enum(Object.keys(HORIZON_WEEKS)).default('monthly'),
  lookback_days: z.coerce.number().int().refine((n) => LOOKBACK_DAYS.includes(n), { message: `Use ${LOOKBACK_DAYS.join(', ')}` }).default(90),
  growth_pct: z.coerce.number().min(0).max(200).default(10),
  basis: z.enum(BASES).default('combined')
});

const parse = (req) => {
  const q = querySchema.parse(req.query);
  return { horizon: q.horizon, lookbackDays: q.lookback_days, growthPct: q.growth_pct, basis: q.basis };
};

function handleError(e, res, next) {
  if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
  return next(e);
}

// GET /api/forecast?horizon=&lookback_days=&growth_pct=&basis= — boxes per flavor and the materials they need.
router.get('/', async (req, res, next) => {
  try {
    res.json(await loadForecast(req.db, parse(req)));
  } catch (e) { handleError(e, res, next); }
});

// GET /api/forecast/export.csv — the same numbers as CSV (flavor forecast, then ingredient & packaging forecast).
router.get('/export.csv', async (req, res, next) => {
  try {
    const params = parse(req);
    const result = await loadForecast(req.db, params);
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="forecast_${params.horizon}_${result.period.to}.csv"`,
      'Cache-Control': 'no-store'
    }).send(forecastCsv(result, result.period.to));
  } catch (e) { handleError(e, res, next); }
});

module.exports = router;
