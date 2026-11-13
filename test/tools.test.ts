import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/server.ts';
import { todayInDenmark } from '../src/tools.ts';

interface Captured {
  query: string;
  variables: Record<string, unknown>;
}

function fakeFetch(respond: (req: Captured) => unknown, captured: Captured[] = []) {
  const impl = async (_url: string | URL | Request, init?: RequestInit) => {
    const req = JSON.parse(String(init?.body)) as Captured;
    captured.push(req);
    return new Response(JSON.stringify(respond(req)), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return impl as typeof fetch;
}

async function connect(fetchImpl: typeof fetch) {
  const server = createServer({ fetch: fetchImpl });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  return { isError: result.isError ?? false, text };
}

test('lists the read-only tools', async () => {
  const client = await connect(fakeFetch(() => ({ data: {} })));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'find_region',
    'get_movie',
    'get_show_dates',
    'get_showtimes',
    'list_cinemas',
    'search_movies',
  ]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint));
});

test('get_showtimes maps args to API variables and sorts compact rows', async () => {
  const captured: Captured[] = [];
  const show = (id: number, start: string) => ({
    id,
    movieMainVersionId: '100011294',
    movieTitle: 'Rose (2026)',
    showStart: start,
    theaterId: 7,
    theaterName: 'Gloria Biograf',
    firmName: 'Gloria',
    screenName: 'Sal 1',
    showType: '',
    ticketSaleUrl: 'https://example.test/t',
    versionTags: [{ tag: '2D' }, { tag: 'Dansk tekst' }],
  });
  const client = await connect(
    fakeFetch(
      () => ({ data: { showQuery: { getShows: [show(2, '2026-11-14T18:00:00'), show(1, '2026-11-14T12:00:00')] } } }),
      captured,
    ),
  );

  const { isError, text } = await call(client, 'get_showtimes', {
    region: 'Storkøbenhavn',
    date: '2026-11-14',
    movieId: '100011294',
    cinemaId: 17,
  });

  assert.equal(isError, false);
  assert.deepEqual(captured[0]?.variables, {
    locations: ['Storkøbenhavn'],
    date: '2026-11-14',
    movieId: '100011294',
    firmId: 17,
  });
  const rows = JSON.parse(text);
  assert.deepEqual(rows.map((r: { showId: number }) => r.showId), [1, 2]);
  assert.deepEqual(rows[0], {
    showId: 1,
    start: '2026-11-14T12:00:00',
    movie: 'Rose (2026)',
    movieId: '100011294',
    cinema: 'Gloria Biograf',
    screen: 'Sal 1',
    tags: ['2D', 'Dansk tekst'],
    tickets: 'https://example.test/t',
  });
});

test('get_showtimes defaults the date to today in Denmark', async () => {
  const captured: Captured[] = [];
  const client = await connect(fakeFetch(() => ({ data: { showQuery: { getShows: [] } } }), captured));
  await call(client, 'get_showtimes', { region: 'Aarhus' });
  assert.equal(captured[0]?.variables.date, todayInDenmark());
});

test('todayInDenmark uses Copenhagen time, not UTC', () => {
  // 23:30 UTC on 13 Nov is 00:30 on 14 Nov in Copenhagen (CET, UTC+1).
  assert.equal(todayInDenmark(new Date('2026-11-13T23:30:00Z')), '2026-11-14');
});

test('GraphQL errors come back as tool errors', async () => {
  const client = await connect(fakeFetch(() => ({ errors: [{ message: 'boom' }] })));
  const { isError, text } = await call(client, 'search_movies', { query: 'x' });
  assert.equal(isError, true);
  assert.match(text, /kino API error: boom/);
});

test('invalid date is rejected before reaching the API', async () => {
  const captured: Captured[] = [];
  const client = await connect(fakeFetch(() => ({ data: {} }), captured));
  const { isError } = await call(client, 'get_showtimes', { region: 'Aarhus', date: '14/11/2026' });
  assert.equal(isError, true);
  assert.equal(captured.length, 0);
});
