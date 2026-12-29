/**
 * Spawn backend: drives a real (external) server process and an optional
 * external bot runner. Zero bundled server/bot dependencies.
 *
 * Server process
 *   - Spawned from `test.server.command` (shell-split, `shell: false`).
 *   - stdout/stderr are captured line by line as the console transcript.
 *   - `readyRegex` is tested against every console line; startup is bounded by
 *     `timeoutMs` (`options.timeoutMs` > `test.server.timeoutMs` > 60000).
 *   - Without `readyRegex`, the server counts as ready as soon as it spawned.
 *   - `command` steps write `<text>\n` to the server's stdin (console).
 *   - An unexpected server exit is recorded as a runtime error so
 *     `{ "expect": "noError" }` fails with the exit code in `actual`.
 *
 * Bot runner (only needed for join/chat/quit/playerCount steps)
 *   - Command source: `options.botRunner` > env `PLUGTEST_BOT_RUNNER`.
 *   - Started lazily on the first bot step. Newline-delimited JSON protocol:
 *       PlugTest -> runner : {"id":1,"action":"join","username":"TestBot","host":"127.0.0.1","port":25565}
 *                            {"id":2,"action":"chat","text":"/plugins"}
 *                            {"id":3,"action":"playerCount"}
 *                            {"id":4,"action":"quit"}
 *       runner -> PlugTest : {"id":1,"ok":true}                (reply; ok:false + error => step fails)
 *                            {"id":1,"ok":true,"playerCount":1} (optional on join)
 *                            {"event":"chat","text":"<Alice> hi"} (pushes to the chat transcript)
 *                            {"event":"playerCount","playerCount":2}
 *     Any non-JSON stdout line or stderr line is kept as bot log (ignored).
 *
 * Session API (same shape as backend-mock): join, chat, command, quit,
 * getChat, getConsole, getErrors, getPlayerCount, close.
 *
 * `options.spawnImpl` (default `node:child_process.spawn`) is injectable so
 * tests can drive fake child processes without starting anything.
 */

import { spawn as nodeSpawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_STOP_GRACE_MS = 3000;
const DEFAULT_KILL_GRACE_MS = 1000;
const DEFAULT_GIVE_UP_MS = 500;
const DEFAULT_ACTION_TIMEOUT_MS = 10000;
const SPAWN_READY_FALLBACK_MS = 50;
const MAX_CONSOLE_LINES = 2000;
const MAX_CHAT_LINES = 1000;
const MAX_BOT_LOGS = 200;

/** Split a command line into argv tokens. Quotes group tokens; no escapes. */
export function splitCommandLine(line) {
  const text = String(line ?? '');
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote) {
    throw new Error(`unterminated ${quote === '"' ? 'double' : 'single'} quote in command line`);
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function isPositiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function toMs(value, fallback) {
  return isPositiveNumber(value) ? value : fallback;
}

function getEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
}

function backendError(message, { expected = null, actual = null, code = null } = {}) {
  const err = new Error(message);
  err.expected = expected;
  err.actual = actual;
  if (code) err.code = code;
  return err;
}

function truncateLine(line, max = 300) {
  const text = String(line);
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function consoleSnippet(lines) {
  const tail = lines.slice(-8).map((line) => truncateLine(line, 300));
  if (tail.length === 0) return 'no console output';
  return `last ${tail.length} console line(s):\n${tail.join('\n')}`;
}

function exitDetail(state) {
  if (state.exitCode !== null && state.exitCode !== undefined) return `exit code ${state.exitCode}`;
  if (state.signal) return `signal ${state.signal}`;
  return 'unknown exit status';
}

function attachOutput(stream, feed) {
  if (!stream || typeof stream.on !== 'function') return;
  stream.on('data', (chunk) => feed(chunk));
  stream.on('error', () => {});
}

/**
 * Create the spawn backend factory.
 * @param {object} [defaults] default session options (cwd, env, spawnImpl, ...)
 */
export function createSpawnBackend(defaults = {}) {
  return {
    kind: 'spawn',
    async createSession(test, sessionOptions = {}) {
      return createSpawnSession(test, { ...defaults, ...sessionOptions });
    },
  };
}

/**
 * Create and start a spawn-backed session (server + optional bot runner).
 * Rejects with `{ expected, actual, code }` errors when startup fails.
 *
 * @param {object} test normalized PlugTest document
 * @param {object} [options]
 */
export async function createSpawnSession(test, options = {}) {
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : nodeSpawn;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const timeoutMs = isPositiveNumber(options.timeoutMs)
    ? options.timeoutMs
    : isPositiveNumber(test?.server?.timeoutMs)
      ? test.server.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const stopGraceMs = toMs(options.stopGraceMs, DEFAULT_STOP_GRACE_MS);
  const killGraceMs = toMs(options.killGraceMs, DEFAULT_KILL_GRACE_MS);
  const giveUpMs = toMs(options.giveUpMs, DEFAULT_GIVE_UP_MS);
  const actionTimeoutMs = toMs(options.actionTimeoutMs, DEFAULT_ACTION_TIMEOUT_MS);
  const childSpawnOptions = { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true };

  // ---------------------------------------------------------------- server
  const commandText = test?.server?.command;
  let tokens;
  try {
    tokens = splitCommandLine(commandText);
  } catch (err) {
    throw backendError(`Invalid server.command: ${err.message}`, {
      expected: `server.command parses: ${commandText}`,
      actual: err.message,
      code: 'invalid-command',
    });
  }
  if (tokens.length === 0) {
    throw backendError('server.command is empty', {
      expected: 'non-empty server.command',
      actual: 'empty string',
      code: 'invalid-command',
    });
  }
  const [command, ...args] = tokens;

  const consoleLines = [];
  const lineSubscribers = new Set();
  const errors = [];
  const exitWaiters = new Set();
  const buffers = { out: '', err: '' };
  const serverState = {
    exited: false,
    exitCode: null,
    signal: null,
    spawnError: null,
    closing: false,
  };

  function emitLine(text) {
    if (text === '') return;
    consoleLines.push(text);
    if (consoleLines.length > MAX_CONSOLE_LINES) {
      consoleLines.splice(0, consoleLines.length - MAX_CONSOLE_LINES);
    }
    for (const cb of [...lineSubscribers]) {
      try {
        cb(text);
      } catch {
        // Subscriber errors must never break output capture.
      }
    }
  }

  function feedServer(key, chunk) {
    if (chunk === null || chunk === undefined) return;
    buffers[key] += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let idx = buffers[key].indexOf('\n');
    while (idx !== -1) {
      const line = buffers[key].slice(0, idx).replace(/\r$/, '');
      buffers[key] = buffers[key].slice(idx + 1);
      emitLine(line);
      idx = buffers[key].indexOf('\n');
    }
  }

  function flushServerBuffers() {
    for (const key of ['out', 'err']) {
      if (buffers[key].length > 0) {
        const line = buffers[key].replace(/\r$/, '');
        buffers[key] = '';
        emitLine(line);
      }
    }
  }

  function markServerExit(code, signal) {
    if (serverState.exited) return;
    serverState.exited = true;
    serverState.exitCode = typeof code === 'number' ? code : null;
    serverState.signal = signal ?? null;
    flushServerBuffers();
    if (!serverState.closing) {
      const detail = exitDetail(serverState);
      errors.push(`server exited unexpectedly (${detail}) before the test finished`);
    }
    for (const waiter of [...exitWaiters]) {
      try {
        waiter();
      } catch {
        // ignore waiter failures
      }
    }
    exitWaiters.clear();
  }

  function killServer(signal) {
    try {
      if (child && typeof child.kill === 'function') child.kill(signal);
    } catch {
      // process already gone
    }
  }

  let child;
  try {
    child = spawnImpl(command, args, childSpawnOptions);
  } catch (err) {
    throw backendError(`Failed to start server: ${err && err.message ? err.message : String(err)}`, {
      expected: `server command starts: ${command}`,
      actual: err && err.message ? err.message : String(err),
      code: (err && err.code) || 'spawn',
    });
  }
  if (!child || typeof child.on !== 'function') {
    throw backendError('spawnImpl did not return a child process', {
      expected: 'child process from spawnImpl',
      actual: String(child),
      code: 'spawn',
    });
  }

  attachOutput(child.stdout, (chunk) => feedServer('out', chunk));
  attachOutput(child.stderr, (chunk) => feedServer('err', chunk));
  if (child.stdin && typeof child.stdin.on === 'function') child.stdin.on('error', () => {});

  child.on('error', (err) => {
    serverState.spawnError = serverState.spawnError ?? err;
    if (!serverState.closing) {
      errors.push(`server process error: ${err && err.message ? err.message : String(err)}`);
    }
  });
  child.on('exit', (code, signal) => markServerExit(code, signal));
  child.on('close', (code, signal) => {
    if (!serverState.exited) markServerExit(code, signal);
    else flushServerBuffers();
  });

  function waitForServerExit(ms) {
    if (serverState.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const onExit = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        exitWaiters.delete(onExit);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        exitWaiters.delete(onExit);
        resolve(false);
      }, Math.max(1, ms));
      exitWaiters.add(onExit);
    });
  }

  function waitForReady() {
    const readyRegex = test?.server?.readyRegex;
    if (typeof readyRegex === 'string' && readyRegex !== '') {
      let re;
      try {
        re = new RegExp(readyRegex);
      } catch (err) {
        return Promise.reject(
          backendError(`Invalid server.readyRegex: ${err.message}`, {
            expected: `server.readyRegex is a valid regular expression: ${readyRegex}`,
            actual: err.message,
            code: 'invalid-ready-regex',
          }),
        );
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          lineSubscribers.delete(onLine);
          if (typeof child.removeListener === 'function') {
            child.removeListener('error', onError);
            child.removeListener('exit', onExit);
            child.removeListener('close', onExit);
          }
        };
        const finish = (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err) reject(err);
          else resolve();
        };
        const onLine = (line) => {
          if (re.test(line)) finish(null);
        };
        const onError = (err) => {
          const detail = err && err.message ? err.message : String(err);
          finish(
            backendError(`Server failed to start: ${detail}`, {
              expected: `server output matches /${readyRegex}/ within ${timeoutMs}ms`,
              actual: `server process error: ${detail}`,
              code: (err && err.code) || 'spawn',
            }),
          );
        };
        const onExit = () => {
          const detail = exitDetail(serverState);
          finish(
            backendError(`Server exited before becoming ready (${detail})`, {
              expected: `server output matches /${readyRegex}/ within ${timeoutMs}ms`,
              actual: `server exited with ${detail} before ready; ${consoleSnippet(consoleLines)}`,
              code: 'startup-exit',
            }),
          );
        };
        timer = setTimeout(() => {
          finish(
            backendError(`Server did not become ready within ${timeoutMs}ms`, {
              expected: `server output matches /${readyRegex}/ within ${timeoutMs}ms`,
              actual: `timed out after ${timeoutMs}ms; ${consoleSnippet(consoleLines)}`,
              code: 'startup-timeout',
            }),
          );
        }, Math.max(1, timeoutMs));
        lineSubscribers.add(onLine);
        child.on('error', onError);
        child.on('exit', onExit);
        child.on('close', onExit);
        // In case output or an exit landed before the listeners were attached.
        if (consoleLines.some((line) => re.test(line))) {
          finish(null);
        } else if (serverState.exited) {
          onExit();
        } else if (serverState.spawnError) {
          onError(serverState.spawnError);
        }
      });
    }

    // No readyRegex: the server counts as ready once the child has spawned.
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (typeof child.removeListener === 'function') {
          child.removeListener('spawn', onSpawn);
          child.removeListener('error', onError);
          child.removeListener('exit', onExit);
          child.removeListener('close', onExit);
        }
      };
      const finish = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onSpawn = () => finish(null);
      const onError = (err) => {
        const detail = err && err.message ? err.message : String(err);
        finish(
          backendError(`Server failed to start: ${detail}`, {
            expected: `server command starts: ${command}`,
            actual: `server process error: ${detail}`,
            code: (err && err.code) || 'spawn',
          }),
        );
      };
      const onExit = () => {
        const detail = exitDetail(serverState);
        finish(
          backendError(`Server exited before becoming ready (${detail})`, {
            expected: `server starts and stays running: ${command}`,
            actual: `server exited with ${detail} before ready; ${consoleSnippet(consoleLines)}`,
            code: 'startup-exit',
          }),
        );
      };
      child.on?.('spawn', onSpawn);
      child.on?.('error', onError);
      child.on?.('exit', onExit);
      child.on?.('close', onExit);
      if (serverState.exited) onExit();
      else if (serverState.spawnError) onError(serverState.spawnError);
      else timer = setTimeout(() => finish(null), SPAWN_READY_FALLBACK_MS);
    });
  }

  async function writeServerStdin(text) {
    const stdin = child.stdin;
    if (!stdin || typeof stdin.write !== 'function') {
      return { ok: false, error: 'server stdin is not available' };
    }
    if (stdin.destroyed || stdin.writableEnded) {
      return { ok: false, error: 'server stdin is closed' };
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        resolve(error ? { ok: false, error: error && error.message ? error.message : String(error) } : { ok: true, error: null });
      };
      try {
        stdin.write(text, (err) => done(err ?? null));
        // Fake stdin objects may define write(chunk) with a single parameter and
        // never invoke a callback; resolve immediately in that case.
        if (stdin.write.length < 2) done(null);
      } catch (err) {
        done(err);
      }
    });
  }

  async function terminateServer({ polite = false } = {}) {
    if (serverState.exited) return;
    serverState.closing = true;
    if (polite) {
      const stdin = child.stdin;
      if (stdin && typeof stdin.write === 'function' && !stdin.destroyed && !stdin.writableEnded) {
        try {
          stdin.write('stop\n');
        } catch {
          // ignore, we will kill below
        }
      }
      if (await waitForServerExit(stopGraceMs)) return;
    }
    killServer('SIGTERM');
    if (await waitForServerExit(killGraceMs)) return;
    killServer('SIGKILL');
    await waitForServerExit(giveUpMs);
  }

  try {
    await waitForReady();
  } catch (err) {
    serverState.closing = true;
    await terminateServer({ polite: false });
    throw err;
  }

  // ------------------------------------------------------------ bot runner
  let botChild = null;
  let botState = null;
  let botBuffer = '';
  const botLogs = [];
  const chatLines = [];
  const pending = new Map();
  const botExitWaiters = new Set();
  let nextRequestId = 0;
  let knownPlayerCount = null;

  function pushBotLog(line) {
    botLogs.push(String(line));
    if (botLogs.length > MAX_BOT_LOGS) botLogs.splice(0, botLogs.length - MAX_BOT_LOGS);
  }

  function pushChat(text) {
    chatLines.push(String(text));
    if (chatLines.length > MAX_CHAT_LINES) chatLines.splice(0, chatLines.length - MAX_CHAT_LINES);
  }

  function resolveBotRunnerCommand() {
    if (typeof options.botRunner === 'string' && options.botRunner.trim() !== '') return options.botRunner.trim();
    const fromEnv = getEnv(env, 'PLUGTEST_BOT_RUNNER');
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
    return null;
  }

  function botExitDetail() {
    if (!botState) return 'not started';
    if (botState.exitCode !== null && botState.exitCode !== undefined) return `exit code ${botState.exitCode}`;
    if (botState.signal) return `signal ${botState.signal}`;
    return 'unknown exit status';
  }

  function rejectPending(err) {
    for (const [id, entry] of [...pending]) {
      pending.delete(id);
      clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch {
        // ignore
      }
    }
  }

  function handleBotLine(rawLine) {
    const line = rawLine.trim();
    if (line === '') return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      pushBotLog(line);
      return;
    }
    if (!msg || typeof msg !== 'object') {
      pushBotLog(line);
      return;
    }
    if (msg.event === 'chat' && typeof msg.text === 'string') pushChat(msg.text);
    if (msg.event === 'playerCount' && typeof msg.playerCount === 'number' && Number.isFinite(msg.playerCount)) {
      knownPlayerCount = msg.playerCount;
    }
    if (msg.id !== undefined && msg.id !== null) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok === false) {
        const detail = typeof msg.error === 'string' && msg.error !== '' ? msg.error : 'bot runner reported failure';
        entry.reject(
          backendError(`Bot runner rejected "${entry.action}": ${detail}`, {
            expected: entry.expected,
            actual: detail,
            code: 'bot-rejected',
          }),
        );
      } else {
        entry.resolve(msg);
      }
    }
  }

  function feedBot(chunk) {
    if (chunk === null || chunk === undefined) return;
    botBuffer += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let idx = botBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = botBuffer.slice(0, idx).replace(/\r$/, '');
      botBuffer = botBuffer.slice(idx + 1);
      handleBotLine(line);
      idx = botBuffer.indexOf('\n');
    }
  }

  function waitForBotExit(ms) {
    if (!botChild || !botState || botState.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const onExit = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        botExitWaiters.delete(onExit);
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        botExitWaiters.delete(onExit);
        resolve(false);
      }, Math.max(1, ms));
      botExitWaiters.add(onExit);
    });
  }

  function waitBotSpawn(botRef, cmdText) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (typeof botRef.removeListener === 'function') {
          botRef.removeListener('spawn', onSpawn);
          botRef.removeListener('error', onError);
          botRef.removeListener('exit', onExit);
          botRef.removeListener('close', onExit);
        }
      };
      const finish = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) {
          reject(
            backendError(`Bot runner failed to start: ${err.message}`, {
              expected: `bot runner starts: ${cmdText}`,
              actual: err.message,
              code: err.code || 'bot-spawn',
            }),
          );
        } else {
          resolve();
        }
      };
      const onSpawn = () => finish(null);
      const onError = (err) => finish(err);
      const onExit = () => finish(new Error(`exited before starting (${botExitDetail()})`));
      botRef.on?.('spawn', onSpawn);
      botRef.on?.('error', onError);
      botRef.on?.('exit', onExit);
      botRef.on?.('close', onExit);
      if (botState.exited) onExit();
      else if (botState.spawnError) onError(botState.spawnError);
      else setTimeout(() => finish(null), SPAWN_READY_FALLBACK_MS);
    });
  }

  async function ensureBot() {
    if (botChild) {
      if (botState.exited) {
        throw backendError(`Bot runner has exited (${botExitDetail()})`, {
          expected: 'running bot runner',
          actual: `bot runner exited (${botExitDetail()})`,
          code: 'bot-exited',
        });
      }
      return botChild;
    }
    const cmdText = resolveBotRunnerCommand();
    if (!cmdText) {
      throw backendError('No bot runner configured', {
        expected:
          'a bot runner command (pass options.botRunner to the runner/API or set env PLUGTEST_BOT_RUNNER)',
        actual: 'no bot runner configured',
        code: 'no-bot-runner',
      });
    }
    let botTokens;
    try {
      botTokens = splitCommandLine(cmdText);
    } catch (err) {
      throw backendError(`Invalid bot runner command: ${err.message}`, {
        expected: `bot runner command parses: ${cmdText}`,
        actual: err.message,
        code: 'invalid-bot-command',
      });
    }
    if (botTokens.length === 0) {
      throw backendError('Bot runner command is empty', {
        expected: 'non-empty bot runner command',
        actual: 'empty string',
        code: 'invalid-bot-command',
      });
    }
    const [botCmd, ...botArgs] = botTokens;
    botState = { exited: false, exitCode: null, signal: null, spawnError: null, quitting: false };
    let botRef;
    try {
      botRef = spawnImpl(botCmd, botArgs, childSpawnOptions);
    } catch (err) {
      botState.exited = true;
      throw backendError(`Failed to start bot runner: ${err && err.message ? err.message : String(err)}`, {
        expected: `bot runner starts: ${cmdText}`,
        actual: err && err.message ? err.message : String(err),
        code: (err && err.code) || 'bot-spawn',
      });
    }
    if (!botRef || typeof botRef.on !== 'function') {
      botState.exited = true;
      throw backendError('spawnImpl did not return a bot runner child process', {
        expected: 'child process from spawnImpl for the bot runner',
        actual: String(botRef),
        code: 'bot-spawn',
      });
    }
    botChild = botRef;
    attachOutput(botRef.stdout, (chunk) => feedBot(chunk));
    attachOutput(botRef.stderr, (chunk) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (const line of text.split(/\r?\n/)) if (line.trim() !== '') pushBotLog(line);
    });
    if (botRef.stdin && typeof botRef.stdin.on === 'function') botRef.stdin.on('error', () => {});

    botRef.on('error', (err) => {
      botState.spawnError = botState.spawnError ?? err;
      botState.exited = true;
      const detail = `bot runner process error: ${err && err.message ? err.message : String(err)}`;
      if (!serverState.closing && !botState.quitting) errors.push(detail);
      rejectPending(
        backendError(detail, {
          expected: 'bot runner running',
          actual: err && err.message ? err.message : String(err),
          code: 'bot-error',
        }),
      );
    });
    const onBotExit = (code, signal) => {
      if (botState.exited) return;
      botState.exited = true;
      botState.exitCode = typeof code === 'number' ? code : null;
      botState.signal = signal ?? null;
      const detail = botExitDetail();
      if (!serverState.closing && !botState.quitting) {
        errors.push(`bot runner exited unexpectedly (${detail})`);
        rejectPending(
          backendError(`Bot runner exited unexpectedly (${detail})`, {
            expected: 'bot runner running',
            actual: `bot runner exited (${detail})`,
            code: 'bot-exited',
          }),
        );
      } else {
        rejectPending(
          backendError(`Bot runner exited (${detail})`, {
            expected: 'bot runner running',
            actual: `bot runner exited (${detail})`,
            code: 'bot-closed',
          }),
        );
      }
      for (const waiter of [...botExitWaiters]) {
        try {
          waiter();
        } catch {
          // ignore
        }
      }
      botExitWaiters.clear();
    };
    botRef.on('exit', (code, signal) => onBotExit(code, signal));
    botRef.on('close', (code, signal) => {
      if (!botState.exited) onBotExit(code, signal);
    });

    await waitBotSpawn(botRef, cmdText);
    return botRef;
  }

  async function botRequest(action, payload, expected) {
    const botRef = await ensureBot();
    const id = (nextRequestId += 1);
    const line = `${JSON.stringify({ id, action, ...payload })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        reject(
          backendError(`Bot runner did not respond to "${action}" within ${actionTimeoutMs}ms`, {
            expected: expected ?? `bot runner responds to "${action}"`,
            actual: `no response within ${actionTimeoutMs}ms`,
            code: 'bot-timeout',
          }),
        );
      }, Math.max(1, actionTimeoutMs));
      pending.set(id, { resolve, reject, timer, action, expected });
      const stdin = botRef.stdin;
      if (!stdin || typeof stdin.write !== 'function' || stdin.destroyed || stdin.writableEnded) {
        pending.delete(id);
        clearTimeout(timer);
        reject(
          backendError(`Bot runner stdin is not writable for "${action}"`, {
            expected: expected ?? `bot runner accepts "${action}"`,
            actual: 'bot runner stdin is not writable',
            code: 'bot-stdin',
          }),
        );
        return;
      }
      try {
        stdin.write(line);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(
          backendError(`Failed to send "${action}" to bot runner: ${err.message}`, {
            expected: expected ?? `bot runner accepts "${action}"`,
            actual: err.message,
            code: 'bot-write',
          }),
        );
      }
    });
  }

  async function closeBot() {
    if (!botChild) return;
    const botRef = botChild;
    if (botState.exited) {
      botChild = null;
      return;
    }
    botState.quitting = true;
    rejectPending(
      backendError('Bot runner closed by test teardown', {
        expected: 'bot runner running',
        actual: 'closed by test teardown',
        code: 'bot-closed',
      }),
    );
    try {
      if (botRef.stdin && typeof botRef.stdin.end === 'function' && !botRef.stdin.destroyed) botRef.stdin.end();
    } catch {
      // ignore
    }
    if (await waitForBotExit(Math.min(stopGraceMs, 1000))) {
      botChild = null;
      return;
    }
    try {
      if (typeof botRef.kill === 'function') botRef.kill('SIGTERM');
    } catch {
      // ignore
    }
    if (await waitForBotExit(killGraceMs)) {
      botChild = null;
      return;
    }
    try {
      if (typeof botRef.kill === 'function') botRef.kill('SIGKILL');
    } catch {
      // ignore
    }
    await waitForBotExit(giveUpMs);
    botChild = null;
  }

  // -------------------------------------------------------------- session
  const session = {
    kind: 'spawn',
    timeoutMs,

    async join() {
      const bot = test?.bot ?? {};
      const username = bot.username ?? 'TestBot';
      const host = bot.host ?? '127.0.0.1';
      const port = bot.port ?? 25565;
      const expected = `bot "${username}" joins ${host}:${port}`;
      const res = await botRequest('join', { username, host, port }, expected);
      if (typeof res.playerCount === 'number' && Number.isFinite(res.playerCount)) {
        knownPlayerCount = res.playerCount;
      }
    },

    async chat(text) {
      const expected = `bot sends chat "${text}"`;
      const res = await botRequest('chat', { text: String(text) }, expected);
      if (Array.isArray(res.chat)) {
        for (const line of res.chat) pushChat(String(line));
      }
    },

    async command(text) {
      if (serverState.exited) {
        const detail = exitDetail(serverState);
        throw backendError(`Cannot send console command: server already exited (${detail})`, {
          expected: `server console accepts command "${text}"`,
          actual: `server process exited (${detail})`,
          code: 'server-exited',
        });
      }
      const res = await writeServerStdin(`${text}\n`);
      if (!res.ok) {
        throw backendError(`Cannot write to server console: ${res.error}`, {
          expected: `server console accepts command "${text}"`,
          actual: res.error,
          code: 'stdin',
        });
      }
    },

    async quit() {
      if (botChild && botState && !botState.exited) {
        botState.quitting = true;
        try {
          await botRequest('quit', {}, 'bot quits the server');
        } catch {
          // The runner is allowed to exit right after receiving "quit".
        }
        await closeBot();
      }
      knownPlayerCount = 0;
    },

    getChat() {
      return chatLines.slice();
    },

    getConsole() {
      return consoleLines.slice();
    },

    getErrors() {
      return errors.slice();
    },

    /** Last known player count without asking the bot runner (no side effects). */
    peekPlayerCount() {
      return knownPlayerCount;
    },

    async getPlayerCount() {
      if (botChild && botState && !botState.exited) {
        let res;
        try {
          res = await botRequest('playerCount', {}, 'bot runner reports the player count');
        } catch (err) {
          if (err && err.code === 'bot-rejected' && knownPlayerCount !== null) return knownPlayerCount;
          throw err;
        }
        if (typeof res.playerCount === 'number' && Number.isFinite(res.playerCount)) {
          knownPlayerCount = res.playerCount;
          return res.playerCount;
        }
        return knownPlayerCount;
      }
      return knownPlayerCount;
    },

    getServerInfo() {
      return {
        command,
        args,
        cwd,
        pid: child && typeof child.pid === 'number' ? child.pid : null,
        exitCode: serverState.exitCode,
        signal: serverState.signal,
      };
    },

    getBotLogs() {
      return botLogs.slice();
    },

    async close() {
      serverState.closing = true;
      await closeBot();
      await terminateServer({ polite: true });
    },
  };

  return session;
}
