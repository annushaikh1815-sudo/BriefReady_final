import dns from 'node:dns';
import net from 'node:net';

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

export const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer'
};

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders
  });
  res.end(payload);
}

export function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    const chunks = [];
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Request body exceeds 1 MB limit'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      if (chunks.length === 0) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

/**
 * Verify same-origin CSRF protection on state-changing requests (POST, PATCH, DELETE).
 */
export function verifyCsrf(req) {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;

  const host = String(req.headers.host || '').toLowerCase();
  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (host && originHost !== host) return false;
    } catch {
      return false;
    }
  }

  const referer = req.headers.referer;
  if (!origin && referer) {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      if (host && refHost !== host) return false;
    } catch {
      return false;
    }
  }

  return true;
}

export function isPrivateOrReservedIp(ip) {
  const clean = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean) return true;

  // Handle IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  if (clean.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(clean.slice(7));
  }

  const ipVersion = net.isIP(clean);
  if (ipVersion === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b, c] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
    return false;
  }

  if (ipVersion === 6) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA fc00::/7
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true; // fe80::/10 link-local
    }
    if (clean.startsWith('ff')) return true; // ff00::/8 multicast
    return false;
  }

  return false;
}

/**
 * Validate webhook URL against SSRF:
 * - https:// only, no embedded credentials
 * - blocks localhost, .local, .internal, .localhost
 * - blocks private, loopback, link-local, multicast, and reserved IPv4/IPv6 ranges
 * - fails closed on DNS resolution failure to prevent DNS rebinding / unsafe destinations
 */
export async function validateWebhookUrl(rawUrl, dnsLookupFn = dns.promises.lookup) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { valid: false, error: 'Invalid webhook URL format' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'Webhook URL must use https:// (http:// is blocked)' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: 'Webhook URL must not contain embedded credentials' };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    return { valid: false, error: 'Webhook cannot target localhost or internal hostnames' };
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      return { valid: false, error: 'Webhook cannot target private or loopback IP addresses' };
    }
    return { valid: true, url: parsed.toString(), resolvedIps: [hostname] };
  }

  if (typeof dnsLookupFn !== 'function') {
    return { valid: false, error: 'DNS resolution is unavailable for webhook validation' };
  }

  let resolved;
  try {
    resolved = await dnsLookupFn(hostname, { all: true });
  } catch {
    return { valid: false, error: 'Webhook domain could not be resolved via DNS' };
  }

  const records = Array.isArray(resolved) ? resolved : [resolved];
  const ips = records.map((r) => r?.address).filter(Boolean);
  if (ips.length === 0) {
    return { valid: false, error: 'Webhook domain returned no DNS records' };
  }

  for (const ip of ips) {
    if (isPrivateOrReservedIp(ip)) {
      return { valid: false, error: 'Webhook domain resolves to a private or reserved IP' };
    }
  }

  return { valid: true, url: parsed.toString(), resolvedIps: ips };
}
