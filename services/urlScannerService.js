/**
 * services/urlScannerService.js — 4-Layer Real AI URL Scanner
 * -----------------------------------------------------------
 * Layer 0: Strict SSRF Guard & URL Normalization (utils/ssrfGuard.js)
 * Layer 1: Live Threat Intelligence (Google Safe Browsing v5, VirusTotal v3, RDAP, urlscan.io)
 * Layer 2: Live Technical Inspection (Safe Redirect Tracer, TLS Cert, 150KB HTML Sampling, Heuristics)
 * Layer 3: Evidence-Only AI Reasoning (@google/genai with Grok & deterministic fallbacks)
 * Layer 4: Deterministic Hybrid Blending, Hard Overrides & 3h TTL Cache
 */
const net = require('net');
const tls = require('tls');
const { GoogleGenAI, Type } = require('@google/genai');
const { assertSafeUrl, extractRootDomain } = require('../utils/ssrfGuard');
const { getCachedUrlScan, setCachedUrlScan } = require('../models/UrlScanCache');

const LAYER1_TIMEOUT_MS = 6000;
const HOP_TIMEOUT_MS = 5000;
const TLS_TIMEOUT_MS = 4000;
const MAX_REDIRECT_HOPS = 5;
const MAX_HTML_BYTES = 150 * 1024;

const HIGH_ABUSE_TLDS = new Set(['.top', '.xyz', '.tk', '.zip', '.click', '.loan']);
const TRUSTED_BRAND_DOMAINS = {
  sbi: ['sbi.co.in', 'onlinesbi.sbi', 'sbi.bank.in'],
  hdfc: ['hdfcbank.com'],
  icici: ['icicibank.com'],
  axis: ['axisbank.com'],
  paytm: ['paytm.com', 'paytmbank.com'],
  phonepe: ['phonepe.com'],
  paypal: ['paypal.com'],
  google: ['google.com'],
  amazon: ['amazon.com', 'amazon.in'],
  uidai: ['uidai.gov.in']
};

const SENSITIVE_KEYWORD_RE = /\b(otp|one[- ]time\s*password|kyc|card\s*number|cvv|aadhaar|pan\s*card|verify\s*(your\s*)?account|account\s*(suspended|blocked|locked))\b/i;
const URL_PHISHING_KEYWORD_RE = /(login|signin|verify|kyc|update|secure|banking|refund|claim|reward|suspended|otp|apk)/i;

const VALID_ATTACK_TYPES = new Set([
  'None',
  'Brand Impersonation / Phishing',
  'Malware Distribution',
  'Scam / Fraud',
  'Suspicious / Unverified'
]);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithTimeout(url, options = {}, timeoutMs = LAYER1_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// LAYER 1 — LIVE THREAT INTELLIGENCE (PARALLEL WITH GRACEFUL DEGRADATION)
// ============================================================================

const SAFE_BROWSING_THREAT_TYPES = {
  0: 'THREAT_TYPE_UNSPECIFIED',
  1: 'MALWARE',
  2: 'SOCIAL_ENGINEERING',
  3: 'UNWANTED_SOFTWARE',
  4: 'POTENTIALLY_HARMFUL_APPLICATION'
};

function readProtobufVarint(buf, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: value >>> 0, nextOffset: pos };
    }
    shift += 7;
    if (shift > 35) break;
  }
  return { value: 0, nextOffset: buf.length };
}

function skipProtobufField(buf, offset, wireType) {
  if (wireType === 0) return readProtobufVarint(buf, offset).nextOffset;
  if (wireType === 1) return Math.min(buf.length, offset + 8);
  if (wireType === 2) {
    const { value: len, nextOffset } = readProtobufVarint(buf, offset);
    return Math.min(buf.length, nextOffset + len);
  }
  if (wireType === 5) return Math.min(buf.length, offset + 4);
  return buf.length;
}

function decodeSafeBrowsingV5Protobuf(buf) {
  const threatSet = new Set();
  let pos = 0;
  while (pos < buf.length) {
    const tagInfo = readProtobufVarint(buf, pos);
    pos = tagInfo.nextOffset;
    const fieldNumber = tagInfo.value >>> 3;
    const wireType = tagInfo.value & 0x07;

    if (fieldNumber === 1 && wireType === 2) {
      const lenInfo = readProtobufVarint(buf, pos);
      const end = Math.min(buf.length, lenInfo.nextOffset + lenInfo.value);
      let subPos = lenInfo.nextOffset;

      while (subPos < end) {
        const subTag = readProtobufVarint(buf, subPos);
        subPos = subTag.nextOffset;
        const subField = subTag.value >>> 3;
        const subWire = subTag.value & 0x07;

        if (subField === 2 && subWire === 2) {
          const packedLen = readProtobufVarint(buf, subPos);
          const packedEnd = Math.min(end, packedLen.nextOffset + packedLen.value);
          let p = packedLen.nextOffset;
          while (p < packedEnd) {
            const enumVar = readProtobufVarint(buf, p);
            p = enumVar.nextOffset;
            threatSet.add(SAFE_BROWSING_THREAT_TYPES[enumVar.value] || `THREAT_TYPE_${enumVar.value}`);
          }
          subPos = packedEnd;
        } else if (subField === 2 && subWire === 0) {
          const enumVar = readProtobufVarint(buf, subPos);
          threatSet.add(SAFE_BROWSING_THREAT_TYPES[enumVar.value] || `THREAT_TYPE_${enumVar.value}`);
          subPos = enumVar.nextOffset;
        } else {
          subPos = skipProtobufField(buf, subPos, subWire);
        }
      }
      pos = end;
    } else {
      pos = skipProtobufField(buf, pos, wireType);
    }
  }
  return Array.from(threatSet);
}

async function checkGoogleSafeBrowsing(normalizedUrl) {
  const apiKey = (process.env.GOOGLE_SAFE_BROWSING_KEY || '').trim();
  if (!apiKey) {
    return {
      status: 'skipped',
      verdict: 'SKIPPED',
      threats: [],
      reason: 'GOOGLE_SAFE_BROWSING_KEY not configured'
    };
  }

  try {
    const endpoint = `https://safebrowsing.googleapis.com/v5/urls:search?urls=${encodeURIComponent(normalizedUrl)}&key=${encodeURIComponent(apiKey)}`;
    const res = await fetchWithTimeout(endpoint, { method: 'GET' }, LAYER1_TIMEOUT_MS);

    if (!res.ok) {
      return {
        status: 'unavailable',
        verdict: 'UNAVAILABLE',
        threats: [],
        httpStatus: res.status,
        reason: `Safe Browsing API returned HTTP ${res.status}`
      };
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    let threats = [];
    if (contentType.includes('application/json')) {
      const data = await res.json().catch(() => ({}));
      const threatSet = new Set();
      const rawThreats = Array.isArray(data?.threats) ? data.threats : [];
      for (const item of rawThreats) {
        if (Array.isArray(item?.threatTypes)) {
          for (const t of item.threatTypes) threatSet.add(String(t));
        }
        if (typeof item?.threatType === 'string') {
          threatSet.add(item.threatType);
        }
      }
      threats = Array.from(threatSet);
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      threats = decodeSafeBrowsingV5Protobuf(buf);
    }

    return {
      status: 'ok',
      verdict: threats.length > 0 ? 'FLAGGED' : 'CLEAN',
      threats
    };
  } catch (err) {
    return {
      status: 'unavailable',
      verdict: 'UNAVAILABLE',
      threats: [],
      reason: err.name === 'AbortError' ? 'Timed out after 5.5s' : err.message
    };
  }
}

async function checkVirusTotal(normalizedUrl) {
  const apiKey = (process.env.VIRUSTOTAL_API_KEY || '').trim();
  if (!apiKey) {
    return {
      status: 'skipped',
      malicious: 0,
      suspicious: 0,
      harmless: 0,
      totalEngines: 0,
      reason: 'VIRUSTOTAL_API_KEY not configured'
    };
  }

  try {
    const urlId = Buffer.from(normalizedUrl).toString('base64url').replace(/=+$/, '');
    const lookupRes = await fetchWithTimeout(
      `https://www.virustotal.com/api/v3/urls/${urlId}`,
      { method: 'GET', headers: { 'x-apikey': apiKey, Accept: 'application/json' } },
      LAYER1_TIMEOUT_MS
    );

    if (lookupRes.status === 200) {
      const json = await lookupRes.json().catch(() => ({}));
      const stats = json?.data?.attributes?.last_analysis_stats || {};
      const malicious = Number(stats.malicious || 0);
      const suspicious = Number(stats.suspicious || 0);
      const harmless = Number(stats.harmless || 0);
      const undetected = Number(stats.undetected || 0);
      const timeout = Number(stats.timeout || 0);
      return {
        status: 'ok',
        malicious,
        suspicious,
        harmless,
        totalEngines: malicious + suspicious + harmless + undetected + timeout
      };
    }

    if (lookupRes.status === 404) {
      const submitRes = await fetchWithTimeout(
        'https://www.virustotal.com/api/v3/urls',
        {
          method: 'POST',
          headers: {
            'x-apikey': apiKey,
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json'
          },
          body: new URLSearchParams({ url: normalizedUrl }).toString()
        },
        LAYER1_TIMEOUT_MS
      );

      if (!submitRes.ok) {
        return {
          status: 'unavailable',
          malicious: 0,
          suspicious: 0,
          harmless: 0,
          totalEngines: 0,
          reason: `VirusTotal submit returned HTTP ${submitRes.status}`
        };
      }

      const submitJson = await submitRes.json().catch(() => ({}));
      const analysisId = submitJson?.data?.id;
      if (!analysisId) {
        return { status: 'queued', malicious: 0, suspicious: 0, harmless: 0, totalEngines: 0 };
      }

      await delay(2000);

      const pollRes = await fetchWithTimeout(
        `https://www.virustotal.com/api/v3/analyses/${encodeURIComponent(analysisId)}`,
        { method: 'GET', headers: { 'x-apikey': apiKey, Accept: 'application/json' } },
        5000
      );
      if (!pollRes.ok) {
        return { status: 'queued', analysisId, malicious: 0, suspicious: 0, harmless: 0, totalEngines: 0 };
      }

      const pollJson = await pollRes.json().catch(() => ({}));
      const attrs = pollJson?.data?.attributes || {};
      if (attrs.status !== 'completed') {
        return { status: 'queued', analysisId, malicious: 0, suspicious: 0, harmless: 0, totalEngines: 0 };
      }

      const stats = attrs.stats || {};
      const malicious = Number(stats.malicious || 0);
      const suspicious = Number(stats.suspicious || 0);
      const harmless = Number(stats.harmless || 0);
      const undetected = Number(stats.undetected || 0);
      const timeout = Number(stats.timeout || 0);
      return {
        status: 'ok',
        malicious,
        suspicious,
        harmless,
        totalEngines: malicious + suspicious + harmless + undetected + timeout
      };
    }

    return {
      status: 'unavailable',
      malicious: 0,
      suspicious: 0,
      harmless: 0,
      totalEngines: 0,
      reason: `VirusTotal API returned HTTP ${lookupRes.status}`
    };
  } catch (err) {
    return {
      status: 'unavailable',
      malicious: 0,
      suspicious: 0,
      harmless: 0,
      totalEngines: 0,
      reason: err.name === 'AbortError' ? 'Timed out after 5.5s' : err.message
    };
  }
}

async function checkRdapDomainAge(rootDomain) {
  if (!rootDomain) {
    return {
      status: 'skipped',
      domainAgeDays: null,
      registeredAt: null,
      reason: 'No domain name available for RDAP lookup'
    };
  }

  try {
    const res = await fetchWithTimeout(
      `https://rdap.org/domain/${encodeURIComponent(rootDomain)}`,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'CyberRakshak-SecurityScanner/2.0',
          Accept: 'application/rdap+json, application/json'
        }
      },
      LAYER1_TIMEOUT_MS
    );
    if (!res.ok) {
      return { status: 'unavailable', domainAgeDays: null, registeredAt: null };
    }

    const data = await res.json().catch(() => null);
    const events = Array.isArray(data?.events) ? data.events : [];
    const regEvent = events.find(
      (ev) => String(ev?.eventAction || '').toLowerCase() === 'registration' && ev?.eventDate
    );

    if (!regEvent) {
      return { status: 'unavailable', domainAgeDays: null, registeredAt: null };
    }

    const regMs = Date.parse(regEvent.eventDate);
    if (!Number.isFinite(regMs)) {
      return { status: 'unavailable', domainAgeDays: null, registeredAt: null };
    }

    const domainAgeDays = Math.max(0, Math.floor((Date.now() - regMs) / (24 * 60 * 60 * 1000)));
    return {
      status: 'ok',
      domainAgeDays,
      registeredAt: new Date(regMs).toISOString()
    };
  } catch (_) {
    return { status: 'unavailable', domainAgeDays: null, registeredAt: null };
  }
}

async function submitUrlScanIo(normalizedUrl) {
  const apiKey = (process.env.URLSCAN_API_KEY || '').trim();
  if (!apiKey) {
    return { status: 'skipped', configured: false, uuid: null };
  }

  try {
    const res = await fetchWithTimeout(
      'https://urlscan.io/api/v1/scan/',
      {
        method: 'POST',
        headers: {
          'API-Key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ url: normalizedUrl, visibility: 'unlisted' })
      },
      LAYER1_TIMEOUT_MS
    );

    if (!res.ok) {
      return {
        status: 'unavailable',
        configured: true,
        uuid: null,
        reason: `urlscan.io returned HTTP ${res.status}`
      };
    }

    const data = await res.json().catch(() => ({}));
    return {
      status: data?.uuid ? 'submitted' : 'unavailable',
      configured: true,
      uuid: data?.uuid || null,
      reportUrl: data?.result || null
    };
  } catch (err) {
    return {
      status: 'unavailable',
      configured: true,
      uuid: null,
      reason: err.name === 'AbortError' ? 'Timed out after 5.5s' : err.message
    };
  }
}

async function fetchUrlScanPreview(uuid) {
  const cleanUuid = String(uuid || '').trim();
  if (!/^[a-f0-9-]{20,64}$/i.test(cleanUuid)) {
    return { error: 'Invalid urlscan UUID format', statusCode: 400 };
  }

  const headers = { Accept: 'application/json' };
  const apiKey = (process.env.URLSCAN_API_KEY || '').trim();
  if (apiKey) headers['API-Key'] = apiKey;

  const res = await fetchWithTimeout(
    `https://urlscan.io/api/v1/result/${encodeURIComponent(cleanUuid)}/`,
    { method: 'GET', headers },
    LAYER1_TIMEOUT_MS
  );

  if (res.status === 404) {
    return { ready: false };
  }

  if (!res.ok) {
    return { ready: false, status: 'unavailable', httpStatus: res.status };
  }

  const data = await res.json().catch(() => ({}));
  return {
    ready: true,
    screenshotUrl: `https://urlscan.io/screenshots/${cleanUuid}.png`,
    reportUrl: data?.task?.reportURL || `https://urlscan.io/result/${cleanUuid}/`,
    pageIp: data?.page?.ip || null,
    country: data?.page?.country || null,
    server: data?.page?.server || null
  };
}

// ============================================================================
// LAYER 2 — LIVE TECHNICAL INSPECTION & LOCAL HEURISTICS
// ============================================================================

async function readHtmlSample(response, finalUrl) {
  const contentType = String(response?.headers?.get('content-type') || '').toLowerCase();
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    return {
      sampled: false,
      contentType: contentType || null,
      title: null,
      metaDescription: null,
      hasPasswordForm: false,
      hasSensitiveKeywords: false,
      hasExternalFormAction: false,
      externalFormTargets: []
    };
  }

  let html = '';
  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let totalBytes = 0;
      while (totalBytes < MAX_HTML_BYTES) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        const remaining = MAX_HTML_BYTES - totalBytes;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        html += decoder.decode(slice, { stream: true });
        totalBytes += slice.byteLength;
        if (totalBytes >= MAX_HTML_BYTES) {
          try { await reader.cancel(); } catch (_) {}
          break;
        }
      }
      html += decoder.decode();
    } else {
      const raw = await response.text();
      html = raw.slice(0, MAX_HTML_BYTES);
    }
  } catch (_) {
    return {
      sampled: false,
      contentType,
      title: null,
      metaDescription: null,
      hasPasswordForm: false,
      hasSensitiveKeywords: false,
      hasExternalFormAction: false,
      externalFormTargets: []
    };
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 160) : null;

  const metaDescMatch =
    html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i) ||
    html.match(/<meta[^>]*content=["']([^"']*)["'][^>]*name=["']description["'][^>]*>/i);
  const metaDescription = metaDescMatch ? metaDescMatch[1].replace(/\s+/g, ' ').trim().slice(0, 240) : null;

  const hasPasswordForm = /<input\b[^>]*type\s*=\s*["']?password["']?/i.test(html);
  const visibleText = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  const hasSensitiveKeywords = SENSITIVE_KEYWORD_RE.test(visibleText);

  const finalHost = new URL(finalUrl).hostname.toLowerCase();
  const finalRoot = extractRootDomain(finalHost) || finalHost;
  const externalTargets = new Set();

  const formRegex = /<form\b[^>]*>/gi;
  let formTag;
  while ((formTag = formRegex.exec(html)) !== null) {
    const actionMatch = formTag[0].match(/action\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!actionMatch) continue;
    const rawAction = (actionMatch[1] ?? actionMatch[2] ?? actionMatch[3] ?? '').trim();
    if (!rawAction || rawAction.startsWith('#') || rawAction.toLowerCase().startsWith('javascript:')) continue;
    try {
      const resolvedAction = new URL(rawAction, finalUrl);
      const actionHost = resolvedAction.hostname.toLowerCase();
      const actionRoot = extractRootDomain(actionHost) || actionHost;
      if (actionRoot !== finalRoot && actionHost !== finalHost) {
        externalTargets.add(actionHost);
      }
    } catch (_) {}
  }

  return {
    sampled: true,
    bytesRead: Buffer.byteLength(html, 'utf8'),
    contentType,
    title,
    metaDescription,
    hasPasswordForm,
    hasSensitiveKeywords,
    hasExternalFormAction: externalTargets.size > 0,
    externalFormTargets: Array.from(externalTargets).slice(0, 5)
  };
}

async function traceRedirectsAndSampleHtml(initialCheck) {
  const redirectChain = [];
  let currentUrl = initialCheck.normalizedUrl;
  let currentCheck = initialCheck;
  let finalResponse = null;
  let httpStatus = null;
  let fetchError = null;

  if (!initialCheck.dnsResolved) {
    return {
      finalUrl: currentUrl,
      finalSafeCheck: currentCheck,
      redirectCount: 0,
      redirectChain: [{ url: currentUrl, status: null, note: `DNS unresolved (${initialCheck.dnsError || 'NXDOMAIN'})` }],
      httpStatus: null,
      fetchError: initialCheck.dnsError || 'DNS_UNRESOLVED',
      htmlSample: {
        sampled: false,
        title: null,
        metaDescription: null,
        hasPasswordForm: false,
        hasSensitiveKeywords: false,
        hasExternalFormAction: false,
        externalFormTargets: []
      }
    };
  }

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    let res;
    try {
      res = await fetchWithTimeout(
        currentUrl,
        {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent': 'CyberRakshak-SecurityScanner/2.0',
            Accept: 'text/html,application/xhtml+xml,*/*;q=0.8'
          }
        },
        HOP_TIMEOUT_MS
      );
    } catch (err) {
      fetchError = err.name === 'AbortError' ? 'HTTP request timed out' : err.message;
      redirectChain.push({ url: currentUrl, status: null, note: fetchError });
      break;
    }

    httpStatus = res.status;
    redirectChain.push({ url: currentUrl, status: res.status });

    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      try { await res.body?.cancel(); } catch (_) {}
      if (hop === MAX_REDIRECT_HOPS) {
        fetchError = `Exceeded max ${MAX_REDIRECT_HOPS} redirect hops`;
        break;
      }
      const nextUrl = new URL(location, currentUrl).toString();
      // Re-run SSRF validation on EVERY redirect target before fetching it
      currentCheck = await assertSafeUrl(nextUrl);
      currentUrl = currentCheck.normalizedUrl;
      if (!currentCheck.dnsResolved) {
        fetchError = `Redirect target failed DNS lookup (${currentCheck.dnsError || 'NXDOMAIN'})`;
        redirectChain.push({ url: currentUrl, status: null, note: fetchError });
        break;
      }
      continue;
    }

    finalResponse = res;
    break;
  }

  const htmlSample = finalResponse
    ? await readHtmlSample(finalResponse, currentUrl)
    : {
        sampled: false,
        title: null,
        metaDescription: null,
        hasPasswordForm: false,
        hasSensitiveKeywords: false,
        hasExternalFormAction: false,
        externalFormTargets: []
      };

  return {
    finalUrl: currentUrl,
    finalSafeCheck: currentCheck,
    redirectCount: Math.max(0, redirectChain.length - 1),
    redirectChain,
    httpStatus,
    fetchError,
    htmlSample
  };
}

async function inspectTlsCertificate(finalUrl, safeCheck) {
  let parsed;
  try {
    parsed = new URL(finalUrl);
  } catch (_) {
    return { status: 'skipped', reason: 'Invalid URL' };
  }

  if (parsed.protocol !== 'https:') {
    return {
      status: 'missing',
      authorized: false,
      authorizationError: 'Unencrypted HTTP protocol (no TLS)',
      issuer: null,
      valid_from: null,
      valid_to: null
    };
  }

  if (!safeCheck?.dnsResolved || !safeCheck.resolvedAddresses?.length) {
    return {
      status: 'unavailable',
      authorized: false,
      authorizationError: 'Host DNS unresolved',
      issuer: null,
      valid_from: null,
      valid_to: null
    };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = Number(parsed.port) || 443;
  const pinnedRecord = safeCheck.resolvedAddresses[0];

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };

    const socket = tls.connect(
      {
        host: pinnedRecord.address,
        port,
        servername: net.isIP(hostname) ? undefined : hostname,
        rejectUnauthorized: false,
        timeout: TLS_TIMEOUT_MS
      },
      () => {
        try {
          const cert = socket.getPeerCertificate();
          const issuer = cert?.issuer?.O || cert?.issuer?.CN || null;
          finish({
            status: socket.authorized ? 'valid' : 'invalid',
            authorized: Boolean(socket.authorized),
            authorizationError: socket.authorizationError ? String(socket.authorizationError) : null,
            issuer,
            valid_from: cert?.valid_from || null,
            valid_to: cert?.valid_to || null
          });
        } catch (err) {
          finish({
            status: 'unavailable',
            authorized: false,
            authorizationError: err.message,
            issuer: null,
            valid_from: null,
            valid_to: null
          });
        } finally {
          socket.end();
          socket.destroy();
        }
      }
    );

    socket.setTimeout(TLS_TIMEOUT_MS, () => {
      socket.destroy();
      finish({
        status: 'unavailable',
        authorized: false,
        authorizationError: 'TLS handshake timed out',
        issuer: null,
        valid_from: null,
        valid_to: null
      });
    });

    socket.on('error', (err) => {
      finish({
        status: 'unavailable',
        authorized: false,
        authorizationError: err.message,
        issuer: null,
        valid_from: null,
        valid_to: null
      });
    });
  });
}

function computeLocalHeuristics({ normalizedUrl, initialCheck, traceResult, tlsInfo, rdapInfo }) {
  let score = 0;
  const flags = [];
  const signals = [];

  const parsedInitial = new URL(normalizedUrl);
  const parsedFinal = new URL(traceResult.finalUrl || normalizedUrl);
  const host = parsedFinal.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const rootDomain = extractRootDomain(host);
  const tld = host.includes('.') ? '.' + host.split('.').pop() : '';
  const subdomainCount = net.isIP(host) ? 0 : Math.max(0, host.split('.').length - 2);

  if (net.isIP(host)) {
    score += 30;
    flags.push(`Raw public IP hostname (${host}) used instead of registered domain`);
  }

  if (host.includes('xn--') || parsedInitial.hostname.toLowerCase().includes('xn--')) {
    score += 25;
    flags.push('Punycode / IDN homograph encoding (xn--) detected in hostname');
  }

  if (parsedInitial.username || parsedInitial.password || parsedFinal.username) {
    score += 25;
    flags.push('URL contains embedded credentials (@ trick) often used to spoof destinations');
  }

  if (subdomainCount > 3) {
    score += 15;
    flags.push(`Excessive subdomain nesting (${subdomainCount} subdomains)`);
  }

  if (HIGH_ABUSE_TLDS.has(tld)) {
    score += 20;
    flags.push(`High-abuse top-level domain (${tld})`);
  }

  if (parsedFinal.protocol !== 'https:') {
    score += 18;
    flags.push('Unencrypted HTTP connection (HTTPS missing)');
  } else if (tlsInfo?.status === 'invalid') {
    score += 25;
    flags.push(`Invalid or untrusted SSL/TLS certificate (${tlsInfo.authorizationError || 'verification failed'})`);
  } else if (tlsInfo?.status === 'valid') {
    signals.push(`Valid HTTPS TLS certificate issued by ${tlsInfo.issuer || 'trusted CA'}`);
  }

  const ageDays = rdapInfo?.domainAgeDays;
  if (typeof ageDays === 'number') {
    if (ageDays < 30) {
      score += 25;
      flags.push(`Newly registered domain (${ageDays} days old)`);
    } else if (ageDays >= 365) {
      signals.push(`Established domain age (${ageDays} days)`);
    }
  }

  const html = traceResult.htmlSample || {};
  if (html.hasPasswordForm && typeof ageDays === 'number' && ageDays < 90) {
    score += 30;
    flags.push(`Password input form hosted on young domain (${ageDays} days old)`);
  } else if (html.hasPasswordForm && html.hasSensitiveKeywords) {
    score += 18;
    flags.push('Password form paired with sensitive banking/KYC/OTP keywords');
  }

  if (html.hasExternalFormAction) {
    score += 25;
    flags.push(`HTML form submits data to external domain (${(html.externalFormTargets || []).join(', ')})`);
  }

  if (traceResult.redirectCount >= 3) {
    score += 15;
    flags.push(`Long redirect chain (${traceResult.redirectCount} hops)`);
  }

  // Brand impersonation check against official Indian/global domains
  for (const [brand, officialDomains] of Object.entries(TRUSTED_BRAND_DOMAINS)) {
    if (host.includes(brand)) {
      const matchesOfficial = officialDomains.some((d) => host === d || host.endsWith(`.${d}`));
      if (!matchesOfficial) {
        score += 35;
        flags.push(`Potential brand impersonation of '${brand}' on unofficial domain '${host}'`);
      } else {
        signals.push(`Matches official verified domain '${rootDomain || host}'`);
      }
    }
  }

  const pathAndQuery = (parsedFinal.pathname + parsedFinal.search).toLowerCase();
  if (URL_PHISHING_KEYWORD_RE.test(host) || (URL_PHISHING_KEYWORD_RE.test(pathAndQuery) && score > 0)) {
    score += 12;
    flags.push('URL contains credential/verification action keywords');
  }

  if (!initialCheck.dnsResolved) {
    score += 10;
    flags.push(`Target hostname did not resolve via public DNS (${initialCheck.dnsError || 'NXDOMAIN'})`);
  }

  if (flags.length === 0 && signals.length === 0) {
    signals.push('No structural URL anomalies detected');
  }

  return {
    heuristicScore: Math.min(100, Math.max(0, score)),
    flags,
    signals,
    urlMetadata: {
      host,
      rootDomain,
      scheme: parsedFinal.protocol.replace(':', ''),
      tld: tld || '-',
      subdomainDepth: subdomainCount
    }
  };
}

// ============================================================================
// LAYER 3 — EVIDENCE-ONLY AI REASONING (@google/genai + Grok + Fallback)
// ============================================================================

const AI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    aiRiskScore: { type: Type.INTEGER, description: 'Risk score from 0 (completely safe) to 100 (confirmed dangerous).' },
    attackType: {
      type: Type.STRING,
      enum: [
        'None',
        'Brand Impersonation / Phishing',
        'Malware Distribution',
        'Scam / Fraud',
        'Suspicious / Unverified'
      ]
    },
    summary: { type: Type.STRING, description: 'Two-sentence plain-English explanation strictly grounded in the supplied JSON evidence.' },
    redFlags: { type: Type.ARRAY, items: { type: Type.STRING } },
    safeSignals: { type: Type.ARRAY, items: { type: Type.STRING } },
    recommendation: { type: Type.STRING, description: 'Clear next-step guidance for the user.' }
  },
  required: ['aiRiskScore', 'attackType', 'summary', 'redFlags', 'safeSignals', 'recommendation']
};

function sanitizeAiResult(raw, fallback) {
  if (!raw || typeof raw !== 'object') return fallback;
  const scoreNum = Number(raw.aiRiskScore);
  const aiRiskScore = Number.isFinite(scoreNum) ? Math.min(100, Math.max(0, Math.round(scoreNum))) : fallback.aiRiskScore;
  const attackType = VALID_ATTACK_TYPES.has(raw.attackType) ? raw.attackType : fallback.attackType;
  const summary = typeof raw.summary === 'string' && raw.summary.trim() ? raw.summary.trim() : fallback.summary;
  const redFlags = Array.isArray(raw.redFlags) ? raw.redFlags.map(String).filter(Boolean).slice(0, 8) : fallback.redFlags;
  const safeSignals = Array.isArray(raw.safeSignals) ? raw.safeSignals.map(String).filter(Boolean).slice(0, 8) : fallback.safeSignals;
  const recommendation = typeof raw.recommendation === 'string' && raw.recommendation.trim()
    ? raw.recommendation.trim()
    : fallback.recommendation;

  return { aiRiskScore, attackType, summary, redFlags, safeSignals, recommendation };
}

function buildDeterministicAiFallback(evidence) {
  const { layer1, layer2 } = evidence;
  const heuristicScore = layer2.heuristics.heuristicScore;
  const flags = [...layer2.heuristics.flags];
  const safeSignals = [...layer2.heuristics.signals];

  if (layer1.googleSafeBrowsing?.verdict === 'FLAGGED') {
    flags.unshift(`Google Safe Browsing flagged threats: ${layer1.googleSafeBrowsing.threats.join(', ')}`);
  } else if (layer1.googleSafeBrowsing?.verdict === 'CLEAN') {
    safeSignals.push('Google Safe Browsing check returned CLEAN');
  }

  if ((layer1.virusTotal?.malicious || 0) > 0) {
    flags.unshift(`VirusTotal detected ${layer1.virusTotal.malicious} malicious vendor flags`);
  } else if (layer1.virusTotal?.status === 'ok') {
    safeSignals.push(`VirusTotal reported 0 malicious flags across ${layer1.virusTotal.totalEngines} engines`);
  }

  let attackType = 'None';
  if (flags.some((f) => /impersonation|password|credential|phishing|SOCIAL_ENGINEERING/i.test(f))) {
    attackType = 'Brand Impersonation / Phishing';
  } else if (flags.some((f) => /MALWARE|apk|executable/i.test(f))) {
    attackType = 'Malware Distribution';
  } else if (flags.length > 0 && heuristicScore >= 30) {
    attackType = 'Suspicious / Unverified';
  }

  const summary = flags.length > 0
    ? `Automated inspection identified ${flags.length} risk indicator(s) on ${evidence.normalizedUrl}, yielding a local heuristic score of ${heuristicScore}/100. Review the threat-intelligence and TLS/domain evidence before trusting this destination.`
    : `Live technical inspection found no confirmed malicious indicators on ${evidence.normalizedUrl} (${heuristicScore}/100 local risk). Standard verification habits still apply before entering sensitive credentials.`;

  const recommendation = heuristicScore >= 70
    ? 'Do not open this link or enter passwords, OTPs, or payment details. Report suspected fraud to National Cyber Helpline 1930.'
    : heuristicScore >= 30
      ? 'Proceed with caution and independently verify the domain ownership before sharing personal or banking data.'
      : 'No immediate threat signals were observed in the inspected evidence; continue verifying official URLs before logging in.';

  return {
    aiRiskScore: heuristicScore,
    attackType,
    summary,
    redFlags: flags.slice(0, 6),
    safeSignals: safeSignals.slice(0, 6),
    recommendation,
    engine: 'evidence-deterministic'
  };
}

async function runAiReasoning(evidence) {
  const fallback = buildDeterministicAiFallback(evidence);
  const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
  const grokKey = (process.env.GROK_API_KEY || '').trim();

  const systemInstruction =
    'You are a Senior Application Security Analyst for CyberRakshak. ' +
    'Analyze ONLY the verified Layer 1 threat-intelligence and Layer 2 technical inspection JSON evidence provided. ' +
    'NEVER invent, guess, or assume scan findings that are not present in the evidence JSON. ' +
    'Return strictly valid JSON matching the requested schema.';

  const userPrompt = `VERIFIED SCAN EVIDENCE JSON:\n${JSON.stringify(evidence, null, 2)}`;

  if (geminiKey) {
    const primaryModel = (process.env.GEMINI_MODEL || 'gemini-3.8-flash').trim();
    const modelsToTry = Array.from(new Set([primaryModel, 'gemini-2.5-flash']));
    const ai = new GoogleGenAI({ apiKey: geminiKey });

    for (const model of modelsToTry) {
      try {
        const response = await Promise.race([
          ai.models.generateContent({
            model,
            contents: userPrompt,
            config: {
              systemInstruction,
              temperature: 0.1,
              responseMimeType: 'application/json',
              responseJsonSchema: AI_RESPONSE_SCHEMA
            }
          }),
          delay(6500).then(() => { throw new Error('Gemini reasoning timed out'); })
        ]);

        const rawText = (response?.text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
        if (rawText) {
          const parsed = JSON.parse(rawText);
          return { ...sanitizeAiResult(parsed, fallback), engine: `gemini (${model})` };
        }
      } catch (err) {
        console.warn(`[URL AI Reasoning Gemini (${model}) fallback]:`, err.message);
      }
    }
  }

  if (grokKey) {
    try {
      const grokRes = await fetchWithTimeout(
        'https://api.x.ai/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${grokKey}`
          },
          body: JSON.stringify({
            model: 'grok-2-latest',
            temperature: 0.1,
            messages: [
              {
                role: 'system',
                content:
                  `${systemInstruction} Output raw JSON with keys: ` +
                  `aiRiskScore (0-100 integer), attackType ("None" | "Brand Impersonation / Phishing" | "Malware Distribution" | "Scam / Fraud" | "Suspicious / Unverified"), ` +
                  `summary (2 sentences), redFlags (string[]), safeSignals (string[]), recommendation (string).`
              },
              { role: 'user', content: userPrompt }
            ]
          })
        },
        6000
      );

      if (grokRes.ok) {
        const data = await grokRes.json();
        const rawText = (data?.choices?.[0]?.message?.content || '').replace(/```json/gi, '').replace(/```/g, '').trim();
        if (rawText) {
          const parsed = JSON.parse(rawText);
          return { ...sanitizeAiResult(parsed, fallback), engine: 'grok' };
        }
      }
    } catch (err) {
      console.warn('[URL AI Reasoning Grok fallback]:', err.message);
    }
  }

  return fallback;
}

// ============================================================================
// LAYER 4 — HYBRID SCORING, HARD OVERRIDES & ORCHESTRATION
// ============================================================================

function computeHybridVerdict(layer1, layer2, layer3) {
  const heuristicScore = layer2.heuristics.heuristicScore;
  const aiRiskScore = layer3.aiRiskScore;
  const calculatedScore = Math.round((heuristicScore * 0.4) + (aiRiskScore * 0.6));

  let riskScore = calculatedScore;
  let overrideReason = null;

  const gsbFlagged = layer1.googleSafeBrowsing?.verdict === 'FLAGGED';
  const vtMalicious = Number(layer1.virusTotal?.malicious || 0);
  const domainAgeDays = layer1.rdap?.domainAgeDays;
  const hasPasswordForm = Boolean(layer2.htmlSample?.hasPasswordForm);

  if (gsbFlagged || vtMalicious >= 3) {
    riskScore = Math.max(88, calculatedScore);
    overrideReason = gsbFlagged
      ? 'Google Safe Browsing flagged malicious activity'
      : `VirusTotal flagged by ${vtMalicious} security engines`;
  } else if (vtMalicious >= 1 || (domainAgeDays !== null && domainAgeDays !== undefined && domainAgeDays < 14 && hasPasswordForm)) {
    riskScore = Math.max(70, calculatedScore);
    overrideReason = vtMalicious >= 1
      ? `VirusTotal flagged by ${vtMalicious} engine(s)`
      : `Newly registered domain (${domainAgeDays}d) hosting a password form`;
  }

  riskScore = Math.min(100, Math.max(0, riskScore));

  let verdict = 'SAFE';
  let riskClass = 'status-safe';
  if (riskScore >= 70) {
    verdict = 'DANGEROUS';
    riskClass = 'status-critical';
  } else if (riskScore >= 30) {
    verdict = 'SUSPICIOUS';
    riskClass = 'status-high';
  }

  return {
    riskScore,
    verdict,
    riskClass,
    calculatedScore,
    overrideReason
  };
}

async function scanUrl(rawUrl, options = {}) {
  const bypassCache = Boolean(options.bypassCache);

  // Layer 0: Strict SSRF Guard & URL Normalization (throws UrlValidationError -> HTTP 400)
  const initialCheck = await assertSafeUrl(rawUrl);
  const { normalizedUrl, rootDomain } = initialCheck;

  if (!bypassCache) {
    const cachedResult = await getCachedUrlScan(normalizedUrl);
    if (cachedResult) {
      return {
        ...cachedResult,
        cached: true
      };
    }
  }

  // Layer 1 (Threat Intel) & Layer 2 (Redirect + HTML + TLS) execute in parallel
  const [layer1Settled, traceSettled] = await Promise.allSettled([
    Promise.allSettled([
      checkGoogleSafeBrowsing(normalizedUrl),
      checkVirusTotal(normalizedUrl),
      checkRdapDomainAge(rootDomain),
      submitUrlScanIo(normalizedUrl)
    ]),
    traceRedirectsAndSampleHtml(initialCheck)
  ]);

  if (traceSettled.status === 'rejected') {
    // Re-throw SSRF rejections on redirect hops directly as HTTP 400
    throw traceSettled.reason;
  }

  const traceResult = traceSettled.value;
  const l1Array = layer1Settled.status === 'fulfilled' ? layer1Settled.value : [];

  const unwrapSettled = (item, fallbackVal) =>
    item && item.status === 'fulfilled' ? item.value : fallbackVal;

  const layer1 = {
    googleSafeBrowsing: unwrapSettled(l1Array[0], { status: 'unavailable', verdict: 'UNAVAILABLE', threats: [] }),
    virusTotal: unwrapSettled(l1Array[1], { status: 'unavailable', malicious: 0, suspicious: 0, harmless: 0, totalEngines: 0 }),
    rdap: unwrapSettled(l1Array[2], { status: 'unavailable', domainAgeDays: null, registeredAt: null }),
    urlscan: unwrapSettled(l1Array[3], { status: 'unavailable', configured: false, uuid: null })
  };

  const tlsInfo = await inspectTlsCertificate(traceResult.finalUrl, traceResult.finalSafeCheck);

  const heuristics = computeLocalHeuristics({
    normalizedUrl,
    initialCheck,
    traceResult,
    tlsInfo,
    rdapInfo: layer1.rdap
  });

  const layer2 = {
    finalUrl: traceResult.finalUrl,
    redirectCount: traceResult.redirectCount,
    redirectChain: traceResult.redirectChain,
    httpStatus: traceResult.httpStatus,
    fetchError: traceResult.fetchError,
    tls: tlsInfo,
    htmlSample: traceResult.htmlSample,
    heuristics
  };

  // Layer 3: Evidence-Only Structured AI Reasoning
  const evidenceForAi = {
    normalizedUrl,
    layer1: {
      googleSafeBrowsing: layer1.googleSafeBrowsing,
      virusTotal: layer1.virusTotal,
      rdap: layer1.rdap
    },
    layer2: {
      finalUrl: layer2.finalUrl,
      redirectCount: layer2.redirectCount,
      httpStatus: layer2.httpStatus,
      tls: layer2.tls,
      htmlSample: layer2.htmlSample,
      heuristics: {
        heuristicScore: heuristics.heuristicScore,
        flags: heuristics.flags,
        signals: heuristics.signals
      }
    }
  };

  const layer3 = await runAiReasoning(evidenceForAi);

  // Layer 4: Deterministic Hybrid Blend + Hard Overrides
  const hybrid = computeHybridVerdict(layer1, layer2, layer3);
  const indicators = Array.from(new Set([...(layer3.redFlags || []), ...heuristics.flags]));
  const safeSignals = Array.from(new Set([...(layer3.safeSignals || []), ...heuristics.signals]));
  const scannedAt = new Date().toISOString();

  const responsePayload = {
    success: true,
    cached: false,
    scannedAt,
    original_url: rawUrl,
    normalized_url: normalizedUrl,
    verdict: hybrid.verdict,
    riskScore: hybrid.riskScore,
    attackType: layer3.attackType,
    overrideReason: hybrid.overrideReason,
    // Backward-compatible fields consumed by existing frontend/history
    risk_score: hybrid.riskScore,
    risk_tier: hybrid.verdict,
    risk_class: hybrid.riskClass,
    recommendation: layer3.recommendation,
    indicators,
    safe_signals: safeSignals,
    url_metadata: {
      ...heuristics.urlMetadata,
      http_status: layer2.httpStatus,
      redirect_count: layer2.redirectCount
    },
    // Full 4-layer evidence breakdown
    layer1: {
      googleSafeBrowsing: layer1.googleSafeBrowsing,
      virusTotal: layer1.virusTotal,
      rdap: layer1.rdap
    },
    layer2: {
      finalUrl: layer2.finalUrl,
      redirectCount: layer2.redirectCount,
      redirectChain: layer2.redirectChain,
      httpStatus: layer2.httpStatus,
      fetchError: layer2.fetchError,
      tls: layer2.tls,
      htmlSample: layer2.htmlSample,
      heuristicScore: heuristics.heuristicScore
    },
    layer3: {
      aiRiskScore: layer3.aiRiskScore,
      attackType: layer3.attackType,
      summary: layer3.summary,
      redFlags: layer3.redFlags,
      safeSignals: layer3.safeSignals,
      recommendation: layer3.recommendation,
      engine: layer3.engine
    },
    urlscan: layer1.urlscan
  };

  await setCachedUrlScan(normalizedUrl, responsePayload);
  return responsePayload;
}

module.exports = {
  scanUrl,
  fetchUrlScanPreview,
  computeHybridVerdict
};
