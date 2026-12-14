/**
 * utils/ssrfGuard.js — Strict SSRF Validator & URL Normalizer
 * -----------------------------------------------------------
 * Validates inbound URLs before any outbound Layer 1 / Layer 2 network call,
 * resolves DNS records, and blocks private, loopback, link-local, CGNAT,
 * multicast, and cloud metadata IP ranges across IPv4 and IPv6.
 */
const dns = require('dns');
const net = require('net');

const TRACKING_PARAMS = new Set(['fbclid', 'gclid']);
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'edu.in', 'res.in', 'nic.in',
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'com.au', 'net.au', 'org.au', 'co.jp',
  'com.br', 'com.sg', 'co.nz', 'com.mx', 'co.za'
]);

class UrlValidationError extends Error {
  constructor(message, code = 'INVALID_URL', statusCode = 400) {
    super(message);
    this.name = 'UrlValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function inIpv4Cidr(ipInt, baseStr, prefixBits) {
  const baseInt = ipv4ToInt(baseStr);
  if (baseInt === null) return false;
  const mask = prefixBits === 0 ? 0 : ((0xffffffff << (32 - prefixBits)) >>> 0);
  return (ipInt & mask) === (baseInt & mask);
}

function isBlockedIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;

  return (
    inIpv4Cidr(ipInt, '0.0.0.0', 8) ||       // "This network"
    inIpv4Cidr(ipInt, '10.0.0.0', 8) ||      // RFC1918 Private
    inIpv4Cidr(ipInt, '100.64.0.0', 10) ||   // Carrier-Grade NAT (RFC6598)
    inIpv4Cidr(ipInt, '127.0.0.0', 8) ||     // Loopback
    inIpv4Cidr(ipInt, '169.254.0.0', 16) ||  // Link-Local & Cloud Metadata (169.254.169.254)
    inIpv4Cidr(ipInt, '172.16.0.0', 12) ||   // RFC1918 Private
    inIpv4Cidr(ipInt, '192.0.0.0', 24) ||    // IETF Protocol Assignments
    inIpv4Cidr(ipInt, '192.0.2.0', 24) ||    // TEST-NET-1
    inIpv4Cidr(ipInt, '192.168.0.0', 16) ||  // RFC1918 Private
    inIpv4Cidr(ipInt, '198.18.0.0', 15) ||   // Benchmarking
    inIpv4Cidr(ipInt, '198.51.100.0', 24) || // TEST-NET-2
    inIpv4Cidr(ipInt, '203.0.113.0', 24) ||  // TEST-NET-3
    inIpv4Cidr(ipInt, '224.0.0.0', 4) ||     // Multicast
    inIpv4Cidr(ipInt, '240.0.0.0', 4)        // Reserved / Broadcast
  );
}

function expandIpv6Words(ipRaw) {
  const clean = ipRaw.split('%')[0].toLowerCase().trim();
  if (!net.isIPv6(clean)) return null;

  let addr = clean;
  // Convert trailing dotted IPv4 segment (e.g., ::ffff:127.0.0.1) to two 16-bit hex words
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4Int = ipv4ToInt(tail);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;

  const groups = [
    ...left,
    ...new Array(missing).fill('0'),
    ...right
  ];
  if (groups.length !== 8) return null;

  return groups.map(g => parseInt(g, 16));
}

function wordsToIpv4String(hiWord, loWord) {
  return [
    (hiWord >>> 8) & 0xff,
    hiWord & 0xff,
    (loWord >>> 8) & 0xff,
    loWord & 0xff
  ].join('.');
}

function isBlockedIpv6(ip) {
  const w = expandIpv6Words(ip);
  if (!w) return true;

  const isAllZero = w.every(x => x === 0);
  if (isAllZero) return true; // :: unspecified

  const isLoopback = w.slice(0, 7).every(x => x === 0) && w[7] === 1;
  if (isLoopback) return true; // ::1 loopback

  if ((w[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
  if ((w[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
  if ((w[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast

  // IPv4-mapped (::ffff:0:0/96) & IPv4-compatible (::/96)
  const prefixZero5 = w.slice(0, 5).every(x => x === 0);
  if (prefixZero5 && (w[5] === 0xffff || w[5] === 0x0000)) {
    return isBlockedIpv4(wordsToIpv4String(w[6], w[7]));
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
    return isBlockedIpv4(wordsToIpv4String(w[6], w[7]));
  }

  // 6to4 prefix (2002::/16)
  if (w[0] === 0x2002) {
    return isBlockedIpv4(wordsToIpv4String(w[1], w[2]));
  }

  return false;
}

function isBlockedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const clean = ip.replace(/^\[|\]$/g, '').trim();
  const ver = net.isIP(clean);
  if (ver === 4) return isBlockedIpv4(clean);
  if (ver === 6) return isBlockedIpv6(clean);
  return true;
}

function extractRootDomain(hostname) {
  const clean = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!clean || net.isIP(clean)) return null;
  const parts = clean.split('.').filter(Boolean);
  if (parts.length < 2) return null;
  const lastTwo = parts.slice(-2).join('.');
  if (parts.length >= 3 && MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function normalizeUrl(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new UrlValidationError('URL is required and must be a string.', 'MISSING_URL', 400);
  }
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new UrlValidationError('URL must be between 1 and 2048 characters.', 'INVALID_LENGTH', 400);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    throw new UrlValidationError('Malformed URL format. Include http:// or https://.', 'MALFORMED_URL', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UrlValidationError(
      `Unsupported protocol '${parsed.protocol}'. Only http: and https: are allowed.`,
      'UNSUPPORTED_PROTOCOL',
      400
    );
  }

  if (!parsed.hostname) {
    throw new UrlValidationError('URL is missing a valid hostname.', 'MISSING_HOST', 400);
  }

  // Strip fragment and tracking parameters for clean cache keys
  parsed.hash = '';
  const keysToDelete = [];
  for (const key of parsed.searchParams.keys()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('utm_') || TRACKING_PARAMS.has(lowerKey)) {
      keysToDelete.push(key);
    }
  }
  for (const k of keysToDelete) {
    parsed.searchParams.delete(k);
  }

  return {
    normalizedUrl: parsed.toString(),
    parsedUrl: parsed
  };
}

/**
 * Validate URL syntax, protocol, hostname, and resolved IPs against SSRF rules.
 * Throws UrlValidationError (HTTP 400) if malformed or pointing to private/internal targets.
 */
async function assertSafeUrl(rawInput) {
  const { normalizedUrl, parsedUrl } = normalizeUrl(rawInput);
  const rawHost = parsedUrl.hostname.toLowerCase();
  const bareHost = rawHost.replace(/^\[|\]$/g, '');

  // Reject localhost / internal hostnames immediately
  if (
    bareHost === 'localhost' ||
    bareHost.endsWith('.localhost') ||
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal') ||
    bareHost.endsWith('.arpa')
  ) {
    throw new UrlValidationError(
      `Blocked SSRF target: internal hostname '${bareHost}' is not permitted.`,
      'SSRF_BLOCKED',
      400
    );
  }

  // If hostname is already an IP literal, validate immediately
  if (net.isIP(bareHost)) {
    if (isBlockedIp(bareHost)) {
      throw new UrlValidationError(
        `Blocked SSRF target: private/reserved IP '${bareHost}' is not permitted.`,
        'SSRF_BLOCKED',
        400
      );
    }
    return {
      normalizedUrl,
      parsedUrl,
      rootDomain: null,
      isIpLiteral: true,
      dnsResolved: true,
      resolvedAddresses: [{ address: bareHost, family: net.isIP(bareHost) }]
    };
  }

  // Resolve DNS records before any outbound connection
  let records = [];
  let dnsError = null;
  try {
    records = await dns.promises.lookup(bareHost, { all: true });
  } catch (err) {
    dnsError = err.code || err.message || 'DNS_LOOKUP_FAILED';
  }

  if (records.length > 0) {
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        throw new UrlValidationError(
          `Blocked SSRF target: hostname '${bareHost}' resolved to restricted IP '${rec.address}'.`,
          'SSRF_BLOCKED',
          400
        );
      }
    }
  }

  return {
    normalizedUrl,
    parsedUrl,
    rootDomain: extractRootDomain(bareHost),
    isIpLiteral: false,
    dnsResolved: records.length > 0,
    dnsError,
    resolvedAddresses: records
  };
}

module.exports = {
  UrlValidationError,
  normalizeUrl,
  assertSafeUrl,
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  extractRootDomain
};
