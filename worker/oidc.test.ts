import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizeUrl,
  b64url,
  b64urlDecode,
  clearCaches,
  clientAssertion,
  discover,
  endSessionUrl,
  exchangeCode,
  loadClientKey,
  localUser,
  parseUsers,
  pkceChallenge,
  tokenAuthMethod,
  verifyIdToken,
  type Discovery,
  type OidcSettings,
} from './oidc.ts';

const ISSUER = 'https://op.example.com';
const CLIENT = 'fivethreeone';
const enc = new TextEncoder();

// ---- A tiny fake OP --------------------------------------------------------------

async function makeOp(alg: 'RS256' | 'ES256' = 'RS256') {
  const gen =
    alg === 'RS256'
      ? await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
      : await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { privateKey, publicKey } = gen as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'op-1', use: 'sig', alg };
  const signAlg = alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' };
  async function sign(claims: Record<string, unknown>, header: Record<string, unknown> = { alg, kid: 'op-1', typ: 'JWT' }) {
    const h = b64url(enc.encode(JSON.stringify(header)));
    const p = b64url(enc.encode(JSON.stringify(claims)));
    const sig = new Uint8Array(await crypto.subtle.sign(signAlg, privateKey, enc.encode(`${h}.${p}`)));
    return `${h}.${p}.${b64url(sig)}`;
  }
  const disco: Discovery = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    jwks_uri: `${ISSUER}/jwks`,
    token_endpoint_auth_methods_supported: ['private_key_jwt', 'client_secret_basic'],
  };
  const requests: { url: string; init?: RequestInit }[] = [];
  let tokenHandler: (body: URLSearchParams, headers: Record<string, string>) => Promise<Response> = async () => new Response('{}', { status: 500 });
  const fetch = async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    if (url === `${ISSUER}/.well-known/openid-configuration`) return Response.json(disco);
    if (url === `${ISSUER}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${ISSUER}/token`) return tokenHandler(new URLSearchParams(String(init?.body)), (init?.headers ?? {}) as Record<string, string>);
    return new Response('nope', { status: 404 });
  };
  return { sign, disco, fetch, requests, onToken: (h: typeof tokenHandler) => (tokenHandler = h) };
}

function claims(over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { iss: ISSUER, sub: 'user-123', aud: CLIENT, exp: now + 300, iat: now, nonce: 'n0nce', ...over };
}

async function makeClientJwk() {
  const { privateKey } = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  return JSON.stringify({ ...(await crypto.subtle.exportKey('jwk', privateKey)), kid: 'client-1' });
}

beforeEach(() => clearCaches());

// ---- Tests ----------------------------------------------------------------------

test('parseUsers maps subjects to local users and rejects junk', () => {
  const m = parseUsers(' abc=maxwell, x=y=z=maxwell ');
  assert.equal(m.get('abc'), 'maxwell');
  assert.equal(m.get('x=y=z'), 'maxwell');
  assert.throws(() => parseUsers('nouser'));
  assert.throws(() => parseUsers('abc=../evil'));
  assert.equal(parseUsers(undefined).size, 0);
});

test('PKCE challenge is the RFC 7636 S256 of the verifier', async () => {
  // Appendix B test vector.
  assert.equal(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('authorize URL carries state, nonce, PKCE', () => {
  const s: OidcSettings = { issuer: ISSUER, clientId: CLIENT, scopes: 'openid email', users: new Map() };
  const u = new URL(authorizeUrl({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: '', jwks_uri: '' }, s, 'https://app/auth/callback', 'st', 'no', 'ch'));
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('client_id'), CLIENT);
  assert.equal(u.searchParams.get('redirect_uri'), 'https://app/auth/callback');
  assert.equal(u.searchParams.get('scope'), 'openid email');
  assert.equal(u.searchParams.get('state'), 'st');
  assert.equal(u.searchParams.get('nonce'), 'no');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
});

test('discovery rejects an issuer mismatch', async () => {
  const op = await makeOp();
  await assert.rejects(discover(op.fetch, ISSUER + '/'), /does not match/);
  assert.equal((await discover(op.fetch, ISSUER)).token_endpoint, `${ISSUER}/token`);
});

for (const alg of ['RS256', 'ES256'] as const) {
  test(`verifies a good ${alg} ID token`, async () => {
    const op = await makeOp(alg);
    const c = await verifyIdToken(await op.sign(claims()), { issuer: ISSUER, clientId: CLIENT, nonce: 'n0nce', jwksUri: `${ISSUER}/jwks`, fetch: op.fetch });
    assert.equal(c.sub, 'user-123');
  });
}

test('rejects bad ID tokens', async () => {
  const op = await makeOp();
  const opts = { issuer: ISSUER, clientId: CLIENT, nonce: 'n0nce', jwksUri: `${ISSUER}/jwks`, fetch: op.fetch };
  const now = Math.floor(Date.now() / 1000);
  await assert.rejects(verifyIdToken(await op.sign(claims({ iss: 'https://evil' })), opts), /iss/);
  await assert.rejects(verifyIdToken(await op.sign(claims({ aud: 'other' })), opts), /aud/);
  await assert.rejects(verifyIdToken(await op.sign(claims({ aud: [CLIENT, 'other'] })), opts), /azp/);
  await assert.rejects(verifyIdToken(await op.sign(claims({ exp: now - 3600 })), opts), /expired/);
  await assert.rejects(verifyIdToken(await op.sign(claims({ nonce: 'other' })), opts), /nonce/);
  await assert.rejects(verifyIdToken(await op.sign(claims(), { alg: 'RS256', kid: 'unknown' }), opts), /no signing key/);

  // Tampered payload.
  const [h, , s] = (await op.sign(claims())).split('.');
  const forged = b64url(enc.encode(JSON.stringify(claims({ sub: 'attacker' }))));
  await assert.rejects(verifyIdToken(`${h}.${forged}.${s}`, opts), /signature/);

  // alg=none and HMAC are refused before any key lookup.
  const none = `${b64url(enc.encode('{"alg":"none"}'))}.${b64url(enc.encode(JSON.stringify(claims())))}.`;
  await assert.rejects(verifyIdToken(none, opts), /not accepted/);
  const hs = `${b64url(enc.encode('{"alg":"HS256"}'))}.${b64url(enc.encode(JSON.stringify(claims())))}.AAAA`;
  await assert.rejects(verifyIdToken(hs, opts), /not accepted/);
});

test('client key: public JWK has no private part, assertion verifies against it', async () => {
  const k = await loadClientKey(await makeClientJwk());
  assert.equal((k.publicJwk as { d?: string }).d, undefined);
  assert.deepEqual(Object.keys(k.publicJwk).sort(), ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);

  const jwt = await clientAssertion(k, CLIENT, `${ISSUER}/token`);
  const [h, p, s] = jwt.split('.');
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(h)));
  const body = JSON.parse(new TextDecoder().decode(b64urlDecode(p)));
  assert.deepEqual(header, { alg: 'ES256', typ: 'JWT', kid: 'client-1' });
  assert.equal(body.iss, CLIENT);
  assert.equal(body.sub, CLIENT);
  assert.equal(body.aud, `${ISSUER}/token`);
  assert.equal(body.exp - body.iat, 60);
  assert.ok(body.jti.length >= 16);
  const pub = await crypto.subtle.importKey('jwk', k.publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlDecode(s), enc.encode(`${h}.${p}`)));
});

test('loadClientKey refuses non-P-256 or public-only keys', async () => {
  await assert.rejects(loadClientKey('not json'), /not JSON/);
  const pubOnly = JSON.parse(await makeClientJwk());
  delete pubOnly.d;
  await assert.rejects(loadClientKey(JSON.stringify(pubOnly)), /private key/);
  const noKid = JSON.parse(await makeClientJwk());
  delete noKid.kid;
  await assert.rejects(loadClientKey(JSON.stringify(noKid)), /kid/);
});

test('token auth method: key beats secret, refuses a downgrade', async () => {
  const k = await loadClientKey(await makeClientJwk());
  const base: OidcSettings = { issuer: ISSUER, clientId: CLIENT, scopes: 'openid', users: new Map() };
  const d = (methods?: string[]): Discovery => ({ issuer: ISSUER, authorization_endpoint: '', token_endpoint: '', jwks_uri: '', token_endpoint_auth_methods_supported: methods });
  assert.equal(tokenAuthMethod(d(['private_key_jwt']), { ...base, clientKey: k, clientSecret: 's' }), 'private_key_jwt');
  assert.equal(tokenAuthMethod(d(undefined), { ...base, clientKey: k }), 'private_key_jwt');
  assert.throws(() => tokenAuthMethod(d(['client_secret_basic']), { ...base, clientKey: k }), /does not list private_key_jwt/);
  assert.equal(tokenAuthMethod(d(undefined), { ...base, clientSecret: 's' }), 'client_secret_basic');
  assert.equal(tokenAuthMethod(d(['client_secret_post']), { ...base, clientSecret: 's' }), 'client_secret_post');
  assert.equal(tokenAuthMethod(d(['none']), base), 'none');
});

test('code exchange with private_key_jwt end to end', async () => {
  const op = await makeOp();
  const k = await loadClientKey(await makeClientJwk());
  const s: OidcSettings = { issuer: ISSUER, clientId: CLIENT, clientKey: k, scopes: 'openid', users: new Map() };
  const idToken = await op.sign(claims());
  op.onToken(async (body, headers) => {
    assert.equal(headers.Authorization, undefined);
    assert.equal(body.get('grant_type'), 'authorization_code');
    assert.equal(body.get('code'), 'the-code');
    assert.equal(body.get('code_verifier'), 'the-verifier');
    assert.equal(body.get('redirect_uri'), 'https://app/auth/callback');
    assert.equal(body.get('client_id'), CLIENT);
    assert.equal(body.get('client_secret'), null);
    assert.equal(body.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    // The OP verifies the assertion with the JWKS the Worker publishes.
    const [h, p, sig] = body.get('client_assertion')!.split('.');
    const pub = await crypto.subtle.importKey('jwk', k.publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64urlDecode(sig), enc.encode(`${h}.${p}`)));
    return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken });
  });
  const disco = await discover(op.fetch, ISSUER);
  assert.equal(await exchangeCode(op.fetch, disco, s, 'the-code', 'https://app/auth/callback', 'the-verifier'), idToken);
});

test('code exchange with client_secret_basic, and OP errors surface', async () => {
  const op = await makeOp();
  const s: OidcSettings = { issuer: ISSUER, clientId: CLIENT, clientSecret: 'p@ss:word', scopes: 'openid', users: new Map() };
  op.onToken(async (body, headers) => {
    assert.equal(headers.Authorization, `Basic ${btoa(`${CLIENT}:${encodeURIComponent('p@ss:word')}`)}`);
    assert.equal(body.get('client_secret'), null);
    return Response.json({ error: 'invalid_grant', error_description: 'code expired' }, { status: 400 });
  });
  const disco = await discover(op.fetch, ISSUER);
  await assert.rejects(exchangeCode(op.fetch, disco, s, 'c', 'https://app/auth/callback', 'v'), /invalid_grant code expired/);
});

test('refetches JWKS once when the OP rotates a key under the same kid', async () => {
  const old = await makeOp();
  const opts = (fetch: typeof old.fetch) => ({ issuer: ISSUER, clientId: CLIENT, nonce: 'n0nce', jwksUri: `${ISSUER}/jwks`, fetch });
  await verifyIdToken(await old.sign(claims()), opts(old.fetch)); // primes the cache with the old key
  const rotated = await makeOp(); // new key, same kid "op-1"
  const c = await verifyIdToken(await rotated.sign(claims()), opts(rotated.fetch));
  assert.equal(c.sub, 'user-123');
  assert.equal(rotated.requests.filter((r) => r.url.endsWith('/jwks')).length, 1);
});

test('localUser: mapped names win, open sign-up derives a prefixed name, closed refuses', async () => {
  const users = parseUsers('ciam_user_abc=maxwell');
  assert.equal(await localUser(users, false, 'ciam_user_abc'), 'maxwell');
  assert.equal(await localUser(users, true, 'ciam_user_abc'), 'maxwell');
  assert.equal(await localUser(users, false, 'ciam_user_wife'), null);
  assert.equal(await localUser(users, true, 'ciam_user_wife'), 'oidc-ciam_user_wife');
  // A sub that looks like a mapped name still can't land on that name's data.
  assert.equal(await localUser(users, true, 'maxwell'), 'oidc-maxwell');
  // Subs with dots, pipes etc. are hashed into a cookie- and key-safe name.
  const hashed = await localUser(users, true, 'auth0|user.with.dots');
  assert.match(hashed!, /^oidc-h-[A-Za-z0-9_-]{43}$/);
  assert.equal(hashed, await localUser(users, true, 'auth0|user.with.dots'));
  assert.throws(() => parseUsers('x=oidc-sneaky'), /reserved/);
});

test('end-session URL carries id_token_hint, client_id, post-logout redirect', () => {
  const s: OidcSettings = { issuer: ISSUER, clientId: CLIENT, scopes: 'openid', users: new Map() };
  const d: Discovery = { issuer: ISSUER, authorization_endpoint: '', token_endpoint: '', jwks_uri: '', end_session_endpoint: `${ISSUER}/oauth2/logout` };
  const u = new URL(endSessionUrl(d, s, 'the.id.token', 'https://app/signed-out', 'st')!);
  assert.equal(u.origin + u.pathname, `${ISSUER}/oauth2/logout`);
  assert.equal(u.searchParams.get('id_token_hint'), 'the.id.token');
  assert.equal(u.searchParams.get('client_id'), CLIENT);
  assert.equal(u.searchParams.get('post_logout_redirect_uri'), 'https://app/signed-out');
  assert.equal(u.searchParams.get('state'), 'st');
  assert.equal(new URL(endSessionUrl(d, s, undefined, 'https://app/signed-out', 'st')!).searchParams.has('id_token_hint'), false);
  assert.equal(endSessionUrl({ ...d, end_session_endpoint: undefined }, s, 'x', 'y', 'z'), null);
});
