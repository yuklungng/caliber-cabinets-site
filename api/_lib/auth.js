/* global process */
import { createClient } from '@supabase/supabase-js';

/**
 * The shop sign-in (admin_users.role = 'shop') is for the touchscreen everyone in the shop uses. It may call only the
 * job list for the floor, the step and punch item ticks, "this order is here" and "some wood is missing"; to every other endpoint it is not signed in.
 */
export function shopMayCall(req) {
  const path = String(req.url ?? '').split('?')[0];
  if (path !== '/api/admin-settings') return false;
  const { resource, action } = req.query ?? {};
  if (resource === 'flags') return req.method === 'GET';
  if (resource !== 'production') return false;
  return req.method === 'GET' ? action === 'shop-jobs' : req.method === 'POST' && ['step-set', 'order-arrived', 'order-short', 'order-count', 'item-tick'].includes(action);
}

/**
 * Validates a Bearer token from the request.
 * Supports two mechanisms:
 *   1. ADMIN_PASSWORD env var (emergency backdoor, always works)
 *   2. Session token UUID (created by /api/admin-auth on login)
 *
 * Returns { ok, isSuperAdmin, user }
 */
export async function checkAuth(req) {
  const auth = req.headers.authorization ?? '';
  const token = auth.replace(/^Bearer\s+/i, '').trim();
  if (!token) return { ok: false };

  // Emergency backdoor — ADMIN_PASSWORD always works (legacy)
  if (process.env.ADMIN_PASSWORD && token === process.env.ADMIN_PASSWORD) {
    return {
      ok: true,
      isSuperAdmin: true,
      user: { name: 'Admin', email: 'admin', is_super_admin: true },
    };
  }

  // Internal snapshot token — SNAPSHOT_SECRET used by analytics-snapshot.js
  if (process.env.SNAPSHOT_SECRET && token === process.env.SNAPSHOT_SECRET) {
    return {
      ok: true,
      isSuperAdmin: false,
      user: { name: 'Snapshot', email: 'snapshot', is_super_admin: false },
    };
  }

  // Session token lookup
  try {
    const supabase = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY,
    );
    const { data: session, error } = await supabase
      .from('admin_sessions')
      .select('*, admin_users(*)')
      .eq('token', token)
      .single();

    // Only "no such session" means signed out. A database that did not answer says nothing about the sign-in, and a
    // screen that is told 401 forgets it.
    if (error && error.code !== 'PGRST116') return { ok: false, unavailable: true };
    if (!session) return { ok: false };
    if (session.user_id && !session.admin_users) return { ok: false }; // the user was removed

    if (new Date(session.expires_at) < new Date()) {
      await supabase.from('admin_sessions').delete().eq('token', token);
      return { ok: false };
    }

    if (session.admin_users?.role === 'shop') {
      return shopMayCall(req) ? { ok: true, isSuperAdmin: false, user: session.admin_users } : { ok: false };
    }

    return {
      ok: true,
      isSuperAdmin: session.admin_users?.is_super_admin ?? false,
      user: session.admin_users,
    };
  } catch {
    return { ok: false, unavailable: true };
  }
}
