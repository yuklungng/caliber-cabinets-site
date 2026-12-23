/* global process */
import { createClient } from '@supabase/supabase-js';

/**
 * QuickBooks Online OAuth2 + Accounting API helpers
 *
 * Required env vars:
 *   QUICKBOOKS_CLIENT_ID
 *   QUICKBOOKS_CLIENT_SECRET
 *   SITE_URL                    — used to build the redirect_uri; must exactly
 *                                  match the Redirect URI registered in the
 *                                  Intuit app (Settings → Redirect URIs):
 *                                  <SITE_URL>/api/admin-cashflow?qbcallback=1
 *                                  (folded into admin-cashflow.js rather than
 *                                  its own endpoint — see the note at the top
 *                                  of that file for why)
 *
 * Optional env vars:
 *   QUICKBOOKS_ENVIRONMENT      — 'sandbox' (default) or 'production'. Only
 *                                  affects which Accounting API base URL is
 *                                  used — the OAuth authorize/token endpoints
 *                                  are the same for both; the environment is
 *                                  really determined by which Client ID/Secret
 *                                  pair (development vs production keys) was
 *                                  used to obtain the tokens.
 *
 * One connection for the whole app — stored as a singleton row (id=1) in the
 * quickbooks_connection table, mirroring how this codebase already keeps a
 * single HubSpot portal connection via env-var tokens rather than per-user.
 */

const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const SCOPE = 'com.intuit.quickbooks.accounting';

function apiBase() {
  return process.env.QUICKBOOKS_ENVIRONMENT === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com';
}

function redirectUri() {
  return `${process.env.SITE_URL}/api/admin-cashflow?qbcallback=1`;
}

function basicAuthHeader() {
  const raw = `${process.env.QUICKBOOKS_CLIENT_ID}:${process.env.QUICKBOOKS_CLIENT_SECRET}`;
  return `Basic ${Buffer.from(raw).toString('base64')}`;
}

function supabaseClient() {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
  );
}

/**
 * Build the URL to send the admin's browser to for the Intuit consent screen.
 * `state` is a random CSRF token the caller must have already persisted (via
 * startConnect below) so the callback can verify this exact flow initiated it.
 */
function buildAuthorizeUrl(state) {
  const params = new URLSearchParams({
    client_id: process.env.QUICKBOOKS_CLIENT_ID,
    response_type: 'code',
    scope: SCOPE,
    redirect_uri: redirectUri(),
    state,
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * Generate a CSRF state token, store it as pending on the singleton
 * connection row, and return the authorize URL to redirect the browser to.
 */
export async function startConnect() {
  const supabase = supabaseClient();
  const state = crypto.randomUUID();
  const { error } = await supabase
    .from('quickbooks_connection')
    .upsert({ id: 1, pending_state: state }, { onConflict: 'id' });
  if (error) throw error;
  return buildAuthorizeUrl(state);
}

/**
 * Handle Intuit's redirect back: verify `state`, exchange `code` for tokens,
 * fetch the company display name, and persist the connection.
 * Throws on any failure — caller (the callback route) decides how to
 * redirect the browser on error.
 */
export async function completeConnect({ code, state, realmId }) {
  const supabase = supabaseClient();

  const { data: row, error: rowError } = await supabase
    .from('quickbooks_connection')
    .select('pending_state')
    .eq('id', 1)
    .single();
  if (rowError) throw rowError;
  if (!row?.pending_state || row.pending_state !== state) {
    throw new Error('State mismatch — this connect flow was not initiated by this app, or has expired.');
  }

  const tokenRes = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: basicAuthHeader(),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(),
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`QuickBooks token exchange ${tokenRes.status}: ${await tokenRes.text()}`);
  }
  const tokens = await tokenRes.json();

  const now = Date.now();
  const accessExpiresAt = new Date(now + tokens.expires_in * 1000).toISOString();
  const refreshExpiresAt = new Date(now + tokens.x_refresh_token_expires_in * 1000).toISOString();

  // Best-effort company name lookup — don't fail the whole connect if this hiccups.
  let companyName = null;
  try {
    const infoRes = await fetch(`${apiBase()}/v3/company/${realmId}/companyinfo/${realmId}?minorversion=65`, {
      headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' },
    });
    if (infoRes.ok) {
      const info = await infoRes.json();
      companyName = info?.CompanyInfo?.CompanyName ?? null;
    }
  } catch { /* non-fatal */ }

  const { error: saveError } = await supabase.from('quickbooks_connection').upsert({
    id: 1,
    realm_id: realmId,
    company_name: companyName,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    access_token_expires_at: accessExpiresAt,
    refresh_token_expires_at: refreshExpiresAt,
    pending_state: null,
    connected_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' });
  if (saveError) throw saveError;

  return { companyName, realmId };
}

/** Current connection status for display in the admin UI. Never exposes tokens. */
export async function getConnectionStatus() {
  const environment = process.env.QUICKBOOKS_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
  const supabase = supabaseClient();
  const { data, error } = await supabase
    .from('quickbooks_connection')
    .select('realm_id, company_name, connected_at')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!data?.realm_id) return { connected: false, environment };
  return { connected: true, companyName: data.company_name, realmId: data.realm_id, connectedAt: data.connected_at, environment };
}

/**
 * Returns a valid { accessToken, realmId }, transparently refreshing via the
 * refresh_token if the current access_token is expired or about to be
 * (60-minute lifetime — refresh proactively inside the last 5 minutes so a
 * slow downstream call never races the actual expiry).
 */
let tokenRefreshInFlight = null; // concurrent callers share one refresh: QBO rotates the refresh token on every use

export async function getValidAccessToken() {
  if (tokenRefreshInFlight) return tokenRefreshInFlight;
  const supabase = supabaseClient();
  const { data: row, error } = await supabase
    .from('quickbooks_connection')
    .select('*')
    .eq('id', 1)
    .maybeSingle();
  if (error) throw error;
  if (!row?.refresh_token) throw new Error('QuickBooks is not connected.');

  const expiresAt = row.access_token_expires_at ? new Date(row.access_token_expires_at).getTime() : 0;
  if (expiresAt - Date.now() > 5 * 60 * 1000) {
    return { accessToken: row.access_token, realmId: row.realm_id };
  }

  // Expired/near-expiry — refresh. QBO rotates the refresh_token on every use.
  tokenRefreshInFlight = refreshAccessToken(supabase, row).finally(() => { tokenRefreshInFlight = null; });
  return tokenRefreshInFlight;
}

async function refreshAccessToken(supabase, row) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: basicAuthHeader(),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: row.refresh_token }),
  });
  if (!res.ok) throw new Error(`QuickBooks token refresh ${res.status}: ${await res.text()}`);
  const tokens = await res.json();

  const now = Date.now();
  const accessExpiresAt = new Date(now + tokens.expires_in * 1000).toISOString();
  const refreshExpiresAt = new Date(now + tokens.x_refresh_token_expires_in * 1000).toISOString();

  await supabase.from('quickbooks_connection').update({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    access_token_expires_at: accessExpiresAt,
    refresh_token_expires_at: refreshExpiresAt,
    updated_at: new Date().toISOString(),
  }).eq('id', 1);

  return { accessToken: tokens.access_token, realmId: row.realm_id };
}

/** Disconnects: revokes the refresh token with Intuit, then clears the row. */
export async function disconnect() {
  const supabase = supabaseClient();
  const { data: row } = await supabase
    .from('quickbooks_connection')
    .select('refresh_token')
    .eq('id', 1)
    .maybeSingle();

  if (row?.refresh_token) {
    try {
      await fetch(REVOKE_URL, {
        method: 'POST',
        headers: {
          Authorization: basicAuthHeader(),
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({ token: row.refresh_token }),
      });
    } catch { /* best-effort — clear our own record regardless */ }
  }

  await supabase.from('quickbooks_connection').upsert({
    id: 1,
    realm_id: null,
    company_name: null,
    access_token: null,
    refresh_token: null,
    access_token_expires_at: null,
    refresh_token_expires_at: null,
    pending_state: null,
    connected_at: null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'id' });
}

// Intuit throttles per company (HTTP 429 "ThrottleExceeded") when too many requests arrive at once.
// Keep only a few in flight at a time, and retry politely if it still pushes back.
const MAX_IN_FLIGHT = 3;
const MAX_RETRIES = 3;
let inFlight = 0;
const waiters = [];
async function acquireSlot() {
  if (inFlight < MAX_IN_FLIGHT) { inFlight += 1; return; }
  await new Promise((resolve) => waiters.push(resolve)); // the slot is handed over by releaseSlot
}
function releaseSlot() {
  const next = waiters.shift();
  if (next) next(); else inFlight -= 1;
}

/** Thin wrapper for authenticated Accounting API calls once connected. */
export async function qbFetch(path, options = {}) {
  await acquireSlot();
  try {
    for (let attempt = 0; ; attempt += 1) {
      const { accessToken, realmId } = await getValidAccessToken();
      const res = await fetch(`${apiBase()}/v3/company/${realmId}${path}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(options.headers ?? {}),
        },
      });
      if (res.status !== 429 || attempt >= MAX_RETRIES) return res;
      const retryAfter = Number(res.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 600 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  } finally {
    releaseSlot();
  }
}

/**
 * Runs a QBO SQL-like query against the Accounting API's /query endpoint
 * (e.g. "SELECT * FROM Invoice WHERE DocNumber = '1023'"). Returns the parsed
 * array of entities (empty array if none), or throws on a non-2xx response.
 * Read-only — this app never writes to QuickBooks (see the one-way-pull note
 * in getConnectionStatus's doc comment above).
 */
export async function qbQuery(query, entityName) {
  const res = await qbFetch(`/query?query=${encodeURIComponent(query)}&minorversion=65`);
  if (!res.ok) {
    throw new Error(`QuickBooks query ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data?.QueryResponse?.[entityName] ?? [];
}

/** Fetch a single Invoice by its QBO id. Throws on failure (including "not found"). */
export async function qbGetInvoice(id) {
  const res = await qbFetch(`/invoice/${id}?minorversion=65`);
  if (!res.ok) {
    throw new Error(`QuickBooks invoice lookup ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data?.Invoice ?? null;
}

/** Fetch a single Estimate by its QBO id. Throws on failure (including "not found"). */
export async function qbGetEstimate(id) {
  const res = await qbFetch(`/estimate/${id}?minorversion=65`);
  if (!res.ok) {
    throw new Error(`QuickBooks estimate lookup ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return data?.Estimate ?? null;
}

/**
 * Every Invoice for a customer. QBO can't filter invoices by what they were
 * created from (LinkedTxn), so callers fetch the customer's invoices and keep
 * the ones whose LinkedTxn points at a given Estimate.
 */
export async function qbGetInvoicesForCustomer(customerId) {
  return qbQuery(`SELECT * FROM Invoice WHERE CustomerRef = '${customerId}' ORDERBY TxnDate ASC MAXRESULTS 200`, 'Invoice');
}

/**
 * Every Payment recorded against a given customer. QBO's query language
 * can't filter by a Payment's nested Line[].LinkedTxn[] (which is how a
 * payment references the invoice(s) it was applied to), so this pulls every
 * payment for the customer and leaves it to the caller to filter down to the
 * ones linked to a specific invoice.
 */
export async function qbGetPaymentsForCustomer(customerId) {
  return qbQuery(`SELECT * FROM Payment WHERE CustomerRef = '${customerId}' ORDERBY TxnDate ASC MAXRESULTS 200`, 'Payment');
}

/**
 * Caliber renames an invoice "Refund #<refund id>" when its payment was refunded and the customer was
 * billed again on a new invoice. Such an invoice is backed out everywhere in the portal.
 */
export const isRefundedInvoiceNumber = (docNumber) => /^refund\b/i.test(String(docNumber ?? '').trim());
