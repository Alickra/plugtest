/**
 * PlugTest runner: executes a validated test against a backend session.
 *
 * Execution model: fail-fast. Steps run in order; the first failing step stops
 * the test. Every step result records `{ index, kind, label, ok, durationMs,
 * error? }` and the run records `failure` with `stepIndex`, `expected` and a
 * short `actual` snippet for reports.
 *
 * Backends implement:
 *   createSession(test, options) -> Promise<Session>
 * Session API:
 *   join(), chat(text), command(text), quit() -> Promise<void>
 *   getChat() -> string[]
 *   getConsole() -> string[]
 *   getErrors() -> string[]
 *   getPlayerCount() -> number|null | Promise<number|null>
 *   close() -> Promise<void>
 */

import { describeStep } from './dsl.js';
import { createMockBackend } from './backend-mock.js';
import { createSpawnBackend } from './backend-spawn.js';

const SNIPPET_LINES = 8;
const SNIPPET_WIDTH = 240;

/**
 * Matches classic server/plugin error lines in console and chat:
 * `ERROR`/`SEVERE` log-level tokens, Java exception lines, and the vanilla
 * "Unknown command" reply. Case-sensitive on purpose so chat like
 * "zero errors" or "no error found" never triggers a false positive.
 */
const ERROR_LINE_PATTERN = /\b(?:ERROR|SEVERE)\b|Exception|Caused by:|Unknown command/;

function truncate(text, width = SNIPPET_WIDTH) {
  const value = String(text ?? '');
  return value.length > width ? `${value.slice(0, width - 3)}...` : value;
}

/**
 * Render a short transcript snippet for failure reports.
 * @param {string[]} lines
 * @param {{ empty?: string, max?: number }} [opts]
 */
export function snippetLines(lines, opts = {}) {
  const list = Array.isArray(lines) ? lines : [];
  const max = opts.max ?? SNIPPET_LINES;
  if (list.length === 0) return opts.empty ?? '(no output captured)';
  const shown = list.slice(-max).map((line) => truncate(line, SNIPPET_WIDTH));
  const omitted = list.length - shown.length;
  const prefix = omitted > 0 ? `... ${omitted} earlier line(s) omitted\n` : '';
  return `${prefix}${shown.join('\n')}`;
}

/**
 * Select a backend factory by name.
 * @param {'mock'|'spawn'} kind
 * @param {object} [options] backend defaults (cwd, env, spawnImpl, ...)
 */
export function createBackend(kind = 'mock', options = {}) {
  if (kind === 'mock' || kind === undefined || kind === null) return createMockBackend();
  if (kind === 'spawn') return createSpawnBackend(options);
  throw new Error(`Unknown backend: ${kind} (expected "mock" or "spawn")`);
}

/** Failure record for a step assertion. */
function stepFailure(stepIndex, step, { expected, actual, message }) {
  return {
    phase: 'step',
    stepIndex,
    label: describeStep(step),
    expected: expected ?? null,
    actual: actual ?? null,
    message: message ?? `Step ${stepIndex} failed: ${describeStep(step)}`,
  };
}

function setupFailure(err) {
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  return {
    phase: 'setup',
    stepIndex: null,
    label: 'start server',
    expected: err && err.expected !== undefined ? err.expected : 'server starts and becomes ready',
    actual: err && err.actual !== undefined ? err.actual : message,
    message,
  };
}

function normalizeErrorPayload(err, fallbackExpected, fallbackActual) {
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  return {
    expected: err && err.expected !== undefined && err.expected !== null ? err.expected : fallbackExpected,
    actual: err && err.actual !== undefined && err.actual !== null ? err.actual : fallbackActual ?? message,
    message,
  };
}

/**
 * Evaluate one expectation step against the live session.
 * Returns `{ expected, actual, message }` on failure, or null when it passes.
 */
async function evaluateExpectation(step, session) {
  const kind = step.expect;

  if (kind === 'chat' || kind === 'console') {
    const lines = kind === 'chat' ? session.getChat() : session.getConsole();
    const source = Array.isArray(lines) ? lines : [];
    const checks = [];
    if (step.contains !== undefined) checks.push({ type: 'contains', value: step.contains });
    if (step.regex !== undefined) checks.push({ type: 'regex', value: step.regex });

    for (const check of checks) {
      if (check.type === 'contains') {
        const hit = source.find((line) => String(line).includes(check.value));
        if (hit === undefined) {
          return {
            expected: `${kind} contains "${check.value}"`,
            actual:
              source.length === 0
                ? `no ${kind} output captured`
                : `last ${Math.min(source.length, SNIPPET_LINES)} ${kind} line(s):\n${snippetLines(source)}`,
            message: `expected ${kind} to contain "${check.value}" but it did not`,
          };
        }
      } else {
        let re;
        try {
          re = new RegExp(check.value);
        } catch (err) {
          return {
            expected: `${kind} matches regex /${check.value}/`,
            actual: `invalid regex: ${err && err.message ? err.message : String(err)}`,
            message: `invalid regex in expectation: /${check.value}/`,
          };
        }
        const hit = source.find((line) => re.test(String(line)));
        if (hit === undefined) {
          return {
            expected: `${kind} matches regex /${check.value}/`,
            actual:
              source.length === 0
                ? `no ${kind} output captured`
                : `last ${Math.min(source.length, SNIPPET_LINES)} ${kind} line(s):\n${snippetLines(source)}`,
            message: `expected ${kind} to match /${check.value}/ but it did not`,
          };
        }
      }
    }
    return null;
  }

  if (kind === 'noError') {
    const transportErrors = Array.isArray(session.getErrors()) ? session.getErrors() : [];
    const chatLines = Array.isArray(session.getChat()) ? session.getChat() : [];
    const consoleLines = Array.isArray(session.getConsole()) ? session.getConsole() : [];
    const flagged = [
      ...chatLines.filter((line) => ERROR_LINE_PATTERN.test(String(line))).map((line) => `chat: ${line}`),
      ...consoleLines.filter((line) => ERROR_LINE_PATTERN.test(String(line))).map((line) => `console: ${line}`),
      ...transportErrors.map((line) => `error: ${line}`),
    ];
    if (flagged.length > 0) {
      return {
        expected: 'no error lines in chat, console or backend errors',
        actual: `${flagged.length} error line(s):\n${snippetLines(flagged)}`,
        message: `expected no errors, found ${flagged.length}`,
      };
    }
    return null;
  }

  if (kind === 'playerCount') {
    let count;
    try {
      count = await session.getPlayerCount();
    } catch (err) {
      const detail = normalizeErrorPayload(err, 'player count available', undefined);
      return {
        expected: playerCountExpectation(step),
        actual: `player count unavailable: ${detail.actual}`,
        message: `could not read player count: ${detail.message}`,
      };
    }
    if (typeof count !== 'number' || !Number.isFinite(count)) {
      return {
        expected: playerCountExpectation(step),
        actual: `player count unavailable (got ${count === null ? 'null' : typeof count})`,
        message: 'player count is not available from this backend/session',
      };
    }
    const gteOk = step.gte === undefined || count >= step.gte;
    const eqOk = step.eq === undefined || count === step.eq;
    if (!gteOk || !eqOk) {
      return {
        expected: playerCountExpectation(step),
        actual: `playerCount = ${count}`,
        message: `expected playerCount ${playerCountExpectation(step).replace('playerCount ', '')} but got ${count}`,
      };
    }
    return null;
  }

  // Unreachable for validated tests; kept so hand-built tests fail loudly.
  return {
    expected: `known expectation "${kind}"`,
    actual: `unknown expectation "${kind}"`,
    message: `Unknown expectation: ${kind}`,
  };
}

function playerCountExpectation(step) {
  const parts = [];
  if (step.gte !== undefined) parts.push(`>= ${step.gte}`);
  if (step.eq !== undefined) parts.push(`== ${step.eq}`);
  return `playerCount ${parts.join(' and ')}`;
}

async function executeAction(step, session) {
  switch (step.do) {
    case 'join':
      await session.join();
      return null;
    case 'chat':
      await session.chat(step.text);
      return null;
    case 'wait':
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(step.ms) || 0)));
      return null;
    case 'command':
      await session.command(step.text);
      return null;
    case 'quit':
      await session.quit();
      return null;
    default:
      return {
        expected: `known action "${step.do}"`,
        actual: `unknown action "${step.do}"`,
        message: `Unknown action: ${step.do}`,
      };
  }
}

function stepKind(step) {
  return Object.prototype.hasOwnProperty.call(step, 'do') ? 'action' : 'expect';
}

/**
 * Whether the end-of-run transcript snapshot should actively ask the backend
 * for a player count. Only tests that reference playerCount need a live query;
 * everything else must not fail (or trigger bot startup) for a diagnostic.
 */
function needsPlayerCount(test, session) {
  if (session && session.kind === 'spawn') {
    const steps = Array.isArray(test?.steps) ? test.steps : [];
    return steps.some((step) => step && step.expect === 'playerCount');
  }
  return typeof session?.peekPlayerCount !== 'function';
}

/**
 * Run one already-validated test.
 *
 * @param {object} test normalized test (from validatePlugTest)
 * @param {object} [options]
 * @param {'mock'|'spawn'|{createSession: Function}} [options.backend='mock']
 * @param {number} [options.timeoutMs] server ready timeout override
 * @param {Function} [options.spawnImpl] injectable spawn for the spawn backend
 * @param {string} [options.cwd]
 * @param {object} [options.env]
 * @param {string|null} [options.file] source file path (recorded on the result)
 * @returns {Promise<object>} result
 */
export async function runTest(test, options = {}) {
  const started = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  const backendOption = options.backend ?? 'mock';
  const backend =
    typeof backendOption === 'object' && typeof backendOption.createSession === 'function'
      ? backendOption
      : createBackend(backendOption, {
          cwd: options.cwd,
          env: options.env,
          spawnImpl: options.spawnImpl,
          timeoutMs: options.timeoutMs,
        });

  const steps = Array.isArray(test?.steps) ? test.steps : [];
  const stepResults = [];
  let setupError = null;
  let failure = null;
  let session = null;

  const sessionOptions = {};
  if (options.timeoutMs !== undefined) sessionOptions.timeoutMs = options.timeoutMs;
  if (options.spawnImpl !== undefined) sessionOptions.spawnImpl = options.spawnImpl;
  if (options.cwd !== undefined) sessionOptions.cwd = options.cwd;
  if (options.env !== undefined) sessionOptions.env = options.env;
  if (options.botRunner !== undefined) sessionOptions.botRunner = options.botRunner;
  if (options.stopGraceMs !== undefined) sessionOptions.stopGraceMs = options.stopGraceMs;
  if (options.killGraceMs !== undefined) sessionOptions.killGraceMs = options.killGraceMs;
  if (options.giveUpMs !== undefined) sessionOptions.giveUpMs = options.giveUpMs;
  if (options.actionTimeoutMs !== undefined) sessionOptions.actionTimeoutMs = options.actionTimeoutMs;

  const setupStarted = performance.now();
  try {
    session = await backend.createSession(test, sessionOptions);
  } catch (err) {
    setupError = err;
    failure = setupFailure(err);
  }
  const setupDurationMs = Math.max(0, Math.round(performance.now() - setupStarted));

  const transcript = { chat: [], console: [], errors: [], playerCount: null };

  if (session) {
    let stoppedEarly = false;
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      const kind = stepKind(step);
      const label = describeStep(step);
      const stepStarted = performance.now();
      let problem = null;

      if (stoppedEarly) {
        stepResults.push({
          index,
          kind,
          label,
          step,
          ok: false,
          skipped: true,
          durationMs: 0,
          error: { message: 'skipped after an earlier step failed', expected: null, actual: null },
        });
        continue;
      }

      try {
        if (kind === 'action') {
          problem = await executeAction(step, session);
        } else {
          problem = await evaluateExpectation(step, session);
        }
      } catch (err) {
        const expected = kind === 'action' ? `action "${describeStep(step)}" succeeds` : `expectation "${label}" holds`;
        const payload = normalizeErrorPayload(err, expected, undefined);
        problem = {
          expected: payload.expected,
          actual: payload.actual,
          message: payload.message,
        };
      }

      const durationMs = Math.max(0, Math.round(performance.now() - stepStarted));
      if (problem) {
        stepResults.push({
          index,
          kind,
          label,
          step,
          ok: false,
          skipped: false,
          durationMs,
          error: problem,
        });
        if (!failure) failure = stepFailure(index, step, problem);
        stoppedEarly = true;
      } else {
        stepResults.push({
          index,
          kind,
          label,
          step,
          ok: true,
          skipped: false,
          durationMs,
          error: null,
        });
      }
    }

    // Snapshot the transcript BEFORE closing the session so late output from
    // shutdown (e.g. "Stopping the server") stays out of the report.
    try {
      transcript.chat = Array.isArray(session.getChat()) ? session.getChat().slice() : [];
      transcript.console = Array.isArray(session.getConsole()) ? session.getConsole().slice() : [];
      transcript.errors = Array.isArray(session.getErrors()) ? session.getErrors().slice() : [];
    } catch {
      // A backend that cannot report a transcript still yields a step report.
    }
    // Ask the backend (spawn queries the bot runner) only when the test is
    // about player counts or finish steps ran. Querying can fail on the spawn
    // backend when no bot runner is configured, which must not pollute a
    // pure console-only test.
    try {
      if (needsPlayerCount(test, session)) {
        const count = await session.getPlayerCount();
        transcript.playerCount = typeof count === 'number' && Number.isFinite(count) ? count : null;
      } else {
        const peek = typeof session.peekPlayerCount === 'function' ? session.peekPlayerCount() : session.getPlayerCount();
        transcript.playerCount = typeof peek === 'number' && Number.isFinite(peek) ? peek : null;
      }
    } catch {
      transcript.playerCount = null;
    }

    try {
      if (typeof session.close === 'function') await session.close();
    } catch {
      // Closing is best-effort; it must not turn a passing test into a failure.
    }
  }

  const passedSteps = stepResults.filter((s) => s.ok).length;
  const failedSteps = stepResults.filter((s) => !s.ok && s.skipped !== true).length;
  const ok = failure === null && setupError === null;

  return {
    name: test?.name ?? 'unnamed',
    file: options.file ?? null,
    ok,
    backend: typeof backend.kind === 'string' ? backend.kind : 'custom',
    durationMs: elapsed(),
    setup: {
      ok: setupError === null,
      durationMs: setupDurationMs,
      error:
        setupError === null
          ? null
          : {
              message: setupError.message ?? String(setupError),
              expected: failure?.expected ?? null,
              actual: failure?.actual ?? null,
            },
    },
    steps: stepResults,
    passed: passedSteps,
    failed: failedSteps,
    total: steps.length,
    failure: failure
      ? {
          phase: failure.phase,
          stepIndex: failure.stepIndex,
          label: failure.label,
          expected: failure.expected,
          actual: failure.actual,
          message: failure.message,
        }
      : null,
    transcript,
  };
}

/**
 * Run several validated tests sequentially. A failing test never stops the
 * remaining files: every entry is attempted so one report covers the whole run.
 * @param {Array<{ test: object, file?: string|null }>} entries
 * @param {object} [options] same options as runTest
 */
export async function runTests(entries, options = {}) {
  const started = performance.now();
  const results = [];
  for (const entry of entries) {
    const test = entry?.test ?? entry;
    const file = entry?.file ?? null;
    results.push(await runTest(test, { ...options, file }));
  }
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  return {
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    tests: results,
  };
}
