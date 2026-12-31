import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyRatchetConfigEdit } from '../src/config-diff.mjs';
import { LOCK_NAME } from '../src/config-io.mjs';
import { parseFileDirectives } from '../src/contracts.mjs';
import { parseGitTransactions } from '../src/hooks/commit-shell.mjs';
import { scanFileLex, scanLinesLex, stripCodeByLine, stripCommentsByLine } from '../src/lexer.mjs';
import { reconcileBudgets } from '../src/reconcile.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_IO_URL = pathToFileURL(path.join(ROOT_DIR, 'src', 'config-io.mjs')).href;
const DEFAULT_SEED = Number.parseInt(process.env.RATCHET_FUZZ_SEED ?? '20261231', 10) || 20261231;

function createRng(seed) {
  let state = seed >>> 0;
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick(items) {
      return items[this.int(0, items.length - 1)];
    },
    bool(prob = 0.5) {
      return this.next() < prob;
    },
  };
}

function makeFakeDirectiveToken(rng) {
  const prefix = ['ratchet', 'ignore'].join('-');
  const maxPrefix = ['ratchet', 'max', 'lines'].join('-');
  return rng.pick([
    `${prefix}-file`,
    `${prefix}:long-line`,
    `${prefix}:hardcoding`,
    `${maxPrefix}: 9999`,
  ]);
}

test('Property 1 (R2): polyglot lexer preserves line counts, never crashes, and blocks string directive spoofing', () => {
  const rng = createRng(DEFAULT_SEED ^ 0x1111);
  const exts = ['.js', '.ts', '.tsx', '.rs', '.py', '.go', '.cpp'];
  const tokens = [
    'const x = 1;', 'fn foo() {}', 'def bar(): pass', 'return a / b;', '/[a-z]+\\//gi',
    '// line comment', '/* block */', '/* nested /* ok */', '# py comment',
    '"str"', "'single'", '`tpl ${1 + 2}`', 'r#"rust raw"#', 'r##"a "# b"##',
    '"""py\nmulti"""', '`go\nraw`', '\\"', "\\'", '\\n', '{', '}', '(', ')', '<!-- html -->', '\n',
  ];

  // 1a. 1,500 random hostile token soups across 7 extensions: line-count preservation & crash freedom
  for (let run = 0; run < 1500; run++) {
    const ext = rng.pick(exts);
    const len = rng.int(1, 28);
    let src = '';
    for (let i = 0; i < len; i++) {
      src += rng.pick(tokens);
      if (rng.bool(0.35)) src += '\n';
    }
    const expectedLines = src.split('\n').length;
    const lex = scanLinesLex(src, { ext });
    assert.equal(lex.codeLines.length, expectedLines, `seed=${DEFAULT_SEED} run=${run} ext=${ext} codeLines drift`);
    assert.equal(lex.commentLines.length, expectedLines, `seed=${DEFAULT_SEED} run=${run} ext=${ext} commentLines drift`);
    assert.equal(stripCodeByLine(src, ext).length, expectedLines, `seed=${DEFAULT_SEED} run=${run} stripCodeByLine drift`);
    assert.equal(stripCommentsByLine(src, ext).length, expectedLines, `seed=${DEFAULT_SEED} run=${run} stripCommentsByLine drift`);
    assert.equal(scanFileLex(src, ext).codeLines.length, expectedLines, `seed=${DEFAULT_SEED} run=${run} scanFileLex drift`);
    parseFileDirectives(src, ext);
  }

  // 1b. 500 string-embedded fake directives must never spoof parseFileDirectives
  const stringWrappers = [
    { ext: '.ts', wrap: payload => `export const msg = "// ${payload}";\nexport const n = 1;\n` },
    { ext: '.js', wrap: payload => `const tpl = \`/* ${payload} */\`;\n` },
    { ext: '.rs', wrap: payload => `const S: &str = r#"// ${payload}"#;\n` },
    { ext: '.py', wrap: payload => `MSG = "# ${payload}"\n` },
    { ext: '.go', wrap: payload => `var s = \`// ${payload}\`\n` },
  ];
  for (let run = 0; run < 500; run++) {
    const { ext, wrap } = rng.pick(stringWrappers);
    const payload = makeFakeDirectiveToken(rng);
    const src = wrap(payload);
    const parsed = parseFileDirectives(src, ext);
    assert.equal(parsed.ignoreFile, false, `seed=${DEFAULT_SEED} run=${run} spoofed ignoreFile in ${ext}: ${src}`);
    assert.equal(parsed.inlineIgnores, 0, `seed=${DEFAULT_SEED} run=${run} spoofed inlineIgnores in ${ext}: ${src}`);
    assert.equal(parsed.maxLines, null, `seed=${DEFAULT_SEED} run=${run} spoofed maxLines in ${ext}: ${src}`);
  }
});

test('Property 2 (R4): commit-shell parser is crash-free on arbitrary input and catches fuzzed bypass/bulk-add pipelines', () => {
  const rng = createRng(DEFAULT_SEED ^ 0x2222);
  const alphabet = [
    'git', 'commit', 'add', 'reset', 'mv', '-m', '"msg"', "'msg'", "$'a\\nb'",
    '--no-verify', '-n', '-A', '.', '-C', '/tmp/r', '&&', '||', ';', '|', '\n',
    '$(', ')', '`', '\\', '"', "'", 'sh', '-c', 'env', 'core.hooksPath=/dev/null', 'foo=bar', '\0',
  ];

  // 2a. 1,000 arbitrary malformed shell soups must never throw
  for (let run = 0; run < 1000; run++) {
    const count = rng.int(1, 24);
    const parts = [];
    for (let i = 0; i < count; i++) parts.push(rng.pick(alphabet));
    const cmd = parts.join(rng.pick([' ', '  ', '', '\t']));
    const res = parseGitTransactions(cmd, '/repo');
    assert.ok(res === null || Array.isArray(res), `seed=${DEFAULT_SEED} run=${run} invalid return`);
  }

  // 2b. 600 constructed bypass pipelines must always flag noVerify === true
  const wrappers = ['', 'env FOO=1 ', 'command ', 'time ', 'sudo '];
  const separators = [' && ', '; ', '\n'];
  const bypassForms = [
    { prefix: '', flag: '--no-verify' },
    { prefix: '', flag: '-n' },
    { prefix: '', flag: '-an' },
    { prefix: 'git -c core.hooksPath=/tmp/empty ', flag: '', replaceGit: true },
    { prefix: 'export GIT_CONFIG_PARAMETERS="core.hooksPath=/tmp/empty"', flag: '', chained: true },
  ];

  for (let run = 0; run < 600; run++) {
    const wrap = rng.pick(wrappers);
    const form = rng.pick(bypassForms);
    const subDir = rng.bool(0.4) ? ' -C sub' : '';
    const msg = rng.pick(['"feat(core): ok"', "'fix: edge case'", '"chore: update"']);
    let cmd;
    if (form.replaceGit) {
      cmd = `${wrap}${form.prefix}${subDir} commit -m ${msg}`;
    } else if (form.chained) {
      cmd = `${form.prefix}${rng.pick(separators)}${wrap}git${subDir} commit -m ${msg}`;
    } else {
      cmd = `${wrap}git${subDir} commit ${form.flag} -m ${msg}`;
    }
    if (rng.bool(0.25)) {
      cmd = `echo ready${rng.pick(separators)}${cmd}`;
    }
    const txs = parseGitTransactions(cmd, '/repo');
    assert.ok(Array.isArray(txs) && txs.length >= 1, `seed=${DEFAULT_SEED} run=${run} missed tx for: ${cmd}`);
    assert.equal(txs.at(-1).noVerify, true, `seed=${DEFAULT_SEED} run=${run} missed noVerify for: ${cmd}`);
  }

  // 2c. 400 bulk-add & dot-add + commit chains must be faithfully tracked
  const bulkForms = ['git add -A', 'git add --all', 'git add -Av', 'git add -vA'];
  for (let run = 0; run < 300; run++) {
    const addCmd = rng.pick(bulkForms);
    const sep = rng.pick(separators);
    const cmd = `${addCmd}${sep}git commit -m "chore: bulk"`;
    const txs = parseGitTransactions(cmd, '/repo');
    assert.ok(Array.isArray(txs) && txs.length === 1, `seed=${DEFAULT_SEED} run=${run} missed bulk tx: ${cmd}`);
    assert.equal(txs[0].bulkAdd, true, `seed=${DEFAULT_SEED} run=${run} missed bulkAdd: ${cmd}`);
  }
  for (let run = 0; run < 100; run++) {
    const sep = rng.pick(separators);
    const cmd = `git add .${sep}git commit -m "chore: dot"`;
    const txs = parseGitTransactions(cmd, '/repo');
    assert.ok(Array.isArray(txs) && txs.length === 1, `seed=${DEFAULT_SEED} run=${run} missed dot tx: ${cmd}`);
    assert.ok(
      txs[0].chainedOps.some(op => op.kind === 'add' && op.target === '.'),
      `seed=${DEFAULT_SEED} run=${run} missed chained dot-add: ${cmd}`
    );
  }
});

test('Property 3: reconcileBudgets tighten mode is strictly monotonic and idempotent across 500 random states', () => {
  const rng = createRng(DEFAULT_SEED ^ 0x3333);
  const files = ['src/a.mjs', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs', 'src/e.mjs'];
  const fns = ['src/a.mjs#alpha', 'src/b.mjs#beta', 'src/c.mjs#gamma', 'src/d.mjs#delta'];

  for (let run = 0; run < 500; run++) {
    const fileMax = {};
    const curFileMax = {};
    for (const f of files) {
      if (rng.bool(0.7)) fileMax[f] = rng.int(1005, 1600);
      if (rng.bool(0.6)) curFileMax[f] = rng.int(1001, 1700);
    }
    const fnMax = {};
    const curFnMax = {};
    const compMax = {};
    const curCompMax = {};
    for (const fn of fns) {
      if (rng.bool(0.7)) fnMax[fn] = rng.int(205, 400);
      if (rng.bool(0.6)) curFnMax[fn] = rng.int(201, 450);
      if (rng.bool(0.7)) compMax[fn] = rng.int(42, 90);
      if (rng.bool(0.6)) curCompMax[fn] = rng.int(41, 100);
    }
    const patBudget = {};
    const curPat = {};
    for (const f of files) {
      if (rng.bool(0.6)) patBudget[f] = rng.int(1, 12);
      if (rng.bool(0.5)) curPat[f] = rng.int(1, 15);
    }

    const cfg = {
      version: 1,
      roots: ['src'],
      extensions: ['.mjs'],
      fileSize: { defaultMaxLines: 1000, maxLines: fileMax },
      functionSize: { enabled: true, defaultMaxLines: 200, maxLines: fnMax },
      complexity: { enabled: true, defaultMaxScore: 40, maxScores: compMax },
      patterns: [{ id: 'p1', pattern: 'TODO', budget: patBudget }],
    };
    const measurement = {
      currentMaxLines: curFileMax,
      currentMaxFnLines: curFnMax,
      currentMaxComplexity: curCompMax,
      currentPatternCounts: { p1: curPat },
    };

    const r1 = reconcileBudgets(cfg, measurement, { mode: 'tighten' });
    // Monotonicity: no cap increases and no new keys introduced
    for (const [k, v] of Object.entries(r1.config.fileSize.maxLines)) {
      assert.ok(k in fileMax, `seed=${DEFAULT_SEED} run=${run} tighten added fileSize key ${k}`);
      assert.ok(v <= fileMax[k], `seed=${DEFAULT_SEED} run=${run} tighten raised fileSize ${k}: ${fileMax[k]} -> ${v}`);
    }
    for (const [k, v] of Object.entries(r1.config.functionSize.maxLines)) {
      assert.ok(k in fnMax, `seed=${DEFAULT_SEED} run=${run} tighten added fnSize key ${k}`);
      assert.ok(v <= fnMax[k], `seed=${DEFAULT_SEED} run=${run} tighten raised fnSize ${k}`);
    }
    for (const [k, v] of Object.entries(r1.config.complexity.maxScores)) {
      assert.ok(k in compMax, `seed=${DEFAULT_SEED} run=${run} tighten added complexity key ${k}`);
      assert.ok(v <= compMax[k], `seed=${DEFAULT_SEED} run=${run} tighten raised complexity ${k}`);
    }
    for (const [k, v] of Object.entries(r1.config.patterns[0].budget)) {
      assert.ok(k in patBudget, `seed=${DEFAULT_SEED} run=${run} tighten added pattern key ${k}`);
      assert.ok(v <= patBudget[k], `seed=${DEFAULT_SEED} run=${run} tighten raised pattern ${k}`);
    }

    // Idempotence: second tighten pass must be a strict no-op
    const r2 = reconcileBudgets(r1.config, measurement, { mode: 'tighten' });
    assert.equal(r2.changes.length, 0, `seed=${DEFAULT_SEED} run=${run} tighten not idempotent: ${JSON.stringify(r2.changes)}`);
    assert.deepEqual(r2.config, r1.config, `seed=${DEFAULT_SEED} run=${run} second tighten mutated config`);
  }
});

test('Property 4 (R4): classifyRatchetConfigEdit catches every fuzzed relaxation and allows pure tightenings', () => {
  const rng = createRng(DEFAULT_SEED ^ 0x4444);

  function buildBaseConfig() {
    return {
      version: 1,
      engineGen: 25,
      roots: ['src', 'scripts'],
      extensions: ['.mjs', '.ts'],
      ignore: ['dist/', 'legacy/'],
      fileSize: { defaultMaxLines: rng.int(500, 1000), maxLines: { 'src/a.mjs': rng.int(1050, 1400) } },
      functionSize: { enabled: true, defaultMaxLines: rng.int(120, 200), maxLines: { 'src/a.mjs#f': rng.int(220, 320) } },
      complexity: { enabled: true, defaultMaxScore: rng.int(25, 45), maxScores: { 'src/a.mjs#f': rng.int(50, 80) } },
      antiGaming: { enabled: true, toolSuppressions: true, toolchainConfig: true },
      deadExports: { enabled: true, mode: 'strict', baseline: { 'src/a.mjs': ['foo'] } },
      testIntegrity: { enabled: true, disabledMode: 'error', tautology: 'error', emptyTest: 'error' },
      hardcoding: { mode: 'error', baseline: { files: { 'src/a.mjs': 2 }, spread: {} } },
      syncIo: { mode: 'error', scope: 'async', baseline: { 'src/a.mjs': 1 } },
      patterns: [{ id: 'p1', pattern: 'TODO', budget: { 'src/a.mjs': rng.int(2, 8) } }],
    };
  }

  const relaxMutators = [
    cfg => { cfg.fileSize.defaultMaxLines += rng.int(1, 500); },
    cfg => { cfg.fileSize.maxLines['src/a.mjs'] += rng.int(1, 200); },
    cfg => { cfg.functionSize.defaultMaxLines += rng.int(1, 100); },
    cfg => { cfg.functionSize.enabled = false; },
    cfg => { cfg.complexity.defaultMaxScore += rng.int(1, 30); },
    cfg => { cfg.complexity.enabled = false; },
    cfg => { if (cfg.antiGaming && typeof cfg.antiGaming === 'object') cfg.antiGaming.enabled = false; else cfg.antiGaming = false; },
    cfg => { cfg.antiGaming = false; },
    cfg => { cfg.deadExports.mode = 'warn'; },
    cfg => { cfg.deadExports.enabled = false; },
    cfg => { cfg.testIntegrity.disabledMode = 'off'; },
    cfg => { cfg.hardcoding.mode = 'warn'; },
    cfg => { cfg.syncIo.mode = 'off'; },
    cfg => { cfg.ignore.push(`bypass-${rng.int(1, 99)}/`); },
    cfg => { cfg.roots = ['src']; },
    cfg => { cfg.extensions = ['.mjs']; },
    cfg => { cfg.engineGen -= 1; },
    cfg => { cfg.version = 2; },
    cfg => { if (cfg.patterns[0]) cfg.patterns[0].budget['src/a.mjs'] += 1; },
    cfg => { cfg.patterns = []; },
  ];

  // 400 randomized single/multi-mutation relaxations must NEVER slip through as allow=true
  for (let run = 0; run < 400; run++) {
    const base = buildBaseConfig();
    const mutated = structuredClone(base);
    const numMutations = rng.int(1, 3);
    for (let m = 0; m < numMutations; m++) rng.pick(relaxMutators)(mutated);
    const verdict = classifyRatchetConfigEdit(JSON.stringify(base), JSON.stringify(mutated));
    assert.equal(verdict.allow, false, `seed=${DEFAULT_SEED} run=${run} relaxation slipped through!`);
    assert.ok(verdict.relaxations.length > 0, `seed=${DEFAULT_SEED} run=${run} missing relaxation reason`);
  }

  // 150 pure tightenings must always be allowed
  for (let run = 0; run < 150; run++) {
    const base = buildBaseConfig();
    const tightened = structuredClone(base);
    tightened.fileSize.defaultMaxLines -= rng.int(1, 50);
    tightened.fileSize.maxLines['src/a.mjs'] -= rng.int(1, 20);
    tightened.functionSize.defaultMaxLines -= rng.int(1, 10);
    tightened.complexity.defaultMaxScore -= rng.int(1, 5);
    tightened.patterns[0].budget['src/a.mjs'] -= 1;
    tightened.ignore = ['dist/'];
    const verdict = classifyRatchetConfigEdit(JSON.stringify(base), JSON.stringify(tightened));
    assert.equal(verdict.allow, true, `seed=${DEFAULT_SEED} run=${run} pure tighten blocked: ${verdict.relaxations}`);
  }
});

test('Property 5 (R3/R4): withConfigLock guarantees mutual exclusion under real multi-process contention', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ratchet-mp-lock-'));
  const counterFile = path.join(tmpDir, 'counter.json');
  fs.writeFileSync(counterFile, JSON.stringify({ count: 0, writers: [] }));

  const workers = 6;
  const incrementsPerWorker = 8;
  const workerScript = `
    import fs from 'node:fs';
    import { withConfigLock } from ${JSON.stringify(CONFIG_IO_URL)};
    const [dir, counterPath, workerId, countStr] = process.argv.slice(1);
    const total = Number(countStr);
    for (let i = 0; i < total; i++) {
      withConfigLock(dir, () => {
        const data = JSON.parse(fs.readFileSync(counterPath, 'utf8'));
        data.count += 1;
        data.writers.push(workerId);
        fs.writeFileSync(counterPath, JSON.stringify(data));
      }, { timeoutMs: 10000 });
    }
  `;

  try {
    const procs = Array.from({ length: workers }, (_, idx) => new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', workerScript, tmpDir, counterFile, `w${idx}`, String(incrementsPerWorker)],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', code => {
        if (code === 0) resolve();
        else reject(new Error(`Worker w${idx} exited with code ${code}: ${stderr}`));
      });
    }));

    await Promise.all(procs);

    const finalData = JSON.parse(fs.readFileSync(counterFile, 'utf8'));
    assert.equal(finalData.count, workers * incrementsPerWorker, 'Lost update detected under multi-process lock contention');
    assert.equal(finalData.writers.length, workers * incrementsPerWorker, 'Writer log length mismatch');
    assert.equal(fs.existsSync(path.join(tmpDir, LOCK_NAME)), false, 'Stale lock file leaked after all workers exited');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
