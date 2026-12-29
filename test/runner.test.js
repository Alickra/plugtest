import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineTest, loadTestFile } from '../src/core/dsl.js';
import { runTest, runTests, createBackend, snippetLines } from '../src/core/runner.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const EXAMPLES = path.join(ROOT, 'examples');

function mockBackend(overrides = {}) {
  const calls = [];
  const createSession = async (test) => {
    const session = {
      kind: 'mock',
      join: async () => calls.push(['join']),
      chat: async (text) => calls.push(['chat', text]),
      command: async (text) => calls.push(['command', text]),
      quit: async () => calls.push(['quit']),
      getChat: () => overrides.chat ?? [],
      getConsole: () => overrides.console ?? [],
      getErrors: () => overrides.errors ?? [],
      getPlayerCount: async () => ('playerCount' in overrides ? overrides.playerCount : 0),
      close: async () => calls.push(['close']),
      ...overrides.session,
    };
    if (overrides.createSession) return overrides.createSession(test, session);
    return session;
  };
  return { kind: overrides.kind ?? 'custom', createSession, calls };
}

function testDoc(steps, overrides = {}) {
  return defineTest({
    name: 'runner-test',
    server: { command: 'java -jar server.jar nogui' },
    steps,
    ...overrides,
  });
}

/* ------------------------------------------------------------------ */
/* Passing runs                                                        */
/* ------------------------------------------------------------------ */

test('runTest runs the brief passing scenario and records every step', async () => {
  const testDef = testDoc([
    { do: 'join' },
    { do: 'wait', ms: 1 },
    { do: 'chat', text: '/plugins' },
    { expect: 'chat', contains: 'PlugTest' },
    { expect: 'noError' },
  ]);
  const backend = mockBackend({
    chat: ['TestBot joined the game', '<TestBot> /plugins', 'Plugins (1): PlugTest v0.1.0'],
    console: ['[12:00:00 INFO]: Done (0.123s)! For help, type "help"'],
  });
  const result = await runTest(testDef, { backend, file: 'sample.json' });
  assert.equal(result.ok, true);
  assert.equal(result.name, 'runner-test');
  assert.equal(result.file, 'sample.json');
  assert.equal(result.backend, 'custom');
  assert.equal(result.failure, null);
  assert.equal(result.setup.ok, true);
  assert.equal(result.passed, 5);
  assert.equal(result.failed, 0);
  assert.equal(result.total, 5);
  assert.equal(result.steps.length, 5);
  assert.deepEqual(result.steps.map((s) => s.ok), [true, true, true, true, true]);
  assert.deepEqual(result.steps.map((s) => s.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(result.steps.map((s) => s.label), [
    'join',
    'wait 1ms',
    'chat "/plugins"',
    'expect chat contains "PlugTest"',
    'expect noError',
  ]);
  assert.deepEqual(backend.calls, [['join'], ['chat', '/plugins'], ['close']]);
  assert.equal(result.transcript.chat.length, 3);
  assert.equal(result.transcript.console.length, 1);
  assert.equal(result.durationMs >= 0, true);
});

test('runTest works with the real mock backend (examples/join-and-chat)', async () => {
  const testDef = loadTestFile(path.join(EXAMPLES, 'join-and-chat.plugtest.json'));
  const result = await runTest(testDef, { backend: 'mock' });
  assert.equal(result.ok, true);
  assert.equal(result.backend, 'mock');
  assert.equal(result.passed, 5);
  assert.equal(result.failed, 0);
  assert.equal(result.transcript.playerCount, 1);
  assert.ok(result.transcript.chat.some((line) => line.includes('Plugins (1): PlugTest')));
});

test('default backend is mock', async () => {
  const testDef = loadTestFile(path.join(EXAMPLES, 'join-and-chat.plugtest.json'));
  const result = await runTest(testDef);
  assert.equal(result.ok, true);
  assert.equal(result.backend, 'mock');
});

test('a session is closed even when a step fails', async () => {
  const testDef = testDoc([{ do: 'join' }, { expect: 'chat', contains: 'missing' }]);
  const backend = mockBackend({ chat: ['nothing here'] });
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, false);
  assert.deepEqual(backend.calls, [['join'], ['close']]);
});

/* ------------------------------------------------------------------ */
/* Failure shape                                                       */
/* ------------------------------------------------------------------ */

test('failed chat expectation reports step index, expected and actual snippet', async () => {
  const testDef = testDoc([
    { do: 'join' },
    { do: 'chat', text: '/plugins' },
    { expect: 'chat', contains: 'NotInstalledPlugin' },
    { expect: 'noError' },
  ]);
  const backend = mockBackend({
    chat: ['TestBot joined the game', '<TestBot> /plugins', 'Plugins (1): PlugTest v0.1.0'],
  });
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, false);
  assert.equal(result.passed, 2);
  assert.equal(result.failed, 1);
  assert.equal(result.total, 4);
  assert.equal(result.failure.phase, 'step');
  assert.equal(result.failure.stepIndex, 2);
  assert.equal(result.failure.label, 'expect chat contains "NotInstalledPlugin"');
  assert.equal(result.failure.expected, 'chat contains "NotInstalledPlugin"');
  assert.match(result.failure.actual, /Plugins \(1\): PlugTest v0\.1\.0/);
  assert.match(result.failure.message, /expected chat to contain/);

  const failedStep = result.steps[2];
  assert.equal(failedStep.index, 2);
  assert.equal(failedStep.ok, false);
  assert.equal(failedStep.skipped, false);
  assert.equal(failedStep.error.expected, 'chat contains "NotInstalledPlugin"');
  assert.match(failedStep.error.actual, /<TestBot> \/plugins/);

  // After a failure the remaining steps are marked skipped, not executed.
  assert.equal(result.steps[3].ok, false);
  assert.equal(result.steps[3].skipped, true);
  assert.equal(result.failed, 1);
});

test('regex expectation failure shows the regex in expected and transcript in actual', async () => {
  const testDef = testDoc([{ expect: 'console', regex: '^Done \\(\\d+\\.\\d+s\\)' }]);
  const backend = mockBackend({ console: ['Starting server', 'Loaded 3 plugins'] });
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, false);
  assert.equal(result.failure.stepIndex, 0);
  assert.equal(result.failure.expected, 'console matches regex /^Done \\(\\d+\\.\\d+s\\)/');
  assert.match(result.failure.actual, /Loaded 3 plugins/);
});

test('empty transcript produces a readable actual snippet', async () => {
  const testDef = testDoc([{ expect: 'console', contains: 'Done' }]);
  const result = await runTest(testDef, { backend: mockBackend({ console: [] }) });
  assert.equal(result.ok, false);
  assert.equal(result.failure.actual, 'no console output captured');
});

test('noError fails when chat, console or transport errors contain error lines', async () => {
  const cases = [
    { chat: ['<TestBot> something [ERROR]: boom'] },
    { console: ['[12:00:00 ERROR]: Failed to enable PlugTest'] },
    { console: ['java.lang.NullPointerException at Foo.bar'] },
    { errors: ['server exited unexpectedly (exit code 1)'] },
  ];
  for (const overrides of cases) {
    const testDef = testDoc([{ expect: 'noError' }]);
    const result = await runTest(testDef, { backend: mockBackend(overrides) });
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.equal(result.failure.stepIndex, 0);
    assert.equal(result.failure.expected, 'no error lines in chat, console or backend errors');
    assert.match(result.failure.actual, /error line\(s\)/);
  }
});

test('noError ignores benign lines that merely contain the word error in chat', async () => {
  const testDef = testDoc([{ expect: 'noError' }]);
  const result = await runTest(testDef, {
    backend: mockBackend({ chat: ['<TestBot> there were zero errors today'], console: ['[INFO]: Everything ok'] }),
  });
  assert.equal(result.ok, true);
});

test('playerCount expectation supports gte and eq with expected/actual', async () => {
  const testDef = testDoc([{ expect: 'playerCount', gte: 2 }]);
  const low = await runTest(testDef, { backend: mockBackend({ playerCount: 1 }) });
  assert.equal(low.ok, false);
  assert.equal(low.failure.expected, 'playerCount >= 2');
  assert.equal(low.failure.actual, 'playerCount = 1');

  const ok = await runTest(testDoc([{ expect: 'playerCount', gte: 2, eq: 2 }]), {
    backend: mockBackend({ playerCount: 2 }),
  });
  assert.equal(ok.ok, true);

  const mismatchEq = await runTest(testDoc([{ expect: 'playerCount', eq: 3 }]), {
    backend: mockBackend({ playerCount: 2 }),
  });
  assert.equal(mismatchEq.ok, false);
  assert.equal(mismatchEq.failure.expected, 'playerCount == 3');
  assert.equal(mismatchEq.failure.actual, 'playerCount = 2');
});

test('playerCount fails clearly when the backend cannot report a count', async () => {
  const testDef = testDoc([{ expect: 'playerCount', gte: 1 }]);
  const result = await runTest(testDef, { backend: mockBackend({ playerCount: null }) });
  assert.equal(result.ok, false);
  assert.match(result.failure.actual, /player count unavailable/);

  const throwing = await runTest(testDef, {
    backend: mockBackend({
      session: {
        getPlayerCount: async () => {
          throw new Error('no bot runner');
        },
      },
    }),
  });
  assert.equal(throwing.ok, false);
  assert.match(throwing.failure.actual, /player count unavailable: no bot runner/);
});

test('backend action errors carry expected/actual from the error and fail at that step', async () => {
  const testDef = testDoc([{ do: 'join' }, { do: 'chat', text: '/plugins' }]);
  const backend = mockBackend({
    session: {
      chat: async () => {
        const err = new Error('bot not joined');
        err.expected = 'bot joined';
        err.actual = 'bot not joined';
        throw err;
      },
    },
  });
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, false);
  assert.equal(result.failure.stepIndex, 1);
  assert.equal(result.failure.expected, 'bot joined');
  assert.equal(result.failure.actual, 'bot not joined');
  assert.equal(result.failure.message, 'bot not joined');
});

test('setup failure (createSession rejects) is reported without steps', async () => {
  const testDef = testDoc([{ do: 'join' }, { expect: 'noError' }]);
  const started = Date.now();
  const backend = {
    kind: 'spawn',
    async createSession() {
      const err = new Error('Server did not become ready within 10ms');
      err.expected = 'server output matches /Done/ within 10ms';
      err.actual = 'timed out after 10ms';
      throw err;
    },
  };
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, false);
  assert.equal(result.setup.ok, false);
  assert.equal(result.setup.error.message, 'Server did not become ready within 10ms');
  assert.equal(result.failure.phase, 'setup');
  assert.equal(result.failure.stepIndex, null);
  assert.equal(result.failure.expected, 'server output matches /Done/ within 10ms');
  assert.equal(result.failure.actual, 'timed out after 10ms');
  assert.deepEqual(result.steps, []);
  assert.equal(result.total, 2);
  assert.equal(result.passed, 0);
  assert.ok(Date.now() - started < 2000);
});

/* ------------------------------------------------------------------ */
/* Actions: quit, command, wait                                        */
/* ------------------------------------------------------------------ */

test('command, wait and quit are dispatched to the session in order', async () => {
  const testDef = testDoc([
    { do: 'command', text: 'plugtest reload' },
    { do: 'wait', ms: 5 },
    { do: 'quit' },
  ]);
  const backend = mockBackend();
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, true);
  assert.deepEqual(backend.calls, [['command', 'plugtest reload'], ['quit'], ['close']]);
  assert.ok(result.steps[1].durationMs >= 4, `wait measured ${result.steps[1].durationMs}ms`);
});

test('a failed quit is reported as a step failure', async () => {
  const testDef = testDoc([{ do: 'quit' }]);
  const backend = mockBackend({
    session: {
      quit: async () => {
        throw new Error('connection reset');
      },
    },
  });
  const result = await runTest(testDef, { backend });
  assert.equal(result.ok, false);
  assert.equal(result.failure.stepIndex, 0);
  assert.equal(result.failure.actual, 'connection reset');
  assert.deepEqual(backend.calls, [['close']]);
});

/* ------------------------------------------------------------------ */
/* Backend selection and runTests                                      */
/* ------------------------------------------------------------------ */

test('createBackend rejects unknown backend names', () => {
  assert.equal(createBackend('mock').kind, 'mock');
  assert.equal(createBackend('spawn').kind, 'spawn');
  assert.throws(() => createBackend('docker'), /Unknown backend: docker/);
});

test('runTests aggregates multiple tests and continues after a failure', async () => {
  const pass = testDoc(
    [{ do: 'join' }, { do: 'chat', text: '/plugins' }, { expect: 'chat', contains: 'PlugTest' }],
    { name: 'passing' },
  );
  const fail = testDoc([{ do: 'join' }, { expect: 'chat', contains: 'Nope' }], { name: 'failing' });
  const summary = await runTests(
    [
      { test: pass, file: 'a.json' },
      { test: fail, file: 'b.json' },
    ],
    { backend: 'mock' },
  );
  assert.equal(summary.ok, false);
  assert.equal(summary.total, 2);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.tests.length, 2);
  assert.equal(summary.tests[0].ok, true);
  assert.equal(summary.tests[0].file, 'a.json');
  assert.equal(summary.tests[1].ok, false);
  assert.equal(summary.tests[1].file, 'b.json');
  assert.equal(summary.tests[1].failure.stepIndex, 1);
});

test('runTests returns a passing summary for the two bundled examples (one failing)', async () => {
  const pass = loadTestFile(path.join(EXAMPLES, 'join-and-chat.plugtest.json'));
  const fail = loadTestFile(path.join(EXAMPLES, 'fail.plugtest.json'));
  const summary = await runTests([{ test: pass, file: 'join-and-chat.plugtest.json' }, { test: fail, file: 'fail.plugtest.json' }]);
  assert.equal(summary.ok, false);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.tests[0].failure, null);
  assert.equal(summary.tests[1].failure.stepIndex, 2);
});

test('snippetLines keeps the tail and notes omitted lines', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
  const snippet = snippetLines(lines, { max: 3 });
  assert.match(snippet, /\.\.\. 9 earlier line\(s\) omitted/);
  assert.match(snippet, /line 9\nline 10\nline 11$/);
  assert.equal(snippetLines([], { empty: 'nothing' }), 'nothing');

  const long = snippetLines(['x'.repeat(500)]);
  assert.equal(long.length, 240);
  assert.ok(long.endsWith('...'));
});
