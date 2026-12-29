import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'plugtest.js');
const EXAMPLES = path.join(ROOT, 'examples');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function captureStream({ isTTY = false } = {}) {
  const chunks = [];
  return {
    isTTY,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    get text() {
      return chunks.join('');
    },
  };
}

async function runCli(argv, { cwd = ROOT, deps, isTTY = false, env = {} } = {}) {
  const stdout = captureStream({ isTTY });
  const stderr = captureStream();
  const code = await main(argv, { stdout, stderr, cwd, deps, isTTY, env });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function makeTempDir(prefix = 'plugtest-cli-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
}

function parseJsonOnly(text) {
  let parsed;
  assert.doesNotThrow(() => {
    parsed = JSON.parse(text);
  }, `stdout was not pure JSON:\n${text}`);
  return parsed;
}

function runBin(args, { cwd = ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

/* ------------------------------------------------------------------ */
/* Help / version / usage errors                                       */
/* ------------------------------------------------------------------ */

test('--help and --version exit 0', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /plugtest run <files\.\.\.>/);
  assert.match(help.stdout, /plugtest validate/);
  assert.match(help.stdout, /Exit codes: 0/);

  const version = await runCli(['--version']);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), PKG.version);

  const commandHelp = await runCli(['run', '--help']);
  assert.equal(commandHelp.code, 0);
  assert.match(commandHelp.stdout, /plugtest run -/);
  assert.match(commandHelp.stdout, /--backend/);

  const helpCommand = await runCli(['help', 'mcp']);
  assert.equal(helpCommand.code, 0);
  assert.match(helpCommand.stdout, /plugtest_run, plugtest_validate, plugtest_list/);
});

test('usage errors exit 2 with a message on stderr and nothing on stdout', async () => {
  const cases = [
    [[], /Missing command/],
    [['nope'], /Unknown command: 'nope'/],
    [['--nope'], /Unknown option: --nope/],
    [['run'], /Missing required argument/],
    [['run', '--bogus', 'x'], /Unknown option for 'run': --bogus/],
    [['run', '--backend', 'docker', 'x'], /Invalid --backend/],
    [['run', '--timeout', '0', 'x'], /Invalid --timeout/],
    [['run', '--timeout', 'abc', 'x'], /Invalid --timeout/],
    [['run', '--timeout', '-5', 'x'], /Invalid --timeout|requires a value/],
    [['run', '--json=1', 'x'], /does not take a value/],
    [['run', '--report', 'x'], /Missing required argument/],
    [['run', '--backend'], /requires a value/],
    [['mcp', 'extra'], /Unexpected argument/],
    [['list', 'does-not-exist.plugtest.json'], /Test file not found/],
    [['validate', '.'], /Not a file/],
  ];
  for (const [argv, pattern] of cases) {
    const res = await runCli(argv);
    assert.equal(res.code, 2, `argv=${JSON.stringify(argv)} stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, pattern, `argv=${JSON.stringify(argv)}`);
    assert.equal(res.stdout, '', `argv=${JSON.stringify(argv)} wrote to stdout`);
  }
});

test('usage error with --json still emits JSON on stdout', async () => {
  const res = await runCli(['run', '--json', '--backend', 'docker', 'x']);
  assert.equal(res.code, 2);
  const parsed = parseJsonOnly(res.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Invalid --backend/);
  assert.match(res.stderr, /Invalid --backend/);
});

/* ------------------------------------------------------------------ */
/* validate                                                            */
/* ------------------------------------------------------------------ */

test('validate passes the bundled examples with exit 0', async () => {
  const res = await runCli(['validate', 'examples/join-and-chat.plugtest.json', 'examples/fail.plugtest.json']);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /OK\s+examples\/join-and-chat\.plugtest\.json\s+\(join-and-chat, 5 steps\)/);
  assert.match(res.stdout, /OK\s+examples\/fail\.plugtest\.json\s+\(fail-demo, 4 steps\)/);
});

test('validate reports exact error paths and exits 1 for an invalid file', async () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'broken.plugtest.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        name: 'broken',
        server: { command: 'java -jar server.jar' },
        steps: [{ do: 'join' }, { do: 'chat' }, { do: 'wait', ms: -1 }, { expect: 'playerCount' }],
      }),
    );
    const res = await runCli(['validate', file]);
    assert.equal(res.code, 1);
    assert.match(res.stdout, /FAIL\s+/);
    assert.match(res.stdout, /steps\[1\]\.text/);
    assert.match(res.stdout, /steps\[2\]\.ms/);
    assert.match(res.stdout, /steps\[3\]/);

    const json = await runCli(['validate', '--json', file]);
    assert.equal(json.code, 1);
    const parsed = parseJsonOnly(json.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.results.length, 1);
    assert.equal(parsed.results[0].ok, false);
    assert.deepEqual(parsed.results[0].errors.map((e) => e.path), ['steps[1].text', 'steps[2].ms', 'steps[3]']);
  } finally {
    rmDir(dir);
  }
});

test('validate reports malformed JSON as a validation failure, not a crash', async () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'bad-json.plugtest.json');
    fs.writeFileSync(file, '{ not json');
    const res = await runCli(['validate', '--json', file]);
    assert.equal(res.code, 1);
    const parsed = parseJsonOnly(res.stdout);
    assert.equal(parsed.results[0].ok, false);
    assert.equal(parsed.results[0].errors[0].path, '$');
    assert.match(parsed.results[0].errors[0].message, /Invalid JSON/);
  } finally {
    rmDir(dir);
  }
});

/* ------------------------------------------------------------------ */
/* list                                                                */
/* ------------------------------------------------------------------ */

test('list prints test names and steps', async () => {
  const res = await runCli(['list', 'examples/join-and-chat.plugtest.json', 'examples/fail.plugtest.json']);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /join-and-chat\s+\(examples\/join-and-chat\.plugtest\.json\)/);
  assert.match(res.stdout, / 0  join/);
  assert.match(res.stdout, / 1  wait 500ms/);
  assert.match(res.stdout, / 2  chat "\/plugins"/);
  assert.match(res.stdout, / 3  expect chat contains "PlugTest"/);
  assert.match(res.stdout, /fail-demo/);
});

test('list --json returns a structured tree and exits 1 on invalid files', async () => {
  const ok = await runCli(['list', '--json', 'examples/join-and-chat.plugtest.json']);
  assert.equal(ok.code, 0);
  const parsed = parseJsonOnly(ok.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.tests[0].name, 'join-and-chat');
  assert.equal(parsed.tests[0].steps.length, 5);
  assert.equal(parsed.tests[0].steps[0].label, 'join');

  const dir = makeTempDir();
  try {
    const bad = path.join(dir, 'bad.plugtest.json');
    fs.writeFileSync(bad, JSON.stringify({ name: 'x', server: { command: 'a' }, steps: [] }));
    const res = await runCli(['list', '--json', bad]);
    assert.equal(res.code, 1);
    const out = parseJsonOnly(res.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.tests[0].ok, false);
    assert.ok(out.tests[0].errors.length > 0);
  } finally {
    rmDir(dir);
  }
});

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

test('run passes the passing example and exits 0', async () => {
  const res = await runCli(['run', 'examples/join-and-chat.plugtest.json']);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /PASS\s+join-and-chat/);
  assert.match(res.stdout, /5\/5 steps/);
  assert.match(res.stdout, /Summary: 1 test, 1 passed, 0 failed/);
});

test('run fails the failing example with step index + expected/actual and exits 1', async () => {
  const res = await runCli(['run', 'examples/fail.plugtest.json']);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /FAIL\s+fail-demo/);
  assert.match(res.stdout, /Failure at step 2/);
  assert.match(res.stdout, /expected: chat contains "NotInstalledPlugin"/);
  assert.match(res.stdout, /actual:\s+last 3 chat line\(s\):/);
  assert.match(res.stdout, /\[FAIL\] #2/);
  assert.match(res.stdout, /\[SKIP\] #3/);
  assert.match(res.stdout, /Summary: 1 test, 0 passed, 1 failed/);
});

test('run --json prints pure JSON for a mixed run and exits 1', async () => {
  const res = await runCli(['run', '--json', 'examples/join-and-chat.plugtest.json', 'examples/fail.plugtest.json']);
  assert.equal(res.code, 1);
  assert.equal(res.stderr, '');
  const parsed = parseJsonOnly(res.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.backend, 'mock');
  assert.equal(parsed.total, 2);
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.tests[0].name, 'join-and-chat');
  assert.equal(parsed.tests[0].ok, true);
  assert.equal(parsed.tests[1].name, 'fail-demo');
  assert.equal(parsed.tests[1].failure.stepIndex, 2);
  assert.equal(parsed.tests[1].failure.expected, 'chat contains "NotInstalledPlugin"');
  assert.match(parsed.tests[1].failure.actual, /Plugins \(1\): PlugTest v0\.1\.0/);
  assert.equal(parsed.report, null);
});

test('run with an invalid file exits 1 and reports explicit error paths', async () => {
  const dir = makeTempDir();
  try {
    const bad = path.join(dir, 'bad.plugtest.json');
    fs.writeFileSync(bad, JSON.stringify({ name: 'bad', server: { command: 'java -jar x' }, steps: [{ do: 'chat' }] }));
    const human = await runCli(['run', 'examples/join-and-chat.plugtest.json', bad]);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /Invalid test file/);
    assert.match(human.stderr, /steps\[0\]\.text/);
    assert.equal(human.stdout.includes('PASS'), false);

    const json = await runCli(['run', '--json', bad]);
    assert.equal(json.code, 1);
    assert.equal(json.stderr, '');
    const parsed = parseJsonOnly(json.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.invalid[0].errors[0].path, 'steps[0].text');
  } finally {
    rmDir(dir);
  }
});

test('run --backend spawn without a real server reports a setup failure with exit 1', async () => {
  // Uses the mock-friendly example under the spawn backend: spawning "java -jar server.jar nogui"
  // would try to start a real process, so stub runTests via deps instead to assert CLI wiring.
  const seen = [];
  const res = await runCli(
    ['run', '--backend', 'spawn', '--timeout', '1234', '--json', 'examples/join-and-chat.plugtest.json'],
    {
      deps: {
        runTests: async (entries, options) => {
          seen.push({ entries, options });
          return {
            ok: false,
            total: 1,
            passed: 0,
            failed: 1,
            durationMs: 12,
            tests: [
              {
                name: entries[0].test.name,
                ok: false,
                backend: 'spawn',
                passed: 0,
                failed: 0,
                steps: [],
                failure: {
                  phase: 'setup',
                  stepIndex: null,
                  label: 'start server',
                  expected: 'server output matches /Done/ within 1234ms',
                  actual: 'timed out after 1234ms',
                  message: 'Server did not become ready within 1234ms',
                },
                transcript: { chat: [], console: [], errors: [] },
              },
            ],
          };
        },
      },
    },
  );
  assert.equal(res.code, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].options.backend, 'spawn');
  assert.equal(seen[0].options.timeoutMs, 1234);
  const parsed = parseJsonOnly(res.stdout);
  assert.equal(parsed.backend, 'spawn');
  assert.equal(parsed.tests[0].failure.phase, 'setup');
});

test('run passes spawnImpl and botRunner-able options through deps', async () => {
  let received;
  const fakeSpawn = () => {};
  const res = await runCli(['run', 'examples/join-and-chat.plugtest.json', '--json'], {
    deps: {
      spawnImpl: fakeSpawn,
      runTests: async (entries, options) => {
        received = options;
        return { ok: true, total: 1, passed: 1, failed: 0, durationMs: 1, tests: [{ name: 'x', ok: true, steps: [], passed: 0, failed: 0 }] };
      },
    },
  });
  assert.equal(res.code, 0);
  assert.equal(received.spawnImpl, fakeSpawn);
  assert.equal(received.backend, 'mock');
});

test('run --report writes Markdown by default and JSON for .json files', async () => {
  const dir = makeTempDir();
  try {
    const mdFile = path.join(dir, 'nested', 'out.md');
    const res = await runCli(['run', '--report', mdFile, 'examples/fail.plugtest.json']);
    assert.equal(res.code, 1);
    assert.match(res.stdout, new RegExp(`Report written to .*out\\.md \\(markdown\\)`));
    const md = fs.readFileSync(mdFile, 'utf8');
    assert.match(md, /^# PlugTest Report/);
    assert.match(md, /\*\*Location:\*\* Step 2/);
    assert.match(md, /chat contains "NotInstalledPlugin"/);

    const jsonFile = path.join(dir, 'out.json');
    const res2 = await runCli(['run', '--report', jsonFile, '--json', 'examples/join-and-chat.plugtest.json']);
    assert.equal(res2.code, 0);
    const out = parseJsonOnly(res2.stdout);
    assert.deepEqual(out.report.format, 'json');
    assert.equal(out.report.file, path.resolve(jsonFile));
    const report = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.tests[0].name, 'join-and-chat');
  } finally {
    rmDir(dir);
  }
});

test('run --report on a usage-level failure still exits 1 and leaves no file', async () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'missing.plugtest.json');
    const res = await runCli(['run', '--report', path.join(dir, 'r.md'), file]);
    assert.equal(res.code, 2);
    assert.equal(fs.existsSync(path.join(dir, 'r.md')), false);
  } finally {
    rmDir(dir);
  }
});

/* ------------------------------------------------------------------ */
/* init                                                                */
/* ------------------------------------------------------------------ */

test('init creates a starter example and README, is idempotent, and the starter validates + runs', async () => {
  const dir = makeTempDir();
  try {
    const target = path.join(dir, 'starter');
    const first = await runCli(['init', target]);
    assert.equal(first.code, 0);
    assert.match(first.stdout, /Initialized PlugTest starter/);
    const example = path.join(target, 'example.plugtest.json');
    const readme = path.join(target, 'README.md');
    assert.equal(fs.existsSync(example), true);
    assert.equal(fs.existsSync(readme), true);
    assert.match(fs.readFileSync(readme, 'utf8'), /plugtest run/);

    const second = await runCli(['init', target, '--json']);
    assert.equal(second.code, 0);
    const parsed = parseJsonOnly(second.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.files.map((f) => f.action), ['exists', 'exists']);

    const validated = await runCli(['validate', example]);
    assert.equal(validated.code, 0, validated.stdout);
    const run = await runCli(['run', '--json', example]);
    assert.equal(run.code, 0, run.stdout);
    assert.equal(parseJsonOnly(run.stdout).ok, true);
  } finally {
    rmDir(dir);
  }
});

test('init appends a snippet to an existing README that lacks one', async () => {
  const dir = makeTempDir();
  try {
    const readme = path.join(dir, 'README.md');
    fs.writeFileSync(readme, '# My Plugin\n');
    const res = await runCli(['init', dir, '--json']);
    assert.equal(res.code, 0);
    const parsed = parseJsonOnly(res.stdout);
    const actions = Object.fromEntries(parsed.files.map((f) => [path.basename(f.file), f.action]));
    assert.equal(actions['README.md'], 'updated');
    const text = fs.readFileSync(readme, 'utf8');
    assert.match(text, /^# My Plugin\n/);
    assert.match(text, /plugtest run/);
  } finally {
    rmDir(dir);
  }
});

test('init rejects a file path as the directory with exit 2', async () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'plain.txt');
    fs.writeFileSync(file, 'x');
    const res = await runCli(['init', file]);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /Not a directory/);
  } finally {
    rmDir(dir);
  }
});

/* ------------------------------------------------------------------ */
/* mcp command wiring + real binary smoke test                         */
/* ------------------------------------------------------------------ */

test('mcp dispatches to startMcpServer from deps', async () => {
  let started = false;
  const res = await runCli(['mcp'], {
    deps: {
      startMcpServer: async () => {
        started = true;
      },
    },
  });
  assert.equal(res.code, 0);
  assert.equal(started, true);
});

test('the real binary exits 0 for a passing example, 1 for a failing one', async () => {
  const pass = await runBin(['run', 'examples/join-and-chat.plugtest.json', '--json']);
  assert.equal(pass.code, 0, pass.stderr);
  const parsed = parseJsonOnly(pass.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(pass.stderr, '');

  const fail = await runBin(['run', 'examples/fail.plugtest.json', '--json']);
  assert.equal(fail.code, 1);
  assert.equal(parseJsonOnly(fail.stdout).ok, false);

  const usage = await runBin(['definitely-not-a-command']);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /Unknown command/);
});
