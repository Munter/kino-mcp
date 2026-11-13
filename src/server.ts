import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { KinoClient, type KinoClientOptions } from './kino-client.ts';
import { registerTools } from './tools.ts';

// Transport-agnostic: entrypoints (stdio now, HTTP later) build a server here and connect it.
export function createServer(options: KinoClientOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'kino-mcp', version: '0.1.0' },
    {
      instructions:
        'Danish cinema listings from kino.dk. Typical flow: find_region to get a region name, ' +
        'search_movies to get a movieId, then get_showtimes. Dates are Danish local dates (YYYY-MM-DD).',
    },
  );
  registerTools(server, new KinoClient(options));
  return server;
}
