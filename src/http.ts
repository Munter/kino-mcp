#!/usr/bin/env node
import { createApp } from './http-app.ts';
import { Store } from './store.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const publicUrl = new URL(process.env.PUBLIC_URL ?? `http://localhost:${port}`);
const trustProxy = process.env.TRUST_PROXY;

const store = new Store(process.env.KINO_DB_PATH ?? 'data/kino.db');

function purge() {
  const { users } = store.purge();
  if (users > 0) console.log(`retention: deleted ${users} inactive account(s)`);
}
purge();
setInterval(purge, 3_600_000).unref();

const { app } = createApp({
  publicUrl,
  store,
  kino: { endpoint: process.env.KINO_GRAPHQL_ENDPOINT },
  operatorContact: process.env.OPERATOR_CONTACT,
  trustProxy: trustProxy === undefined ? undefined : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy,
});

const server = app.listen(port, host, () => {
  console.log(`kino-mcp listening on ${host}:${port}, public URL ${publicUrl.href}, MCP at ${new URL('/mcp', publicUrl).href}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
