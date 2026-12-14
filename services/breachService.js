/**
 * Live Email & Dark Web Breach Intelligence Service
 * Queries the public XposedOrNot Breach Analytics API v1 with in-memory TTL caching
 * and graceful degradation on upstream timeouts or rate limits.
 */

const BREACH_API_BASE = 'https://api.xposedornot.com/v1/breach-analytics';
const REQUEST_TIMEOUT_MS = 8500;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_CACHE_ENTRIES = 250;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const breachCache = new Map();
const UPSTREAM_MIN_GAP_MS = 1100;
let lastUpstreamAt = 0;
let upstreamQueue = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduleUpstreamFetch(fn) {
  const run = upstreamQueue.then(async () => {
    const elapsed = Date.now() - lastUpstreamAt;
    if (elapsed < UPSTREAM_MIN_GAP_MS) {
      await sleep(UPSTREAM_MIN_GAP_MS - elapsed);
    }
    lastUpstreamAt = Date.now();
    return fn();
  });
  upstreamQueue = run.catch(() => {});
  return run;
}

function isValidEmail(rawEmail) {
  if (typeof rawEmail !== 'string') return false;
  const trimmed = rawEmail.trim();
  return trimmed.length >= 5 && trimmed.length <= 254 && EMAIL_REGEX.test(trimmed);
}

function getCachedEntry(key) {
  const entry = breachCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    breachCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedEntry(key, value) {
  if (breachCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = breachCache.keys().next().value;
    if (oldestKey) breachCache.delete(oldestKey);
  }
  breachCache.set(key, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    value
  });
}

function parseExposedDataList(rawData) {
  if (Array.isArray(rawData)) {
    return rawData.map((s) => String(s || '').trim()).filter(Boolean);
  }
  if (typeof rawData === 'string') {
    return rawData.split(';').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function normalizeBreachRecord(raw) {
  return {
    name: String(raw?.breach || 'Unknown Breach').trim(),
    domain: String(raw?.domain || '').trim(),
    industry: String(raw?.industry || 'General').trim() || 'General',
    breachDate: String(raw?.xposed_date || raw?.breach_date || 'Unknown').trim(),
    recordsExposed: Number(raw?.xposed_records || 0) || 0,
    passwordRisk: String(raw?.password_risk || 'unknown').trim(),
    exposedData: parseExposedDataList(raw?.xposed_data),
    details: String(raw?.details || '').trim(),
    verified: String(raw?.verified || '').toLowerCase() === 'yes'
  };
}

function parseYearSortKey(dateStr) {
  const match = String(dateStr || '').match(/\d{4}/);
  return match ? Number(match[0]) : 0;
}

function computeVerdict({ breachCount, pastesCount, breaches, passwordStrength, xposedRisk }) {
  const plainCount = Number(passwordStrength.PlainText || 0) || 0;
  const weakCount = Number(passwordStrength.EasyToCrack || 0) || 0;
  const strongCount = Number(passwordStrength.StrongHash || 0) || 0;

  const hasPlaintext = plainCount > 0 || breaches.some((b) => /plain\s*text/i.test(b.passwordRisk));
  const hasEasyCrack = weakCount > 0 || breaches.some((b) => /easy/i.test(b.passwordRisk));
  const hasPasswordData = breaches.some((b) =>
    b.exposedData.some((item) => /password/i.test(item))
  );

  if (breachCount === 0 && pastesCount === 0) {
    return {
      status: 'SAFE',
      riskScore: 0,
      riskTier: 'CLEAN — NO LEAKS DETECTED',
      severityClass: 'status-safe',
      summary: 'No matching credential dumps or public data breaches were found for this email in dark web repositories.',
      passwordSummary: { plainCount: 0, weakCount: 0, strongCount: 0 }
    };
  }

  const upstreamScore = Number(xposedRisk?.risk_score || 0) || 0;
  let score = Math.max(42, upstreamScore);

  if (hasPlaintext) score = Math.max(score, 88);
  else if (hasEasyCrack || breachCount >= 5) score = Math.max(score, 76);
  else if (hasPasswordData || pastesCount > 0) score = Math.max(score, 64);

  score = Math.min(99, Math.round(score + Math.min(breachCount * 1.5, 12)));

  const isCritical = score >= 75 || hasPlaintext || breachCount >= 5;
  return {
    status: isCritical ? 'CRITICAL' : 'EXPOSED',
    riskScore: score,
    riskTier: isCritical ? 'CRITICAL CREDENTIAL EXPOSURE' : 'DATA BREACH EXPOSURE FOUND',
    severityClass: isCritical ? 'status-critical' : 'status-high',
    summary: hasPlaintext
      ? `Found in ${breachCount} known data breach(es) including plaintext or weak password exposure. Change reused passwords and enable 2FA immediately.`
      : `Found in ${breachCount} known data breach(es)${pastesCount > 0 ? ` and ${pastesCount} public paste(s)` : ''}. Audit accounts sharing this email and rotate passwords.`,
    passwordSummary: { plainCount, weakCount, strongCount }
  };
}

/**
 * Checks an email address against XposedOrNot Breach Analytics.
 * @param {string} rawEmail
 */
async function checkEmailBreaches(rawEmail) {
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!isValidEmail(email)) {
    const err = new Error('Please enter a valid email address (e.g. name@domain.com).');
    err.statusCode = 400;
    throw err;
  }

  const cached = getCachedEntry(email);
  if (cached) {
    return {
      ...cached,
      cached: true,
      checkedAt: new Date().toISOString()
    };
  }

  const fetchBreachAnalytics = async () => {
    const url = `${BREACH_API_BASE}?email=${encodeURIComponent(email)}`;
    const doFetch = async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        return await fetch(url, {
          method: 'GET',
          signal: controller.signal,
          headers: {
            'Accept': 'application/json',
            'User-Agent': 'CyberRakshak-BreachInspector/1.0'
          }
        });
      } finally {
        clearTimeout(timer);
      }
    };

    let res = await scheduleUpstreamFetch(doFetch);
    if (res.status === 429) {
      await sleep(1300);
      res = await scheduleUpstreamFetch(doFetch);
    }
    return res;
  };

  try {
    const response = await fetchBreachAnalytics();

    if (response.status === 404) {
      const verdict = computeVerdict({
        breachCount: 0,
        pastesCount: 0,
        breaches: [],
        passwordStrength: {},
        xposedRisk: null
      });
      const result = {
        email,
        ...verdict,
        breachCount: 0,
        pastesCount: 0,
        breaches: [],
        source: 'xposedornot-live',
        degraded: false,
        cached: false,
        checkedAt: new Date().toISOString()
      };
      setCachedEntry(email, result);
      return result;
    }

    if (response.status === 429 || !response.ok) {
      return {
        email,
        status: 'UNAVAILABLE',
        riskScore: null,
        riskTier: response.status === 429 ? 'RATE LIMITED — RETRY SHORTLY' : 'BREACH API TEMPORARILY UNAVAILABLE',
        severityClass: 'status-unavailable',
        summary: response.status === 429
          ? 'The live breach intelligence provider rate-limited this request. Wait a few seconds and retry.'
          : `Live breach intelligence lookup returned HTTP ${response.status}. Please try again shortly.`,
        breachCount: 0,
        pastesCount: 0,
        passwordSummary: { plainCount: 0, weakCount: 0, strongCount: 0 },
        breaches: [],
        source: 'unavailable',
        degraded: true,
        cached: false,
        checkedAt: new Date().toISOString()
      };
    }

    const payload = await response.json();
    const rawDetails = Array.isArray(payload?.ExposedBreaches?.breaches_details)
      ? payload.ExposedBreaches.breaches_details
      : [];

    const summaryNames = typeof payload?.BreachesSummary?.site === 'string'
      ? payload.BreachesSummary.site.split(';').map((s) => s.trim()).filter(Boolean)
      : [];

    const normalizedList = rawDetails.map(normalizeBreachRecord);
    const seenNames = new Set(normalizedList.map((b) => b.name.toLowerCase()));
    for (const summaryName of summaryNames) {
      if (!seenNames.has(summaryName.toLowerCase())) {
        normalizedList.push(normalizeBreachRecord({ breach: summaryName }));
      }
    }

    normalizedList.sort((a, b) => parseYearSortKey(b.breachDate) - parseYearSortKey(a.breachDate));

    const pastesCount = Number(payload?.PastesSummary?.cnt || 0) || 0;
    const passwordStrength = payload?.BreachMetrics?.passwords_strength?.[0] || {};
    const xposedRisk = payload?.BreachMetrics?.risk?.[0] || null;
    const breachCount = normalizedList.length;

    const verdict = computeVerdict({
      breachCount,
      pastesCount,
      breaches: normalizedList,
      passwordStrength,
      xposedRisk
    });

    const result = {
      email,
      ...verdict,
      breachCount,
      pastesCount,
      breaches: normalizedList,
      source: 'xposedornot-live',
      degraded: false,
      cached: false,
      checkedAt: new Date().toISOString()
    };

    setCachedEntry(email, result);
    return result;
  } catch (err) {
    const isAbort = err.name === 'AbortError';
    return {
      email,
      status: 'UNAVAILABLE',
      riskScore: null,
      riskTier: isAbort ? 'BREACH LOOKUP TIMED OUT' : 'BREACH SERVICE OFFLINE',
      severityClass: 'status-unavailable',
      summary: isAbort
        ? 'The live dark-web breach lookup exceeded the timeout window. Please try again.'
        : 'Unable to reach the live breach intelligence feed right now (offline or blocked).',
      breachCount: 0,
      pastesCount: 0,
      passwordSummary: { plainCount: 0, weakCount: 0, strongCount: 0 },
      breaches: [],
      source: 'unavailable',
      degraded: true,
      cached: false,
      checkedAt: new Date().toISOString()
    };
  }
}

function clearBreachCache() {
  breachCache.clear();
}

module.exports = {
  checkEmailBreaches,
  isValidEmail,
  clearBreachCache
};
