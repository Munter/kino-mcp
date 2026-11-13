#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.ts';

const server = createServer({ endpoint: process.env.KINO_GRAPHQL_ENDPOINT });
await server.connect(new StdioServerTransport());
