#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
export * from '../src/core.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { main } = await import('../bin/code-ratchet.mjs');
  await main();
}
