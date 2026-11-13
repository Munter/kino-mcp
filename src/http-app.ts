import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import {
  hostHeaderValidation,
  localhostHostValidation,
} from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { passkeyRouter } from './auth/passkey-routes.ts';
import { PasskeyOAuthProvider, userIdFromAuth } from './auth/provider.ts';
import type { KinoClientOptions } from './kino-client.ts';
import { privacyHtml } from './privacy.ts';
import { createServer } from './server.ts';
import type { Store } from './store.ts';

export interface HttpConfig {
  /** The public base URL clients and browsers reach this service on. */
  publicUrl: URL;
  store: Store;
  kino?: KinoClientOptions;
  operatorContact?: string;
  /** Express "trust proxy" setting, needed behind a reverse proxy so rate limits see client IPs. */
  trustProxy?: boolean | number | string;
  /** Disable rate limiting (tests). */
  rateLimit?: false;
}

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
// The browser bundle is not in the package's exports map, so locate it from the entry point.
const webauthnBrowserBundle = join(
  dirname(createRequire(import.meta.url).resolve('@simplewebauthn/browser')),
  '..',
  'dist',
  'bundle',
  'index.umd.min.js',
);

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function createApp(cfg: HttpConfig): { app: Express; provider: PasskeyOAuthProvider } {
  const { store } = cfg;
  const mcpUrl = new URL('/mcp', cfg.publicUrl);
  const privacy = { operatorContact: cfg.operatorContact };
  const provider = new PasskeyOAuthProvider(store, { resource: mcpUrl, loginPath: '/login' });

  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy !== undefined) app.set('trust proxy', cfg.trustProxy);

  // DNS-rebinding protection: only answer for the configured host.
  app.use(
    LOCAL_HOSTNAMES.has(cfg.publicUrl.hostname)
      ? localhostHostValidation()
      : hostHeaderValidation([cfg.publicUrl.hostname]),
  );

  const sdkRateLimit = cfg.rateLimit === false ? { rateLimit: false as const } : {};
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: cfg.publicUrl,
      resourceServerUrl: mcpUrl,
      resourceName: 'kino-mcp',
      serviceDocumentationUrl: new URL('/privacy', cfg.publicUrl),
      authorizationOptions: sdkRateLimit,
      clientRegistrationOptions: { ...sdkRateLimit, clientSecretExpirySeconds: 0 },
      tokenOptions: sdkRateLimit,
      revocationOptions: sdkRateLimit,
    }),
  );

  app.get('/static/simplewebauthn-browser.js', (_req, res) => res.sendFile(webauthnBrowserBundle));
  app.use('/static', express.static(publicDir, { index: false }));
  app.get('/login', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile('login.html', { root: publicDir });
  });
  app.get('/privacy', (_req, res) => res.type('html').send(privacyHtml(privacy)));
  app.get('/', (_req, res) => res.redirect('/privacy'));

  app.use(
    '/passkey',
    passkeyRouter(store, provider, {
      origin: cfg.publicUrl.origin,
      rpID: cfg.publicUrl.hostname,
      rateLimit: cfg.rateLimit,
    }),
  );

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
    expectedResource: mcpUrl,
  });

  // Per account, not per IP: keeps one account from flooding kino.dk through this service.
  const perUser =
    cfg.rateLimit === false
      ? (_req: express.Request, _res: express.Response, next: express.NextFunction) => next()
      : rateLimit({
          windowMs: 60_000,
          limit: 120,
          standardHeaders: 'draft-7',
          legacyHeaders: false,
          keyGenerator: (req) => userIdFromAuth(req.auth) ?? 'anonymous',
        });

  // Stateless Streamable HTTP: a fresh server per request, the user taken from the token.
  app.post('/mcp', bearer, perUser, express.json({ limit: '256kb' }), async (req, res) => {
    const server = createServer({
      kino: cfg.kino,
      profiles: { store, userId: userIdFromAuth, privacy },
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      // Never log the request body: it carries tool arguments.
      console.error('mcp request failed:', err instanceof Error ? err.message : err);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });
  app.all('/mcp', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server)' },
      id: null,
    });
  });

  return { app, provider };
}
