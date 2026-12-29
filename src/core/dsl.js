/**
 * PlugTest DSL: parsing, schema validation, and helpers.
 *
 * A test file is JSON matching:
 *   {
 *     name: string,
 *     server: { command: string, readyRegex?: string, timeoutMs?: number },
 *     bot: { username?: string, host?: string, port?: number },
 *     steps: Step[]
 *   }
 *
 * Steps (discriminated by `do` / `expect`):
 *   { do: "join" }
 *   { do: "chat", text: string }
 *   { do: "wait", ms: number }
 *   { do: "command", text: string }        // server console stdin
 *   { do: "quit" }
 *   { expect: "chat", contains?: string, regex?: string }
 *   { expect: "console", contains?: string, regex?: string }
 *   { expect: "noError" }
 *   { expect: "playerCount", gte?: number, eq?: number }
 *
 * Validation collects ALL errors with explicit JSON paths (e.g. `steps[3].contains`)
 * so users can fix a file in one pass.
 */

import fs from 'node:fs';
import path from 'node:path';

export const STEP_KINDS = ['join', 'chat', 'wait', 'command', 'quit'];
export const EXPECT_KINDS = ['chat', 'console', 'noError', 'playerCount'];

const MAX_ERRORS = 100;

export class DslError extends Error {
  /**
   * @param {Array<{ path: string, message: string }>} errors
   */
  constructor(errors) {
    const list = Array.isArray(errors) ? errors : [];
    const summary = list
      .slice(0, 3)
      .map((e) => `${e.path || '$'}: ${e.message}`)
      .join('; ');
    super(`Invalid PlugTest document${list.length ? `: ${summary}` : ''}`);
    this.name = 'DslError';
    this.code = 'invalid';
    this.errors = list;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** @param {unknown} value */
export function looksLikePlugTest(value) {
  return isPlainObject(value) && (Array.isArray(value.steps) || 'steps' in value);
}

/**
 * Parse JSON text with a helpful error (includes file hint when given).
 * @param {string} text
 * @param {{ file?: string }} [opts]
 */
export function parsePlugTest(text, opts = {}) {
  let data;
  try {
    data = JSON.parse(String(text));
  } catch (err) {
    const where = opts.file ? ` in ${opts.file}` : '';
    const error = new SyntaxError(`Invalid JSON${where}: ${err && err.message ? err.message : String(err)}`);
    error.code = 'parse';
    error.errors = [{ path: '$', message: error.message }];
    throw error;
  }
  const result = validatePlugTest(data);
  if (!result.ok) {
    const error = new DslError(result.errors);
    if (opts.file) error.message = `${error.message} (${opts.file})`;
    throw error;
  }
  return result.test;
}

/**
 * Validate a raw document and return the normalized test, throwing DslError
 * on schema problems. Useful for inline tests in `*.test.js` files.
 * @param {unknown} doc
 */
export function defineTest(doc) {
  const result = validatePlugTest(doc);
  if (!result.ok) throw new DslError(result.errors);
  return result.test;
}

/**
 * Validate a parsed PlugTest document.
 * Never throws: always returns `{ ok, errors, test }`.
 * `test` is a normalized copy (defaults filled in) when `ok` is true, else null.
 *
 * @param {unknown} input
 * @returns {{ ok: boolean, errors: Array<{ path: string, message: string }>, test: object|null }}
 */
export function validatePlugTest(input) {
  /** @type {Array<{ path: string, message: string }>} */
  const errors = [];
  const add = (path, message) => {
    if (errors.length < MAX_ERRORS) errors.push({ path, message });
  };

  if (input === null) {
    add('$', 'document must be a JSON object, got null');
    return { ok: false, errors, test: null };
  }
  if (Array.isArray(input)) {
    add('$', 'document must be a JSON object, got an array');
    return { ok: false, errors, test: null };
  }
  if (typeof input !== 'object') {
    add('$', `document must be a JSON object, got ${typeof input}`);
    return { ok: false, errors, test: null };
  }

  const doc = /** @type {Record<string, unknown>} */ (input);

  // Unknown keys are errors so typos like "step" instead of "steps" are caught loudly.
  const TOP_KEYS = new Set(['name', 'description', 'server', 'bot', 'steps']);
  for (const key of Object.keys(doc)) {
    if (!TOP_KEYS.has(key)) add(key, `unknown top-level field "${key}" (allowed: name, description, server, bot, steps)`);
  }

  if (doc.name === undefined) {
    add('name', 'required string is missing');
  } else if (typeof doc.name !== 'string' || doc.name.trim() === '') {
    add('name', 'must be a non-empty string');
  }

  if (doc.description !== undefined && typeof doc.description !== 'string') {
    add('description', 'must be a string when present');
  }

  // ---- server ----
  if (!isPlainObject(doc.server)) {
    add('server', 'required object is missing (needs "command")');
  } else {
    const server = /** @type {Record<string, unknown>} */ (doc.server);
    const SERVER_KEYS = new Set(['command', 'readyRegex', 'timeoutMs']);
    for (const key of Object.keys(server)) {
      if (!SERVER_KEYS.has(key)) add(`server.${key}`, `unknown field "${key}" (allowed: command, readyRegex, timeoutMs)`);
    }
    if (server.command === undefined) {
      add('server.command', 'required string is missing');
    } else if (typeof server.command !== 'string' || server.command.trim() === '') {
      add('server.command', 'must be a non-empty string');
    }
    if (server.readyRegex !== undefined) {
      if (typeof server.readyRegex !== 'string' || server.readyRegex === '') {
        add('server.readyRegex', 'must be a non-empty string when present');
      } else {
        try {
          new RegExp(server.readyRegex);
        } catch (err) {
          add('server.readyRegex', `invalid regular expression: ${err && err.message ? err.message : String(err)}`);
        }
      }
    }
    if (server.timeoutMs !== undefined) {
      if (!isFiniteNumber(server.timeoutMs) || server.timeoutMs <= 0) {
        add('server.timeoutMs', 'must be a positive number of milliseconds');
      }
    }
  }

  // ---- bot ----
  if (doc.bot !== undefined) {
    if (!isPlainObject(doc.bot)) {
      add('bot', 'must be an object when present');
    } else {
      const bot = /** @type {Record<string, unknown>} */ (doc.bot);
      const BOT_KEYS = new Set(['username', 'host', 'port']);
      for (const key of Object.keys(bot)) {
        if (!BOT_KEYS.has(key)) add(`bot.${key}`, `unknown field "${key}" (allowed: username, host, port)`);
      }
      if (bot.username !== undefined) {
        if (typeof bot.username !== 'string' || bot.username.trim() === '') {
          add('bot.username', 'must be a non-empty string');
        }
      }
      if (bot.host !== undefined) {
        if (typeof bot.host !== 'string' || bot.host.trim() === '') {
          add('bot.host', 'must be a non-empty string');
        }
      }
      if (bot.port !== undefined) {
        if (!Number.isInteger(bot.port) || bot.port < 1 || bot.port > 65535) {
          add('bot.port', 'must be an integer between 1 and 65535');
        }
      }
    }
  }

  // ---- steps ----
  if (doc.steps === undefined) {
    add('steps', 'required array is missing');
  } else if (!Array.isArray(doc.steps)) {
    add('steps', 'must be an array of step objects');
  } else if (doc.steps.length === 0) {
    add('steps', 'must contain at least one step');
  } else {
    doc.steps.forEach((step, i) => validateStep(step, `steps[${i}]`, add));
  }

  if (errors.length > 0) return { ok: false, errors, test: null };

  // Build a normalized copy: never mutate the caller's object.
  const outServer = { command: doc.server.command, timeoutMs: 60000 };
  if (doc.server.readyRegex !== undefined) outServer.readyRegex = doc.server.readyRegex;
  if (doc.server.timeoutMs !== undefined) outServer.timeoutMs = doc.server.timeoutMs;

  const outBot = { username: 'TestBot', host: '127.0.0.1', port: 25565 };
  if (doc.bot) {
    if (doc.bot.username !== undefined) outBot.username = doc.bot.username;
    if (doc.bot.host !== undefined) outBot.host = doc.bot.host;
    if (doc.bot.port !== undefined) outBot.port = doc.bot.port;
  }

  const outSteps = doc.steps.map(normalizeStep);
  const test = { name: doc.name, server: outServer, bot: outBot, steps: outSteps };
  if (doc.description !== undefined) test.description = doc.description;
  return { ok: true, errors: [], test: normalizeTestKeyOrder(test) };
}

/** Keep a stable key order for snapshots/diffs: name, description, server, bot, steps. */
function normalizeTestKeyOrder(test) {
  const out = { name: test.name };
  if (test.description !== undefined) out.description = test.description;
  out.server = test.server;
  out.bot = test.bot;
  out.steps = test.steps;
  return out;
}

function validateStep(step, path, add) {
  if (!isPlainObject(step)) {
    add(path, 'step must be an object');
    return;
  }
  const hasDo = Object.prototype.hasOwnProperty.call(step, 'do');
  const hasExpect = Object.prototype.hasOwnProperty.call(step, 'expect');

  if (!hasDo && !hasExpect) {
    add(path, 'step must have a "do" (action) or "expect" (assertion) field');
    return;
  }
  if (hasDo && hasExpect) {
    add(path, 'step cannot have both "do" and "expect"');
    return;
  }

  if (hasDo) {
    validateAction(step, path, add);
  } else {
    validateExpectation(step, path, add);
  }
}

function validateAction(step, path, add) {
  const kind = step.do;
  if (typeof kind !== 'string' || kind === '') {
    add(`${path}.do`, 'must be a non-empty string');
    return;
  }
  if (!STEP_KINDS.includes(kind)) {
    add(`${path}.do`, `unknown action "${kind}" (allowed: ${STEP_KINDS.join(', ')})`);
    return;
  }
  const allowed = new Set(['do']);
  if (kind === 'chat' || kind === 'command') allowed.add('text');
  if (kind === 'wait') allowed.add('ms');

  for (const key of Object.keys(step)) {
    if (!allowed.has(key)) add(`${path}.${key}`, `field "${key}" is not allowed on do="${kind}"`);
  }

  if (kind === 'chat' || kind === 'command') {
    if (step.text === undefined) {
      add(`${path}.text`, `required string is missing for do="${kind}"`);
    } else if (typeof step.text !== 'string' || step.text === '') {
      add(`${path}.text`, 'must be a non-empty string');
    }
  }
  if (kind === 'wait') {
    if (step.ms === undefined) {
      add(`${path}.ms`, 'required number is missing for do="wait"');
    } else if (!isFiniteNumber(step.ms) || step.ms < 0) {
      add(`${path}.ms`, 'must be a non-negative number of milliseconds');
    }
  }
}

function validateExpectation(step, path, add) {
  const kind = step.expect;
  if (typeof kind !== 'string' || kind === '') {
    add(`${path}.expect`, 'must be a non-empty string');
    return;
  }
  if (!EXPECT_KINDS.includes(kind)) {
    add(`${path}.expect`, `unknown expectation "${kind}" (allowed: ${EXPECT_KINDS.join(', ')})`);
    return;
  }

  const allowed = new Set(['expect']);
  if (kind === 'chat' || kind === 'console') {
    allowed.add('contains');
    allowed.add('regex');
  }
  if (kind === 'playerCount') {
    allowed.add('gte');
    allowed.add('eq');
  }
  for (const key of Object.keys(step)) {
    if (!allowed.has(key)) add(`${path}.${key}`, `field "${key}" is not allowed on expect="${kind}"`);
  }

  if (kind === 'chat' || kind === 'console') {
    const hasContains = step.contains !== undefined;
    const hasRegex = step.regex !== undefined;
    if (!hasContains && !hasRegex) {
      add(path, `expect="${kind}" needs at least one of "contains" or "regex"`);
    }
    if (hasContains && (typeof step.contains !== 'string' || step.contains === '')) {
      add(`${path}.contains`, 'must be a non-empty string');
    }
    if (hasRegex) {
      if (typeof step.regex !== 'string' || step.regex === '') {
        add(`${path}.regex`, 'must be a non-empty string');
      } else {
        try {
          new RegExp(step.regex);
        } catch (err) {
          add(`${path}.regex`, `invalid regular expression: ${err && err.message ? err.message : String(err)}`);
        }
      }
    }
  }

  if (kind === 'playerCount') {
    const hasGte = step.gte !== undefined;
    const hasEq = step.eq !== undefined;
    if (!hasGte && !hasEq) {
      add(path, 'expect="playerCount" needs at least one of "gte" or "eq"');
    }
    if (hasGte && (!isFiniteNumber(step.gte) || step.gte < 0)) {
      add(`${path}.gte`, 'must be a non-negative number');
    }
    if (hasEq && (!isFiniteNumber(step.eq) || step.eq < 0)) {
      add(`${path}.eq`, 'must be a non-negative number');
    }
  }
}

function normalizeStep(step) {
  if (Object.prototype.hasOwnProperty.call(step, 'do')) {
    if (step.do === 'join' || step.do === 'quit') return { do: step.do };
    if (step.do === 'wait') return { do: 'wait', ms: step.ms };
    return { do: step.do, text: step.text };
  }
  if (step.expect === 'chat' || step.expect === 'console') {
    const out = { expect: step.expect };
    if (step.contains !== undefined) out.contains = step.contains;
    if (step.regex !== undefined) out.regex = step.regex;
    return out;
  }
  if (step.expect === 'noError') return { expect: 'noError' };
  if (step.expect === 'playerCount') {
    const out = { expect: 'playerCount' };
    if (step.gte !== undefined) out.gte = step.gte;
    if (step.eq !== undefined) out.eq = step.eq;
    return out;
  }
  return { ...step };
}

/**
 * Human-readable one-line summary of a step (used by `list`, MCP, and reports).
 * @param {object} step
 */
export function describeStep(step) {
  if (!step || typeof step !== 'object') return '?';
  if (step.do === 'join') return 'join';
  if (step.do === 'quit') return 'quit';
  if (step.do === 'wait') return `wait ${step.ms}ms`;
  if (step.do === 'chat') return `chat "${step.text}"`;
  if (step.do === 'command') return `command "${step.text}"`;
  if (step.expect === 'chat' || step.expect === 'console') {
    const parts = [];
    if (step.contains !== undefined) parts.push(`contains "${step.contains}"`);
    if (step.regex !== undefined) parts.push(`regex /${step.regex}/`);
    return `expect ${step.expect} ${parts.join(' & ')}`;
  }
  if (step.expect === 'noError') return 'expect noError';
  if (step.expect === 'playerCount') {
    const parts = [];
    if (step.gte !== undefined) parts.push(`>= ${step.gte}`);
    if (step.eq !== undefined) parts.push(`== ${step.eq}`);
    return `expect playerCount ${parts.join(' & ')}`;
  }
  return JSON.stringify(step);
}

/**
 * Extract an inline test object from a JS/ESM test module's default or named
 * `plugtest` export, or return the object itself when already plain.
 * This keeps the DSL usable inside `*.test.js` files without extra tooling.
 *
 * @param {unknown} value
 */
export function toPlugTest(value) {
  if (!isPlainObject(value)) return value;
  if (looksLikePlugTest(value)) return value;
  if (isPlainObject(value.default) && looksLikePlugTest(value.default)) return value.default;
  if (isPlainObject(value.plugtest) && looksLikePlugTest(value.plugtest)) return value.plugtest;
  return value;
}

/**
 * Extract a flat list of validation errors from any thrown loader/validator error.
 * @param {unknown} err
 * @returns {Array<{ path: string, message: string }>}
 */
export function errorsOf(err) {
  if (err && Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.map((e) => ({ path: e.path ?? '$', message: e.message ?? String(e) }));
  }
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  return [{ path: '$', message }];
}

/**
 * Read and validate a `*.plugtest.json` file.
 * Errors carry `code`: 'not-found' | 'read' | 'parse' | 'invalid'.
 * @param {string} file absolute path
 */
export function loadTestFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const e = new Error(`Test file not found: ${file}`);
      e.code = 'not-found';
      throw e;
    }
    if (err && err.code === 'EISDIR') {
      const e = new Error(`Not a file: ${file}`);
      e.code = 'read';
      throw e;
    }
    const e = new Error(`Cannot read test file ${file}: ${err && err.message ? err.message : String(err)}`);
    e.code = 'read';
    throw e;
  }
  return parsePlugTest(text, { file });
}

/**
 * Validate multiple test files without throwing. Used by CLI/MCP `validate`.
 * @param {string[]} files
 * @param {{ cwd?: string }} [opts]
 */
export function validateTestFiles(files, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  return files.map((file) => {
    try {
      const test = loadTestFile(path.resolve(cwd, file));
      return { file, ok: true, name: test.name, stepCount: test.steps.length, errors: [] };
    } catch (err) {
      return {
        file,
        ok: false,
        name: null,
        stepCount: null,
        errors: errorsOf(err),
        message: err && typeof err.message === 'string' ? err.message : String(err),
      };
    }
  });
}

/**
 * Load multiple test files for listing. Used by CLI/MCP `list`.
 * @param {string[]} files
 * @param {{ cwd?: string }} [opts]
 */
export function listTestFiles(files, opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  return files.map((file) => {
    try {
      const test = loadTestFile(path.resolve(cwd, file));
      return {
        file,
        ok: true,
        name: test.name,
        description: test.description ?? null,
        steps: test.steps.map((step, index) => ({ index, label: describeStep(step), step })),
        errors: [],
      };
    } catch (err) {
      return { file, ok: false, name: null, description: null, steps: [], errors: errorsOf(err) };
    }
  });
}
