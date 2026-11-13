// End to end over real HTTP: the SDK's OAuth client (discovery, dynamic registration, PKCE)
// against our authorization server, with a software passkey standing in for the browser.
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { type OAuthClientProvider, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createApp } from '../src/http-app.ts';
import { Store } from '../src/store.ts';
import { fakeKino, show } from './helpers/fakes.ts';
import { SoftAuthenticator } from './helpers/soft-authenticator.ts';

let base: URL;
let store: Store;
let close: () => void;

before(async () => {
  store = new Store(':memory:');
  const kinoFetch = fakeKino(() => ({
    data: { showQuery: { getShows: [show(1, '2026-11-14T12:00:00', 'Empire Bio'), show(2, '2026-11-14T13:00:00', 'Grand Teatret')] } },
  }));
  // Bind first so the public URL carries the real port.
  const { createServer } = await import('node:http');
  const http = createServer();
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = new URL(`http://localhost:${(http.address() as AddressInfo).port}`);
  const { app } = createApp({ publicUrl: base, store, kino: { fetch: kinoFetch }, rateLimit: false });
  http.on('request', app);
  close = () => http.close();
});

after(() => close());

/** An MCP client's OAuth state, as Claude would keep it. */
class TestOAuthClient implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = '';
  authorizationUrl: URL | undefined;
  readonly redirectUrl = 'http://127.0.0.1:9999/callback';
  readonly clientMetadata = {
    client_name: 'Test Client',
    redirect_uris: [this.redirectUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

/** What the login page does in the browser: follow /authorize, run the passkey ceremony, return the code. */
async function passkeyLogin(authorizationUrl: URL, authenticator: SoftAuthenticator, mode: 'register' | 'signin') {
  const authorize = await fetch(authorizationUrl, { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const loginUrl = new URL(authorize.headers.get('location')!, base);
  assert.equal(loginUrl.pathname, '/login');
  const req = loginUrl.searchParams.get('req')!;

  const info = await (await fetch(new URL(`/passkey/request?req=${req}`, base))).json();
  assert.equal(info.clientName, 'Test Client');
  assert.equal(info.redirectHost, '127.0.0.1:9999');

  const post = (path: string, body: unknown) =>
    fetch(new URL(`/passkey/${path}`, base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const options = await post('options', { req, mode });
  assert.equal(options.status, 200, JSON.stringify(options.body));
  const response = mode === 'register' ? authenticator.create(options.body) : authenticator.get(options.body);
  const verified = await post('verify', { req, mode, response });
  return verified;
}

async function connect(oauth: TestOAuthClient, authenticator: SoftAuthenticator, mode: 'register' | 'signin') {
  const mcpUrl = new URL('/mcp', base);
  const first = new StreamableHTTPClientTransport(mcpUrl, { authProvider: oauth });
  await assert.rejects(new Client({ name: 't', version: '0' }).connect(first), UnauthorizedError);
  assert.ok(oauth.authorizationUrl, 'client was sent to /authorize');

  const result = await passkeyLogin(oauth.authorizationUrl, authenticator, mode);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const redirect = new URL(result.body.redirect);
  assert.equal(redirect.origin + redirect.pathname, oauth.redirectUrl);
  await first.finishAuth(redirect.searchParams.get('code')!);

  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: oauth }));
  return client;
}

async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = r.content[0]?.type === 'text' ? r.content[0].text : '';
  assert.ok(!r.isError, `${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

test('unauthenticated /mcp points clients at the resource metadata', async () => {
  const res = await fetch(new URL('/mcp', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata="[^"]*oauth-protected-resource\/mcp"/);
});

test('passkey sign-up, profile use, sign-in from a second app, deletion', async () => {
  const passkey = new SoftAuthenticator(base.origin);

  // First app: creates the account.
  const appA = new TestOAuthClient();
  const a = await connect(appA, passkey, 'register');
  const { tools } = await a.listTools();
  assert.ok(tools.some((t) => t.name === 'delete_my_data'));

  await callJson(a, 'update_preferences', {
    region: 'Storkøbenhavn',
    addFavouriteCinemas: [{ cinemaId: 9, name: 'Grand Teatret' }],
    excludeCinemas: [{ cinemaId: 6, name: 'Empire Bio' }],
  });
  const shows = await callJson(a, 'get_showtimes', { date: '2026-11-14', groupBy: 'show' });
  assert.equal(shows.region, 'Storkøbenhavn');
  assert.deepEqual(shows.shows.map((s: { cinema: string }) => s.cinema), ['Grand Teatret']);

  const data = await callJson(a, 'get_my_data');
  const userId = data.userId as string;
  assert.equal(data.passkeys.length, 1);
  assert.equal(data.activeSessions, 1);

  // Nothing personal stored: a random id, day-granularity dates, the passkey, the profile.
  const user = store.db.prepare('SELECT * FROM users').get() as Record<string, unknown>;
  assert.deepEqual(Object.keys(user).sort(), ['created_on', 'id', 'last_seen_on']);
  assert.match(String(user.created_on), /^\d{4}-\d{2}-\d{2}$/);
  const tokenRow = store.db.prepare('SELECT token_hash FROM tokens LIMIT 1').get() as Record<string, unknown>;
  assert.notEqual(tokenRow.token_hash, appA.saved?.access_token, 'tokens are stored hashed');

  // Second app: same passkey signs in to the same account and sees the same profile.
  const appB = new TestOAuthClient();
  const b = await connect(appB, passkey, 'signin');
  const prefs = await callJson(b, 'get_preferences');
  assert.equal(prefs.region, 'Storkøbenhavn');
  assert.equal((await callJson(b, 'get_my_data')).userId, userId);

  // Refresh tokens rotate: the old one stops working.
  const oldRefresh = appA.saved!.refresh_token!;
  const tokenUrl = new URL('/token', base);
  const refresh = (token: string) =>
    fetch(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: appA.info!.client_id }),
    });
  const refreshed = await refresh(oldRefresh);
  assert.equal(refreshed.status, 200);
  assert.equal((await refresh(oldRefresh)).status, 400);

  // Deletion from app B removes everything, and app A's session dies with it.
  await callJson(b, 'delete_my_data', { confirm: true });
  assert.equal(store.userExists(userId), false);
  for (const table of ['users', 'passkeys', 'preferences', 'tokens', 'auth_codes']) {
    const { n } = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
    assert.equal(n, 0, `${table} is empty after deletion`);
  }
  await assert.rejects(a.callTool({ name: 'get_preferences', arguments: {} }));

  // The passkey no longer opens anything.
  const appC = new TestOAuthClient();
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), { authProvider: appC });
  await assert.rejects(new Client({ name: 't', version: '0' }).connect(transport), UnauthorizedError);
  const denied = await passkeyLogin(appC.authorizationUrl!, passkey, 'signin');
  assert.equal(denied.status, 400);
  assert.match(denied.body.error, /not linked to an account/);
});

test('a wrong passkey signature is rejected', async () => {
  const real = new SoftAuthenticator(base.origin);
  const app = new TestOAuthClient();
  await connect(app, real, 'register');

  // Same credential id, different key: what a forged assertion looks like.
  const forger = new SoftAuthenticator(base.origin);
  Object.defineProperty(forger, 'credentialId', { value: real.credentialId });
  const app2 = new TestOAuthClient();
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', base), { authProvider: app2 });
  await assert.rejects(new Client({ name: 't', version: '0' }).connect(transport), UnauthorizedError);
  const result = await passkeyLogin(app2.authorizationUrl!, forger, 'signin');
  assert.equal(result.status, 400);
  assert.match(result.body.error, /could not be verified/);
});

test('privacy page is public', async () => {
  const res = await fetch(new URL('/privacy', base));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /What is stored/);
});
