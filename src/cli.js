/**
 * PlugTest CLI: hand-written argument parsing, human/JSON output and exit codes.
 *
 * Commands:
 *   plugtest run <files...> [--json] [--backend mock|spawn] [--timeout <ms>] [--report <file>]
 *   plugtest list <files...> [--json]
 *   plugtest validate <files...> [--json]
 *   plugtest init <dir> [--json]
 *   plugtest mcp
 *   plugtest --help | -h
 *   plugtest --version | -v
 *
 * Exit codes: 0 all pass / success, 1 any test or validation failure, 2 usage error.
 * With `--json`, stdout receives only JSON; diagnostics go to stderr.
 *
 * Core modules are loaded lazily inside each command handler and can be
 * replaced for tests through `main(argv, { stdout, stderr, cwd, env, isTTY, deps })`
 * where `deps` may provide `runTests`, `startMcpServer`, `loadTestFile`, `spawnImpl`.
 */

import fs from 'node:fs';
import path from 'node:path';

const FALLBACK_VERSION = '0.0.0';
const DEFAULT_BACKEND = 'mock';
const DEFAULT_TIMEOUT_MS = 60000;

const COMMAND_OPTIONS = {
  run: { json: 'bool', backend: 'value', timeout: 'value', report: 'value' },
  list: { json: 'bool' },
  validate: { json: 'bool' },
  init: { json: 'bool' },
  mcp: {},
};

class UsageError extends Error {
  /**
   * @param {string} message
   * @param {string} [hint]
   */
  constructor(message, hint = "Run 'plugtest --help' for usage.") {
    super(message);
    this.name = 'UsageError';
    this.hint = hint;
  }
}

function hintFor(command) {
  return `Run 'plugtest ${command} --help' for usage.`;
}

let cachedVersion = null;

/** Read the CLI version from package.json (falls back to 0.0.0). */
function readVersion() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = JSON.parse(raw)?.version;
    cachedVersion = typeof version === 'string' && version.length > 0 ? version : FALLBACK_VERSION;
  } catch {
    cachedVersion = FALLBACK_VERSION;
  }
  return cachedVersion;
}

/**
 * Parse argv into a help/version action or a normalized command object.
 * Supports `--key value`, `--key=value`, `--flag`, `-h`, `-v` and `--`.
 * @param {string[]} argv
 */
function parseCli(argv) {
  const version = readVersion();
  if (argv.length === 0) throw new UsageError('Missing command.');

  const first = argv[0];
  if (first === '-h' || first === '--help') return { kind: 'help', text: generalHelp(version) };
  if (first === '-v' || first === '--version') return { kind: 'version', text: version };
  if (first === 'help') {
    const target = argv[1];
    if (!target || target === '-h' || target === '--help') {
      return { kind: 'help', text: generalHelp(version) };
    }
    if (Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, target)) {
      return { kind: 'help', text: commandHelp(target, version) };
    }
    throw new UsageError(`Unknown command: '${target}'.`);
  }
  if (first.startsWith('-')) throw new UsageError(`Unknown option: ${first}.`);
  if (!Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, first)) {
    throw new UsageError(`Unknown command: '${first}'.`);
  }

  const command = first;
  const spec = COMMAND_OPTIONS[command];
  const hint = hintFor(command);
  /** @type {Record<string, string | true>} */
  const values = {};
  /** @type {string[]} */
  const positionals = [];
  let endOfOptions = false;

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfOptions = true;
      continue;
    }
    if (token === '-h' || token === '--help') {
      return { kind: 'help', text: commandHelp(command, version) };
    }
    if (token === '-v' || token === '--version') {
      return { kind: 'version', text: version };
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const inline = eq === -1 ? undefined : token.slice(eq + 1);
      const kind = Object.prototype.hasOwnProperty.call(spec, name) ? spec[name] : null;
      if (!kind) {
        throw new UsageError(`Unknown option for '${command}': --${name}.`, hint);
      }
      if (kind === 'bool') {
        if (inline !== undefined) {
          throw new UsageError(`Option --${name} does not take a value.`, hint);
        }
        values[name] = true;
      } else {
        let value;
        if (inline !== undefined) {
          value = inline;
        } else {
          const next = argv[i + 1];
          if (next === undefined || (next.length > 1 && next.startsWith('-'))) {
            throw new UsageError(`Option --${name} requires a value.`, hint);
          }
          value = next;
          i += 1;
        }
        if (value === '') {
          throw new UsageError(`Option --${name} requires a non-empty value.`, hint);
        }
        values[name] = value;
      }
      continue;
    }
    if (token.length > 1 && token.startsWith('-')) {
      throw new UsageError(`Unknown option for '${command}': ${token}.`, hint);
    }
    positionals.push(token);
  }

  if (command === 'mcp') {
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected argument: '${positionals[0]}'.`, hint);
    }
    return { kind: 'run', command, json: false };
  }

  if (positionals.length === 0 || positionals[0].trim() === '') {
    throw new UsageError('Missing required argument.', hint);
  }
  for (const positional of positionals) {
    if (positional.trim() === '') throw new UsageError('Arguments must not be empty strings.', hint);
  }

  const json = values.json === true;
  if (command === 'init') {
    if (positionals.length > 1) throw new UsageError(`Unexpected argument: '${positionals[1]}'.`, hint);
    return { kind: 'run', command, dirArg: positionals[0], json };
  }

  if (command === 'run') {
    let backend = DEFAULT_BACKEND;
    if (values.backend !== undefined) {
      backend = String(values.backend);
      if (backend !== 'mock' && backend !== 'spawn') {
        throw new UsageError(`Invalid --backend: '${backend}' (expected "mock" or "spawn").`, hint);
      }
    }
    let timeoutMs = null;
    if (values.timeout !== undefined) {
      const raw = String(values.timeout).trim();
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n <= 0) {
        throw new UsageError(`Invalid --timeout: '${values.timeout}' (expected a positive integer of milliseconds).`, hint);
      }
      timeoutMs = n;
    }
    const report = values.report !== undefined ? String(values.report) : null;
    if (report !== null && report.trim() === '') {
      throw new UsageError('Option --report requires a non-empty file path.', hint);
    }
    return { kind: 'run', command, files: positionals, json, backend, timeoutMs, report };
  }

  return { kind: 'run', command, files: positionals, json };
}

/**
 * Run the PlugTest CLI.
 * @param {string[]} argv arguments after the binary name (process.argv.slice(2))
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, cwd?: string, env?: NodeJS.ProcessEnv, isTTY?: boolean, deps?: Record<string, any> }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = [], io = {}) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const cwd = io?.cwd ?? process.cwd();
  const env = io?.env ?? process.env;
  const isTTY = io?.isTTY !== undefined ? io.isTTY === true : stdout?.isTTY === true;
  const deps = io?.deps ?? {};
  const ctx = { stdout, stderr, cwd, env, isTTY, deps };
  const jsonRequested = args.includes('--json');

  try {
    const parsed = parseCli(args);
    if (parsed.kind === 'help') {
      stdout.write(ensureNewline(parsed.text));
      return 0;
    }
    if (parsed.kind === 'version') {
      stdout.write(`${parsed.text}\n`);
      return 0;
    }
    switch (parsed.command) {
      case 'mcp':
        return await runMcp(parsed, ctx);
      case 'run':
        return await runRun(parsed, ctx);
      case 'list':
        return await runList(parsed, ctx);
      case 'validate':
        return await runValidate(parsed, ctx);
      case 'init':
        return await runInit(parsed, ctx);
      default:
        throw new UsageError(`Unknown command: '${parsed.command}'.`);
    }
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    if (err instanceof UsageError) {
      stderr.write(`Error: ${message}\n${err.hint}\n`);
      if (jsonRequested) writeJson(stdout, { ok: false, error: message });
      return 2;
    }
    stderr.write(`Error: ${message}\n`);
    if (jsonRequested) writeJson(stdout, { ok: false, error: message });
    return 1;
  }
}

/* ------------------------------------------------------------------ */
/* Command handlers                                                    */
/* ------------------------------------------------------------------ */

async function runMcp(_parsed, ctx) {
  const startMcpServer = ctx.deps.startMcpServer ?? (await import('./mcp/server.js')).startMcpServer;
  await startMcpServer();
  return 0;
}

async function resolveFiles(ctx, files) {
  const dsl = ctx.deps.dsl ?? (await import('./core/dsl.js'));
  const resolved = [];
  for (const file of files) {
    const abs = path.resolve(ctx.cwd, file);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new UsageError(`Test file not found: ${file}`);
    }
    if (!stat.isFile()) throw new UsageError(`Not a file: ${file}`);
    resolved.push({ arg: file, abs });
  }
  return { dsl, resolved };
}

async function runValidate(parsed, ctx) {
  const { dsl, resolved } = await resolveFiles(ctx, parsed.files);
  const loadTestFile = ctx.deps.loadTestFile ?? dsl.loadTestFile;
  const results = resolved.map(({ arg, abs }) => {
    try {
      const test = loadTestFile(abs);
      return { file: arg, ok: true, name: test.name, stepCount: test.steps.length, errors: [] };
    } catch (err) {
      return {
        file: arg,
        ok: false,
        name: null,
        stepCount: null,
        errors: dsl.errorsOf(err),
        message: err && typeof err.message === 'string' ? err.message : String(err),
      };
    }
  });
  const ok = results.every((r) => r.ok);

  if (parsed.json) {
    writeJson(ctx.stdout, { ok, results });
  } else {
    const lines = [];
    for (const result of results) {
      if (result.ok) {
        lines.push(`OK    ${result.file}  (${result.name}, ${result.stepCount} step${result.stepCount === 1 ? '' : 's'})`);
      } else {
        lines.push(`FAIL  ${result.file}`);
        for (const error of result.errors) {
          lines.push(`      ${error.path}: ${error.message}`);
        }
      }
    }
    lines.push('');
    ctx.stdout.write(lines.join('\n'));
  }
  return ok ? 0 : 1;
}

async function runList(parsed, ctx) {
  const { dsl, resolved } = await resolveFiles(ctx, parsed.files);
  const loadTestFile = ctx.deps.loadTestFile ?? dsl.loadTestFile;
  const results = [];
  for (const { arg, abs } of resolved) {
    try {
      const test = loadTestFile(abs);
      results.push({
        file: arg,
        ok: true,
        name: test.name,
        description: test.description ?? null,
        steps: test.steps.map((step, index) => ({ index, label: dsl.describeStep(step), step })),
        errors: [],
      });
    } catch (err) {
      results.push({
        file: arg,
        ok: false,
        name: null,
        description: null,
        steps: [],
        errors: dsl.errorsOf(err),
        message: err && typeof err.message === 'string' ? err.message : String(err),
      });
    }
  }
  const ok = results.every((r) => r.ok);

  if (parsed.json) {
    writeJson(ctx.stdout, { ok, tests: results });
  } else {
    const lines = [];
    results.forEach((result, i) => {
      if (i > 0) lines.push('');
      if (!result.ok) {
        lines.push(`INVALID  ${result.file}`);
        for (const error of result.errors) lines.push(`  ${error.path}: ${error.message}`);
        return;
      }
      const detail = result.description ? ` - ${result.description}` : '';
      lines.push(`${result.name}  (${result.file})${detail}`);
      for (const item of result.steps) {
        lines.push(`  ${String(item.index).padStart(2, ' ')}  ${item.label}`);
      }
    });
    if (lines.length > 0) lines.push('');
    ctx.stdout.write(lines.join('\n'));
  }
  return ok ? 0 : 1;
}

async function runRun(parsed, ctx) {
  const { dsl, resolved } = await resolveFiles(ctx, parsed.files);
  const loadTestFile = ctx.deps.loadTestFile ?? dsl.loadTestFile;

  // Validate every file first: invalid DSL is a failure (exit 1) with explicit
  // error paths, and nothing is started when a file is broken.
  const invalid = [];
  const entries = [];
  for (const { arg, abs } of resolved) {
    try {
      entries.push({ file: arg, test: loadTestFile(abs) });
    } catch (err) {
      invalid.push({ file: arg, errors: dsl.errorsOf(err), message: err && typeof err.message === 'string' ? err.message : String(err) });
    }
  }
  if (invalid.length > 0) {
    const message = `Invalid test file${invalid.length === 1 ? '' : 's'}: ${invalid.map((item) => item.file).join(', ')}`;
    if (parsed.json) {
      writeJson(ctx.stdout, { ok: false, error: message, invalid });
    } else {
      ctx.stderr.write(`Error: ${message}\n`);
      for (const item of invalid) {
        for (const error of item.errors) ctx.stderr.write(`  ${item.file}: ${error.path}: ${error.message}\n`);
      }
    }
    return 1;
  }

  const runTests = ctx.deps.runTests ?? (await import('./core/runner.js')).runTests;
  const report = ctx.deps.report ?? (await import('./core/report.js'));
  const options = {
    backend: parsed.backend,
    cwd: ctx.cwd,
    env: ctx.env,
  };
  if (parsed.timeoutMs !== null) options.timeoutMs = parsed.timeoutMs;
  if (ctx.deps.spawnImpl !== undefined) options.spawnImpl = ctx.deps.spawnImpl;

  const summary = await runTests(entries, options);
  if (!summary || typeof summary !== 'object') throw new Error('runTests returned no result');

  let reportInfo = null;
  if (parsed.report !== null) {
    reportInfo = writeReportFile(report, parsed.report, summary, ctx);
  }

  if (parsed.json) {
    const payload = {
      ok: summary.ok === true,
      tool: { name: 'plugtest', version: readVersion() },
      backend: parsed.backend,
      total: summary.total,
      passed: summary.passed,
      failed: summary.failed,
      durationMs: summary.durationMs,
      tests: summary.tests,
      report: reportInfo,
    };
    writeJson(ctx.stdout, payload);
  } else {
    ctx.stdout.write(formatRunOutput(summary, { backend: parsed.backend, version: readVersion(), reportInfo }));
  }
  return summary.ok === true ? 0 : 1;
}

function writeReportFile(report, reportPath, summary, ctx) {
  try {
    const info = report.writeReport(reportPath, summary, { cwd: ctx.cwd });
    return { file: info.file, format: info.format };
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    const wrapped = new Error(`Could not write report to ${reportPath}: ${message}`);
    wrapped.code = 'report-write';
    throw wrapped;
  }
}

async function runInit(parsed, ctx) {
  const dir = path.resolve(ctx.cwd, parsed.dirArg);
  const created = [];
  let stat = null;
  try {
    stat = fs.statSync(dir);
  } catch {
    stat = null;
  }
  if (stat && !stat.isDirectory()) throw new UsageError(`Not a directory: ${parsed.dirArg}`);
  if (!stat) {
    fs.mkdirSync(dir, { recursive: true });
    created.push({ file: dir, action: 'mkdir' });
  }

  const examplePath = path.join(dir, 'example.plugtest.json');
  const example = `${JSON.stringify(STARTER_TEST, null, 2)}\n`;
  if (fs.existsSync(examplePath)) {
    created.push({ file: examplePath, action: 'exists' });
  } else {
    fs.writeFileSync(examplePath, example, 'utf8');
    created.push({ file: examplePath, action: 'created' });
  }

  const readmePath = path.join(dir, 'README.md');
  const marker = 'plugtest run';
  let readmeAction;
  if (fs.existsSync(readmePath)) {
    const current = fs.readFileSync(readmePath, 'utf8');
    if (current.includes(marker)) {
      readmeAction = 'exists';
    } else {
      fs.writeFileSync(readmePath, `${current.replace(/\n*$/, '\n\n')}${README_SNIPPET}`, 'utf8');
      readmeAction = 'updated';
    }
  } else {
    fs.writeFileSync(readmePath, `# PlugTest starter\n\n${README_SNIPPET}`, 'utf8');
    readmeAction = 'created';
  }
  created.push({ file: readmePath, action: readmeAction });

  if (parsed.json) {
    writeJson(ctx.stdout, { ok: true, dir, files: created });
  } else {
    const lines = [`Initialized PlugTest starter in ${dir}`];
    for (const item of created) {
      const label = item.action === 'mkdir' ? 'created directory' : item.action === 'exists' ? 'kept (already exists)' : item.action === 'updated' ? 'appended snippet' : 'created';
      lines.push(`  ${label}: ${path.relative(ctx.cwd, item.file) || item.file}`);
    }
    lines.push('');
    lines.push(`Next: plugtest validate ${path.relative(ctx.cwd, examplePath) || examplePath}`);
    lines.push(`      plugtest run ${path.relative(ctx.cwd, examplePath) || examplePath}`);
    lines.push('');
    ctx.stdout.write(lines.join('\n'));
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* Output formatting                                                   */
/* ------------------------------------------------------------------ */

function formatRunOutput(summary, { backend, version, reportInfo }) {
  const lines = [];
  lines.push(`plugtest ${version}  (backend: ${backend})`);
  lines.push('');

  for (const result of summary.tests) {
    const total = Array.isArray(result.steps) ? result.steps.length : 0;
    const status = result.ok ? 'PASS' : 'FAIL';
    const duration = formatMs(result.durationMs);
    const where = result.file ? `  ${result.file}` : '';
    lines.push(`${status}  ${result.name}${where}  ${result.passed}/${total} steps  ${duration}`);

    if (!result.ok && result.failure) {
      const failure = result.failure;
      if (failure.phase === 'setup') {
        lines.push(`      Failure in setup (server start / readiness)`);
      } else {
        lines.push(`      Failure at step ${failure.stepIndex} — ${failure.label}`);
      }
      lines.push(`        expected: ${indentBlock(String(failure.expected ?? failure.message ?? ''))}`);
      lines.push(`        actual:   ${indentBlock(String(failure.actual ?? failure.message ?? ''))}`);
    }
    if (!result.ok && Array.isArray(result.steps)) {
      for (const step of result.steps) {
        const stepStatus = step.ok ? 'PASS' : step.skipped ? 'SKIP' : 'FAIL';
        lines.push(`      [${stepStatus}] #${step.index} ${step.label} (${formatMs(step.durationMs)})`);
      }
    }
  }

  lines.push('');
  lines.push(
    `Summary: ${summary.total} test${summary.total === 1 ? '' : 's'}, ${summary.passed} passed, ${summary.failed} failed (${formatMs(summary.durationMs)})`,
  );
  if (reportInfo) {
    lines.push(`Report written to ${reportInfo.file} (${reportInfo.format})`);
  }
  lines.push('');
  return lines.join('\n');
}

function indentBlock(text, indent = '                  ') {
  const rows = String(text).replace(/\r/g, '').split('\n');
  return rows.map((row, i) => (i === 0 ? row : `${indent}${row}`)).join('\n');
}

function formatMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '-';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(2)}s`;
}

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function ensureNewline(text) {
  const value = String(text);
  return value.endsWith('\n') ? value : `${value}\n`;
}

function writeJson(stream, value) {
  const text = JSON.stringify(value === undefined ? null : value, null, 2);
  stream.write(`${text}\n`);
}

function padRight(text, width) {
  return String(text).padEnd(width, ' ');
}

/* ------------------------------------------------------------------ */
/* Help text                                                           */
/* ------------------------------------------------------------------ */

const STARTER_TEST = {
  name: 'example',
  server: {
    command: 'java -jar server.jar nogui',
    readyRegex: 'Done \\(.*\\)! For help',
    timeoutMs: 60000,
  },
  bot: { username: 'TestBot', host: '127.0.0.1', port: 25565 },
  steps: [
    { do: 'join' },
    { do: 'chat', text: '/plugins' },
    { expect: 'chat', contains: 'PlugTest' },
    { expect: 'noError' },
  ],
};

const README_SNIPPET = `## PlugTest

End-to-end plugin tests against a real Paper server, driven by a JSON DSL.

\`\`\`bash
# offline mock backend (no server needed)
plugtest run example.plugtest.json

# validate / list steps
plugtest validate example.plugtest.json
plugtest list example.plugtest.json
\`\`\`

DSL steps: \`join\`, \`chat\`, \`wait\`, \`command\`, \`quit\`.
Expectations: \`chat\` (contains/regex), \`console\` (contains/regex), \`noError\`, \`playerCount\` (gte/eq).

See the PlugTest README for the real-server wiring (\`--backend spawn\`) and bot runner protocol.
`;

function generalHelp(version) {
  return `plugtest ${version} - end-to-end tests for Paper plugins against a real server

Usage:
  plugtest run <files...> [--json] [--backend mock|spawn] [--timeout <ms>] [--report <file>]
  plugtest list <files...> [--json]
  plugtest validate <files...> [--json]
  plugtest init <dir> [--json]
  plugtest mcp
  plugtest --help | -h
  plugtest --version | -v

Commands:
  run       Run tests against the mock backend (default) or a real server (--backend spawn)
  list      List test names and their steps
  validate  Schema-check test files and print exact error paths
  init      Write a starter example.plugtest.json + README snippet into <dir>
  mcp       Start the stdio MCP server (newline-delimited JSON-RPC 2.0)

Options:
  --json               Print pure JSON to stdout (diagnostics go to stderr)
  --backend <name>     run: "mock" (default, offline) or "spawn" (real server process)
  --timeout <ms>       run: server ready timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS})
  --report <file>      run: write a report; .json -> JSON, anything else -> Markdown
  -h, --help           Show help
  -v, --version        Show version

Exit codes: 0 all pass / success, 1 any test or validation failure, 2 usage error.
`;
}

const COMMAND_HELP = {
  run: {
    summary: 'Run PlugTest files against the mock backend or a real server.',
    usage: 'plugtest run <files...> [--json] [--backend mock|spawn] [--timeout <ms>] [--report <file>]',
    options: [
      ['--json', 'Print the run summary as pure JSON to stdout'],
      ['--backend <name>', 'mock (default, deterministic, offline) or spawn (real server process)'],
      ['--timeout <ms>', `Override the server ready timeout (default from test or ${DEFAULT_TIMEOUT_MS})`],
      ['--report <file>', 'Write a report to <file> (.json -> JSON report, anything else -> Markdown)'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Exit code: 0 when every test passes, 1 when any test or file fails, 2 on usage errors.'],
  },
  list: {
    summary: 'List test names and steps without running anything.',
    usage: 'plugtest list <files...> [--json]',
    options: [
      ['--json', 'Print the list as pure JSON'],
      ['-h, --help', 'Show this help'],
    ],
    notes: [],
  },
  validate: {
    summary: 'Schema-check PlugTest files and print exact error paths.',
    usage: 'plugtest validate <files...> [--json]',
    options: [
      ['--json', 'Print validation results as pure JSON'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Exit code: 0 when all files are valid, 1 when any file is invalid, 2 on usage errors.'],
  },
  init: {
    summary: 'Write a starter example.plugtest.json and README snippet into a directory.',
    usage: 'plugtest init <dir> [--json]',
    options: [
      ['--json', 'Print the created files as pure JSON'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Existing files are never overwritten.'],
  },
  mcp: {
    summary: 'Start the PlugTest stdio MCP server (newline-delimited JSON-RPC 2.0).',
    usage: 'plugtest mcp',
    options: [['-h, --help', 'Show this help']],
    notes: [
      'Tools: plugtest_run, plugtest_validate, plugtest_list.',
      'stdout carries JSON-RPC messages only; logs go to stderr.',
    ],
  },
};

function commandHelp(command, version) {
  const info = COMMAND_HELP[command];
  const optionWidth = Math.max(...info.options.map(([flag]) => flag.length));
  const lines = [
    `plugtest ${command} - ${info.summary}`,
    '',
    'Usage:',
    `  ${info.usage}`,
    '',
    'Options:',
    ...info.options.map(([flag, desc]) => `  ${padRight(flag, optionWidth)}  ${desc}`),
  ];
  if (info.notes && info.notes.length > 0) {
    lines.push('', 'Notes:', ...info.notes.map((note) => `  ${note}`));
  }
  lines.push('', `plugtest ${version}`, '');
  return lines.join('\n');
}
