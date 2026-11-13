// Hits the real kino.dk API through the MCP tools. Not part of `npm test`,
// because it depends on the network and on what is showing today.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from '../src/server.ts';

const client = new Client({ name: 'smoke', version: '0' });
const [a, b] = InMemoryTransport.createLinkedPair();
await Promise.all([createServer().connect(a), client.connect(b)]);

async function call(name: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  assert.equal(result.isError ?? false, false, text);
  return JSON.parse(text);
}

test('region, cinemas, movie search, showtimes', async () => {
  const regions: string[] = await call('find_region', { query: 'København' });
  assert.ok(regions.includes('Storkøbenhavn'), `regions: ${regions.join(', ')}`);

  const cinemas = await call('list_cinemas', { region: 'Storkøbenhavn' });
  assert.ok(cinemas.length > 5);

  const { shows } = await call('get_showtimes', { region: 'Storkøbenhavn', groupBy: 'show', limit: 500 });
  assert.ok(Array.isArray(shows));
  console.log(`today in Storkøbenhavn: ${shows.length} shows, ${cinemas.length} cinemas`);
  if (shows.length === 0) return;

  const { movieId, cinema, showId, cinemaId: showCinemaId } = shows[0];
  const ticket = await call('get_ticket_link', { showId, cinemaId: showCinemaId });
  assert.match(ticket.tickets, /^https:\/\//);
  assert.equal(ticket.showId, showId);
  const movie = await call('get_movie', { movieId });
  assert.equal(movie.movieId, movieId);

  const dates: string[] = await call('get_show_dates', { movieId, region: 'Storkøbenhavn' });
  assert.ok(dates.length > 0);

  const found = await call('search_movies', { query: movie.title, limit: 5 });
  assert.ok(found.some((m: { movieId: string }) => m.movieId === movieId), `search for "${movie.title}"`);

  const cinemaId = cinemas.find((c: { name: string }) => c.name === cinema)?.cinemaId;
  if (cinemaId !== undefined) {
    const { shows: atCinema } = await call('get_showtimes', { region: 'Storkøbenhavn', cinemaId, groupBy: 'show' });
    assert.ok(atCinema.length > 0);
    assert.ok(atCinema.every((s: { cinema: string }) => s.cinema === cinema), 'cinemaId filters to one cinema');
  }
});
