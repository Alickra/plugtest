import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  createSpawnBackend,
  createSpawnSession,
  splitCommandLine,
} from '../src/core/backend-spawn.js';
import { defineTest } from '../src/core/dsl.js';
import { runTest } from '../src/core/runner.js';

/* ------------------------------------------------------------------ */
/* Fake child process + spawnImpl                                      */
/* ------------------------------------------------------------------ */

class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.chunks = [];
    this.ended = false;
    this.writeCalls = [];
    this.destroyed = false;
    this.writableEnded = false;
  }

  write(chunk, callback) {
    const text = String(chunk);
    this.chunks.push(text);
    this.writeCalls.push(text);
    // Emit 'data' so tests can attach a scripted responder to a fake stdin,
    // mirroring a duplex pipe.
    setImmediate(() => {
      if (!this.destroyed) this.emit('data', Buffer.from(text, 'utf8'));
    });
    if (typeof this.onWrite === 'function') this.onWrite(text);
    if (typeof callback === 'function') callback();
    return true;
  }

  end() {
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }

  destroy() {
    this.destroyed = true;
  }

  push(text) {
    this.emit('data', Buffer.from(String(text), 'utf8'));
  }
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new FakeStream();
    this.stderr = new FakeStream();
    this.stdin = new FakeStream();
    this.pid = 4242;
    this.killed = [];
    this.exited = false;
    // Real servers exit when they receive "stop" on stdin; emulate that so
    // polite teardown is fast and deterministic.
    this.stdin.onWrite = (chunk) => {
      if (String(chunk).trim() === 'stop') this.exit(0);
    };
  }

  exit(code = 0, signal = null) {
    if (this.exited) return;
    this.exited = true;
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }

  kill(signal = 'SIGTERM') {
    this.killed.push(signal);
    this.exit(null, signal);
    return true;
  }
}

/** Create a spawnImpl that records calls (including the child) and returns fake children. */
function makeSpawn(script = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new FakeChild();
    calls.push({ command, args, options, child });
    const entry = script.onSpawn ? script.onSpawn(command, args, options, child, calls.length - 1) : null;
    if (entry instanceof FakeChild) return entry;
    return child;
  };
  return { spawnImpl, calls };
}

function waitFor(fn, { timeout = 1000, interval = 2 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let value;
      try {
        value = fn();
      } catch (err) {
        reject(err);
        return;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeout) {
        reject(new Error('waitFor timed out'));
        return;
      }
      setTimeout(tick, interval);
    };
    tick();
  });
}

function spawnTest(overrides = {}) {
  return defineTest({
    name: 'spawn-test',
    server: { command: 'java -jar server.jar nogui', readyRegex: 'Done \\(.*\\)! For help', timeoutMs: 2000 },
    bot: { username: 'TestBot', host: '127.0.0.1', port: 25565 },
    steps: [{ do: 'join' }],
    ...overrides,
  });
}

/* ------------------------------------------------------------------ */
/* splitCommandLine                                                    */
/* ------------------------------------------------------------------ */

test('splitCommandLine splits plain and quoted commands', () => {
  assert.deepEqual(splitCommandLine('java -jar server.jar nogui'), ['java', '-jar', 'server.jar', 'nogui']);
  assert.deepEqual(splitCommandLine('java -jar "my server/server.jar" --name \'My Server\''), [
    'java',
    '-jar',
    'my server/server.jar',
    '--name',
    'My Server',
  ]);
  assert.deepEqual(splitCommandLine('  spaced   out  '), ['spaced', 'out']);
  assert.deepEqual(splitCommandLine(''), []);
  assert.throws(() => splitCommandLine('java "unterminated'), /unterminated double quote/);
  assert.throws(() => splitCommandLine("java 'unterminated"), /unterminated single quote/);
});

/* ------------------------------------------------------------------ */
/* Ready detection                                                     */
/* ------------------------------------------------------------------ */

test('spawn waits for readyRegex on console output before resolving', async () => {
  const { spawnImpl, calls } = makeSpawn();
  const backend = createSpawnBackend({ spawnImpl, cwd: '/fake/dir' });
  const promise = backend.createSession(spawnTest(), {});
  // Give the event loop a chance; the session must NOT resolve yet.
  let resolved = false;
  promise.then(() => {
    resolved = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolved, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'java');
  assert.deepEqual(calls[0].args, ['-jar', 'server.jar', 'nogui']);
  assert.equal(calls[0].options.cwd, '/fake/dir');
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.stdio[0], 'pipe');

  const child = calls[0].child;
  child.stdout.push('[12:00:00 INFO]: Starting minecraft server');
  child.stdout.push('[12:00:00 INFO]: Done (1.234s)! For help, type "help"\n');
  const session = await promise;
  assert.equal(session.kind, 'spawn');
  assert.ok(session.getConsole().some((line) => line.includes('Done (1.234s)!')));
  await session.close();
  // Polite teardown writes "stop" to the console (the fake server exits on it).
  assert.deepEqual(child.stdin.writeCalls, ['stop\n']);
});

test('spawn without readyRegex resolves after spawn fallback', async () => {
  const { spawnImpl, calls } = makeSpawn();
  const testDef = defineTest({
    name: 'no-ready',
    server: { command: 'node fake-server.js' },
    steps: [{ do: 'command', text: 'plugtest reload' }],
  });
  const session = await createSpawnSession(testDef, { spawnImpl });
  assert.ok(calls.length >= 1);
  await session.command('plugtest reload');
  assert.deepEqual(calls[0].child.stdin.writeCalls, ['plugtest reload\n']);
  await session.close();
});

test('a readyRegex match that arrives split across chunks is still detected', async () => {
  const { spawnImpl, calls } = makeSpawn();
  const testDef = spawnTest({ server: { command: 'java -jar s.jar', readyRegex: 'Done!', timeoutMs: 2000 } });
  const promise = createSpawnSession(testDef, { spawnImpl });
  const child = calls[0].child;
  child.stdout.push('Don');
  await new Promise((r) => setTimeout(r, 10));
  child.stdout.push('e!\n');
  const session = await promise;
  await session.close();
});

test('startup timeout fails with expected/actual and kills the server', async () => {
  const { spawnImpl, calls } = makeSpawn();
  const testDef = spawnTest({ server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 40 } });
  let err;
  try {
    await createSpawnSession(testDef, { spawnImpl });
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'expected startup timeout');
  assert.equal(err.code, 'startup-timeout');
  assert.match(err.message, /did not become ready within 40ms/);
  assert.equal(err.expected, 'server output matches /Done/ within 40ms');
  assert.match(err.actual, /timed out after 40ms/);
  assert.equal(calls.length, 1);
  // Teardown after a failed startup must have tried "stop" (fake exits on it).
  assert.ok(calls[0].child.stdin.writeCalls.includes('stop\n') || calls[0].child.killed.length >= 1);
});

test('startup timeout snippet includes the console tail captured so far', async () => {
  const { spawnImpl, calls } = makeSpawn();
  const testDef = spawnTest({ server: { command: 'java -jar s.jar', readyRegex: 'Never appears', timeoutMs: 40 } });
  const promise = createSpawnSession(testDef, { spawnImpl });
  calls[0].child.stdout.push('[12:00:00 INFO]: Starting minecraft server\n[12:00:01 INFO]: Loading plugins\n');
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'startup-timeout');
    assert.match(err.actual, /Starting minecraft server/);
    assert.match(err.actual, /Loading plugins/);
    return true;
  });
});

test('ready timeout can be overridden by options.timeoutMs', async () => {
  const { spawnImpl } = makeSpawn();
  const testDef = spawnTest(); // 2000ms in the doc
  const started = Date.now();
  await assert.rejects(
    () => createSpawnSession(testDef, { spawnImpl, timeoutMs: 30 }),
    (err) => err.code === 'startup-timeout' && err.expected.includes('within 30ms'),
  );
  assert.ok(Date.now() - started < 1500);
});

test('server exiting before readyRegex fails fast with its exit code', async () => {
  const { spawnImpl, calls } = makeSpawn();
  const promise = createSpawnSession(spawnTest(), { spawnImpl });
  const child = calls[0].child;
  child.stderr.push('Error: could not find or load main class server.jar\n');
  child.emit('exit', 1, null);
  child.emit('close', 1, null);
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 'startup-exit');
    assert.equal(err.expected, 'server output matches /Done \\(.*\\)! For help/ within 2000ms');
    assert.match(err.actual, /exit code 1/);
    assert.match(err.actual, /could not find or load main class/);
    return true;
  });
});

test('spawnImpl throwing and spawn error events are reported as startup failures', async () => {
  const throwing = () => {
    throw Object.assign(new Error('spawn java ENOENT'), { code: 'ENOENT' });
  };
  await assert.rejects(
    () => createSpawnSession(spawnTest(), { spawnImpl: throwing }),
    (err) => err.code === 'ENOENT' && /Failed to start server/.test(err.message) && /ENOENT/.test(err.actual),
  );

  const { spawnImpl, calls } = makeSpawn();
  const promise = createSpawnSession(spawnTest(), { spawnImpl });
  const child = calls[0].child;
  child.emit('error', Object.assign(new Error('spawn java ENOENT'), { code: 'ENOENT' }));
  await assert.rejects(promise, (err) => err.code === 'ENOENT' && /Server failed to start/.test(err.message));
});

test('spawnImpl returning a non-child is rejected', async () => {
  await assert.rejects(
    () => createSpawnSession(spawnTest(), { spawnImpl: () => null }),
    /spawnImpl did not return a child process/,
  );
});

test('invalid server.command (unbalanced quote) fails before spawning', async () => {
  let spawned = false;
  const testDef = spawnTest({ server: { command: 'java "unterminated' } });
  await assert.rejects(
    () => createSpawnSession(testDef, { spawnImpl: () => { spawned = true; } }),
    (err) => err.code === 'invalid-command' && /unterminated double quote/.test(err.message),
  );
  assert.equal(spawned, false);
});

/* ------------------------------------------------------------------ */
/* Console step + exit code                                            */
/* ------------------------------------------------------------------ */

test('console command step writes to server stdin and subsequent output is visible', async () => {
  const { spawnImpl, calls } = makeSpawn({
    onSpawn: (_cmd, _args, _opts, child) => {
      queueMicrotask(() => child.stdout.push('[12:00:00 INFO]: Done (0.5s)! For help, type "help"\n'));
      return child;
    },
  });
  const testDef = testDocWithCommands();
  const session = await createSpawnSession(testDef, { spawnImpl });
  const child = calls[0].child;
  await session.command('plugtest reload');
  assert.deepEqual(child.stdin.writeCalls, ['plugtest reload\n']);
  child.stdout.push('[12:00:01 INFO]: [PlugTest] Reloaded.\n');
  assert.ok(session.getConsole().some((line) => line.includes('[PlugTest] Reloaded.')));
  await session.close();
});

function testDocWithCommands() {
  return defineTest({
    name: 'console-test',
    server: { command: 'java -jar server.jar nogui', readyRegex: 'Done \\(.*\\)! For help', timeoutMs: 2000 },
    steps: [{ do: 'command', text: 'plugtest reload' }, { expect: 'console', contains: '[PlugTest] Reloaded.' }],
  });
}

test('writing a console command to a closed stdin fails the step with a clear error', async () => {
  const { spawnImpl, calls } = makeSpawn({
    onSpawn: (_cmd, _args, _opts, child) => {
      queueMicrotask(() => child.stdout.push('Done (0.1s)! For help, type "help"\n'));
      return child;
    },
  });
  const session = await createSpawnSession(testDocWithCommands(), { spawnImpl, stopGraceMs: 20, killGraceMs: 20, giveUpMs: 20 });
  const child = calls[0].child;
  child.stdin.destroyed = true;
  await assert.rejects(
    () => session.command('plugtest reload'),
    (err) => /server stdin is closed|Cannot write to server console/.test(err.message) && err.code === 'stdin',
  );
  await session.close();
});

test('unexpected server exit during a test is recorded for expect noError', async () => {
  const { spawnImpl, calls } = makeSpawn({
    onSpawn: (_cmd, _args, _opts, child) => {
      queueMicrotask(() => child.stdout.push('Done (0.1s)! For help, type "help"\n'));
      return child;
    },
  });
  const testDef = defineTest({
    name: 'crash-test',
    server: { command: 'java -jar server.jar nogui', readyRegex: 'Done', timeoutMs: 2000 },
    steps: [{ do: 'wait', ms: 30 }, { expect: 'noError' }],
  });
  const childRef = { child: null };
  const spawnWithRef = (cmd, args, opts) => {
    const child = spawnImpl(cmd, args, opts);
    childRef.child = child;
    return child;
  };
  const runPromise = runTest(testDef, { backend: 'spawn', spawnImpl: spawnWithRef });
  await new Promise((r) => setTimeout(r, 15));
  childRef.child.emit('exit', 137, null);
  childRef.child.emit('close', 137, null);
  const result = await runPromise;
  assert.equal(result.ok, false);
  assert.equal(result.failure.stepIndex, 1);
  assert.equal(result.failure.expected, 'no error lines in chat, console or backend errors');
  assert.match(result.failure.actual, /server exited unexpectedly \(exit code 137\)/);
});

/* ------------------------------------------------------------------ */
/* End-to-end through runTest with fake spawnImpl                      */
/* ------------------------------------------------------------------ */

test('runTest spawn backend: readyRegex + console step + exit code happy path', async () => {
  const server = new FakeChild();
  const bot = new FakeChild();
  const spawnCalls = [];
  const spawnImpl = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    if (command === 'java') return server;
    if (command === 'bot-runner') return bot;
    throw new Error(`unexpected command ${command}`);
  };

  // Bot runner scripted replies: respond to each JSON line written to stdin.
  bot.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.action === 'join') {
        bot.stdout.push(`${JSON.stringify({ id: msg.id, ok: true, playerCount: 1 })}\n`);
        bot.stdout.push(`${JSON.stringify({ event: 'chat', text: 'TestBot joined the game' })}\n`);
      } else if (msg.action === 'chat') {
        bot.stdout.push(`${JSON.stringify({ id: msg.id, ok: true, chat: ['Plugins (1): PlugTest v0.1.0'] })}\n`);
      } else if (msg.action === 'playerCount') {
        bot.stdout.push(`${JSON.stringify({ id: msg.id, ok: true, playerCount: 1 })}\n`);
      } else if (msg.action === 'quit') {
        bot.stdout.push(`${JSON.stringify({ id: msg.id, ok: true })}\n`);
        bot.exit(0);
      }
    }
  });

  const testDef = defineTest({
    name: 'spawn-e2e',
    server: { command: 'java -jar server.jar nogui', readyRegex: 'Done \\(.*\\)! For help', timeoutMs: 2000 },
    bot: { username: 'TestBot', host: '127.0.0.1', port: 25565 },
    steps: [
      { do: 'join' },
      { do: 'command', text: 'plugtest reload' },
      { do: 'chat', text: '/plugins' },
      { expect: 'chat', contains: 'PlugTest' },
      { expect: 'console', contains: '[PlugTest] Reloaded.' },
      { expect: 'playerCount', gte: 1 },
      { expect: 'noError' },
      { do: 'quit' },
    ],
  });

  server.stdin.onWrite = (chunk) => {
    if (String(chunk).trim() === 'plugtest reload') {
      setImmediate(() => server.stdout.push('[12:00:02 INFO]: [PlugTest] Reloaded.\n'));
    } else if (String(chunk).trim() === 'stop') {
      server.exit(0);
    }
  };

  const runPromise = runTest(testDef, { backend: 'spawn', spawnImpl, timeoutMs: 2000, botRunner: 'bot-runner' });
  await waitFor(() => spawnCalls.length >= 1);
  server.stdout.push('[12:00:00 INFO]: Starting\n');
  server.stdout.push('[12:00:01 INFO]: Done (0.5s)! For help, type "help"\n');
  const result = await runPromise;

  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(result.backend, 'spawn');
  assert.equal(result.passed, 8);
  assert.equal(result.failure, null);
  assert.deepEqual(spawnCalls[0].command, 'java');
  assert.deepEqual(spawnCalls[1].command, 'bot-runner');
  // Console command reached server stdin; bot join/chat reached the runner stdin.
  assert.ok(server.stdin.writeCalls.includes('plugtest reload\n'));
  assert.ok(bot.stdin.writeCalls.some((line) => JSON.parse(line).action === 'join'));
  assert.ok(bot.stdin.writeCalls.some((line) => JSON.parse(line).action === 'quit'));
  // Teardown: server got a polite stop and/or signals, bot stdin was ended.
  assert.ok(server.stdin.writeCalls.includes('stop\n') || server.killed.length >= 1);
});

test('spawn backend without bot runner: console-only steps pass, bot steps fail clearly', async () => {
  const { spawnImpl, calls } = makeSpawn({
    onSpawn: (_cmd, _args, _opts, child) => {
      queueMicrotask(() => child.stdout.push('Done (0.1s)! For help, type "help"\n'));
      return child;
    },
  });
  const consoleOnly = defineTest({
    name: 'console-only',
    server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 2000 },
    steps: [
      { do: 'command', text: 'plugtest reload' },
      { expect: 'console', contains: 'Done' },
      { expect: 'noError' },
    ],
  });
  const okResult = await runTest(consoleOnly, { backend: 'spawn', spawnImpl });
  assert.equal(okResult.ok, true, JSON.stringify(okResult.failure));
  assert.equal(calls.length, 1, 'only the server process should be spawned');

  const botNeed = defineTest({
    name: 'needs-bot',
    server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 2000 },
    steps: [{ do: 'join' }],
  });
  const bad = await runTest(botNeed, { backend: 'spawn', spawnImpl, env: {} });
  assert.equal(bad.ok, false);
  assert.equal(bad.failure.stepIndex, 0);
  assert.match(bad.failure.actual, /no bot runner configured/i);
  assert.match(bad.failure.expected, /PLUGTEST_BOT_RUNNER/);
});

test('bot runner can be supplied through the PLUGTEST_BOT_RUNNER env variable', async () => {
  const server = new FakeChild();
  const bot = new FakeChild();
  const spawnImpl = (command) => {
    if (command === 'java') return server;
    if (command === 'env-bot') return bot;
    throw new Error(`unexpected command ${command}`);
  };
  bot.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      bot.stdout.push(`${JSON.stringify({ id: msg.id, ok: true })}\n`);
      if (msg.action === 'quit') bot.exit(0);
    }
  });
  const testDef = defineTest({
    name: 'env-bot',
    server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 2000 },
    steps: [{ do: 'join' }, { do: 'chat', text: 'hi' }, { do: 'quit' }],
  });
  const runPromise = runTest(testDef, {
    backend: 'spawn',
    spawnImpl,
    env: { PLUGTEST_BOT_RUNNER: 'env-bot --verbose' },
  });
  await waitFor(() => server.stdout.listenerCount('data') > 0);
  server.stdout.push('Done (0.1s)! For help, type "help"\n');
  const result = await runPromise;
  assert.equal(result.ok, true, JSON.stringify(result.failure));
});

test('bot runner rejecting a request fails the action step with the runner message', async () => {
  const server = new FakeChild();
  const bot = new FakeChild();
  const spawnImpl = (command) => (command === 'java' ? server : bot);
  bot.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      bot.stdout.push(`${JSON.stringify({ id: msg.id, ok: false, error: 'connection refused' })}\n`);
    }
  });
  const testDef = defineTest({
    name: 'bot-reject',
    server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 2000 },
    steps: [{ do: 'join' }],
  });
  const runPromise = runTest(testDef, { backend: 'spawn', spawnImpl, botRunner: 'bot', stopGraceMs: 20, killGraceMs: 20, giveUpMs: 20 });
  await waitFor(() => server.stdout.listenerCount('data') > 0);
  server.stdout.push('Done (0.1s)! For help, type "help"\n');
  const result = await runPromise;
  assert.equal(result.ok, false);
  assert.equal(result.failure.stepIndex, 0);
  assert.match(result.failure.actual, /connection refused/);
  assert.match(result.failure.message, /Bot runner rejected "join"/);
});

test('bot runner that never answers hits the action timeout and fails the step', async () => {
  const server = new FakeChild();
  const bot = new FakeChild();
  const spawnImpl = (command) => (command === 'java' ? server : bot);
  const testDef = defineTest({
    name: 'bot-timeout',
    server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 2000 },
    steps: [{ do: 'command', text: 'say ready' }, { do: 'join' }],
  });
  const runPromise = runTest(testDef, {
    backend: 'spawn',
    spawnImpl,
    botRunner: 'silent-bot',
    actionTimeoutMs: 30,
    stopGraceMs: 20,
    killGraceMs: 20,
    giveUpMs: 20,
  });
  await waitFor(() => server.stdout.listenerCount('data') > 0);
  server.stdout.push('Done (0.1s)! For help, type "help"\n');
  const result = await runPromise;
  assert.equal(result.ok, false);
  assert.equal(result.failure.stepIndex, 1);
  assert.match(result.failure.actual, /no response within 30ms/);
});

test('startup failure through runTest reports a setup-phase failure with expected and actual', async () => {
  const { spawnImpl } = makeSpawn();
  const testDef = defineTest({
    name: 'startup-fail',
    server: { command: 'java -jar s.jar', readyRegex: 'Done', timeoutMs: 25 },
    steps: [{ do: 'join' }],
  });
  const result = await runTest(testDef, { backend: 'spawn', spawnImpl });
  assert.equal(result.ok, false);
  assert.equal(result.setup.ok, false);
  assert.equal(result.failure.phase, 'setup');
  assert.equal(result.failure.stepIndex, null);
  assert.equal(result.failure.expected, 'server output matches /Done/ within 25ms');
  assert.match(result.failure.actual, /timed out after 25ms/);
  assert.deepEqual(result.steps, []);
});
