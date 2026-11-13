#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.ts';
import { Store } from './store.ts';

// Local mode: one implicit user whose profile lives in a database on this machine.
const LOCAL_USER = 'local';

const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const store = new Store(process.env.KINO_DB_PATH || join(dataHome, 'kino-mcp', 'kino.db'));
const server = createServer({
  kino: { endpoint: process.env.KINO_GRAPHQL_ENDPOINT },
  profiles: {
    store,
    userId: () => {
      store.ensureUser(LOCAL_USER);
      return LOCAL_USER;
    },
  },
});
await server.connect(new StdioServerTransport());
