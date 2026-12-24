'use strict';

/**
 * Core Weather Intelligence Service (Open-Meteo + Singleflight + Multi-Tier Cache)
 *
 * Features:
 * - Single global Open-Meteo fetch for Tashkent (15m L1, 20m L2 Redis, 4h stale fallback)
 * - WMO weather code interpretation (rain, snow, fog, freezing rain, storm, wind)
 * - Shift commute analysis: arrival vs dismissal temperature, sudden drop detection
 * - Smart winter/seasonal clothing & umbrella recommendations
 * - HTML card formatters with strict XSS escaping
 */

const { URLSearchParams } = require('url');
const logger = require('../core/logger');
const config = require('../config/config');
const { escapeHtml } = require('../core/utils');
const errorReporter = require('./errorReporterService');

const L1_FRESH_TTL_MS = 15 * 60 * 1000;
const L1_STALE_TTL_MS = 4 * 60 * 60 * 1000;
const L1_STALE_RETRY_MS = 5 * 60 * 1000;
const L1_MAX_RETRY_MS = 15 * 60 * 1000;
const ERROR_REPORT_COOLDOWN_MS = 30 * 60 * 1000;
const FETCH_MAX_RETRIES = 2;
const FETCH_RETRY_BASE_MS = 800;
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const REDIS_KEY_FRESH = 'weather:forecast:tashkent:v1';
const REDIS_KEY_STALE = 'weather:forecast:tashkent:stale';
const REDIS_FRESH_TTL_SEC = 20 * 60;
const REDIS_STALE_TTL_SEC = 4 * 60 * 60;

let _l1Cache = null; // { data, freshUntil, staleUntil, fetchedAt, source }
let _inFlightFetch = null;
let _customFetcherForTests = null;
let _consecutiveFailures = 0;
let _lastErrorReportAt = 0;
let _failureBackoffUntil = 0;
let _lastFailureError = null;

function isUpstreamWeatherError(err) {
  if (!err) return false;
  if (err.isUpstreamWeatherError) return true;
  if (TRANSIENT_HTTP_STATUSES.has(Number(err.httpStatus))) return true;
  const msg = String(err.message || '');
  return (
    /^Open-Meteo HTTP (429|5\d\d)\b/.test(msg) ||
    /Open-Meteo returned invalid forecast payload/i.test(msg) ||
    /abort|timeout|econnreset|etimedout|eai_again|fetch failed/i.test(msg) ||
    err.name === 'TimeoutError' ||
    err.name === 'AbortError'
  );
}

function isTransientUpstreamError(err) {
  if (!err) return false;
  if (TRANSIENT_HTTP_STATUSES.has(Number(err.httpStatus))) return true;
  const msg = String(err.message || '');
  return (
    /^Open-Meteo HTTP (429|5\d\d)\b/.test(msg) ||
    /abort|timeout|econnreset|etimedout|eai_again|fetch failed/i.test(msg) ||
    err.name === 'TimeoutError' ||
    err.name === 'AbortError'
  );
}

function getFailureCooldownMs() {
  const exp = Math.max(0, Math.min(_consecutiveFailures - 1, 2));
  return Math.min(L1_MAX_RETRY_MS, L1_STALE_RETRY_MS * Math.pow(2, exp));
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

function reportUpstreamFailureIfDue(fetchErr, usedStaleFallback) {
  if (usedStaleFallback) {
    return;
  }
  const now = Date.now();
  const isTransient = isTransientUpstreamError(fetchErr);
  if (isTransient && _consecutiveFailures < 2) {
    return;
  }
  if (_lastErrorReportAt && now - _lastErrorReportAt < ERROR_REPORT_COOLDOWN_MS) {
    return;
  }
  _lastErrorReportAt = now;
  const meta = {
    source: 'weatherService.fetch',
    consecutiveFailures: _consecutiveFailures,
    staleFallback: false,
  };
  if (!isTransient) {
    meta.featureKey = 'FEATURE_SMART_WEATHER';
  }
  errorReporter.report(fetchErr, meta).catch(() => {});
}

function getWeatherBackoffState() {
  return {
    consecutiveFailures: _consecutiveFailures,
    failureBackoffUntil: _failureBackoffUntil,
    lastErrorReportAt: _lastErrorReportAt,
  };
}

function getWeatherFreshness() {
  if (!_l1Cache) return { fetchedAt: null, source: 'none', isStale: true };
  return {
    fetchedAt: _l1Cache.fetchedAt || null,
    source: _l1Cache.source || 'l1_cache',
    isStale: Date.now() >= _l1Cache.freshUntil,
  };
}

function getRedisClient() {
  if (!process.env.REDIS_URL) return null;
  try {
    const r = require('./redisService');
    if (r && !r.isDummy) return r;
  } catch {}
  return null;
}

function setWeatherFetcherForTests(fn) {
  _customFetcherForTests = typeof fn === 'function' ? fn : null;
}

function clearWeatherCache() {
  _l1Cache = null;
  _inFlightFetch = null;
  _consecutiveFailures = 0;
  _lastErrorReportAt = 0;
  _failureBackoffUntil = 0;
  _lastFailureError = null;
}

function buildOpenMeteoUrl() {
  const lat = Number.isFinite(config.WEATHER_LAT) ? config.WEATHER_LAT : 41.3111;
  const lon = Number.isFinite(config.WEATHER_LON) ? config.WEATHER_LON : 69.2797;
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,rain,snowfall,weather_code,wind_speed_10m,wind_gusts_10m',
    hourly: 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation_probability,precipitation,rain,snowfall,weather_code,wind_speed_10m,wind_gusts_10m,visibility',
    daily: 'temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max',
    timezone: 'Asia/Tashkent',
    forecast_days: '2',
  });
  return `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
}

async function fetchOpenMeteoRaw() {
  if (_customFetcherForTests) {
    return _customFetcherForTests();
  }
  const url = buildOpenMeteoUrl();
  let lastErr = null;

  for (let attempt = 0; attempt <= FETCH_MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        const err = new Error(`Open-Meteo HTTP ${res.status}`);
        err.httpStatus = res.status;
        err.isUpstreamWeatherError = true;
        if (TRANSIENT_HTTP_STATUSES.has(res.status) && attempt < FETCH_MAX_RETRIES) {
          lastErr = err;
          await sleep(FETCH_RETRY_BASE_MS * Math.pow(2, attempt));
          continue;
        }
        throw err;
      }
      const json = await res.json();
      if (!json || !json.hourly || !Array.isArray(json.hourly.time)) {
        const err = new Error('Open-Meteo returned invalid forecast payload');
        err.isUpstreamWeatherError = true;
        throw err;
      }
      return json;
    } catch (err) {
      if (err && typeof err === 'object') {
        err.isUpstreamWeatherError = true;
      }
      lastErr = err;
      if (isTransientUpstreamError(err) && attempt < FETCH_MAX_RETRIES) {
        await sleep(FETCH_RETRY_BASE_MS * Math.pow(2, attempt));
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('Open-Meteo fetch failed');
}

async function getTashkentForecast(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && _l1Cache && now < _l1Cache.freshUntil) {
    return _l1Cache.data;
  }

  if (!forceRefresh && !_l1Cache && _lastFailureError && now < _failureBackoffUntil) {
    throw _lastFailureError;
  }

  if (_inFlightFetch) {
    return _inFlightFetch;
  }

  _inFlightFetch = (async () => {
    try {
      const redis = _customFetcherForTests ? null : getRedisClient();

      if (!forceRefresh && redis && typeof redis.get === 'function') {
        try {
          const raw = await redis.get(REDIS_KEY_FRESH);
          if (raw) {
            const parsed = JSON.parse(raw);
            const fetchedAt = parsed?._meta?.fetchedAt || Date.now();
            _l1Cache = {
              data: parsed,
              freshUntil: Date.now() + L1_FRESH_TTL_MS,
              staleUntil: Date.now() + L1_STALE_TTL_MS,
              fetchedAt,
              source: 'redis_fresh',
            };
            return parsed;
          }
        } catch (e) {
          logger.debug('weatherService Redis fresh read failed', { error: e.message });
        }
      }

      try {
        const freshData = await fetchOpenMeteoRaw();
        const ts = Date.now();
        _consecutiveFailures = 0;
        _failureBackoffUntil = 0;
        _lastFailureError = null;
        if (freshData && typeof freshData === 'object') {
          freshData._meta = { fetchedAt: ts, source: 'live' };
        }
        _l1Cache = {
          data: freshData,
          freshUntil: ts + L1_FRESH_TTL_MS,
          staleUntil: ts + L1_STALE_TTL_MS,
          fetchedAt: ts,
          source: 'live',
        };
        if (redis && typeof redis.set === 'function') {
          const serialized = JSON.stringify(freshData);
          redis.set(REDIS_KEY_FRESH, serialized, 'EX', REDIS_FRESH_TTL_SEC).catch(() => {});
          redis.set(REDIS_KEY_STALE, serialized, 'EX', REDIS_STALE_TTL_SEC).catch(() => {});
        }
        return freshData;
      } catch (fetchErr) {
        _consecutiveFailures += 1;
        const cooldownMs = getFailureCooldownMs();
        logger.warn('weatherService fetch failed, attempting stale fallback', {
          error: fetchErr.message,
          consecutiveFailures: _consecutiveFailures,
          retryAfterSec: Math.round(cooldownMs / 1000),
        });

        if (_l1Cache && Date.now() < _l1Cache.staleUntil) {
          _l1Cache.source = 'l1_stale';
          _l1Cache.freshUntil = Date.now() + cooldownMs;
          reportUpstreamFailureIfDue(fetchErr, true);
          return _l1Cache.data;
        }

        if (redis && typeof redis.get === 'function') {
          try {
            const staleRaw = await redis.get(REDIS_KEY_STALE);
            if (staleRaw) {
              const parsedStale = JSON.parse(staleRaw);
              const fetchedAt = parsedStale?._meta?.fetchedAt || null;
              _l1Cache = {
                data: parsedStale,
                freshUntil: Date.now() + cooldownMs,
                staleUntil: Date.now() + L1_STALE_TTL_MS,
                fetchedAt,
                source: 'redis_stale',
              };
              reportUpstreamFailureIfDue(fetchErr, true);
              return parsedStale;
            }
          } catch {}
        }

        _failureBackoffUntil = Date.now() + Math.min(cooldownMs, L1_STALE_RETRY_MS);
        _lastFailureError = fetchErr;
        reportUpstreamFailureIfDue(fetchErr, false);

        throw fetchErr;
      }
    } finally {
      // BUG-011: Always clear _inFlightFetch even on Redis fresh cache hit!
      _inFlightFetch = null;
    }
  })();

  return _inFlightFetch;
}

// ── WMO Weather Code Interpreter ─────────────────────────────────────────────

function interpretWmoCode(code) {
  const c = Number(code);
  const base = {
    label: 'O‘zgaruvchan havo',
    emoji: '🌤',
    isRain: false,
    isSnow: false,
    isFog: false,
    isFreezing: false,
    isStorm: false,
    isSevere: false,
  };

  if (c === 0) return { ...base, label: 'Ochiq va quyoshli', emoji: '☀️' };
  if (c === 1) return { ...base, label: 'Asosan ochiq', emoji: '🌤' };
  if (c === 2) return { ...base, label: 'Qisman bulutli', emoji: '⛅️' };
  if (c === 3) return { ...base, label: 'Bulutli', emoji: '☁️' };

  if (c === 45 || c === 48) {
    return {
      ...base,
      label: c === 48 ? 'Muzlovchi tuman (qirov)' : 'Tuman',
      emoji: '🌫',
      isFog: true,
      isFreezing: c === 48,
      isSevere: true,
    };
  }

  if (c >= 51 && c <= 55) {
    return { ...base, label: 'Mayda yomg‘ir (shivalash)', emoji: '🌦', isRain: true };
  }
  if (c === 56 || c === 57) {
    return {
      ...base,
      label: 'Muzlovchi yomg‘ir (yaxmalak xavfi)',
      emoji: '🧊',
      isRain: true,
      isFreezing: true,
      isSevere: true,
    };
  }
  if (c === 61 || c === 63 || c === 65) {
    const heavy = c === 65;
    return {
      ...base,
      label: heavy ? 'Kuchli yomg‘ir' : (c === 63 ? 'O‘rtacha yomg‘ir' : 'Yengil yomg‘ir'),
      emoji: '🌧',
      isRain: true,
      isSevere: heavy,
    };
  }
  if (c === 66 || c === 67) {
    return {
      ...base,
      label: 'Muzli yomg‘ir (sirpanchiq)',
      emoji: '🧊',
      isRain: true,
      isFreezing: true,
      isSevere: true,
    };
  }
  if ((c >= 71 && c <= 77) || c === 85 || c === 86) {
    const heavy = c === 75 || c === 86;
    return {
      ...base,
      label: heavy ? 'Kuchli qor yog‘ishi' : (c === 77 ? 'Qor donalari' : 'Qor yog‘ishi'),
      emoji: '❄️',
      isSnow: true,
      isSevere: true,
    };
  }
  if (c >= 80 && c <= 82) {
    return {
      ...base,
      label: c === 82 ? 'Kuchli jala yomg‘ir' : 'Jala yomg‘ir',
      emoji: '🌧',
      isRain: true,
      isSevere: c >= 81,
    };
  }
  if (c >= 95 && c <= 99) {
    return {
      ...base,
      label: c >= 96 ? 'Momaqaldiroq va do‘l' : 'Momaqaldiroq',
      emoji: '⛈',
      isRain: true,
      isStorm: true,
      isSevere: true,
    };
  }

  return base;
}

// ── Hourly Lookup & Interpolation ────────────────────────────────────────────

function numAt(arr, idx, fallback = 0) {
  if (!Array.isArray(arr) || idx < 0 || idx >= arr.length) return fallback;
  const v = Number(arr[idx]);
  return Number.isFinite(v) ? v : fallback;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function getHourSnapshot(forecast, dateIso, minutesFromMidnight) {
  const hourly = forecast?.hourly;
  if (!hourly || !Array.isArray(hourly.time) || hourly.time.length === 0) {
    return null;
  }

  const clampedMin = Math.max(0, Math.min(23 * 60 + 59, Number(minutesFromMidnight) || 0));
  const hourFloor = Math.floor(clampedMin / 60);
  const frac = (clampedMin % 60) / 60;
  const targetPrefix = `${dateIso}T${String(hourFloor).padStart(2, '0')}:00`;

  let idx0 = hourly.time.indexOf(targetPrefix);
  if (idx0 === -1) {
    const dayPrefix = `${dateIso}T`;
    idx0 = hourly.time.findIndex((t) => typeof t === 'string' && t.startsWith(dayPrefix));
    if (idx0 === -1) idx0 = 0;
  }
  const idx1 = Math.min(idx0 + 1, hourly.time.length - 1);

  const temp0 = numAt(hourly.temperature_2m, idx0, 0);
  const temp1 = numAt(hourly.temperature_2m, idx1, temp0);
  const feels0 = numAt(hourly.apparent_temperature, idx0, temp0);
  const feels1 = numAt(hourly.apparent_temperature, idx1, feels0);

  const temp = round1(temp0 + (temp1 - temp0) * frac);
  const feelsLike = round1(feels0 + (feels1 - feels0) * frac);
  const nearestIdx = frac >= 0.5 ? idx1 : idx0;

  const weatherCode = numAt(hourly.weather_code, nearestIdx, 0);
  const condition = interpretWmoCode(weatherCode);

  return {
    timeIso: hourly.time[nearestIdx] || targetPrefix,
    temp,
    feelsLike,
    humidity: Math.round(numAt(hourly.relative_humidity_2m, nearestIdx, 0)),
    precipProb: Math.round(numAt(hourly.precipitation_probability, nearestIdx, 0)),
    precipitation: round1(numAt(hourly.precipitation, nearestIdx, 0)),
    rain: round1(numAt(hourly.rain, nearestIdx, 0)),
    snowfall: round1(numAt(hourly.snowfall, nearestIdx, 0)),
    windSpeed: round1(numAt(hourly.wind_speed_10m, nearestIdx, 0)),
    windGusts: round1(numAt(hourly.wind_gusts_10m, nearestIdx, 0)),
    visibility: Math.round(numAt(hourly.visibility, nearestIdx, 10000)),
    weatherCode,
    condition,
  };
}

// ── Hazards & Sudden Drop Analyzer ───────────────────────────────────────────

function detectHazards(snapshot, extraSnapshots = [], dropAnalysis = null) {
  const all = [snapshot, ...(Array.isArray(extraSnapshots) ? extraSnapshots : [])].filter(Boolean);
  const hazards = [];
  const added = new Set();

  const pushHazard = (h) => {
    if (added.has(h.code)) return;
    added.add(h.code);
    hazards.push(h);
  };

  if (dropAnalysis && dropAnalysis.isSuddenDrop) {
    const dropStr = dropAnalysis.crossedFreezing
      ? `Harorat +${dropAnalysis.arrivalTemp}°C dan ${dropAnalysis.effectiveNowTemp}°C gacha (0°C dan pastga) tushib ketdi!`
      : `Havo kelgan vaqtingizga nisbatan ${dropAnalysis.tempDropFromArrival}°C ga keskin sovib ketdi (${dropAnalysis.arrivalTemp}°C ➔ ${dropAnalysis.effectiveNowTemp}°C).`;
    pushHazard({
      code: 'SUDDEN_DROP',
      emoji: '📉🥶',
      severity: 'high',
      title: 'Harorat keskin tushib ketdi!',
      tip: dropStr,
    });
  }

  for (const s of all) {
    const c = s.condition || interpretWmoCode(s.weatherCode);

    if (c.isStorm) {
      pushHazard({
        code: 'STORM',
        emoji: '⛈',
        severity: 'high',
        title: c.label,
        tip: 'Momaqaldiroq va kuchli shamoldan ehtiyot bo‘ling, ochiq joylarda uzoq qolmang.',
      });
    }
    if (c.isFreezing || (s.temp <= 0 && (s.rain > 0 || s.precipitation > 0))) {
      pushHazard({
        code: 'FREEZING_RAIN',
        emoji: '🧊',
        severity: 'high',
        title: 'Muzlovchi yomg‘ir va yaxmalak xavfi',
        tip: 'Yo‘llar sirpanchiq bo‘lishi mumkin — qulay va sirpanmaydigan oyoq kiyim kiying.',
      });
    }
    if (c.isSnow || s.snowfall > 0) {
      pushHazard({
        code: 'SNOW',
        emoji: '❄️',
        severity: 'high',
        title: c.label || 'Qor yog‘ishi',
        tip: 'Issiq kurtka, bosh kiyim va suv o‘tkazmaydigan oyoq kiyim tavsiya etiladi.',
      });
    }
    if (c.isRain || s.rain > 0 || s.precipProb >= 55) {
      pushHazard({
        code: 'RAIN',
        emoji: '🌧',
        severity: s.rain >= 2 ? 'high' : 'medium',
        title: c.isRain ? c.label : `Yomg‘ir ehtimoli yuqori (${s.precipProb}%)`,
        tip: 'O‘zingiz bilan soyabon (zontik) olishni unutmang!',
      });
    }
    if (c.isFog || (s.visibility > 0 && s.visibility < 1000)) {
      pushHazard({
        code: 'FOG',
        emoji: '🌫',
        severity: 'medium',
        title: c.isFog ? c.label : `Ko‘rish masofasi past (${s.visibility} m tuman)`,
        tip: 'Tuman tufayli yo‘llarda ehtiyot bo‘ling va vaqtni zaxira bilan rejalang.',
      });
    }
    if (s.windGusts >= 40 || s.windSpeed >= 28) {
      pushHazard({
        code: 'STRONG_WIND',
        emoji: '💨',
        severity: 'medium',
        title: `Kuchli shamol (${Math.round(Math.max(s.windGusts, s.windSpeed))} km/soat)`,
        tip: 'Shamolga chidamli ustki kiyim kiying, soyabon ishlatishda ehtiyot bo‘ling.',
      });
    }
    if (s.temp <= -5 || s.feelsLike <= -8) {
      pushHazard({
        code: 'EXTREME_COLD',
        emoji: '🥶',
        severity: 'high',
        title: `Kuchli sovuq (${s.temp}°C, his etilishi ${s.feelsLike}°C)`,
        tip: 'Qalin issiq kiyim, sharf va qo‘lqop kiyish zarur.',
      });
    }
    if (s.temp >= 36) {
      pushHazard({
        code: 'EXTREME_HEAT',
        emoji: '🥵',
        severity: 'medium',
        title: `Jazirama issiq (${s.temp}°C)`,
        tip: 'Yengil kiyining va o‘zingiz bilan suv olib yuring.',
      });
    }
  }

  return hazards;
}

function analyzeCommuteWeather(forecast, options = {}) {
  const {
    dateIso,
    arrivalMin = 8 * 60,
    dismissalMin = 12 * 60 + 20,
    nowMin = arrivalMin,
    tempDropThresholdC = 5,
  } = options;

  const atArrival = getHourSnapshot(forecast, dateIso, arrivalMin);
  const atDismissal = getHourSnapshot(forecast, dateIso, dismissalMin);
  const currentSnap = getHourSnapshot(forecast, dateIso, nowMin) || atArrival;

  let current = currentSnap;
  if (forecast?.current && Math.abs(nowMin - arrivalMin) > 15 && nowMin === options.nowMin && !options.ignoreCurrentBlock) {
    // Prefer hourly snapshot for deterministic historical/future tests; use current block only if matching live hour
  }

  const daily = forecast?.daily || {};
  let dayIdx = Array.isArray(daily.time) ? daily.time.indexOf(dateIso) : 0;
  if (dayIdx < 0) dayIdx = 0;
  const dayMin = round1(numAt(daily.temperature_2m_min, dayIdx, Math.min(atArrival?.temp ?? 0, atDismissal?.temp ?? 0)));
  const dayMax = round1(numAt(daily.temperature_2m_max, dayIdx, Math.max(atArrival?.temp ?? 0, atDismissal?.temp ?? 0)));
  const sunrise = Array.isArray(daily.sunrise) && daily.sunrise[dayIdx] ? String(daily.sunrise[dayIdx]).slice(11, 16) : null;
  const sunset = Array.isArray(daily.sunset) && daily.sunset[dayIdx] ? String(daily.sunset[dayIdx]).slice(11, 16) : null;

  const arrivalTemp = atArrival ? atArrival.temp : current.temp;
  const effectiveNowTemp = round1(Math.min(current.temp, atDismissal ? atDismissal.temp : current.temp));
  const tempDropFromArrival = round1(arrivalTemp - effectiveNowTemp);

  const arrivalFeels = atArrival ? atArrival.feelsLike : current.feelsLike;
  const effectiveNowFeels = round1(Math.min(current.feelsLike, atDismissal ? atDismissal.feelsLike : current.feelsLike));
  const feelsDropFromArrival = round1(arrivalFeels - effectiveNowFeels);

  const crossedFreezing = arrivalTemp > 1 && effectiveNowTemp <= 0 && tempDropFromArrival >= 3;
  const threshold = Number(tempDropThresholdC) || 5;
  const isSuddenDrop =
    tempDropFromArrival >= threshold ||
    feelsDropFromArrival >= threshold + 1 ||
    crossedFreezing;

  const expectedDropByDismissal = atArrival && atDismissal
    ? round1(atArrival.temp - atDismissal.temp)
    : 0;

  const dropAnalysis = {
    arrivalTemp,
    effectiveNowTemp,
    tempDropFromArrival,
    feelsDropFromArrival,
    crossedFreezing,
    isSuddenDrop,
    expectedDropByDismissal,
    threshold,
  };

  const hazards = detectHazards(current, [atDismissal], dropAnalysis);
  const preClassHazards = detectHazards(atArrival, [atDismissal], {
    ...dropAnalysis,
    isSuddenDrop: expectedDropByDismissal >= threshold || (arrivalTemp > 1 && (atDismissal?.temp ?? arrivalTemp) <= 0 && expectedDropByDismissal >= 3),
    tempDropFromArrival: expectedDropByDismissal,
    effectiveNowTemp: atDismissal?.temp ?? arrivalTemp,
  });

  return {
    dateIso,
    current,
    atArrival,
    atDismissal,
    dayMin,
    dayMax,
    sunrise,
    sunset,
    dropAnalysis,
    hazards,
    preClassHazards,
    hasSevereWeather: hazards.some((h) => h.severity === 'high'),
    hasAlertCondition: hazards.length > 0,
  };
}

function getSmartClothingAdvice(snapshot, dayMinTemp, hazards = [], expectedDropByDismissal = 0) {
  if (!snapshot) return '';
  const minT = Math.min(snapshot.temp, snapshot.feelsLike, Number.isFinite(dayMinTemp) ? dayMinTemp : snapshot.temp);
  const codes = new Set((hazards || []).map((h) => h.code));

  const tips = [];
  if (minT <= 0) {
    tips.push('🧥 Qalin qishki kurtka/palto, issiq bosh kiyim va qo‘lqop kiying.');
  } else if (minT <= 7) {
    tips.push('🧥 Issiq kurtka va sharf kiyish tavsiya etiladi — havo salqin.');
  } else if (minT <= 14) {
    tips.push('🧥 Yengil kurtka yoki sviter olib chiqing.');
  } else if (minT <= 22) {
    tips.push('👕 Qulay yengil kiyim mos keladi.');
  } else {
    tips.push('☀️ Yengil va havo o‘tkazadigan kiyim kiying.');
  }

  if (codes.has('RAIN') || codes.has('FREEZING_RAIN') || codes.has('STORM')) {
    tips.push('☂️ Soyabon (zontik) va suv o‘tkazmaydigan oyoq kiyim oling.');
  }
  if (codes.has('SNOW') || codes.has('FREEZING_RAIN')) {
    tips.push('🥾 Sirpanmaydigan issiq oyoq kiyim kiyganingiz ma’qul.');
  }
  if (expectedDropByDismissal >= 5) {
    tips.push(`⚠️ Dars tugashiga borib havo ${expectedDropByDismissal}°C ga soviydi — issiqroq kiyinib chiqing!`);
  }

  return tips.join('\n');
}

// ── HTML Formatters ──────────────────────────────────────────────────────────

function formatPreClassWeatherCard(analysis, options = {}) {
  const {
    groupName = '',
    firstLesson = null,
    lastLesson = null,
    shiftLabel = '',
    timingLabel = '',
    clothingTipsEnabled = true,
  } = options;

  const city = escapeHtml(config.WEATHER_CITY_NAME || 'Toshkent');
  const arr = analysis.atArrival || analysis.current;
  const dis = analysis.atDismissal || arr;
  const cond = arr.condition || interpretWmoCode(arr.weatherCode);

  const lines = [
    `${cond.emoji} <b>O‘qishga chiqishdan oldingi ob-havo (${city})</b>`,
    timingLabel ? `⏰ <i>${escapeHtml(timingLabel)}</i>` : '',
    '━━━━━━━━━━━━━━━━━━━━',
  ].filter(Boolean);

  if (groupName || firstLesson) {
    const startT = firstLesson?.startTime || '08:00';
    const endT = lastLesson?.endTime || '';
    const span = endT ? `${startT}–${endT}` : startT;
    lines.push(
      `🎓 <b>Guruh:</b> ${escapeHtml(groupName || '—')}${shiftLabel ? ` (${escapeHtml(shiftLabel)})` : ''}`,
      `🕒 <b>Bugungi darslar:</b> <code>${escapeHtml(span)}</code>`,
      ''
    );
  }

  lines.push(
    `🌡 <b>Chiqish vaqtida:</b> <b>${arr.temp}°C</b> (his etilishi: ${arr.feelsLike}°C) — ${escapeHtml(cond.label)}`,
    `🏁 <b>Dars tugashida (${escapeHtml(lastLesson?.endTime || '')}):</b> <b>${dis.temp}°C</b> — ${escapeHtml(dis.condition?.label || '')}`,
    `💧 <b>Yog‘ingarchilik ehtimoli:</b> ${Math.max(arr.precipProb, dis.precipProb)}% • 💨 <b>Shamol:</b> ${arr.windSpeed ?? '—'} km/soat`,
    `📊 <b>Kunlik harorat:</b> ${analysis.dayMin}°C ... ${analysis.dayMax}°C`
  );

  const hazards = analysis.preClassHazards || analysis.hazards || [];
  if (hazards.length > 0) {
    lines.push('', '⚠️ <b>Alohida ogohlantirishlar:</b>');
    for (const h of hazards) {
      lines.push(`${h.emoji} <b>${escapeHtml(h.title)}:</b> ${escapeHtml(h.tip)}`);
    }
  }

  if (clothingTipsEnabled) {
    const advice = getSmartClothingAdvice(
      arr,
      Math.min(analysis.dayMin, dis.temp),
      hazards,
      analysis.dropAnalysis?.expectedDropByDismissal || 0
    );
    if (advice) {
      lines.push('', `🧣 <b>Tavsiya:</b>\n${escapeHtml(advice)}`);
    }
  }

  return lines.join('\n');
}

function formatCompactWeatherFooter(analysis, options = {}) {
  const {
    firstLesson = null,
    lastLesson = null,
    clothingTipsEnabled = true,
  } = options;

  const city = escapeHtml(config.WEATHER_CITY_NAME || 'Toshkent');
  const arr = analysis.atArrival || analysis.current;
  const dis = analysis.atDismissal || arr;
  const cond = arr.condition || interpretWmoCode(arr.weatherCode);
  const startT = escapeHtml(firstLesson?.startTime || '08:00');
  const endT = escapeHtml(lastLesson?.endTime || '12:20');
  const maxPrecip = Math.max(arr.precipProb || 0, dis.precipProb || 0);

  const lines = [
    '━━━━━━━━━━━━━━━━━━━━',
    `${cond.emoji} <b>Ob-havo (${city}):</b> <b>${arr.temp}°C</b> (his: ${arr.feelsLike}°C) — ${escapeHtml(cond.label)}`,
    `🕒 Kirish (${startT}): <b>${arr.temp}°C</b> ➔ Chiqish (${endT}): <b>${dis.temp}°C</b> • 💧 ${maxPrecip}%`,
  ];

  const hazards = analysis.preClassHazards || analysis.hazards || [];
  if (hazards.length > 0) {
    const top = hazards[0];
    lines.push(`⚠️ <b>${escapeHtml(top.title)}</b>`);
  } else if (clothingTipsEnabled) {
    const advice = getSmartClothingAdvice(
      arr,
      Math.min(analysis.dayMin, dis.temp),
      hazards,
      analysis.dropAnalysis?.expectedDropByDismissal || 0
    );
    const firstTip = String(advice || '').split('\n').find(Boolean);
    if (firstTip) {
      lines.push(escapeHtml(firstTip));
    }
  }

  return lines.join('\n');
}

function formatPreDismissalWeatherCard(analysis, options = {}) {
  const {
    groupName = '',
    firstLesson = null,
    lastLesson = null,
    minutesUntilEnd = 30,
    clothingTipsEnabled = true,
  } = options;

  const city = escapeHtml(config.WEATHER_CITY_NAME || 'Toshkent');
  const nowSnap = analysis.current;
  const arr = analysis.atArrival || nowSnap;
  const cond = nowSnap.condition || interpretWmoCode(nowSnap.weatherCode);
  const hasAlerts = analysis.hazards && analysis.hazards.length > 0;

  const headerIcon = hasAlerts ? '🚨' : cond.emoji;
  const lines = [
    `${headerIcon} <b>Dars tugashiga ${Number(minutesUntilEnd) || 30} daqiqa qoldi — Tashqari ob-havo (${city})</b>`,
    '━━━━━━━━━━━━━━━━━━━━',
  ];

  if (groupName) {
    lines.push(`🎓 <b>Guruh:</b> ${escapeHtml(groupName)} (oxirgi dars: <code>${escapeHtml(lastLesson?.endTime || '')}</code>)`);
  }

  lines.push(
    `🌡 <b>Hozir tashqarida:</b> <b>${nowSnap.temp}°C</b> (his etilishi: ${nowSnap.feelsLike}°C) — ${escapeHtml(cond.label)}`,
    `🕒 <b>Kelgan vaqtingizda (${escapeHtml(firstLesson?.startTime || '')}):</b> ${arr.temp}°C`,
    `💧 <b>Namlik:</b> ${nowSnap.humidity ?? '—'}% • 💨 <b>Shamol:</b> ${nowSnap.windSpeed ?? '—'} km/soat`
  );

  if (analysis.hazards && analysis.hazards.length > 0) {
    lines.push('', '⚠️ <b>DIQQAT — Tashqarida noqulay sharoit:</b>');
    for (const h of analysis.hazards) {
      lines.push(`${h.emoji} <b>${escapeHtml(h.title)}</b>\n   <i>${escapeHtml(h.tip)}</i>`);
    }
  } else {
    lines.push('', '✅ <i>Tashqarida keskin o‘zgarish yoki xavfli ob-havo kuzatilmadi.</i>');
  }

  if (clothingTipsEnabled) {
    const advice = getSmartClothingAdvice(nowSnap, nowSnap.temp, analysis.hazards, 0);
    if (advice) {
      lines.push('', `🧥 <b>Qaytish tavsiyasi:</b>\n${escapeHtml(advice)}`);
    }
  }

  return lines.join('\n');
}

function formatLiveWeatherCard(analysis, options = {}) {
  const { groupName = null, firstLesson = null, lastLesson = null, isHolidayOff = false } = options;
  const city = escapeHtml(config.WEATHER_CITY_NAME || 'Toshkent');
  const cur = analysis.current;
  const cond = cur.condition || interpretWmoCode(cur.weatherCode);

  const lines = [
    `${cond.emoji} <b>${city} — Aqlli Ob-havo Monitoringi</b>`,
    '━━━━━━━━━━━━━━━━━━━━',
    `🌡 <b>Hozirgi harorat:</b> <b>${cur.temp}°C</b> (his etilishi: ${cur.feelsLike}°C)`,
    `☁️ <b>Holat:</b> ${escapeHtml(cond.label)}`,
    `📊 <b>Bugungi diapazon:</b> ${analysis.dayMin}°C ... ${analysis.dayMax}°C`,
    `💧 <b>Namlik:</b> ${cur.humidity}% • 🌧 <b>Yog‘in ehtimoli:</b> ${cur.precipProb}%`,
    `💨 <b>Shamol:</b> ${cur.windSpeed ?? '—'} km/soat (shiddati: ${cur.windGusts ?? '—'} km/soat)`,
  ];

  if (analysis.sunrise && analysis.sunset) {
    lines.push(`🌅 <b>Quyosh:</b> ${escapeHtml(analysis.sunrise)} — 🌇 ${escapeHtml(analysis.sunset)}`);
  }

  if (groupName && firstLesson && lastLesson && !isHolidayOff) {
    const arr = analysis.atArrival || cur;
    const dis = analysis.atDismissal || cur;
    lines.push(
      '',
      `🎓 <b>Guruhingiz (${escapeHtml(groupName)}) bugungi smenasi:</b>`,
      `• Kirish (${escapeHtml(firstLesson.startTime)}): <b>${arr.temp}°C</b> ${arr.condition?.emoji || ''}`,
      `• Chiqish (${escapeHtml(lastLesson.endTime)}): <b>${dis.temp}°C</b> ${dis.condition?.emoji || ''}`
    );
  } else if (isHolidayOff) {
    lines.push('', '🎉 <i>Bugun dam olish kuni — avtomatik smena ogohlantirishlari pauzada.</i>');
  }

  if (analysis.hazards && analysis.hazards.length > 0) {
    lines.push('', '⚠️ <b>Faol ogohlantirishlar:</b>');
    for (const h of analysis.hazards) {
      lines.push(`${h.emoji} ${escapeHtml(h.title)}`);
    }
  }

  return lines.join('\n');
}

// ── Time Snapping Helper (5-minute cron alignment) ───────────────────────────

function snapTo5MinuteInterval(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;

  const origH = parseInt(match[1], 10);
  const origM = parseInt(match[2], 10);
  if (origH < 5 || origH > 22) return null;
  const totalMin = origH * 60 + origM;
  const isExact5 = origM % 5 === 0;
  const snappedTotal = Math.round(totalMin / 5) * 5;

  // WTH-02: Never wrap 22:58 backward to 22:00 — reject out-of-window snapped times cleanly
  if (snappedTotal < 5 * 60 || snappedTotal > 22 * 60) return null;

  const hh = Math.floor(snappedTotal / 60);
  const finalMM = snappedTotal % 60;
  const original = `${String(origH).padStart(2, '0')}:${String(origM).padStart(2, '0')}`;
  const snappedTime = `${String(hh).padStart(2, '0')}:${String(finalMM).padStart(2, '0')}`;
  return {
    isValid: true,
    isExact5,
    original,
    snappedTime,
    hh,
    mm: finalMM,
  };
}

// ── Telegram 10.4 Weather Widget Builders ────────────────────────────────────

function extractHourlyTimeline(forecast, dateIso, startMin = 0, count = 8) {
  const hourly = forecast?.hourly;
  if (!hourly || !Array.isArray(hourly.time) || hourly.time.length === 0) {
    return [];
  }

  const clampedMin = Math.max(0, Math.min(23 * 60 + 59, Number(startMin) || 0));
  const hourFloor = Math.floor(clampedMin / 60);
  const targetPrefix = `${dateIso}T${String(hourFloor).padStart(2, '0')}:00`;

  let startIdx = hourly.time.indexOf(targetPrefix);
  if (startIdx === -1) {
    const dayPrefix = `${dateIso}T`;
    startIdx = hourly.time.findIndex((t) => typeof t === 'string' && t.startsWith(dayPrefix));
    if (startIdx === -1) startIdx = 0;
  }

  const maxCount = Math.max(1, Math.min(24, Number(count) || 8));
  const endIdx = Math.min(hourly.time.length, startIdx + maxCount);
  const out = [];

  for (let i = startIdx; i < endIdx; i++) {
    const iso = String(hourly.time[i] || '');
    const hh = iso.length >= 16 ? iso.slice(11, 16) : `${String(i % 24).padStart(2, '0')}:00`;
    const code = numAt(hourly.weather_code, i, 0);
    const cond = interpretWmoCode(code);
    out.push({
      h: hh,
      t: round1(numAt(hourly.temperature_2m, i, 0)),
      fl: round1(numAt(hourly.apparent_temperature, i, 0)),
      p: Math.round(numAt(hourly.precipitation_probability, i, 0)),
      w: round1(numAt(hourly.wind_speed_10m, i, 0)),
      c: code,
      e: cond.emoji,
      lbl: cond.label,
    });
  }

  return out;
}

function buildWeatherWidgetPayload(forecast, analysis, options = {}) {
  const {
    mode = 'live',
    groupName = null,
    shiftLabel = '',
    timingLabel = '',
    firstLesson = null,
    lastLesson = null,
    minutesUntilEnd = 30,
    isHolidayOff = false,
    clothingTipsEnabled = true,
    prefs = null,
    updatedAt = null,
    startHourMin = null,
  } = options;

  const city = String(config.WEATHER_CITY_NAME || 'Toshkent');
  const cur = analysis?.current || {
    temp: 0,
    feelsLike: 0,
    humidity: 0,
    precipProb: 0,
    precipitation: 0,
    windSpeed: 0,
    windGusts: 0,
    visibility: 10000,
    weatherCode: 0,
    condition: interpretWmoCode(0),
  };
  const arr = analysis?.atArrival || cur;
  const dis = analysis?.atDismissal || cur;
  const curCond = cur.condition || interpretWmoCode(cur.weatherCode);

  const activeHazards = mode === 'pre'
    ? (analysis?.preClassHazards || analysis?.hazards || [])
    : (analysis?.hazards || []);

  let adviceLines = [];
  if (clothingTipsEnabled !== false) {
    const refSnap = mode === 'pre' ? arr : cur;
    const minRefTemp = mode === 'pre'
      ? Math.min(Number.isFinite(analysis?.dayMin) ? analysis.dayMin : refSnap.temp, dis.temp)
      : cur.temp;
    const expectedDrop = mode === 'pre' ? (analysis?.dropAnalysis?.expectedDropByDismissal || 0) : 0;
    const rawAdvice = getSmartClothingAdvice(refSnap, minRefTemp, activeHazards, expectedDrop);
    adviceLines = rawAdvice ? rawAdvice.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  }

  let effectiveHourMin = Number.isFinite(startHourMin) ? startHourMin : null;
  if (effectiveHourMin === null) {
    if (cur.timeIso && String(cur.timeIso).length >= 13) {
      const hh = parseInt(String(cur.timeIso).slice(11, 13), 10);
      if (Number.isFinite(hh)) effectiveHourMin = hh * 60;
    }
    if (effectiveHourMin === null) effectiveHourMin = 8 * 60;
  }

  const hourly = extractHourlyTimeline(forecast, analysis?.dateIso || '', effectiveHourMin, 8);

  const timeFormatted = updatedAt || new Date().toLocaleTimeString('uz-UZ', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Tashkent',
  });

  return {
    title: `${city} Ob-havo`,
    mode: mode === 'pre' || mode === 'end' ? mode : 'live',
    city,
    dateIso: analysis?.dateIso || '',
    updatedAt: timeFormatted,
    groupName: groupName || null,
    shiftLabel: shiftLabel || '',
    timingLabel: timingLabel || '',
    minutesUntilEnd: Number(minutesUntilEnd) || 30,
    isHolidayOff: Boolean(isHolidayOff),
    current: {
      temp: cur.temp,
      feelsLike: cur.feelsLike,
      humidity: cur.humidity,
      precipProb: cur.precipProb,
      precipitation: cur.precipitation,
      windSpeed: cur.windSpeed,
      windGusts: cur.windGusts,
      visibility: cur.visibility,
      code: cur.weatherCode,
      label: curCond.label,
      emoji: curCond.emoji,
    },
    day: {
      min: analysis?.dayMin ?? cur.temp,
      max: analysis?.dayMax ?? cur.temp,
      sunrise: analysis?.sunrise || null,
      sunset: analysis?.sunset || null,
    },
    commute: {
      startTime: firstLesson?.startTime || '08:00',
      endTime: lastLesson?.endTime || '12:20',
      arrival: {
        temp: arr.temp,
        feelsLike: arr.feelsLike,
        precipProb: arr.precipProb,
        code: arr.weatherCode,
        label: arr.condition?.label || '',
        emoji: arr.condition?.emoji || '🌤',
      },
      dismissal: {
        temp: dis.temp,
        feelsLike: dis.feelsLike,
        precipProb: dis.precipProb,
        code: dis.weatherCode,
        label: dis.condition?.label || '',
        emoji: dis.condition?.emoji || '🌤',
      },
      drop: {
        diff: analysis?.dropAnalysis?.tempDropFromArrival || 0,
        expected: analysis?.dropAnalysis?.expectedDropByDismissal || 0,
        isSudden: Boolean(analysis?.dropAnalysis?.isSuddenDrop),
        crossedFreezing: Boolean(analysis?.dropAnalysis?.crossedFreezing),
        threshold: analysis?.dropAnalysis?.threshold || 5,
      },
    },
    hourly,
    hazards: activeHazards.slice(0, 5).map((h) => ({
      code: h.code,
      emoji: h.emoji,
      severity: h.severity,
      title: h.title,
      tip: h.tip,
    })),
    advice: adviceLines,
    prefs: prefs ? {
      weatherEnabled: prefs.weather_enabled !== false,
      preClassMode: prefs.pre_class_mode || 'offset_before_first',
      preClassOffset: Number(prefs.pre_class_offset_min) || 90,
      preDismissalOffset: Number(prefs.pre_dismissal_offset_min) || 30,
      preDismissalMode: prefs.pre_dismissal_mode || 'always',
      dropThreshold: Number(prefs.temp_drop_threshold_c) || 5,
      clothingTips: prefs.clothing_tips_enabled !== false,
    } : null,
  };
}

function makeSafeWeatherWidgetPublicData(widgetPayload = {}) {
  const cur = widgetPayload.current || {};
  const day = widgetPayload.day || {};
  const com = widgetPayload.commute || {};
  const arr = com.arrival || {};
  const dis = com.dismissal || {};
  const drop = com.drop || {};

  const compact = {
    t: 'w',
    m: widgetPayload.mode || 'live',
    city: String(widgetPayload.city || 'Toshkent').slice(0, 24),
    upd: String(widgetPayload.updatedAt || '').slice(0, 8),
    tmp: cur.temp ?? 0,
    fl: cur.feelsLike ?? 0,
    hum: cur.humidity ?? 0,
    pp: cur.precipProb ?? 0,
    ws: cur.windSpeed ?? 0,
    cd: cur.code ?? 0,
    lbl: String(cur.label || '').slice(0, 32),
    mn: day.min ?? 0,
    mx: day.max ?? 0,
    grp: widgetPayload.groupName ? String(widgetPayload.groupName).slice(0, 20) : '',
    st: String(com.startTime || '08:00').slice(0, 5),
    et: String(com.endTime || '12:20').slice(0, 5),
    at: arr.temp ?? cur.temp ?? 0,
    dt: dis.temp ?? cur.temp ?? 0,
    drp: drop.isSudden ? (drop.diff || 0) : 0,
    hz: (widgetPayload.hazards || []).slice(0, 2).map((h) => String(h.title || '').slice(0, 42)),
    tip: String((widgetPayload.advice && widgetPayload.advice[0]) || '').slice(0, 90),
    hrs: (widgetPayload.hourly || []).slice(0, 6).map((x) => [
      String(x.h || '').slice(0, 2),
      Math.round(Number(x.t) || 0),
      Math.round(Number(x.p) || 0),
      Number(x.c) || 0,
    ]),
  };

  let serialized = JSON.stringify(compact);
  if (Buffer.byteLength(serialized, 'utf8') > 980) {
    compact.hrs = compact.hrs.slice(0, 4);
    serialized = JSON.stringify(compact);
  }
  if (Buffer.byteLength(serialized, 'utf8') > 980) {
    compact.tip = compact.tip.slice(0, 45);
    compact.hz = compact.hz.slice(0, 1).map((s) => s.slice(0, 28));
    serialized = JSON.stringify(compact);
  }
  if (Buffer.byteLength(serialized, 'utf8') > 980) {
    compact.hrs = [];
    compact.tip = '';
    serialized = JSON.stringify(compact);
  }
  if (Buffer.byteLength(serialized, 'utf8') > 1024) {
    compact.hz = [];
    compact.lbl = compact.lbl.slice(0, 16);
    serialized = JSON.stringify(compact);
  }

  return serialized;
}

module.exports = {
  getTashkentForecast,
  getWeatherFreshness,
  interpretWmoCode,
  getHourSnapshot,
  detectHazards,
  analyzeCommuteWeather,
  getSmartClothingAdvice,
  formatPreClassWeatherCard,
  formatCompactWeatherFooter,
  formatPreDismissalWeatherCard,
  formatLiveWeatherCard,
  snapTo5MinuteInterval,
  extractHourlyTimeline,
  buildWeatherWidgetPayload,
  makeSafeWeatherWidgetPublicData,
  isUpstreamWeatherError,
  getWeatherBackoffState,
  setWeatherFetcherForTests,
  clearWeatherCache,
};
