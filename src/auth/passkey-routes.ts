import { randomBytes } from 'node:crypto';
import express, { type Request, type Response, Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { Store } from '../store.ts';
import { LoginExpiredError, type PasskeyOAuthProvider } from './provider.ts';

export interface PasskeyConfig {
  /** Public origin the login page is served from, e.g. https://kino.example. */
  origin: string;
  /** WebAuthn relying party ID: the hostname of origin. */
  rpID: string;
  rpName?: string;
  /** Rate-limit window and budget per client IP. IPs are held in memory only. */
  rateLimit?: { windowMs: number; limit: number } | false;
}

type Mode = 'register' | 'signin';

class LoginError extends Error {}

/**
 * The passkey step of /authorize. The browser page calls these endpoints; on success the
 * provider issues an authorization code and the page follows the returned redirect.
 */
export function passkeyRouter(store: Store, provider: PasskeyOAuthProvider, cfg: PasskeyConfig): Router {
  const router = Router();
  router.use(express.json({ limit: '32kb' }));
  if (cfg.rateLimit !== false) {
    const { windowMs, limit } = cfg.rateLimit ?? { windowMs: 10 * 60_000, limit: 60 };
    router.use(rateLimit({ windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false }));
  }

  const pendingOrFail = (id: unknown) => {
    const pending = typeof id === 'string' ? store.getPendingLogin(id) : null;
    if (!pending) throw new LoginError('This sign-in request has expired. Start again from your app.');
    return pending;
  };

  const handle =
    (fn: (req: Request) => Promise<unknown> | unknown) =>
    async (req: Request, res: Response): Promise<void> => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        res.json(await fn(req));
      } catch (err) {
        if (err instanceof LoginError || err instanceof LoginExpiredError) {
          res.status(400).json({ error: err.message });
        } else {
          console.error('passkey step failed:', err instanceof Error ? err.message : err);
          res.status(500).json({ error: 'Something went wrong. Try again.' });
        }
      }
    };

  // What the page shows so the user can see which app is asking before using a passkey.
  router.get(
    '/request',
    handle((req) => {
      const pending = pendingOrFail(req.query.req);
      const client = store.getClient(pending.clientId);
      return {
        clientName: client?.client_name ?? 'An unnamed app',
        redirectHost: new URL(pending.params.redirectUri).host,
      };
    }),
  );

  router.post(
    '/options',
    handle(async (req) => {
      const pending = pendingOrFail(req.body?.req);
      const mode = req.body?.mode as Mode;
      if (mode === 'register') {
        const userId = randomBytes(16);
        const options = await generateRegistrationOptions({
          rpName: cfg.rpName ?? 'kino-mcp',
          rpID: cfg.rpID,
          userID: userId,
          // Shown in the password manager. Deliberately carries nothing about the person.
          userName: `kino-mcp ${new Date().toISOString().slice(0, 10)}`,
          attestationType: 'none',
          authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
        });
        store.setPendingChallenge(pending.id, options.challenge, Buffer.from(userId).toString('base64url'));
        return options;
      }
      if (mode === 'signin') {
        const options = await generateAuthenticationOptions({ rpID: cfg.rpID, userVerification: 'preferred' });
        store.setPendingChallenge(pending.id, options.challenge, null);
        return options;
      }
      throw new LoginError('Unknown mode');
    }),
  );

  router.post(
    '/verify',
    handle(async (req) => {
      const pending = pendingOrFail(req.body?.req);
      if (!pending.challenge) throw new LoginError('Request a passkey challenge first.');
      const mode = req.body?.mode as Mode;
      const expected = { expectedChallenge: pending.challenge, expectedOrigin: cfg.origin, expectedRPID: cfg.rpID };

      if (mode === 'register') {
        if (!pending.newUserId) throw new LoginError('Request a passkey challenge first.');
        const result = await verifyRegistrationResponse({
          ...expected,
          response: req.body.response as RegistrationResponseJSON,
          requireUserVerification: false,
        }).catch((err: Error) => {
          throw new LoginError(`Passkey could not be verified: ${err.message}`);
        });
        if (!result.verified) throw new LoginError('Passkey could not be verified.');
        const { credential } = result.registrationInfo;
        const userId = pending.newUserId;
        // All or nothing: no account without a passkey and a completed login.
        const redirect = store.transaction(() => {
          store.createUser(userId);
          store.addPasskey({
            id: credential.id,
            userId,
            publicKey: credential.publicKey,
            counter: credential.counter,
            transports: credential.transports,
          });
          return provider.completeLogin(pending.id, userId);
        });
        return { redirect };
      }

      if (mode === 'signin') {
        const response = req.body.response as AuthenticationResponseJSON;
        const passkey = typeof response?.id === 'string' ? store.getPasskey(response.id) : null;
        if (!passkey) {
          throw new LoginError(
            'This passkey is not linked to an account here. The account may have been deleted; create a new profile instead.',
          );
        }
        const result = await verifyAuthenticationResponse({
          ...expected,
          response,
          credential: {
            id: passkey.id,
            publicKey: new Uint8Array(passkey.publicKey),
            counter: passkey.counter,
            transports: passkey.transports,
          },
          requireUserVerification: false,
        }).catch((err: Error) => {
          throw new LoginError(`Passkey could not be verified: ${err.message}`);
        });
        if (!result.verified) throw new LoginError('Passkey could not be verified.');
        store.updatePasskeyCounter(passkey.id, result.authenticationInfo.newCounter);
        store.touchUser(passkey.userId);
        return { redirect: provider.completeLogin(pending.id, passkey.userId) };
      }

      throw new LoginError('Unknown mode');
    }),
  );

  return router;
}
