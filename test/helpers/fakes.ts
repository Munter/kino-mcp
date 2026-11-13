import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Show } from '../../src/kino-client.ts';
import { createServer, type ServerOptions } from '../../src/server.ts';

export interface Captured {
  query: string;
  variables: Record<string, unknown>;
}

/** A fetch that answers kino GraphQL requests from a function and records them. */
export function fakeKino(respond: (req: Captured) => unknown, captured: Captured[] = []): typeof fetch {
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

export function show(id: number, start: string, cinema: string, tags: string[] = ['2D']): Show {
  return {
    id,
    movieMainVersionId: '100011294',
    movieTitle: 'Rose (2026)',
    showStart: start,
    theaterId: id,
    theaterName: cinema,
    firmName: cinema,
    screenName: 'Sal 1',
    showType: '',
    ticketSaleUrl: 'https://example.test/t',
    versionTags: tags.map((tag) => ({ tag })),
  };
}

export async function connect(options: ServerOptions) {
  const server = createServer(options);
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
  return { isError: result.isError ?? false, text };
}

export async function callJson(client: Client, name: string, args: Record<string, unknown> = {}) {
  const { isError, text } = await call(client, name, args);
  if (isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
}
