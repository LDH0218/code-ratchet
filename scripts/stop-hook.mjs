#!/usr/bin/env node
import { performance } from 'node:perf_hooks';
import { runHookCliFast } from '../src/hook-proto.mjs';

const startMs = performance.now();
const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;
await runHookCliFast(explicit, { startMs });
