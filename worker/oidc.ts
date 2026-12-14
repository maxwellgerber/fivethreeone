// Minimal OpenID Connect relying party for the Worker: authorization code flow with PKCE,
// discovery, JWKS-verified ID tokens. No dependencies; Web Crypto only, so it runs in
// workerd and in Node (tests). Pure helpers take `fetch`/`now` as inputs where it matters.

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
}

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Private JWK (ES256) for private_key_jwt client auth; its public half is served at /.well-known/jwks.json. */
  clientKey?: ClientKey;
  scopes: string;
  /** OP subject -> local user name (the KV key is `state:<local user>`). */
  users: Map<string, string>;
}

export interface IdClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nonce?: string;
  azp?: string;
  [k: string]: unknown;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
}

/** Local names for subjects not in OIDC_USERS start with this, so they can never collide with a mapped name. */
export const OPEN_PREFIX = 'oidc-';

/**
 * Local user name for a subject: its OIDC_USERS mapping, else (with open sign-up) a name derived
 * from the sub, else null. The name is the KV key (`state:<name>`) and sits in the session cookie,
 * so it is limited to [A-Za-z0-9_-]; other subs are hashed.
 */
export async function localUser(users: Map<string, string>, openSignup: boolean, sub: string): Promise<string | null> {
  const mapped = users.get(sub);
  if (mapped) return mapped;
  if (!openSignup) return null;
  if (/^[A-Za-z0-9_-]{1,128}$/.test(sub)) return OPEN_PREFIX + sub;
  return `${OPEN_PREFIX}h-${b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(sub))))}`;
}

/** "subA=maxwell, subB=maxwell" -> Map. Subjects may contain '=' only before the last one. */
export function parseUsers(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? '').split(',')) {
    const p = part.trim();
    if (!p) continue;
    const i = p.lastIndexOf('=');
    if (i <= 0 || i === p.length - 1) throw new Error(`OIDC_USERS entry "${p}" is not sub=user`);
    const sub = p.slice(0, i).trim();
    const user = p.slice(i + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(user)) throw new Error(`OIDC_USERS local user "${user}" must be [A-Za-z0-9_-]`);
    if (user.startsWith(OPEN_PREFIX)) throw new Error(`OIDC_USERS local user "${user}" must not start with "${OPEN_PREFIX}" (reserved for open sign-up)`);
    out.set(sub, user);
  }
  return out;
}

// ---- Discovery + JWKS (cached per isolate) -------------------------------------

const TTL_MS = 60 * 60 * 1000;
let discoCache: { issuer: string; at: number; doc: Discovery } | null = null;
const jwksCache = new Map<string, { at: number; keys: JsonWebKey[] }>();

export function clearCaches(): void {
  discoCache = null;
  jwksCache.clear();
}

async function getJson(f: Fetch, url: string): Promise<unknown> {
  const res = await f(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

export async function discover(f: Fetch, issuer: string, now = Date.now()): Promise<Discovery> {
  if (discoCache && discoCache.issuer === issuer && now - discoCache.at < TTL_MS) return discoCache.doc;
  const url = issuer.replace(/\/$/, '') + '/.well-known/openid-configuration';
  const doc = (await getJson(f, url)) as Discovery;
  // OIDC Discovery 1.0 §4.3: the document's issuer must equal the configured one exactly.
  if (doc.issuer !== issuer) throw new Error(`discovery issuer "${doc.issuer}" does not match OIDC_ISSUER "${issuer}"`);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    if (typeof doc[k] !== 'string' || !doc[k].startsWith('https://') && !isLocal(doc[k])) throw new Error(`discovery ${k} missing or not https`);
  }
  discoCache = { issuer, at: now, doc };
  return doc;
}

function isLocal(u: string): boolean {
  try {
    const h = new URL(u).hostname;
    return h === 'localhost' || h === '127.0.0.1';
  } catch {
    return false;
  }
}

async function getKeys(f: Fetch, jwksUri: string, kid: string | undefined, now: number, force = false): Promise<{ keys: JsonWebKey[]; fresh: boolean }> {
  const cached = force ? undefined : jwksCache.get(jwksUri);
  const has = (keys: JsonWebKey[]) => kid === undefined || keys.some((k) => (k as { kid?: string }).kid === kid);
  // Refetch when stale, or when the token names a kid we don't have (key rotation), at most once a minute.
  if (cached && now - cached.at < TTL_MS && (has(cached.keys) || now - cached.at < 60_000)) return { keys: cached.keys, fresh: false };
  const body = (await getJson(f, jwksUri)) as { keys?: JsonWebKey[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(jwksUri, { at: now, keys });
  return { keys, fresh: true };
}

// ---- Authorization request -----------------------------------------------------

export function authorizeUrl(d: Discovery, s: OidcSettings, redirectUri: string, state: string, nonce: string, challenge: string): string {
  const u = new URL(d.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', s.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', s.scopes);
  u.searchParams.set('state', state);
  u.searchParams.set('nonce', nonce);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

// ---- Client key (private_key_jwt, RFC 7523 / OIDC Core §9) ----------------------

export interface ClientKey {
  kid: string;
  alg: 'ES256';
  /** Public half, safe to publish. */
  publicJwk: JsonWebKey & { kid: string; alg: string; use: 'sig' };
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
}

/** Parse the OIDC_CLIENT_PRIVATE_JWK secret: an EC P-256 private JWK with a kid. */
export async function loadClientKey(raw: string): Promise<ClientKey> {
  let jwk: JsonWebKey & { kid?: string };
  try {
    jwk = JSON.parse(raw);
  } catch {
    throw new Error('OIDC_CLIENT_PRIVATE_JWK is not JSON');
  }
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) throw new Error('OIDC_CLIENT_PRIVATE_JWK must be an EC P-256 private key (kty EC, crv P-256, with d)');
  if (!jwk.kid) throw new Error('OIDC_CLIENT_PRIVATE_JWK needs a kid');
  const kid = jwk.kid;
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return {
    kid,
    alg: 'ES256',
    publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid, alg: 'ES256', use: 'sig' },
    sign: async (data) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data)),
  };
}

/** Signed client assertion: iss = sub = client_id, aud = token endpoint, 60 s lifetime, unique jti. */
export async function clientAssertion(k: ClientKey, clientId: string, audience: string, now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000);
  const header = { alg: k.alg, typ: 'JWT', kid: k.kid };
  const claims = { iss: clientId, sub: clientId, aud: audience, jti: randomToken(16), iat, nbf: iat, exp: iat + 60 };
  const h = b64url(enc.encode(JSON.stringify(header)));
  const p = b64url(enc.encode(JSON.stringify(claims)));
  const sig = await k.sign(enc.encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(sig)}`;
}

// ---- RP-initiated logout (OpenID Connect RP-Initiated Logout 1.0) ---------------

export function endSessionUrl(d: Discovery, s: OidcSettings, idTokenHint: string | undefined, postLogoutRedirectUri: string, state: string): string | null {
  if (!d.end_session_endpoint) return null;
  const u = new URL(d.end_session_endpoint);
  if (idTokenHint) u.searchParams.set('id_token_hint', idTokenHint);
  u.searchParams.set('client_id', s.clientId);
  u.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
  u.searchParams.set('state', state);
  return u.toString();
}

// ---- Token request -------------------------------------------------------------

export function tokenAuthMethod(d: Discovery, s: OidcSettings): 'private_key_jwt' | 'client_secret_basic' | 'client_secret_post' | 'none' {
  const supported = d.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  if (s.clientKey) {
    // Discovery may omit the list; trust the configuration then rather than silently downgrading.
    if (!d.token_endpoint_auth_methods_supported || supported.includes('private_key_jwt')) return 'private_key_jwt';
    throw new Error(`OIDC_CLIENT_PRIVATE_JWK is set but the token endpoint does not list private_key_jwt (${supported.join(', ')})`);
  }
  if (!s.clientSecret) return 'none';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  throw new Error(`token endpoint supports none of client_secret_basic/client_secret_post (${supported.join(', ')})`);
}

export async function exchangeCode(f: Fetch, d: Discovery, s: OidcSettings, code: string, redirectUri: string, verifier: string): Promise<string> {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const method = tokenAuthMethod(d, s);
  if (method === 'private_key_jwt') {
    body.set('client_id', s.clientId);
    body.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    body.set('client_assertion', await clientAssertion(s.clientKey!, s.clientId, d.token_endpoint));
  } else if (method === 'client_secret_basic') {
    // RFC 6749 §2.3.1: form-urlencode each part before base64.
    const id = encodeURIComponent(s.clientId);
    const secret = encodeURIComponent(s.clientSecret!);
    headers.Authorization = `Basic ${btoa(`${id}:${secret}`)}`;
  } else {
    body.set('client_id', s.clientId);
    if (method === 'client_secret_post') body.set('client_secret', s.clientSecret!);
  }
  const res = await f(d.token_endpoint, { method: 'POST', headers, body: body.toString() });
  const text = await res.text();
  let json: { id_token?: unknown; error?: unknown; error_description?: unknown } = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* fall through */
  }
  if (!res.ok) throw new Error(`token endpoint ${res.status}: ${String(json.error ?? '')} ${String(json.error_description ?? text.slice(0, 200))}`.trim());
  if (typeof json.id_token !== 'string') throw new Error('token response has no id_token (is the "openid" scope granted?)');
  return json.id_token;
}

// ---- ID token verification -----------------------------------------------------

const ALGS: Record<string, { import: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams; verify: AlgorithmIdentifier | RsaPssParams | EcdsaParams }> = {
  RS256: { import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
  RS384: { import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
  RS512: { import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
  PS256: { import: { name: 'RSA-PSS', hash: 'SHA-256' }, verify: { name: 'RSA-PSS', saltLength: 32 } as RsaPssParams },
  PS384: { import: { name: 'RSA-PSS', hash: 'SHA-384' }, verify: { name: 'RSA-PSS', saltLength: 48 } as RsaPssParams },
  ES256: { import: { name: 'ECDSA', namedCurve: 'P-256' }, verify: { name: 'ECDSA', hash: 'SHA-256' } as EcdsaParams },
  ES384: { import: { name: 'ECDSA', namedCurve: 'P-384' }, verify: { name: 'ECDSA', hash: 'SHA-384' } as EcdsaParams },
  EdDSA: { import: { name: 'Ed25519' }, verify: { name: 'Ed25519' } },
};

const SKEW_S = 120;

export interface VerifyOptions {
  issuer: string;
  clientId: string;
  nonce: string;
  jwksUri: string;
  fetch: Fetch;
  now?: number;
}

export async function verifyIdToken(token: string, o: VerifyOptions): Promise<IdClaims> {
  const now = o.now ?? Date.now();
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('id_token is not a JWS');
  const [h, p, sig] = parts;
  const header = JSON.parse(dec.decode(b64urlDecode(h))) as { alg?: string; kid?: string; crit?: unknown };
  const spec = header.alg ? ALGS[header.alg] : undefined;
  // Asymmetric algorithms only: "none" and HS* are refused outright.
  if (!spec) throw new Error(`id_token alg "${header.alg}" not accepted`);
  if (header.crit !== undefined) throw new Error('id_token uses unsupported crit header');

  const data = enc.encode(`${h}.${p}`);
  const signature = b64urlDecode(sig);
  let { keys, fresh } = await getKeys(o.fetch, o.jwksUri, header.kid, now);
  let ok = await verifyWithAny(keys, header, spec, signature, data);
  // Cached keys can be stale if the OP rotated a key but kept its kid: refetch once.
  if (!ok && !fresh) {
    ({ keys } = await getKeys(o.fetch, o.jwksUri, header.kid, now, true));
    ok = await verifyWithAny(keys, header, spec, signature, data);
  }
  if (!ok) throw new Error(header.kid !== undefined && !keys.some((k) => (k as { kid?: string }).kid === header.kid) ? `no signing key for kid "${header.kid}"` : 'id_token signature invalid');

  const c = JSON.parse(dec.decode(b64urlDecode(p))) as IdClaims;
  const nowS = Math.floor(now / 1000);
  if (c.iss !== o.issuer) throw new Error(`id_token iss "${c.iss}" is not "${o.issuer}"`);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!aud.includes(o.clientId)) throw new Error('id_token aud does not include this client');
  if (aud.length > 1 && c.azp !== o.clientId) throw new Error('id_token azp is not this client');
  if (c.azp !== undefined && c.azp !== o.clientId) throw new Error('id_token azp is not this client');
  if (typeof c.exp !== 'number' || c.exp + SKEW_S < nowS) throw new Error('id_token expired');
  if (typeof c.iat === 'number' && c.iat - SKEW_S > nowS) throw new Error('id_token issued in the future');
  if (c.nonce !== o.nonce) throw new Error('id_token nonce mismatch');
  if (typeof c.sub !== 'string' || !c.sub) throw new Error('id_token has no sub');
  return c;
}

async function verifyWithAny(keys: JsonWebKey[], header: { alg?: string; kid?: string }, spec: (typeof ALGS)[string], signature: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const candidates = keys.filter((k) => {
    const jk = k as JsonWebKey & { kid?: string; use?: string; alg?: string };
    if (header.kid !== undefined && jk.kid !== header.kid) return false;
    if (jk.use && jk.use !== 'sig') return false;
    if (jk.alg && jk.alg !== header.alg) return false;
    return true;
  });
  for (const jwk of candidates) {
    try {
      const { kid: _k, use: _u, alg: _a, key_ops: _o, ...bare } = jwk as JsonWebKey & { kid?: string; use?: string };
      const key = await crypto.subtle.importKey('jwk', bare, spec.import, false, ['verify']);
      if (await crypto.subtle.verify(spec.verify, key, signature, data)) return true;
    } catch {
      /* wrong key type for this alg; try the next */
    }
  }
  return false;
}
