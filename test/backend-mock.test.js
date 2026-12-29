import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createMockBackend, createMockSession } from '../src/core/backend-mock.js';
import { defineTest } from '../src/core/dsl.js';
import { runTest } from '../src/core/runner.js';

function demoTest(overrides = {}) {
  return defineTest({
    name: 'mock-test',
    server: { command: 'java -jar server.jar nogui' },
    bot: { username: 'TestBot', host: '127.0.0.1', port: 25565 },
    steps: [{ do: 'join' }],
    ...overrides,
  });
}

test('mock backend is deterministic: two sessions produce identical transcripts', async () => {
  const testDef = demoTest({
    steps: [
      { do: 'join' },
      { do: 'chat', text: '/plugins' },
      { do: 'command', text: 'plugtest reload' },
    ],
  });
  const backend = createMockBackend();
  const a = await backend.createSession(testDef, {});
  await a.join();
  await a.chat('/plugins');
  await a.command('plugtest reload');
  const first = { chat: a.getChat(), console: a.getConsole() };
  await a.close();

  const b = await backend.createSession(testDef, {});
  await b.join();
  await b.chat('/plugins');
  await b.command('plugtest reload');
  const second = { chat: b.getChat(), console: b.getConsole() };
  await b.close();

  assert.deepEqual(first, second);
  assert.equal(backend.kind, 'mock');
});

test('join adds the bot, increments playerCount and logs to console', async () => {
  const session = createMockSession(demoTest());
  assert.equal(session.getPlayerCount(), 0);
  await session.join();
  assert.equal(session.getPlayerCount(), 1);
  assert.ok(session.getChat().some((line) => line.includes('TestBot joined the game')));
  assert.ok(session.getConsole().some((line) => line.includes('TestBot joined the game')));
});

test('join twice fails with expected/actual', async () => {
  const session = createMockSession(demoTest());
  await session.join();
  await assert.rejects(
    () => session.join(),
    (err) => err.message.includes('already joined') && Boolean(err.expected) && Boolean(err.actual),
  );
});

test('chat before join fails clearly', async () => {
  const session = createMockSession(demoTest());
  await assert.rejects(
    () => session.chat('/plugins'),
    (err) => /not joined/.test(err.message) && /join/.test(err.message),
  );
});

test('chat echoes the message and known slash commands produce plugin output', async () => {
  const session = createMockSession(demoTest());
  await session.join();

  await session.chat('hello world');
  assert.ok(session.getChat().includes('<TestBot> hello world'));
  assert.ok(session.getConsole().some((line) => line.includes('<TestBot> hello world')));

  await session.chat('/plugins');
  assert.ok(session.getChat().includes('Plugins (1): PlugTest v0.1.0'));

  await session.chat('/plugtest');
  assert.ok(session.getChat().includes('[PlugTest] Plugin is running.'));

  await session.chat('/help');
  assert.ok(session.getChat().some((line) => line.startsWith('PlugTest commands:')));

  await session.chat('/list');
  assert.ok(session.getChat().includes('There are 1 of a max of 20 players online: TestBot'));

  await session.chat('/unknowncmd');
  assert.ok(session.getChat().includes('Unknown command. Type "/help" for help.'));
});

test('console commands: say, list, plugtest reload, op, save-all, stop and generic fallback', async () => {
  const session = createMockSession(demoTest());
  await session.join();
  await session.command('say hello');
  assert.ok(session.getChat().includes('[Server] hello'));
  assert.ok(session.getConsole().some((line) => line.includes('[Server] hello')));

  await session.command('list');
  assert.ok(session.getConsole().some((line) => /There are 1 of a max of 20 players online: TestBot/.test(line)));

  await session.command('plugtest reload');
  assert.ok(session.getConsole().some((line) => line.includes('[PlugTest] Reloaded.')));

  await session.command('plugtest');
  assert.ok(session.getConsole().some((line) => line.includes('[PlugTest] Plugin is running.')));

  await session.command('op TestBot');
  assert.ok(session.getConsole().some((line) => line.includes('Made TestBot a server operator')));

  await session.command('save-all');
  assert.ok(session.getConsole().some((line) => line.includes('Saved the game')));

  await session.command('customcmd a b');
  assert.ok(session.getConsole().some((line) => line.includes('Executed console command: customcmd a b')));

  await session.command('stop');
  assert.ok(session.getConsole().some((line) => line.includes('Stopping the server')));
  await assert.rejects(() => session.command('list'), /stopped|not running/);
  await assert.rejects(() => session.join(), /stopped/);
});

test('quit removes the bot and resets playerCount; quitting twice is a no-op', async () => {
  const session = createMockSession(demoTest());
  await session.join();
  await session.quit();
  assert.equal(session.getPlayerCount(), 0);
  assert.ok(session.getChat().includes('TestBot left the game'));
  await session.quit(); // no-op, no throw
});

test('bot username from the test document is used in mock output', async () => {
  const session = createMockSession(demoTest({ bot: { username: 'Alice', host: 'localhost', port: 25565 } }));
  await session.join();
  await session.chat('hi');
  assert.ok(session.getChat().includes('Alice joined the game'));
  assert.ok(session.getChat().includes('<Alice> hi'));
});

test('mock transcript accessors return copies, not internal state', async () => {
  const session = createMockSession(demoTest());
  const chat = session.getChat();
  chat.push('tampered');
  assert.equal(session.getChat().includes('tampered'), false);
});

test('mock session works end-to-end through runTest for playerCount and console expectations', async () => {
  const testDef = demoTest({
    steps: [
      { do: 'join' },
      { do: 'command', text: 'plugtest reload' },
      { do: 'command', text: 'say server restarting' },
      { expect: 'console', contains: '[PlugTest] Reloaded.' },
      { expect: 'console', regex: 'Done \\(.*\\)! For help' },
      { expect: 'chat', contains: '[Server] server restarting' },
      { expect: 'playerCount', eq: 1 },
      { do: 'quit' },
      { expect: 'playerCount', eq: 0 },
      { expect: 'noError' },
    ],
  });
  const result = await runTest(testDef, { backend: 'mock' });
  assert.equal(result.ok, true, JSON.stringify(result.failure));
  assert.equal(result.passed, 10);
  assert.equal(result.transcript.playerCount, 0);
});
