#!/usr/bin/env node
import { performance } from 'node:perf_hooks';
import { runHookCliFast } from '../src/hooks/hook-cli.mjs';

const startMs = performance.now();
const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;
const evtIdx = process.argv.indexOf('--event');
const event = evtIdx !== -1 ? process.argv[evtIdx + 1] : undefined;
await runHookCliFast(explicit, { startMs, event });
