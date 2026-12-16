/**
 * Amazon SP-API client (Vendor Central, North America). Auth is Login with Amazon (LWA):
 * the refresh token buys a short-lived access token, sent as x-amz-access-token.
 * SP-API no longer requires AWS SigV4 signing. Uses Node's built-in fetch.
 * Never log tokens or secrets: errors carry only Amazon's error code and message.
 */
const config = require('../config');

const LWA_URL = 'https://api.amazon.com/auth/o2/token';
const MAX_RETRIES = 3;
const EARLY_REFRESH_MS = 60 * 1000;

let cached = null;   // { token, expiresAt }
let pending = null;  // in-flight token request, shared so parallel calls fetch one token

function amazonError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function isConfigured() {
  const a = config.amazon;
  return Boolean(a.clientId && a.clientSecret && a.refreshToken);
}

const timedFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30000) })
  .catch(() => { throw amazonError(502, 'Could not reach Amazon; try again in a few minutes'); });

async function fetchToken() {
  const res = await timedFetch(LWA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: config.amazon.refreshToken,
      client_id: config.amazon.clientId,
      client_secret: config.amazon.clientSecret
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw amazonError(502, `Amazon sign-in (LWA) failed (${res.status})${data.error ? `: ${data.error}` : ''}`
      + `${data.error_description ? ` - ${data.error_description}` : ''}`);
  }
  cached = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 };
  return cached.token;
}

/** A valid LWA access token, cached in memory until 60 s before it expires. */
async function getAccessToken() {
  if (!isConfigured()) throw amazonError(400, 'Amazon API keys are not set');
  if (cached && Date.now() < cached.expiresAt - EARLY_REFRESH_MS) return cached.token;
  pending ||= fetchToken().finally(() => { pending = null; });
  return pending;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Call SP-API: request('GET', '/vendor/orders/v1/purchaseOrders', { query, body }).
 * Retries 429 and 5xx up to 3 times with exponential backoff; any other failure throws
 * with Amazon's own error code and message (ErrorList: errors[] {code, message, details}).
 */
async function request(method, path, { query, body } = {}) {
  const url = new URL(path, config.amazon.endpoint);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  let refreshedToken = false;
  for (let attempt = 0; ; attempt++) {
    const res = await timedFetch(url, {
      method,
      headers: {
        'x-amz-access-token': await getAccessToken(),
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (res.ok) return res.status === 204 ? null : res.json();

    if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
      await sleep(config.amazon.retryBaseMs * 2 ** attempt * (1 + Math.random() / 2));
      continue;
    }
    // Token rejected before its stated expiry: get a new one and try once more.
    if (res.status === 403 && !refreshedToken) {
      refreshedToken = true;
      cached = null;
      continue;
    }
    const data = await res.json().catch(() => ({}));
    const e = Array.isArray(data.errors) ? data.errors[0] : null;
    throw amazonError(502, `Amazon SP-API ${method} ${url.pathname} failed (${res.status})`
      + (e ? `: ${e.code} - ${e.message}${e.details ? ` (${e.details})` : ''}` : ''));
  }
}

/** Tests only: forget the cached token. */
function resetTokenCache() {
  cached = null;
  pending = null;
}

module.exports = { isConfigured, getAccessToken, request, resetTokenCache };
