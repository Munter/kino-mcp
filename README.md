# kino-mcp

MCP server for Danish cinema listings from [kino.dk](https://kino.dk): find a movie, find what is showing where and when, get ticket links.

It talks to the GraphQL API that the kino.dk frontend uses. That API is undocumented and may change without notice. Only fixed read queries are exposed; there is no raw GraphQL passthrough.

## Tools

| Tool | Purpose |
|---|---|
| `find_region` | Resolve a city or area to a kino.dk region name (e.g. "Storkøbenhavn") |
| `list_cinemas` | Cinemas in a region, with `cinemaId` |
| `search_movies` | Find movies by title, returns `movieId` |
| `get_movie` | Synopsis, length, genres, age rating, languages |
| `get_show_dates` | Dates a movie is screening, optionally per region |
| `get_showtimes` | Screenings on a date in a region, optionally per movie and/or cinema, with ticket links |

Dates are Danish local dates (`YYYY-MM-DD`); `get_showtimes` defaults to today in Copenhagen.

## Running

Requires Node 24 or later. TypeScript runs directly through Node's type stripping, so there is no build step.

```sh
npm ci
claude mcp add --scope user kino -- node "$PWD/src/stdio.ts"
```

`KINO_GRAPHQL_ENDPOINT` overrides the API URL.

## Development

```sh
npm run check   # typecheck + unit tests (no network)
npm run smoke   # live test against the real API
```

## Layout

- `src/kino-client.ts`, the GraphQL client, the only place that knows the API's shape
- `src/tools.ts`, the MCP tool definitions
- `src/server.ts`, builds the server independent of transport
- `src/stdio.ts`, the local stdio entrypoint

A public deployment would add an HTTP entrypoint (Streamable HTTP transport) next to `stdio.ts` that reuses `createServer`.
