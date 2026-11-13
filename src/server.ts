import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { KinoClient, type KinoClientOptions } from './kino-client.ts';
import { type Profiles, registerTools } from './tools.ts';

export interface ServerOptions {
  kino?: KinoClientOptions;
  profiles?: Profiles;
}

// Transport-agnostic: the stdio and HTTP entrypoints build a server here and connect it.
export function createServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'kino-mcp', version: '0.3.0' },
    {
      instructions:
        'Danish cinema listings from kino.dk. Typical flow: find_region to get a region name, ' +
        'search_movies to get a movieId, then get_showtimes. Dates are Danish local dates (YYYY-MM-DD). ' +
        'Resolve relative dates ("Friday next week") against today in Denmark and tell the user the exact ' +
        'date and weekday you used. To buy tickets, give the user the get_ticket_link URL; purchases ' +
        'happen on the cinema\'s site. ' +
        (options.profiles
          ? 'The user can keep a profile (default region, favourite and excluded cinemas, preferred tags) ' +
            'that ranks showtimes. Call get_preferences before asking the user for a region. When the ' +
            'user asks to remember a cinema or other preference, save it with update_preferences rather ' +
            'than in your own memory, and save only what they asked for. privacy_notice explains what is stored. '
          : ''),
    },
  );
  registerTools(server, new KinoClient(options.kino), options.profiles);
  return server;
}
