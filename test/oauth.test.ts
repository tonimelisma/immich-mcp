/**
 * The OAuth 2.1 authorization server and the bearer check, over HTTP against the real Express app. Immich is
 * a fake `fetch` that accepts one password, so every flow runs without a container.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:net';
import { loadConfig } from '../src/config.js';
import { hashToken, SecretBox } from '../src/crypto.js';
import { createApp, VERSION } from '../src/server.js';
import { Store } from '../src/store.js';

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const PASSWORD = 'right-password';
type Json = Record<string, unknown>;

/** A fake Immich: login with PASSWORD, API key create/list/delete, logout. Records the paths it saw. */
function fakeImmich(seen: string[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? 'GET';
    const path = url.pathname.replace(/^\/api/, '');
    seen.push(`${method} ${path}`);
    const json = (status: number, body: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (method === 'POST' && path === '/auth/login') {
      const body = JSON.parse(String(init?.body)) as { email: string; password: string };
      if (body.password !== PASSWORD) return json(401, { message: 'Incorrect email or password' });
      return json(201, {
        accessToken: 'session-token',
        userId: 'user-1',
        userEmail: body.email,
        name: 'User',
        isAdmin: false,
        profileImagePath: '',
        shouldChangePassword: false,
        isOnboarded: true,
      });
    }
    if (method === 'POST' && path === '/api-keys') {
      return json(201, { apiKey: { id: `key-${randomBytes(4).toString('hex')}` }, secret: 'key-secret' });
    }
    if (method === 'GET' && path === '/api-keys') return json(200, []);
    if (method === 'DELETE' && path.startsWith('/api-keys/')) return json(204, undefined);
    if (method === 'POST' && path === '/auth/logout') return json(200, { successful: true });
    return json(404, { message: `fake Immich has no ${method} ${path}` });
  };
}

let server: Server;
let store: Store;
let base: string;
let immichCalls: string[];

const freePort = () =>
  new Promise<number>((resolve) => {
    const srv = createServer().listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });

const start = async (env: Record<string, string> = {}) => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  store = new Store(':memory:');
  immichCalls = [];
  const app = createApp({
    config: loadConfig({ PUBLIC_URL: `${base}/mcp`, IMMICH_URL: 'http://immich.test', ...env }),
    store,
    box: new SecretBox(Buffer.alloc(32, 3)),
    fetch: fakeImmich(immichCalls),
    log: () => undefined,
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
};

beforeEach(async () => start());
afterEach(async () => {
  await new Promise((r) => server.close(r));
  store.close();
});

const form = (params: Record<string, string>) => new URLSearchParams(params);

async function register(metadata: Json = {}): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${base}/mcp/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none', ...metadata }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

async function publicClient(metadata: Json = {}): Promise<string> {
  const { status, body } = await register(metadata);
  expect(status).toBe(201);
  return body.client_id as string;
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authorizeUrl(params: Record<string, string | undefined>): string {
  const url = new URL(`${base}/mcp/oauth/authorize`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

const authorizeParams = (clientId: string, challenge: string, extra: Record<string, string> = {}) => ({
  response_type: 'code',
  client_id: clientId,
  redirect_uri: CALLBACK,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'st',
  scope: 'immich',
  resource: `${base}/mcp`,
  ...extra,
});

/** Opens the sign-in page and submits the password; returns the redirect the browser would follow. */
async function signIn(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const page = await fetch(authorizeUrl(authorizeParams(clientId, challenge, extra)));
  expect(page.status).toBe(200);
  const requestId = /name="request_id" value="([^"]+)"/.exec(await page.text())?.[1] as string;
  const done = await fetch(`${base}/mcp/oauth/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({ request_id: requestId, email: 'user@example.com', password: PASSWORD }),
  });
  expect(done.status).toBe(302);
  return new URL(done.headers.get('location') as string);
}

async function token(params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/mcp/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: form(params),
  });
  return { res, body: (await res.json()) as Json };
}

async function codeFor(clientId: string) {
  const { verifier, challenge } = pkce();
  const code = (await signIn(clientId, challenge)).searchParams.get('code') as string;
  return { code, verifier };
}

async function tokensFor(clientId: string, extra: Record<string, string> = {}) {
  const { code, verifier } = await codeFor(clientId);
  const { res, body } = await token({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: CALLBACK,
    ...extra,
  });
  expect(res.status).toBe(200);
  return body as { access_token: string; refresh_token: string };
}

async function revoke(params: Record<string, string>, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/mcp/oauth/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: form(params),
  });
  return { res, body: (await res.json()) as Json };
}

/** An MCP request with a bearer token: 200 means the token was accepted. */
async function mcp(authorization?: string) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
}

describe('discovery', () => {
  // Validates: IM-001
  it('serves the metadata at every path clients look, with CORS, read-only', async () => {
    for (const path of [
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/openid-configuration/mcp',
      '/mcp/.well-known/oauth-authorization-server',
      '/mcp/.well-known/openid-configuration',
    ]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(await res.json()).toEqual({
        issuer: `${base}/mcp`,
        authorization_endpoint: `${base}/mcp/oauth/authorize`,
        token_endpoint: `${base}/mcp/oauth/token`,
        registration_endpoint: `${base}/mcp/oauth/register`,
        revocation_endpoint: `${base}/mcp/oauth/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        revocation_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        scopes_supported: ['immich'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    const prm = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(await prm.json()).toEqual({
      resource: `${base}/mcp`,
      authorization_servers: [`${base}/mcp`],
      scopes_supported: ['immich'],
      bearer_methods_supported: ['header'],
      resource_name: 'Immich',
      resource_documentation: 'https://github.com/tonimelisma/immich-mcp',
    });
    const post = await fetch(`${base}/.well-known/oauth-authorization-server/mcp`, { method: 'POST' });
    expect(post.status).toBe(405);
    expect(((await post.json()) as Json).error).toBe('method_not_allowed');
  });
});

describe('health', () => {
  // Validates: IM-073
  it('answers /healthz on the MCP path and at the fixed root path the image health check uses', async () => {
    for (const path of ['/mcp/healthz', '/healthz']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.json()).toEqual({ ok: true, version: VERSION });
    }
    await new Promise((r) => server.close(r));
    store.close();
    await start({ PUBLIC_URL: 'http://127.0.0.1:1/' });
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: VERSION });
  });
});

describe('client registration', () => {
  // Validates: IM-002
  it('registers public clients without a secret and confidential ones with a secret that never expires', async () => {
    const pub = await register({ client_name: 'Claude' });
    expect(pub.status).toBe(201);
    expect(pub.body).toMatchObject({
      client_name: 'Claude',
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
    });
    expect(pub.body.client_id).toEqual(expect.any(String));
    expect(pub.body.client_id_issued_at).toEqual(expect.any(Number));
    expect(pub.body).not.toHaveProperty('client_secret');
    const conf = await register({ token_endpoint_auth_method: 'client_secret_post' });
    expect(conf.status).toBe(201);
    expect(conf.body.client_secret).toMatch(/^[0-9a-f]{64}$/);
    expect(conf.body.client_secret_expires_at).toBe(0);
  });

  // Validates: IM-002
  it('refuses redirect URIs outside the allow-list and malformed metadata', async () => {
    for (const bad of [
      { redirect_uris: ['https://evil.example/cb'] },
      { redirect_uris: ['javascript:alert(1)'] },
      { redirect_uris: 'not-a-list' },
      { redirect_uris: undefined },
      { redirect_uris: [CALLBACK], client_uri: 'javascript:alert(1)' },
    ]) {
      const res = await register(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error).toBe('invalid_client_metadata');
    }
    const get = await fetch(`${base}/mcp/oauth/register`);
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
  });

  // Validates: IM-016
  it('answers CORS preflights and limits registrations to 20 an hour', async () => {
    const preflight = await fetch(`${base}/mcp/oauth/register`, {
      method: 'OPTIONS',
      headers: { origin: 'https://claude.ai', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    for (let i = 0; i < 20; i++) expect((await register()).status).toBe(201);
    const limited = await register();
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('too_many_requests');
  });
});

describe('authorization request', () => {
  // Validates: IM-014
  it('answers 400 itself while the client or redirect URI is not established', async () => {
    const { challenge } = pkce();
    const unknown = await fetch(authorizeUrl(authorizeParams('no-such-client', challenge)));
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as Json).error).toBe('invalid_client');
    const id = await publicClient();
    const elsewhere = await fetch(
      authorizeUrl(authorizeParams(id, challenge, { redirect_uri: 'https://claude.ai/other' })),
    );
    expect(elsewhere.status).toBe(400);
    expect(((await elsewhere.json()) as Json).error).toBe('invalid_request');
    const two = await publicClient({ redirect_uris: [CALLBACK, 'https://claude.com/api/mcp/auth_callback'] });
    const ambiguous = await fetch(
      authorizeUrl({ ...authorizeParams(two, challenge), redirect_uri: undefined }),
    );
    expect(ambiguous.status).toBe(400);
    expect(((await ambiguous.json()) as Json).error).toBe('invalid_request');
  });

  // Validates: IM-014
  it('redirects other errors back to the client with error, state and iss', async () => {
    const id = await publicClient();
    const bad: Record<string, string>[] = [
      { code_challenge_method: 'plain' },
      { response_type: 'token' },
      { resource: 'not a url' },
    ];
    for (const extra of bad) {
      const res = await fetch(authorizeUrl(authorizeParams(id, pkce().challenge, extra)), {
        redirect: 'manual',
      });
      expect(res.status, JSON.stringify(extra)).toBe(302);
      const to = new URL(res.headers.get('location') as string);
      expect(to.origin + to.pathname).toBe(CALLBACK);
      expect(to.searchParams.get('error')).toBe('invalid_request');
      expect(to.searchParams.get('state')).toBe('st');
      expect(to.searchParams.get('iss')).toBe(`${base}/mcp`);
    }
    const noChallenge = await fetch(authorizeUrl({ ...authorizeParams(id, ''), code_challenge: undefined }), {
      redirect: 'manual',
    });
    expect(new URL(noChallenge.headers.get('location') as string).searchParams.get('error')).toBe(
      'invalid_request',
    );
  });

  // Validates: IM-003, IM-014
  it('shows the sign-in page for a valid request, by GET or POST, with the single redirect URI as default', async () => {
    const id = await publicClient();
    const { challenge } = pkce();
    const get = await fetch(authorizeUrl({ ...authorizeParams(id, challenge), redirect_uri: undefined }));
    expect(get.status).toBe(200);
    expect(get.headers.get('cache-control')).toBe('no-store');
    expect(get.headers.get('x-frame-options')).toBe('DENY');
    expect(await get.text()).toContain('name="request_id"');
    const post = await fetch(`${base}/mcp/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form(authorizeParams(id, challenge)),
    });
    expect(post.status).toBe(200);
    const put = await fetch(authorizeUrl(authorizeParams(id, challenge)), { method: 'PUT' });
    expect(put.status).toBe(405);
  });

  // Validates: IM-014
  it('accepts any port for a registered loopback redirect URI, and nothing else', async () => {
    const id = await publicClient({ redirect_uris: ['http://127.0.0.1:4000/callback'] });
    const { challenge } = pkce();
    const otherPort = await fetch(
      authorizeUrl(authorizeParams(id, challenge, { redirect_uri: 'http://127.0.0.1:5555/callback' })),
    );
    expect(otherPort.status).toBe(200);
    for (const uri of ['http://127.0.0.1:5555/other', 'http://localhost:4000/callback']) {
      const res = await fetch(authorizeUrl(authorizeParams(id, challenge, { redirect_uri: uri })));
      expect(res.status, uri).toBe(400);
    }
  });

  // Validates: IM-003
  it('issues a code with state and iss only after Immich accepts the password', async () => {
    const id = await publicClient();
    const page = await fetch(authorizeUrl(authorizeParams(id, pkce().challenge)));
    const requestId = /name="request_id" value="([^"]+)"/.exec(await page.text())?.[1] as string;
    const wrong = await fetch(`${base}/mcp/oauth/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form({ request_id: requestId, email: 'user@example.com', password: 'wrong' }),
    });
    expect(wrong.status).toBe(401);
    const to = await signIn(id, pkce().challenge);
    expect(to.origin + to.pathname).toBe(CALLBACK);
    expect(to.searchParams.get('code')).toBeTruthy();
    expect(to.searchParams.get('state')).toBe('st');
    expect(to.searchParams.get('iss')).toBe(`${base}/mcp`);
  });
});

describe('token endpoint', () => {
  // Validates: IM-003, IM-005
  it('exchanges a code once, only with its PKCE verifier and from its client', async () => {
    const id = await publicClient();
    const other = await publicClient();
    const { code, verifier } = await codeFor(id);
    const params = { grant_type: 'authorization_code', code, client_id: id, redirect_uri: CALLBACK };
    const wrongVerifier = await token({ ...params, code_verifier: 'x'.repeat(43) });
    expect(wrongVerifier.res.status).toBe(400);
    expect(wrongVerifier.body.error).toBe('invalid_grant');
    const wrongClient = await token({ ...params, client_id: other, code_verifier: verifier });
    expect(wrongClient.body.error).toBe('invalid_grant');
    const ok = await token({ ...params, code_verifier: verifier });
    expect(ok.res.status).toBe(200);
    expect(ok.res.headers.get('cache-control')).toBe('no-store');
    expect(ok.body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'immich' });
    expect(ok.body.access_token).toEqual(expect.any(String));
    expect(ok.body.refresh_token).toEqual(expect.any(String));
    const again = await token({ ...params, code_verifier: verifier });
    expect(again.res.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');
  });

  // Validates: IM-005
  it('checks the redirect URI and resource against the authorization request', async () => {
    const id = await publicClient();
    const a = await codeFor(id);
    const redirect = await token({
      grant_type: 'authorization_code',
      code: a.code,
      code_verifier: a.verifier,
      client_id: id,
      redirect_uri: 'https://claude.ai/other',
    });
    expect(redirect.body.error).toBe('invalid_grant');
    const b = await codeFor(id);
    const resource = await token({
      grant_type: 'authorization_code',
      code: b.code,
      code_verifier: b.verifier,
      client_id: id,
      resource: 'https://elsewhere.example/mcp',
    });
    expect(resource.body.error).toBe('invalid_grant');
  });

  // Validates: IM-015
  it('refuses an expired code', async () => {
    const id = await publicClient();
    const { code, verifier } = await codeFor(id);
    store.db
      .prepare('UPDATE authorization_codes SET expires_at = unixepoch() - 1 WHERE code_hash = ?')
      .run(hashToken(code));
    const res = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: id,
    });
    expect(res.body.error).toBe('invalid_grant');
  });

  // Validates: IM-005
  it('answers malformed requests with the OAuth error for each', async () => {
    const id = await publicClient();
    const cases: [Record<string, string>, string][] = [
      [{ client_id: id }, 'invalid_request'],
      [{ grant_type: 'authorization_code', client_id: id, code: 'c' }, 'invalid_request'],
      [{ grant_type: 'refresh_token', client_id: id }, 'invalid_request'],
      [{ grant_type: 'client_credentials', client_id: id }, 'unsupported_grant_type'],
      [{ grant_type: 'password', client_id: id }, 'unsupported_grant_type'],
      [{ grant_type: 'refresh_token', refresh_token: 'r' }, 'invalid_request'],
      [{ grant_type: 'refresh_token', refresh_token: 'r', client_id: 'nobody' }, 'invalid_client'],
      [{ grant_type: 'refresh_token', refresh_token: 'nonsense', client_id: id }, 'invalid_grant'],
    ];
    for (const [params, error] of cases) {
      const res = await token(params);
      expect(res.res.status, JSON.stringify(params)).toBe(400);
      expect(res.body.error, JSON.stringify(params)).toBe(error);
    }
    const get = await fetch(`${base}/mcp/oauth/token`);
    expect(get.status).toBe(405);
  });

  // Validates: IM-013
  it('authenticates confidential clients by the secret in the body or HTTP Basic', async () => {
    const { body: client } = await register({ token_endpoint_auth_method: 'client_secret_post' });
    const id = client.client_id as string;
    const secret = client.client_secret as string;
    const exchange = async (auth: Record<string, string>, headers: Record<string, string> = {}) => {
      const { code, verifier } = await codeFor(id);
      return token({ grant_type: 'authorization_code', code, code_verifier: verifier, ...auth }, headers);
    };
    expect((await exchange({ client_id: id })).body.error).toBe('invalid_client');
    expect((await exchange({ client_id: id, client_secret: 'wrong' })).body.error).toBe('invalid_client');
    expect((await exchange({ client_id: id, client_secret: secret })).res.status).toBe(200);
    const basic = (user: string, pass: string) => ({
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(user)}:${encodeURIComponent(pass)}`).toString('base64')}`,
    });
    expect((await exchange({}, basic(id, secret))).res.status).toBe(200);
    expect((await exchange({}, basic(id, 'wrong'))).body.error).toBe('invalid_client');
  });

  // Validates: IM-006
  it('rotates refresh tokens and ends the sign-in when an old one comes back late', async () => {
    const id = await publicClient();
    const first = await tokensFor(id);
    const refresh = (refresh_token: string) =>
      token({ grant_type: 'refresh_token', refresh_token, client_id: id });
    const second = await refresh(first.refresh_token);
    expect(second.res.status).toBe(200);
    expect(second.body.refresh_token).not.toBe(first.refresh_token);
    expect((await mcp(`Bearer ${second.body.access_token as string}`)).status).toBe(200);
    store.db
      .prepare('UPDATE refresh_tokens SET used_at = used_at - 3600 WHERE token_hash = ?')
      .run(hashToken(first.refresh_token));
    expect((await refresh(first.refresh_token)).body.error).toBe('invalid_grant');
    expect((await mcp(`Bearer ${second.body.access_token as string}`)).status).toBe(401);
    expect((await refresh(second.body.refresh_token as string)).body.error).toBe('invalid_grant');
  });

  // Validates: IM-015
  it('refuses an expired refresh token', async () => {
    const id = await publicClient();
    const { refresh_token } = await tokensFor(id);
    store.db.prepare('UPDATE refresh_tokens SET expires_at = unixepoch() - 1').run();
    const res = await token({ grant_type: 'refresh_token', refresh_token, client_id: id });
    expect(res.body.error).toBe('invalid_grant');
  });
});

describe('revocation', () => {
  // Validates: IM-007
  it('revoking a refresh token ends the sign-in; revoking an access token ends only that token', async () => {
    const id = await publicClient();
    const a = await tokensFor(id);
    const r = await revoke({ token: a.access_token, client_id: id });
    expect(r.res.status).toBe(200);
    expect(r.body).toEqual({});
    expect((await mcp(`Bearer ${a.access_token}`)).status).toBe(401);
    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: a.refresh_token,
      client_id: id,
    });
    expect(refreshed.res.status).toBe(200);
    const b = refreshed.body as { access_token: string; refresh_token: string };
    expect((await revoke({ token: b.refresh_token, client_id: id })).res.status).toBe(200);
    expect((await mcp(`Bearer ${b.access_token}`)).status).toBe(401);
    expect(store.grantsForUser('user-1')).toEqual([]);
  });

  // Validates: IM-007, IM-013
  it("needs the client's own credentials and leaves other clients' tokens alone", async () => {
    const id = await publicClient();
    const other = await publicClient();
    const a = await tokensFor(id);
    expect((await revoke({ token: a.refresh_token })).body.error).toBe('invalid_request');
    expect((await revoke({ token: a.refresh_token, client_id: 'nobody' })).body.error).toBe('invalid_client');
    expect((await revoke({ client_id: id })).body.error).toBe('invalid_request');
    expect((await revoke({ token: a.refresh_token, client_id: other })).res.status).toBe(200);
    expect((await mcp(`Bearer ${a.access_token}`)).status).toBe(200);
    expect((await revoke({ token: 'unknown', client_id: id })).res.status).toBe(200);
  });
});

describe('bearer check', () => {
  // Validates: IM-001, IM-015
  it('answers 401 with a resource_metadata challenge to a missing, malformed, unknown or expired token', async () => {
    const id = await publicClient();
    const { access_token } = await tokensFor(id);
    expect((await mcp(`Bearer ${access_token}`)).status).toBe(200);
    // A valid token under another scheme is still no bearer token.
    expect((await mcp(`Basic ${access_token}`)).status).toBe(401);
    store.db.prepare('UPDATE access_tokens SET expires_at = unixepoch() - 1').run();
    for (const authorization of [
      undefined,
      'Basic abc',
      'Bearer',
      'Bearer unknown',
      `Bearer ${access_token}`,
    ]) {
      const res = await mcp(authorization);
      expect(res.status, String(authorization)).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain(
        `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
      );
    }
  });

  // Validates: IM-015
  it('access tokens live ACCESS_TOKEN_TTL seconds', async () => {
    await new Promise((r) => server.close(r));
    store.close();
    await start({ ACCESS_TOKEN_TTL: '120' });
    const id = await publicClient();
    const before = Math.floor(Date.now() / 1000);
    const { access_token } = await tokensFor(id);
    const row = store.db
      .prepare('SELECT expires_at FROM access_tokens WHERE token_hash = ?')
      .get(hashToken(access_token)) as { expires_at: number };
    expect(row.expires_at - before).toBeGreaterThanOrEqual(119);
    expect(row.expires_at - before).toBeLessThanOrEqual(121);
  });

  // Validates: IM-012
  it('logs the Immich password session out after creating the key', async () => {
    const id = await publicClient();
    await tokensFor(id);
    await new Promise((r) => setTimeout(r, 50));
    expect(immichCalls).toEqual(
      expect.arrayContaining(['POST /auth/login', 'POST /api-keys', 'POST /auth/logout']),
    );
  });
});
