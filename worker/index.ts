// Cloudflare Worker: serves the built app from ./dist behind a cookie session
// and stores each user's app state in KV for sync between devices (/api/state).
// Auth: OpenID Connect (code flow + PKCE, see ./oidc.ts) when OIDC_ISSUER is set,
// otherwise a single username/password from env vars. Either way the result is the same
// signed session cookie carrying the local user name, which is also the KV sync key.

import { authorizeUrl, discover, endSessionUrl, exchangeCode, loadClientKey, localUser, parseUsers, pkceChallenge, randomToken, verifyIdToken, type ClientKey, type OidcSettings } from './oidc';

interface KVNamespace {
  get(key: string, type: 'text'): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  SYNC: KVNamespace;
  AUTH_USER: string;
  AUTH_PASS?: string;
  SESSION_SECRET: string;
  SESSION_DAYS?: string;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  /** EC P-256 private JWK (secret). Enables private_key_jwt and the public /.well-known/jwks.json. */
  OIDC_CLIENT_PRIVATE_JWK?: string;
  OIDC_SCOPES?: string;
  /** Comma-separated `sub=localuser` pairs; only these subjects may sign in. */
  OIDC_USERS?: string;
  /** "true": anyone the OP authenticates gets their own account (KV key state:oidc-<sub>). */
  OIDC_OPEN_SIGNUP?: string;
}

const COOKIE = 'fto_session';
const TX_COOKIE = 'fto_oidc';
const TX_MAX_AGE = 600;
/** The ID token, kept only for id_token_hint at logout: HttpOnly and sent to /logout alone. */
const IDT_COOKIE = 'fto_idt';

const enc = new TextEncoder();

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(new Uint8Array(sig));
}

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

async function makeSession(env: Env, user: string): Promise<string> {
  const days = Number(env.SESSION_DAYS ?? '30');
  const exp = Date.now() + days * 86400e3;
  const payload = `${user}.${exp}`;
  return `${payload}.${await hmac(env.SESSION_SECRET, payload)}`;
}

async function verifySession(env: Env, token: string | undefined): Promise<string | null> {
  if (!token) return null;
  const i = token.lastIndexOf('.');
  if (i < 0) return null;
  const payload = token.slice(0, i);
  const sig = token.slice(i + 1);
  if (!timingSafeEqual(sig, await hmac(env.SESSION_SECRET, payload))) return null;
  const [user, expStr] = payload.split('.');
  if (!user || Number(expStr) < Date.now()) return null;
  return user;
}

function getCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.get('Cookie') ?? '';
  for (const part of raw.split(/;\s*/)) {
    const [k, ...v] = part.split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

function checkCredentials(env: Env, user: string, pass: string): boolean {
  return !!env.AUTH_PASS && timingSafeEqual(user, env.AUTH_USER) && timingSafeEqual(pass, env.AUTH_PASS);
}

let clientKeyCache: { raw: string; key: Promise<ClientKey> } | null = null;
function clientKey(env: Env): Promise<ClientKey> | null {
  const raw = env.OIDC_CLIENT_PRIVATE_JWK;
  if (!raw) return null;
  if (clientKeyCache?.raw !== raw) clientKeyCache = { raw, key: loadClientKey(raw) };
  return clientKeyCache.key;
}

async function oidcSettings(env: Env): Promise<OidcSettings | null> {
  if (!env.OIDC_ISSUER) return null;
  return {
    issuer: env.OIDC_ISSUER,
    clientId: env.OIDC_CLIENT_ID ?? '',
    clientSecret: env.OIDC_CLIENT_SECRET || undefined,
    clientKey: (await clientKey(env)) ?? undefined,
    scopes: env.OIDC_SCOPES || 'openid',
    users: parseUsers(env.OIDC_USERS),
  };
}

/** Names of the required bindings that are missing, so misconfiguration is a clear page, not a 1101. */
function missingConfig(env: Env): string[] {
  const out: string[] = [];
  if (!env.SESSION_SECRET) out.push('SESSION_SECRET (npx wrangler secret put SESSION_SECRET)');
  if (env.OIDC_ISSUER) {
    if (!env.OIDC_CLIENT_ID) out.push('OIDC_CLIENT_ID (wrangler.toml [vars])');
    // OIDC_USERS may be empty: nobody gets in yet, and the refusal page shows the sub to add.
    try {
      parseUsers(env.OIDC_USERS);
    } catch (e) {
      out.push(`OIDC_USERS: ${(e as Error).message}`);
    }
  } else {
    if (!env.AUTH_USER) out.push('AUTH_USER (wrangler.toml [vars])');
    if (!env.AUTH_PASS) out.push('AUTH_PASS (npx wrangler secret put AUTH_PASS), or set OIDC_ISSUER to sign in with OpenID Connect');
  }
  return out;
}

// ---- OIDC login ----------------------------------------------------------------
// /login -> OP authorize (state, nonce, PKCE kept in a short-lived signed cookie)
// /auth/callback -> code exchange, ID token verification, sub -> local user, session cookie.

interface OidcTx { state: string; nonce: string; verifier: string; exp: number }

async function sealTx(env: Env, tx: OidcTx): Promise<string> {
  const payload = btoa(JSON.stringify(tx)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${payload}.${await hmac(env.SESSION_SECRET, `tx.${payload}`)}`;
}

async function openTx(env: Env, raw: string | undefined): Promise<OidcTx | null> {
  if (!raw) return null;
  const i = raw.lastIndexOf('.');
  if (i < 0) return null;
  const payload = raw.slice(0, i);
  if (!timingSafeEqual(raw.slice(i + 1), await hmac(env.SESSION_SECRET, `tx.${payload}`))) return null;
  try {
    const tx = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as OidcTx;
    return tx.exp > Date.now() ? tx : null;
  } catch {
    return null;
  }
}

function idtAttrs(cookieAttrs: string): string {
  return cookieAttrs.replace('Path=/;', 'Path=/logout;');
}

/** Clear our cookies, then end the OP session too, or the next /login is silently signed straight back in. */
async function oidcLogout(request: Request, env: Env, cfg: OidcSettings, url: URL, cookieAttrs: string): Promise<Response> {
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieAttrs}`);
  headers.append('Set-Cookie', `${IDT_COOKIE}=; Max-Age=0; ${idtAttrs(cookieAttrs)}`);
  let location = '/signed-out';
  const idToken = getCookie(request, IDT_COOKIE);
  // OPs may refuse logout without id_token_hint (sessions from before it was kept have none):
  // sign out here only, rather than land on the OP's error page.
  if (idToken) {
    try {
      const disco = await discover(fetch, cfg.issuer);
      location = endSessionUrl(disco, cfg, idToken, `${url.origin}/signed-out`, randomToken(16)) ?? location;
    } catch (e) {
      console.error('oidc logout: discovery failed, signing out locally only', e);
    }
  } else {
    location = '/signed-out?local=1';
  }
  headers.set('Location', location);
  return new Response(null, { status: 303, headers });
}

function redirectUri(url: URL): string {
  return `${url.origin}/auth/callback`;
}

async function oidcStart(env: Env, cfg: OidcSettings, url: URL, cookieAttrs: string): Promise<Response> {
  const disco = await discover(fetch, cfg.issuer);
  const tx: OidcTx = { state: randomToken(), nonce: randomToken(), verifier: randomToken(48), exp: Date.now() + TX_MAX_AGE * 1000 };
  const location = authorizeUrl(disco, cfg, redirectUri(url), tx.state, tx.nonce, await pkceChallenge(tx.verifier));
  return new Response(null, {
    status: 302,
    headers: { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': `${TX_COOKIE}=${await sealTx(env, tx)}; Max-Age=${TX_MAX_AGE}; ${cookieAttrs}` },
  });
}

async function oidcCallback(request: Request, env: Env, cfg: OidcSettings, url: URL, cookieAttrs: string): Promise<Response> {
  const clearTx = `${TX_COOKIE}=; Max-Age=0; ${cookieAttrs}`;
  const fail = (msg: string, status = 400) => {
    const res = authErrorPage(msg, status);
    res.headers.append('Set-Cookie', clearTx);
    return res;
  };
  const opError = url.searchParams.get('error');
  if (opError) return fail(`The sign-in provider said: ${opError}${url.searchParams.get('error_description') ? ` (${url.searchParams.get('error_description')})` : ''}.`);
  // RFC 9207: when the OP names itself in the response, it must be the issuer we sent the user to.
  const respIss = url.searchParams.get('iss');
  if (respIss !== null && respIss !== cfg.issuer) return fail('Sign-in response came from an unexpected issuer.');
  const tx = await openTx(env, getCookie(request, TX_COOKIE));
  if (!tx) return fail('That sign-in attempt expired or started in another browser. Try again.');
  const state = url.searchParams.get('state') ?? '';
  if (!timingSafeEqual(state, tx.state)) return fail('Sign-in state did not match. Try again.');
  const code = url.searchParams.get('code');
  if (!code) return fail('The sign-in provider returned no code.');

  let sub: string;
  let idToken: string;
  try {
    const disco = await discover(fetch, cfg.issuer);
    idToken = await exchangeCode(fetch, disco, cfg, code, redirectUri(url), tx.verifier);
    const claims = await verifyIdToken(idToken, { issuer: cfg.issuer, clientId: cfg.clientId, nonce: tx.nonce, jwksUri: disco.jwks_uri, fetch });
    sub = claims.sub;
  } catch (e) {
    console.error('oidc callback', e);
    return fail(`Sign-in failed: ${(e as Error).message}`, 502);
  }
  const user = await localUser(cfg.users, env.OIDC_OPEN_SIGNUP === 'true', sub);
  if (!user) {
    console.warn('oidc: subject not in OIDC_USERS', sub);
    return fail(`This account (sub ${sub}) is not allowed to use Five Three One.`, 403);
  }
  console.log('oidc: signed in', sub, '->', user);
  const days = Number(env.SESSION_DAYS ?? '30');
  const headers = new Headers({ Location: '/', 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', `${COOKIE}=${await makeSession(env, user)}; Max-Age=${days * 86400}; ${cookieAttrs}`);
  headers.append('Set-Cookie', `${IDT_COOKIE}=${idToken}; Max-Age=${days * 86400}; ${idtAttrs(cookieAttrs)}`);
  headers.append('Set-Cookie', clearTx);
  return new Response(null, { status: 303, headers });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function configErrorPage(missing: string[]): Response {
  const body = `Five Three One is deployed but not configured yet. Missing:\n\n  ${missing.join('\n  ')}\n\nSet them, then reload.`;
  return new Response(body, { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ---- Sync API ----------------------------------------------------------------
// One JSON document per user: { rev, updatedAt, state }. Writers send the rev they
// last saw; a mismatch returns 409 with the current document so the client can
// merge and retry. KV is eventually consistent, which is fine for one person
// switching between a phone and a laptop.

interface StoredDoc { rev: number; updatedAt: number; state: unknown }
const MAX_STATE_BYTES = 8 * 1024 * 1024;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

async function readDoc(env: Env, user: string): Promise<StoredDoc | null> {
  const raw = await env.SYNC.get(`state:${user}`, 'text');
  return raw ? (JSON.parse(raw) as StoredDoc) : null;
}

async function handleSync(request: Request, env: Env, user: string): Promise<Response> {
  if (!env.SYNC) return json({ error: 'sync not configured' }, 503);
  if (request.method === 'GET') {
    const doc = await readDoc(env, user);
    return doc ? json(doc) : json({ rev: 0 }, 404);
  }
  if (request.method === 'PUT') {
    const len = Number(request.headers.get('Content-Length') ?? '0');
    if (len > MAX_STATE_BYTES) return json({ error: 'too large' }, 413);
    let body: { baseRev?: unknown; state?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: 'bad json' }, 400);
    }
    if (typeof body.baseRev !== 'number' || !body.state || typeof body.state !== 'object') return json({ error: 'expected { baseRev, state }' }, 400);
    const cur = await readDoc(env, user);
    const curRev = cur?.rev ?? 0;
    if (body.baseRev !== curRev) return json(cur ?? { rev: 0 }, 409);
    const doc: StoredDoc = { rev: curRev + 1, updatedAt: Date.now(), state: body.state };
    await env.SYNC.put(`state:${user}`, JSON.stringify(doc));
    return json({ rev: doc.rev, updatedAt: doc.updatedAt });
  }
  if (request.method === 'DELETE') {
    await env.SYNC.delete(`state:${user}`);
    return json({ rev: 0 });
  }
  return json({ error: 'method not allowed' }, 405);
}

function loginPage(error = ''): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Sign in · Five Three One</title>
<meta name="theme-color" content="#14161b">
<style>
:root{color-scheme:dark light}
body{margin:0;min-height:100vh;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);display:grid;place-items:center;background:#14161b;color:#e8e6df;font:17px/1.4 -apple-system,'Segoe UI',system-ui,sans-serif}
@media (prefers-color-scheme:light){body{background:#f3f2ee;color:#1b1d22}}
form{width:min(360px,90vw);display:flex;flex-direction:column;gap:12px}
h1{font-size:34px;line-height:1;margin:0 0 6px;text-transform:uppercase;letter-spacing:.01em;font-family:'Arial Narrow','Helvetica Neue',sans-serif}
label{font-size:12.5px;text-transform:uppercase;letter-spacing:.08em;font-weight:600;opacity:.7}
input{width:100%;box-sizing:border-box;min-height:48px;padding:10px 12px;border-radius:10px;border:1px solid #2f3440;background:#262a34;color:inherit;font:inherit}
@media (prefers-color-scheme:light){input{border-color:#d7d6cf;background:#fff}}
button{min-height:52px;border:0;border-radius:10px;background:#4d8be6;color:#0d1117;font:600 18px/1 inherit;text-transform:uppercase;letter-spacing:.04em;cursor:pointer}
.err{color:#e2574c;font-weight:600}
</style></head><body>
<form method="post" action="/login">
  <h1>Five Three One</h1>
  ${error ? `<div class="err">${error}</div>` : ''}
  <div><label for="u">Username</label><input id="u" name="username" autocomplete="username" autocapitalize="none" required></div>
  <div><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
  <button type="submit">Sign in</button>
</form></body></html>`;
  return new Response(html, { status: error ? 401 : 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function authErrorPage(message: string, status: number, action = 'Try again'): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Sign in · Five Three One</title>
<meta name="theme-color" content="#14161b">
<style>
:root{color-scheme:dark light}
body{margin:0;min-height:100vh;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);display:grid;place-items:center;background:#14161b;color:#e8e6df;font:17px/1.4 -apple-system,'Segoe UI',system-ui,sans-serif}
@media (prefers-color-scheme:light){body{background:#f3f2ee;color:#1b1d22}}
main{width:min(360px,90vw);display:flex;flex-direction:column;gap:16px}
h1{font-size:34px;line-height:1;margin:0;text-transform:uppercase;letter-spacing:.01em;font-family:'Arial Narrow','Helvetica Neue',sans-serif}
p{margin:0;overflow-wrap:anywhere}
a{display:flex;align-items:center;justify-content:center;min-height:52px;border-radius:10px;background:#4d8be6;color:#0d1117;font-weight:600;text-transform:uppercase;letter-spacing:.04em;text-decoration:none}
</style></head><body>
<main>
  <h1>Five Three One</h1>
  <p>${escapeHtml(message)}</p>
  <a href="/login">${escapeHtml(action)}</a>
</main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const missing = missingConfig(env);
    if (missing.length) return configErrorPage(missing);
    try {
      return await handle(request, env);
    } catch (e) {
      console.error('unhandled', e);
      return new Response(`Something went wrong: ${(e as Error).message}`, { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
  },
};

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const cookieAttrs = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

  // Public half of the client signing key, for the OP to verify private_key_jwt assertions.
  if (url.pathname === '/.well-known/jwks.json') {
    const k = clientKey(env);
    const keys = k ? [(await k).publicJwk] : [];
    return new Response(JSON.stringify({ keys }), {
      headers: { 'Content-Type': 'application/jwk-set+json', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' },
    });
  }

  const oidc = await oidcSettings(env);
  if (oidc) {
    if (url.pathname === '/login') {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      return oidcStart(env, oidc, url, cookieAttrs);
    }
    if (url.pathname === '/auth/callback') {
      if (request.method !== 'GET') return new Response('Method not allowed', { status: 405 });
      return oidcCallback(request, env, oidc, url, cookieAttrs);
    }
    if (url.pathname === '/logout') return oidcLogout(request, env, oidc, url, cookieAttrs);
  }
  if (url.pathname === '/signed-out') {
    const msg = url.searchParams.has('local')
      ? 'You are signed out of Five Three One. Your sign-in provider may still remember you, so the next sign-in can be automatic.'
      : 'You are signed out.';
    return authErrorPage(msg, 200, 'Sign in');
  }

  if (url.pathname === '/login') {
    if (request.method === 'GET') return loginPage();
    if (request.method === 'POST') {
      const form = await request.formData();
      const user = String(form.get('username') ?? '');
      const pass = String(form.get('password') ?? '');
      if (!checkCredentials(env, user, pass)) return loginPage('Wrong username or password.');
      const days = Number(env.SESSION_DAYS ?? '30');
      const token = await makeSession(env, user);
      return new Response(null, {
        status: 303,
        headers: { Location: '/', 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${days * 86400}; ${cookieAttrs}` },
      });
    }
    return new Response('Method not allowed', { status: 405 });
  }
  if (url.pathname === '/logout') {
    return new Response(null, { status: 303, headers: { Location: '/login', 'Set-Cookie': `${COOKIE}=; Max-Age=0; ${cookieAttrs}` } });
  }

  const user = await verifySession(env, getCookie(request, COOKIE));
  if (!user) {
    // The service worker and manifest fetch without credentials prompts; send them to login too,
    // but as a JSON 401 for non-navigation requests so the app can react.
    const isNav = request.headers.get('Sec-Fetch-Mode') === 'navigate' || request.headers.get('Accept')?.includes('text/html');
    if (isNav) return new Response(null, { status: 302, headers: { Location: '/login', 'Cache-Control': 'no-store' } });
    return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  if (url.pathname === '/api/state') return handleSync(request, env, user);
  if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);

  if (url.pathname === '/whoami') {
    return new Response(JSON.stringify({ user }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  }

  const res = await env.ASSETS.fetch(request);
  const headers = new Headers(res.headers);
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'same-origin');
  if (url.pathname.endsWith('/sw.js')) headers.set('Cache-Control', 'no-cache');
  return new Response(res.body, { status: res.status, headers });
}
