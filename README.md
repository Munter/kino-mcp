# kino-mcp

MCP server for Danish cinema listings from [kino.dk](https://kino.dk): find a movie, see what is showing where and when, get ticket links, and keep a profile of preferred cinemas that ranks the results.

It talks to the GraphQL API that the kino.dk frontend uses. That API is undocumented and may change without notice. Only fixed read queries are exposed; there is no raw GraphQL passthrough.

## Tools

| Tool | Purpose |
|---|---|
| `find_region` | Resolve a city or area to a kino.dk region name (e.g. "Storkøbenhavn") |
| `list_cinemas` | Cinemas in a region, with `cinemaId`, marked favourite/excluded |
| `search_movies` | Find movies by title, returns `movieId` |
| `get_movie` | Synopsis, length, genres, age rating, languages |
| `get_show_dates` | Dates a movie is screening in a region |
| `get_showtimes` | Screenings on a date, grouped by movie (default) or one row per show, ranked by the profile |
| `get_ticket_link` | The booking page for one screening on the cinema's own site |
| `get_preferences` / `update_preferences` | Read or change the profile: default region, favourite and excluded cinemas, preferred tags |
| `get_my_data` | Export everything stored about the account |
| `delete_my_data` | Delete the account and all its data (`confirm: true`) |
| `privacy_notice` | What is stored, why, and for how long |

Dates are Danish local dates (`YYYY-MM-DD`); `get_showtimes` defaults to today in Copenhagen. With a profile, `get_showtimes` hides excluded cinemas and sorts favourite cinemas first (in profile order), then shows matching preferred tags, then by time. `sort: "time"`, `onlyFavourites` and `includeExcluded` override that per call.

`update_preferences` changes only the fields it is given (add, move or remove single cinemas; `null` clears a field), so one edit cannot wipe the rest of the profile.

Danish cinemas programme a week at a time, Thursday to Wednesday, and publish the next week only a few days ahead. `get_showtimes` marks dates after the current film week `possiblyIncomplete`, so a short list is not presented as the full programme.

Tickets are bought on the cinema's own site (ebillet, Nordisk Film, Integra, Vue, Atlas and others). This service hands over the link to the exact screening and stops there: it holds no payment details or ticketing accounts.

## Modes

Both modes serve the same tools; they differ in how the user is identified.

### Local (stdio)

A single implicit user, profile in `~/.local/share/kino-mcp/kino.db` (respects `XDG_DATA_HOME`; override with `KINO_DB_PATH`).

```sh
npm ci
claude mcp add --scope user kino -- node "$PWD/src/stdio.ts"
```

### Hosted (HTTP, passkey accounts)

Streamable HTTP at `/mcp`, protected by OAuth 2.1 as the MCP spec describes. The service is its own authorization server: MCP clients discover it, register dynamically and send the user to a login page where they create or use a passkey. An account is a random ID; there is no email, name or password.

```sh
PUBLIC_URL=https://kino.example.com PORT=3000 HOST=0.0.0.0 TRUST_PROXY=1 \
  OPERATOR_CONTACT=privacy@example.com KINO_DB_PATH=/data/kino.db \
  npm run start:http
```

Try it locally with `npm run start:http`, then `claude mcp add --transport http kino-http http://localhost:3000/mcp` and authenticate through `/mcp` in Claude Code.

| Variable | Default | Notes |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:$PORT` | Must be HTTPS except on localhost. Its hostname is the passkey relying party ID. |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | |
| `KINO_DB_PATH` | `data/kino.db` | SQLite; needs a persistent volume |
| `TRUST_PROXY` | unset | Express `trust proxy`; set behind a reverse proxy so rate limits see client IPs |
| `OPERATOR_CONTACT` | unset | Shown in the privacy notice. Set it before going public. |
| `KINO_GRAPHQL_ENDPOINT` | kino.dk's | |

Operational constraints:

- Passkeys are bound to the hostname in `PUBLIC_URL`. Changing the domain makes every existing passkey useless, and users must create new profiles.
- SQLite means one instance. Scaling out needs the `Store` moved to a shared database.
- The process deletes accounts unused for 365 days, plus expired codes and tokens, at startup and hourly.

## Privacy design

What the service stores and why is in the privacy notice (`/privacy`, or the `privacy_notice` tool), generated from `src/privacy.ts`. In short:

- Stored: random account ID, passkey public key, the profile the user chose to save, day-granularity created/last-seen dates, hashed tokens.
- Not stored: IP addresses (rate limiting keeps them in memory only), request logs, search history. Error logging records messages only, never tool arguments.
- Users can export (`get_my_data`) and delete (`delete_my_data`) their data themselves; deletion cascades to passkeys, profile and every session.

The notice and `Store` describe the same tables. Change them together.

Pseudonymous is not anonymous: a profile of favourite cinemas says roughly where someone lives. The design keeps that data small and in the user's control; it does not make it non-personal.

## Development

```sh
npm run check   # typecheck + tests (no network)
npm run smoke   # live test against the real kino.dk API
```

Trying changes against the live API:

- Claude Code over stdio runs `src/` directly, so there is nothing to build. Register it with an absolute path to a Node that matches `.nvmrc`, because Claude Code starts servers with whatever `node` is first on its PATH. After an edit, reconnect the server with `/mcp` (or start a new session) to pick up the change.
- `npm run dev:http` restarts the HTTP server on every file change. The server keeps no MCP session state between requests, and logins live in SQLite, so a connected client keeps working through restarts without reconnecting.
- `npm run inspect` opens the MCP Inspector against the stdio server, using a separate database in `data/`, for calling tools by hand.

The tests include the full OAuth flow over HTTP using the SDK's own OAuth client, with a software passkey authenticator (`test/helpers/soft-authenticator.ts`) producing real WebAuthn signatures.

## Layout

- `src/kino-client.ts`, the GraphQL client
- `src/preferences.ts`, the profile schema and ranking
- `src/tools.ts`, the MCP tools
- `src/server.ts`, builds the MCP server independent of transport
- `src/store.ts`, everything persisted (SQLite)
- `src/privacy.ts`, the privacy notice
- `src/auth/`, the OAuth provider and passkey endpoints
- `src/http-app.ts` / `src/http.ts`, the hosted entrypoint; `src/stdio.ts`, the local one
- `public/`, the login page
