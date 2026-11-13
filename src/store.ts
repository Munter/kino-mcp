import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { type Preferences, parseStoredPreferences } from './preferences.ts';

// Everything kino-mcp persists lives here. The privacy notice describes these
// tables; keep the two in step when adding a column.

export const INACTIVE_ACCOUNT_DAYS = 365;
const UNUSED_CLIENT_DAYS = 30;
const DAY_MS = 86_400_000;

export function randomId(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('base64url');
}

function day(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export interface Passkey {
  id: string;
  userId: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[] | undefined;
  createdOn: string;
}

export interface PendingLogin {
  id: string;
  clientId: string;
  params: StoredAuthParams;
  challenge: string | null;
  newUserId: string | null;
  expiresAt: number;
}

export interface StoredAuthParams {
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource?: string;
}

export interface Grant {
  clientId: string;
  userId: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

export interface AuthCode extends Grant {
  codeChallenge: string;
  redirectUri: string;
}

export interface UserData {
  userId: string;
  createdOn: string;
  lastSeenOn: string;
  passkeys: { createdOn: string }[];
  activeSessions: number;
  preferences: Preferences | null;
  preferencesUpdatedOn: string | null;
}

type Row = Record<string, unknown>;

export class Store {
  readonly db: DatabaseSync;
  readonly #now: () => number;

  constructor(path: string, now: () => number = Date.now) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.#now = now;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        created_on TEXT NOT NULL,
        last_seen_on TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT,
        created_on TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS preferences (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        data TEXT NOT NULL,
        updated_on TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_logins (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        params TEXT NOT NULL,
        challenge TEXT,
        new_user_id TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_challenge TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        scopes TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
        client_id TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        scopes TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);
      CREATE INDEX IF NOT EXISTS tokens_client ON tokens(client_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // Users

  createUser(id: string): void {
    const today = day(this.#now());
    this.db.prepare('INSERT INTO users (id, created_on, last_seen_on) VALUES (?, ?, ?)').run(id, today, today);
  }

  ensureUser(id: string): void {
    const today = day(this.#now());
    this.db
      .prepare('INSERT INTO users (id, created_on, last_seen_on) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(id, today, today);
  }

  /** Records activity at day granularity; used only to expire abandoned accounts. */
  touchUser(id: string): void {
    const today = day(this.#now());
    this.db.prepare('UPDATE users SET last_seen_on = ? WHERE id = ? AND last_seen_on <> ?').run(today, id, today);
  }

  userExists(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM users WHERE id = ?').get(id) !== undefined;
  }

  deleteUser(id: string): void {
    // Passkeys, preferences, codes and tokens cascade.
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }

  exportUser(id: string): UserData | null {
    const user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    if (!user) return null;
    const passkeys = this.db
      .prepare('SELECT created_on FROM passkeys WHERE user_id = ? ORDER BY created_on')
      .all(id) as Row[];
    const prefs = this.db.prepare('SELECT data, updated_on FROM preferences WHERE user_id = ?').get(id) as
      | Row
      | undefined;
    const sessions = this.db
      .prepare("SELECT COUNT(*) AS n FROM tokens WHERE user_id = ? AND kind = 'refresh' AND expires_at > ?")
      .get(id, this.#now()) as Row;
    return {
      userId: id,
      createdOn: String(user.created_on),
      lastSeenOn: String(user.last_seen_on),
      passkeys: passkeys.map((p) => ({ createdOn: String(p.created_on) })),
      activeSessions: Number(sessions.n),
      preferences: prefs ? parseStoredPreferences(String(prefs.data)) : null,
      preferencesUpdatedOn: prefs ? String(prefs.updated_on) : null,
    };
  }

  // Passkeys

  addPasskey(p: Omit<Passkey, 'createdOn'>): void {
    this.db
      .prepare(
        'INSERT INTO passkeys (id, user_id, public_key, counter, transports, created_on) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(p.id, p.userId, p.publicKey, p.counter, p.transports ? JSON.stringify(p.transports) : null, day(this.#now()));
  }

  getPasskey(id: string): Passkey | null {
    const row = this.db.prepare('SELECT * FROM passkeys WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      userId: String(row.user_id),
      publicKey: row.public_key as Uint8Array,
      counter: Number(row.counter),
      transports: row.transports ? (JSON.parse(String(row.transports)) as string[]) : undefined,
      createdOn: String(row.created_on),
    };
  }

  updatePasskeyCounter(id: string, counter: number): void {
    this.db.prepare('UPDATE passkeys SET counter = ? WHERE id = ?').run(counter, id);
  }

  // Preferences

  getPreferences(userId: string): Preferences | null {
    const row = this.db.prepare('SELECT data FROM preferences WHERE user_id = ?').get(userId) as Row | undefined;
    return row ? parseStoredPreferences(String(row.data)) : null;
  }

  setPreferences(userId: string, prefs: Preferences): void {
    this.db
      .prepare(
        `INSERT INTO preferences (user_id, data, updated_on) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, updated_on = excluded.updated_on`,
      )
      .run(userId, JSON.stringify(prefs), day(this.#now()));
  }

  clearPreferences(userId: string): void {
    this.db.prepare('DELETE FROM preferences WHERE user_id = ?').run(userId);
  }

  // OAuth clients (registered by MCP clients such as Claude; no personal data)

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare('SELECT data FROM oauth_clients WHERE client_id = ?').get(clientId) as
      | Row
      | undefined;
    return row ? (JSON.parse(String(row.data)) as OAuthClientInformationFull) : undefined;
  }

  saveClient(client: OAuthClientInformationFull): void {
    this.db
      .prepare('INSERT INTO oauth_clients (client_id, data, created_at) VALUES (?, ?, ?)')
      .run(client.client_id, JSON.stringify(client), this.#now());
  }

  // Pending logins: an /authorize request waiting for the passkey step

  createPendingLogin(clientId: string, params: StoredAuthParams, ttlMs: number): string {
    const id = randomId();
    this.db
      .prepare('INSERT INTO pending_logins (id, client_id, params, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, clientId, JSON.stringify(params), this.#now() + ttlMs);
    return id;
  }

  getPendingLogin(id: string): PendingLogin | null {
    const row = this.db
      .prepare('SELECT * FROM pending_logins WHERE id = ? AND expires_at > ?')
      .get(id, this.#now()) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      clientId: String(row.client_id),
      params: JSON.parse(String(row.params)) as StoredAuthParams,
      challenge: row.challenge === null ? null : String(row.challenge),
      newUserId: row.new_user_id === null ? null : String(row.new_user_id),
      expiresAt: Number(row.expires_at),
    };
  }

  setPendingChallenge(id: string, challenge: string, newUserId: string | null): void {
    this.db
      .prepare('UPDATE pending_logins SET challenge = ?, new_user_id = ? WHERE id = ?')
      .run(challenge, newUserId, id);
  }

  /** Removes the pending login and reports whether it was still there, so a challenge is used at most once. */
  consumePendingLogin(id: string): boolean {
    return this.db.prepare('DELETE FROM pending_logins WHERE id = ?').run(id).changes > 0;
  }

  // Authorization codes and tokens. Only hashes are stored.

  saveAuthCode(code: string, c: AuthCode): void {
    this.db
      .prepare(
        `INSERT INTO auth_codes (code_hash, client_id, user_id, code_challenge, redirect_uri, scopes, resource, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(hashSecret(code), c.clientId, c.userId, c.codeChallenge, c.redirectUri, c.scopes.join(' '), c.resource, c.expiresAt);
  }

  getAuthCode(code: string): AuthCode | null {
    const row = this.db
      .prepare('SELECT * FROM auth_codes WHERE code_hash = ? AND expires_at > ?')
      .get(hashSecret(code), this.#now()) as Row | undefined;
    return row
      ? {
          clientId: String(row.client_id),
          userId: String(row.user_id),
          codeChallenge: String(row.code_challenge),
          redirectUri: String(row.redirect_uri),
          scopes: splitScopes(row.scopes),
          resource: String(row.resource),
          expiresAt: Number(row.expires_at),
        }
      : null;
  }

  consumeAuthCode(code: string): boolean {
    return this.db.prepare('DELETE FROM auth_codes WHERE code_hash = ?').run(hashSecret(code)).changes > 0;
  }

  saveToken(token: string, kind: 'access' | 'refresh', g: Grant): void {
    this.db
      .prepare(
        `INSERT INTO tokens (token_hash, kind, client_id, user_id, scopes, resource, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(hashSecret(token), kind, g.clientId, g.userId, g.scopes.join(' '), g.resource, g.expiresAt);
  }

  getToken(token: string, kind: 'access' | 'refresh'): Grant | null {
    const row = this.db
      .prepare('SELECT * FROM tokens WHERE token_hash = ? AND kind = ? AND expires_at > ?')
      .get(hashSecret(token), kind, this.#now()) as Row | undefined;
    return row
      ? {
          clientId: String(row.client_id),
          userId: String(row.user_id),
          scopes: splitScopes(row.scopes),
          resource: String(row.resource),
          expiresAt: Number(row.expires_at),
        }
      : null;
  }

  deleteToken(token: string): boolean {
    return this.db.prepare('DELETE FROM tokens WHERE token_hash = ?').run(hashSecret(token)).changes > 0;
  }

  // Retention

  /** Deletes expired auth state, abandoned clients and accounts inactive for INACTIVE_ACCOUNT_DAYS. */
  purge(): { users: number } {
    const now = this.#now();
    this.db.prepare('DELETE FROM pending_logins WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM auth_codes WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM tokens WHERE expires_at <= ?').run(now);
    this.db
      .prepare(
        `DELETE FROM oauth_clients WHERE created_at <= ?
         AND client_id NOT IN (SELECT client_id FROM tokens)
         AND client_id NOT IN (SELECT client_id FROM auth_codes)
         AND client_id NOT IN (SELECT client_id FROM pending_logins)`,
      )
      .run(now - UNUSED_CLIENT_DAYS * DAY_MS);
    const users = this.db
      .prepare('DELETE FROM users WHERE last_seen_on < ?')
      .run(day(now - INACTIVE_ACCOUNT_DAYS * DAY_MS)).changes;
    return { users: Number(users) };
  }
}

function splitScopes(value: unknown): string[] {
  return String(value).split(' ').filter(Boolean);
}
