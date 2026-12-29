import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STEP_KINDS,
  EXPECT_KINDS,
  DslError,
  parsePlugTest,
  validatePlugTest,
  validateTestFiles,
  listTestFiles,
  loadTestFile,
  defineTest,
  describeStep,
  errorsOf,
  toPlugTest,
} from '../src/core/dsl.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const EXAMPLES = path.join(ROOT, 'examples');

function base(overrides = {}) {
  return {
    name: 't',
    server: { command: 'java -jar server.jar nogui' },
    steps: [{ do: 'join' }],
    ...overrides,
  };
}

function errorsFor(doc) {
  const result = validatePlugTest(doc);
  assert.equal(result.ok, false, 'expected invalid document');
  return result.errors;
}

function pathsOf(errors) {
  return errors.map((e) => e.path);
}

/* ------------------------------------------------------------------ */
/* Valid documents                                                     */
/* ------------------------------------------------------------------ */

test('validatePlugTest accepts the brief example and fills in bot defaults', () => {
  const doc = {
    name: 'join-and-chat',
    server: { command: 'java -jar server.jar nogui', readyRegex: 'Done \\(.*\\)! For help', timeoutMs: 60000 },
    bot: { username: 'TestBot', host: '127.0.0.1', port: 25565 },
    steps: [
      { do: 'join' },
      { do: 'wait', ms: 500 },
      { do: 'chat', text: '/plugins' },
      { expect: 'chat', contains: 'PlugTest' },
      { expect: 'noError' },
    ],
  };
  const result = validatePlugTest(doc);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.test.name, 'join-and-chat');
  assert.deepEqual(result.test.server, {
    command: 'java -jar server.jar nogui',
    readyRegex: 'Done \\(.*\\)! For help',
    timeoutMs: 60000,
  });
  assert.deepEqual(result.test.bot, { username: 'TestBot', host: '127.0.0.1', port: 25565 });
  assert.equal(result.test.steps.length, 5);
});

test('validatePlugTest supplies defaults: bot identity, server.timeoutMs, no readyRegex', () => {
  const result = validatePlugTest(base());
  assert.equal(result.ok, true);
  assert.deepEqual(result.test.bot, { username: 'TestBot', host: '127.0.0.1', port: 25565 });
  assert.equal(result.test.server.timeoutMs, 60000);
  assert.equal('readyRegex' in result.test.server, false);
});

test('validatePlugTest accepts every documented action and expectation', () => {
  const result = validatePlugTest(
    base({
      steps: [
        { do: 'join' },
        { do: 'chat', text: 'hello' },
        { do: 'wait', ms: 0 },
        { do: 'command', text: 'say hi' },
        { do: 'quit' },
        { expect: 'chat', contains: 'x' },
        { expect: 'chat', regex: '^x$' },
        { expect: 'chat', contains: 'x', regex: 'x' },
        { expect: 'console', contains: 'Done' },
        { expect: 'console', regex: 'Done \\(.*\\)' },
        { expect: 'noError' },
        { expect: 'playerCount', gte: 1 },
        { expect: 'playerCount', eq: 2 },
        { expect: 'playerCount', gte: 1, eq: 2 },
      ],
    }),
  );
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.test.steps.length, 14);
  assert.deepEqual(STEP_KINDS, ['join', 'chat', 'wait', 'command', 'quit']);
  assert.deepEqual(EXPECT_KINDS, ['chat', 'console', 'noError', 'playerCount']);
});

test('validatePlugTest does not mutate its input', () => {
  const doc = base();
  const before = JSON.stringify(doc);
  validatePlugTest(doc);
  assert.equal(JSON.stringify(doc), before);
  assert.equal('bot' in doc, false);
  assert.equal('timeoutMs' in doc.server, false);
});

/* ------------------------------------------------------------------ */
/* Top-level errors                                                    */
/* ------------------------------------------------------------------ */

test('non-object documents report the root path', () => {
  assert.deepEqual(pathsOf(errorsFor(null)), ['$']);
  assert.deepEqual(pathsOf(errorsFor([])), ['$']);
  assert.deepEqual(pathsOf(errorsFor('text')), ['$']);
  assert.deepEqual(pathsOf(errorsFor(42)), ['$']);
  assert.match(errorsFor(null)[0].message, /object/i);
});

test('top-level field errors carry explicit paths', () => {
  const errors = errorsFor({});
  assert.deepEqual(pathsOf(errors), ['name', 'server', 'steps']);
  assert.match(errors.find((e) => e.path === 'name').message, /required/);

  const unknown = errorsFor(base({ step: [] }));
  assert.deepEqual(unknown.map((e) => e.path), ['step']);
  assert.match(unknown[0].message, /unknown top-level field "step"/);
});

test('name and description type checks', () => {
  assert.deepEqual(pathsOf(errorsFor(base({ name: '' }))), ['name']);
  assert.deepEqual(pathsOf(errorsFor(base({ name: '   ' }))), ['name']);
  assert.deepEqual(pathsOf(errorsFor(base({ name: 7 }))), ['name']);
  assert.deepEqual(pathsOf(errorsFor(base({ description: 5 }))), ['description']);
  assert.equal(validatePlugTest(base({ description: 'ok' })).ok, true);
});

/* ------------------------------------------------------------------ */
/* server and bot                                                      */
/* ------------------------------------------------------------------ */

test('server errors report paths for command, readyRegex, timeoutMs and unknown keys', () => {
  const missing = errorsFor({ name: 'x', server: {}, steps: [{ do: 'join' }] });
  assert.deepEqual(missing.map((e) => e.path), ['server.command']);

  const wrongType = errorsFor(base({ server: 'java -jar x' }));
  assert.deepEqual(pathsOf(wrongType), ['server']);

  const emptyCommand = errorsFor(base({ server: { command: '  ' } }));
  assert.deepEqual(pathsOf(emptyCommand), ['server.command']);

  const badRegex = errorsFor(base({ server: { command: 'x', readyRegex: 'Done (' } }));
  assert.deepEqual(pathsOf(badRegex), ['server.readyRegex']);
  assert.match(badRegex[0].message, /invalid regular expression/);

  const badTimeout = errorsFor(base({ server: { command: 'x', timeoutMs: 0 } }));
  assert.deepEqual(pathsOf(badTimeout), ['server.timeoutMs']);
  assert.deepEqual(pathsOf(errorsFor(base({ server: { command: 'x', timeoutMs: -1 } }))), ['server.timeoutMs']);
  assert.deepEqual(pathsOf(errorsFor(base({ server: { command: 'x', timeoutMs: 'fast' } }))), ['server.timeoutMs']);

  const unknown = errorsFor(base({ server: { command: 'x', ready: 'Done' } }));
  assert.deepEqual(pathsOf(unknown), ['server.ready']);
});

test('bot field errors report paths for username, host, port and unknown keys', () => {
  assert.deepEqual(pathsOf(errorsFor(base({ bot: 'Alice' }))), ['bot']);
  assert.deepEqual(pathsOf(errorsFor(base({ bot: { username: '' } }))), ['bot.username']);
  assert.deepEqual(pathsOf(errorsFor(base({ bot: { host: 3 } }))), ['bot.host']);
  for (const port of [0, 65536, 1.5, '25565', -1]) {
    assert.deepEqual(pathsOf(errorsFor(base({ bot: { port } }))), ['bot.port'], `port=${port}`);
  }
  assert.equal(validatePlugTest(base({ bot: { port: 1 } })).ok, true);
  assert.equal(validatePlugTest(base({ bot: { port: 65535 } })).ok, true);
  assert.deepEqual(pathsOf(errorsFor(base({ bot: { user: 'x' } }))), ['bot.user']);
});

/* ------------------------------------------------------------------ */
/* steps                                                               */
/* ------------------------------------------------------------------ */

test('steps errors: missing, wrong type, empty', () => {
  const missing = errorsFor({ name: 'x', server: { command: 'x' } });
  assert.deepEqual(pathsOf(missing), ['steps']);
  const wrong = errorsFor(base({ steps: { do: 'join' } }));
  assert.deepEqual(pathsOf(wrong), ['steps']);
  const empty = errorsFor(base({ steps: [] }));
  assert.deepEqual(pathsOf(empty), ['steps']);
});

test('a step must be an object with exactly one of do/expect', () => {
  const errors = errorsFor(base({ steps: ['join', {}, { do: 'join', expect: 'noError' }] }));
  assert.deepEqual(pathsOf(errors), ['steps[0]', 'steps[1]', 'steps[2]']);
  assert.match(errors[0].message, /step must be an object/);
  assert.match(errors[1].message, /"do".*"expect"/);
  assert.match(errors[2].message, /both/);
});

test('unknown actions and expectations list allowed values', () => {
  const actionErrors = errorsFor(base({ steps: [{ do: 'sleep' }] }));
  assert.deepEqual(pathsOf(actionErrors), ['steps[0].do']);
  assert.match(actionErrors[0].message, /unknown action "sleep"/);
  assert.match(actionErrors[0].message, /join, chat, wait, command, quit/);

  const expectErrors = errorsFor(base({ steps: [{ expect: 'crash' }] }));
  assert.deepEqual(pathsOf(expectErrors), ['steps[0].expect']);
  assert.match(expectErrors[0].message, /unknown expectation "crash"/);
});

test('action field validation: text on chat/command, ms on wait', () => {
  const errors = errorsFor(
    base({
      steps: [
        { do: 'chat' },
        { do: 'chat', text: '' },
        { do: 'chat', text: 5 },
        { do: 'command' },
        { do: 'command', text: '' },
        { do: 'wait' },
        { do: 'wait', ms: -1 },
        { do: 'wait', ms: '500' },
      ],
    }),
  );
  assert.deepEqual(pathsOf(errors), [
    'steps[0].text',
    'steps[1].text',
    'steps[2].text',
    'steps[3].text',
    'steps[4].text',
    'steps[5].ms',
    'steps[6].ms',
    'steps[7].ms',
  ]);
  // wait 0 is legal (no-op delay)
  assert.equal(validatePlugTest(base({ steps: [{ do: 'wait', ms: 0 }] })).ok, true);
});

test('fields that do not belong to an action are rejected with the exact path', () => {
  const errors = errorsFor(
    base({
      steps: [
        { do: 'join', text: 'hi' },
        { do: 'quit', ms: 10 },
        { do: 'chat', text: '/plugins', ms: 5 },
        { do: 'wait', ms: 5, text: 'x' },
      ],
    }),
  );
  assert.deepEqual(pathsOf(errors), ['steps[0].text', 'steps[1].ms', 'steps[2].ms', 'steps[3].text']);
});

test('chat/console expectations need contains and/or regex and validate regex syntax', () => {
  const errors = errorsFor(
    base({
      steps: [
        { expect: 'chat' },
        { expect: 'console', contains: '' },
        { expect: 'chat', regex: '[' },
        { expect: 'console', contains: 'x', gte: 1 },
        { expect: 'chat', contains: 5 },
      ],
    }),
  );
  assert.deepEqual(pathsOf(errors), [
    'steps[0]',
    'steps[1].contains',
    'steps[2].regex',
    'steps[3].gte',
    'steps[4].contains',
  ]);
  assert.match(errors[0].message, /at least one of "contains" or "regex"/);
  assert.match(errors[2].message, /invalid regular expression/);
});

test('playerCount needs gte and/or eq and restricts its fields', () => {
  const errors = errorsFor(
    base({
      steps: [
        { expect: 'playerCount' },
        { expect: 'playerCount', gte: -1 },
        { expect: 'playerCount', eq: '1' },
        { expect: 'playerCount', eq: 1, contains: 'x' },
      ],
    }),
  );
  assert.deepEqual(pathsOf(errors), ['steps[0]', 'steps[1].gte', 'steps[2].eq', 'steps[3].contains']);
  assert.match(errors[0].message, /at least one of "gte" or "eq"/);
});

test('noError takes no extra fields', () => {
  const errors = errorsFor(base({ steps: [{ expect: 'noError', contains: 'x' }] }));
  assert.deepEqual(pathsOf(errors), ['steps[0].contains']);
});

test('all errors are collected, not just the first, with stable step indexes', () => {
  const errors = errorsFor(
    base({
      name: '',
      server: { command: 'x', readyRegex: '(' },
      bot: { port: 0 },
      steps: [
        { do: 'chat' },
        { do: 'wait', ms: -5 },
        { expect: 'playerCount' },
      ],
    }),
  );
  assert.deepEqual(pathsOf(errors), [
    'name',
    'server.readyRegex',
    'bot.port',
    'steps[0].text',
    'steps[1].ms',
    'steps[2]',
  ]);
});

/* ------------------------------------------------------------------ */
/* parsePlugTest / loadTestFile / DslError                             */
/* ------------------------------------------------------------------ */

test('parsePlugTest returns the normalized test for valid JSON', () => {
  const test = parsePlugTest(JSON.stringify(base()));
  assert.equal(test.name, 't');
  assert.equal(test.bot.username, 'TestBot');
});

test('parsePlugTest throws DslError with path errors for valid JSON / invalid schema', () => {
  let caught;
  try {
    parsePlugTest(JSON.stringify(base({ steps: [{ do: 'nope' }] })), { file: 'x.json' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof DslError);
  assert.equal(caught.code, 'invalid');
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].path, 'steps[0].do');
  assert.match(caught.message, /steps\[0\]\.do/);
  assert.match(caught.message, /x\.json/);
});

test('parsePlugTest throws a SyntaxError carrying the JSON parse location on bad JSON', () => {
  let caught;
  try {
    parsePlugTest('{ "name": ', { file: 'broken.plugtest.json' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SyntaxError);
  assert.equal(caught.code, 'parse');
  assert.equal(caught.errors.length, 1);
  assert.equal(caught.errors[0].path, '$');
  assert.match(caught.message, /Invalid JSON in broken\.plugtest\.json/);
});

test('loadTestFile loads both bundled examples and reports a missing file clearly', () => {
  const pass = loadTestFile(path.join(EXAMPLES, 'join-and-chat.plugtest.json'));
  assert.equal(pass.name, 'join-and-chat');
  assert.equal(pass.steps.length, 5);
  const fail = loadTestFile(path.join(EXAMPLES, 'fail.plugtest.json'));
  assert.equal(fail.name, 'fail-demo');
  assert.equal(fail.steps.length, 4);

  let caught;
  try {
    loadTestFile(path.join(EXAMPLES, 'nope.plugtest.json'));
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assert.equal(caught.code, 'not-found');
});

test('defineTest throws DslError on invalid docs and returns normalized tests on valid ones', () => {
  assert.equal(defineTest(base()).bot.port, 25565);
  assert.throws(() => defineTest({ name: 'x' }), (err) => err instanceof DslError && err.errors.length === 2);
});

test('errorsOf normalizes DslError, SyntaxError and plain errors', () => {
  assert.deepEqual(errorsOf(new DslError([{ path: 'steps[0].do', message: 'bad' }])), [
    { path: 'steps[0].do', message: 'bad' },
  ]);
  assert.deepEqual(errorsOf(new Error('boom')), [{ path: '$', message: 'boom' }]);
  assert.deepEqual(errorsOf(null), [{ path: '$', message: 'null' }]);
});

/* ------------------------------------------------------------------ */
/* File helpers and descriptions                                       */
/* ------------------------------------------------------------------ */

test('validateTestFiles returns per-file ok/errors without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugtest-dsl-'));
  try {
    fs.writeFileSync(path.join(dir, 'bad.plugtest.json'), JSON.stringify(base({ steps: [{ do: 'chat' }] })));
    const results = validateTestFiles(
      ['join-and-chat.plugtest.json', 'bad.plugtest.json', 'missing.plugtest.json'],
      { cwd: dir },
    );
    // first file does not exist in the temp dir; point at it with an absolute path instead
    const real = validateTestFiles(
      [path.join(EXAMPLES, 'join-and-chat.plugtest.json'), path.join(dir, 'bad.plugtest.json'), path.join(dir, 'missing.plugtest.json')],
      { cwd: dir },
    );
    assert.equal(real[0].ok, true);
    assert.equal(real[0].name, 'join-and-chat');
    assert.equal(real[0].stepCount, 5);
    assert.equal(real[1].ok, false);
    assert.deepEqual(real[1].errors.map((e) => e.path), ['steps[0].text']);
    assert.equal(real[2].ok, false);
    assert.equal(real[2].errors.length, 1);

    assert.equal(results[0].ok, false);
    assert.equal(results[1].ok, false);
    assert.equal(results[2].ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listTestFiles includes indexed step labels', () => {
  const listed = listTestFiles(['join-and-chat.plugtest.json', 'fail.plugtest.json'], { cwd: EXAMPLES });
  assert.equal(listed.length, 2);
  assert.equal(listed[0].ok, true);
  assert.deepEqual(
    listed[0].steps.map((s) => [s.index, s.label]),
    [
      [0, 'join'],
      [1, 'wait 500ms'],
      [2, 'chat "/plugins"'],
      [3, 'expect chat contains "PlugTest"'],
      [4, 'expect noError'],
    ],
  );
  assert.equal(listed[1].ok, true);
  assert.equal(listed[1].steps[2].label, 'expect chat contains "NotInstalledPlugin"');
});

test('describeStep formats every step kind', () => {
  assert.equal(describeStep({ do: 'join' }), 'join');
  assert.equal(describeStep({ do: 'quit' }), 'quit');
  assert.equal(describeStep({ do: 'wait', ms: 250 }), 'wait 250ms');
  assert.equal(describeStep({ do: 'chat', text: '/plugins' }), 'chat "/plugins"');
  assert.equal(describeStep({ do: 'command', text: 'say hi' }), 'command "say hi"');
  assert.equal(describeStep({ expect: 'chat', contains: 'x', regex: 'y' }), 'expect chat contains "x" & regex /y/');
  assert.equal(describeStep({ expect: 'console', regex: 'Done' }), 'expect console regex /Done/');
  assert.equal(describeStep({ expect: 'noError' }), 'expect noError');
  assert.equal(describeStep({ expect: 'playerCount', gte: 1, eq: 1 }), 'expect playerCount >= 1 & == 1');
  assert.equal(describeStep({ expect: 'playerCount', eq: 0 }), 'expect playerCount == 0');
  assert.equal(describeStep(null), '?');
});

test('toPlugTest unwraps default and plugtest exports', () => {
  const doc = base();
  assert.equal(toPlugTest(doc), doc);
  assert.equal(toPlugTest({ default: doc }), doc);
  assert.equal(toPlugTest({ plugtest: doc }), doc);
  assert.equal(toPlugTest({ other: true }).other, true);
});
