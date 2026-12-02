#!/usr/bin/env node
import { runHookCliFast } from '../src/hook-proto.mjs';

const idx = process.argv.indexOf('--harness');
const explicit = idx !== -1 ? process.argv[idx + 1] : undefined;
await runHookCliFast(explicit);
