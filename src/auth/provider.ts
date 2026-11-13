import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { type Grant, randomId, type Store } from '../store.ts';

export interface ProviderConfig {
  /** The MCP endpoint URL; tokens are bound to it (RFC 8707). */
  resource: URL;
  /** Path of the passkey page that /authorize sends the user to. */
  loginPath: string;
  accessTokenTtlSec?: number;
  refreshTokenTtlSec?: number;
  codeTtlSec?: number;
  loginTtlSec?: number;
}

/** The pending /authorize request is gone (expired or already used). Safe to show to the user. */
export class LoginExpiredError extends Error {
  constructor() {
    super('This sign-in request has expired. Start again from your app.');
  }
}

function sameResource(a: string, b: string): boolean {
  const norm = (s: string) => {
    const u = new URL(s);
    u.hash = '';
    return u.href.replace(/\/$/, '');
  };
  return norm(a) === norm(b);
}

/**
 * OAuth authorization server for MCP clients. The SDK's router handles the protocol
 * (metadata, registration, PKCE, parameter validation); this class decides who the user is,
 * by handing /authorize over to the passkey page, and keeps codes and tokens in the Store.
 */
export class PasskeyOAuthProvider implements OAuthServerProvider {
  readonly #store: Store;
  readonly #cfg: Required<ProviderConfig>;
  readonly #now: () => number;

  constructor(store: Store, config: ProviderConfig, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
    this.#cfg = {
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 30 * 86_400,
      codeTtlSec: 120,
      loginTtlSec: 600,
      ...config,
    };
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.#store.getClient(clientId),
      registerClient: (client) => {
        const full = client as OAuthClientInformationFull;
        this.#store.saveClient(full);
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const id = this.#store.createPendingLogin(
      client.client_id,
      {
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        state: params.state,
        scopes: params.scopes ?? [],
        resource: params.resource?.href,
      },
      this.#cfg.loginTtlSec * 1000,
    );
    res.redirect(302, `${this.#cfg.loginPath}?req=${encodeURIComponent(id)}`);
  }

  /** Called by the passkey routes once the user is known. Returns where to send the browser. */
  completeLogin(pendingId: string, userId: string): string {
    const pending = this.#store.getPendingLogin(pendingId);
    if (!pending || !this.#store.consumePendingLogin(pendingId)) {
      throw new LoginExpiredError();
    }
    const code = randomId();
    this.#store.saveAuthCode(code, {
      clientId: pending.clientId,
      userId,
      codeChallenge: pending.params.codeChallenge,
      redirectUri: pending.params.redirectUri,
      scopes: pending.params.scopes,
      resource: pending.params.resource ?? this.#cfg.resource.href,
      expiresAt: this.#now() + this.#cfg.codeTtlSec * 1000,
    });
    const target = new URL(pending.params.redirectUri);
    target.searchParams.set('code', code);
    if (pending.params.state !== undefined) target.searchParams.set('state', pending.params.state);
    return target.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const grant = this.#store.getAuthCode(code);
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return grant.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = this.#store.getAuthCode(code);
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (redirectUri !== undefined && redirectUri !== grant.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    if (resource && !sameResource(resource.href, grant.resource)) {
      throw new InvalidGrantError('resource does not match the authorization request');
    }
    // Single use: a replayed code finds nothing to consume.
    if (!this.#store.consumeAuthCode(code)) throw new InvalidGrantError('Authorization code already used');
    return this.#issue(grant);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = this.#store.getToken(refreshToken, 'refresh');
    if (!grant || grant.clientId !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
    if (resource && !sameResource(resource.href, grant.resource)) {
      throw new InvalidGrantError('resource does not match the original grant');
    }
    if (scopes?.some((s) => !grant.scopes.includes(s))) throw new InvalidGrantError('Cannot widen scopes');
    // Rotation: each refresh token works once.
    if (!this.#store.deleteToken(refreshToken)) throw new InvalidGrantError('Invalid refresh token');
    return this.#issue({ ...grant, scopes: scopes ?? grant.scopes });
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const grant = this.#store.getToken(token, 'access');
    if (!grant) throw new InvalidTokenError('Invalid or expired access token');
    this.#store.touchUser(grant.userId);
    return {
      token,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: Math.floor(grant.expiresAt / 1000),
      resource: new URL(grant.resource),
      extra: { userId: grant.userId },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const grant = this.#store.getToken(request.token, 'refresh') ?? this.#store.getToken(request.token, 'access');
    if (grant?.clientId === client.client_id) this.#store.deleteToken(request.token);
  }

  #issue(grant: Omit<Grant, 'expiresAt'>): OAuthTokens {
    const now = this.#now();
    const access = randomId();
    const refresh = randomId();
    const base = { clientId: grant.clientId, userId: grant.userId, scopes: grant.scopes, resource: grant.resource };
    this.#store.saveToken(access, 'access', { ...base, expiresAt: now + this.#cfg.accessTokenTtlSec * 1000 });
    this.#store.saveToken(refresh, 'refresh', { ...base, expiresAt: now + this.#cfg.refreshTokenTtlSec * 1000 });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: this.#cfg.accessTokenTtlSec,
      refresh_token: refresh,
      scope: grant.scopes.join(' ') || undefined,
    };
  }
}

export function userIdFromAuth(authInfo: AuthInfo | undefined): string | undefined {
  const id = authInfo?.extra?.userId;
  return typeof id === 'string' ? id : undefined;
}
