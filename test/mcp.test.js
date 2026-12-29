import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createMcpServer } from '../src/mcp/server.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'plugtest.js');
const EXAMPLES = path.join(ROOT, 'examples');

function makeFakes(overrides = {}) {
  const calls = [];
  const handlers = {
    plugtest_run(args) {
      calls.push({ tool: 'plugtest_run', args });
      return { ok: true, total: 1, passed: 1, failed: 0, tests: [] };
    },
    plugtest_validate(args) {
      calls.push({ tool: 'plugtest_validate', args });
      return { ok: true, results: [] };
    },
    plugtest_list(args) {
      calls.push({ tool: 'plugtest_list', args });
      return { ok: true, tests: [] };
    },
    ...overrides,
  };
  return { calls, handlers };
}

function req(id, method, params) {
  return { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
}

function textOf(response) {
  assert.equal(response.jsonrpc, '2.0');
  assert.ok(response.result, 'expected a result');
  assert.equal(response.result.isError, false);
  assert.equal(response.result.content.length, 1);
  assert.equal(response.result.content[0].type, 'text');
  return response.result.content[0].text;
}

/* ------------------------------------------------------------------ */
/* handleMessage: handshake and discovery                              */
/* ------------------------------------------------------------------ */

test('initialize echoes requested protocolVersion and returns contract fields', async () => {
  const { handlers } = makeFakes();
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(
    req(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    }),
  );
  assert.deepEqual(res, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'plugtest', version: '0.1.0' },
    },
  });
});

test('initialize without params defaults protocolVersion to 2024-11-05', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  const res = await server.handleMessage(req('init-1', 'initialize'));
  assert.equal(res.result.protocolVersion, '2024-11-05');
  assert.equal(res.result.serverInfo.name, 'plugtest');
  assert.equal(res.result.serverInfo.version, '0.1.0');
  assert.deepEqual(res.result.capabilities, { tools: {} });

  const res2 = await server.handleMessage(req(2, 'initialize', {}));
  assert.equal(res2.result.protocolVersion, '2024-11-05');
});

test('notifications return null (notifications/initialized and any message without id)', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'some/notification', params: {} }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'unknown/notify' }), null);
});

test('tools/list returns the 3 PlugTest tools with the contract inputSchema', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  const res = await server.handleMessage(req(7, 'tools/list'));
  assert.equal(res.id, 7);
  const tools = res.result.tools;
  assert.equal(Array.isArray(tools), true);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['plugtest_run', 'plugtest_validate', 'plugtest_list'],
  );
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.properties.files.type, 'array');
    assert.equal(tool.inputSchema.properties.files.items.type, 'string');
    assert.deepEqual(tool.inputSchema.required, ['files']);
  }
  const run = tools.find((tool) => tool.name === 'plugtest_run');
  assert.deepEqual(run.inputSchema.properties.backend.enum, ['mock', 'spawn']);
  assert.equal(run.inputSchema.properties.timeoutMs.type, 'number');
  assert.equal(run.inputSchema.properties.cwd.type, 'string');
});

test('ping returns an empty result', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });
  const res = await server.handleMessage(req('p', 'ping'));
  assert.deepEqual(res, { jsonrpc: '2.0', id: 'p', result: {} });
});

/* ------------------------------------------------------------------ */
/* handleMessage: tools/call                                           */
/* ------------------------------------------------------------------ */

test('tools/call dispatches to the matching handler and stringifies the result into content[0].text', async () => {
  const result = { ok: true, total: 1, passed: 1, failed: 0, tests: [{ name: 'x', ok: true }] };
  const { handlers, calls } = makeFakes({
    plugtest_run(args) {
      calls.push({ tool: 'plugtest_run', args });
      return result;
    },
  });
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(
    req(10, 'tools/call', { name: 'plugtest_run', arguments: { files: ['examples/join-and-chat.plugtest.json'], backend: 'mock' } }),
  );
  assert.equal(res.id, 10);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    tool: 'plugtest_run',
    args: { files: ['examples/join-and-chat.plugtest.json'], backend: 'mock' },
  });
  assert.deepEqual(JSON.parse(textOf(res)), result);
});

test('tools/call supports async handlers and passes timeoutMs/cwd through for plugtest_run', async () => {
  const { handlers, calls } = makeFakes({
    async plugtest_run(args) {
      calls.push({ tool: 'plugtest_run', args });
      await Promise.resolve();
      return { ok: true, backend: args.backend, timeoutMs: args.timeoutMs };
    },
  });
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(
    req(11, 'tools/call', {
      name: 'plugtest_run',
      arguments: { files: ['a.json'], backend: 'spawn', timeoutMs: 5000, cwd: '/tmp/plug' },
    }),
  );
  assert.equal(calls[0].args.backend, 'spawn');
  assert.equal(calls[0].args.timeoutMs, 5000);
  assert.equal(calls[0].args.cwd, '/tmp/plug');
  assert.deepEqual(JSON.parse(textOf(res)), { ok: true, backend: 'spawn', timeoutMs: 5000 });
});

test('tools/call for all 3 tools reaches its handler', async () => {
  const { handlers, calls } = makeFakes();
  const server = createMcpServer({ handlers });
  const names = ['plugtest_run', 'plugtest_validate', 'plugtest_list'];
  for (let i = 0; i < names.length; i += 1) {
    const res = await server.handleMessage(req(100 + i, 'tools/call', { name: names[i], arguments: { files: ['a.json'] } }));
    assert.equal(res.result.isError, false);
  }
  assert.deepEqual(
    calls.map((call) => call.tool),
    names,
  );
});

test('tools/call handler errors become isError:true with the error message in text', async () => {
  const { handlers } = makeFakes({
    plugtest_run() {
      throw new Error('boom in runner');
    },
  });
  const server = createMcpServer({ handlers });
  const res = await server.handleMessage(req(12, 'tools/call', { name: 'plugtest_run', arguments: { files: ['a.json'] } }));
  assert.equal(res.id, 12);
  assert.equal(res.result.isError, true);
  assert.equal(res.result.content.length, 1);
  assert.equal(res.result.content[0].type, 'text');
  assert.match(res.result.content[0].text, /boom in runner/);
  assert.equal(res.error, undefined);
});

test('tools/call validates tool name and required files', async () => {
  const { handlers, calls } = makeFakes();
  const server = createMcpServer({ handlers });

  const unknownTool = await server.handleMessage(
    req(13, 'tools/call', { name: 'plugtest_nope', arguments: { files: ['a.json'] } }),
  );
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool: plugtest_nope/);

  const missingName = await server.handleMessage(req(14, 'tools/call', { arguments: { files: ['a.json'] } }));
  assert.equal(missingName.error.code, -32602);

  const missingFiles = await server.handleMessage(req(15, 'tools/call', { name: 'plugtest_run' }));
  assert.equal(missingFiles.error.code, -32602);
  assert.match(missingFiles.error.message, /files/);

  const emptyFiles = await server.handleMessage(req(16, 'tools/call', { name: 'plugtest_run', arguments: { files: [] } }));
  assert.equal(emptyFiles.error.code, -32602);

  const nonStringFile = await server.handleMessage(
    req(17, 'tools/call', { name: 'plugtest_run', arguments: { files: [42] } }),
  );
  assert.equal(nonStringFile.error.code, -32602);

  assert.equal(calls.length, 0, 'handlers must not run for invalid params');
});

/* ------------------------------------------------------------------ */
/* handleMessage: protocol errors                                      */
/* ------------------------------------------------------------------ */

test('unknown method returns -32601 and invalid JSON string returns -32700', async () => {
  const server = createMcpServer({ handlers: makeFakes().handlers });

  const unknown = await server.handleMessage(req(20, 'resources/list'));
  assert.equal(unknown.jsonrpc, '2.0');
  assert.equal(unknown.id, 20);
  assert.equal(unknown.error.code, -32601);
  assert.match(unknown.error.message, /resources\/list/);
  assert.equal(unknown.result, undefined);

  const parseError = await server.handleMessage('{not valid json');
  assert.equal(parseError.jsonrpc, '2.0');
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, -32700);
  assert.match(parseError.error.message, /Parse error/);

  const notObject = await server.handleMessage('42');
  assert.equal(notObject.error.code, -32600);

  const emptyObject = await server.handleMessage('{}');
  assert.equal(emptyObject.error.code, -32600);
});

test('handleMessage never writes to stdout or stderr', async () => {
  const writes = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk, ...rest) => {
    writes.push(chunk);
    return origOut.call(process.stdout, chunk, ...rest);
  };
  process.stderr.write = (chunk, ...rest) => {
    writes.push(chunk);
    return origErr.call(process.stderr, chunk, ...rest);
  };
  try {
    const server = createMcpServer({ handlers: makeFakes().handlers });
    await server.handleMessage(req(1, 'initialize'));
    await server.handleMessage(req(2, 'tools/list'));
    await server.handleMessage(req(3, 'tools/call', { name: 'plugtest_run', arguments: { files: ['a.json'] } }));
    await server.handleMessage('broken');
    await server.handleMessage(req(4, 'nope'));
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  assert.deepEqual(writes, []);
});

/* ------------------------------------------------------------------ */
/* start(stdin, stdout): newline-delimited stdio loop                 */
/* ------------------------------------------------------------------ */

function startServer(handlers) {
  const server = createMcpServer({ handlers });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk) => {
    out += chunk;
  });
  const done = server.start(stdin, stdout);
  return {
    stdin,
    stdout,
    done,
    get lines() {
      return out
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line));
    },
    get raw() {
      return out;
    },
  };
}

test('start() processes newline-delimited requests and skips notifications', async () => {
  const { handlers, calls } = makeFakes();
  const h = startServer(handlers);
  h.stdin.write(
    `${JSON.stringify(req(1, 'initialize', { protocolVersion: '2024-11-05' }))}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
      `${JSON.stringify(req(2, 'tools/list'))}\n` +
      `${JSON.stringify(req(3, 'tools/call', { name: 'plugtest_validate', arguments: { files: ['/tmp/p.json'] } }))}\n`,
  );
  h.stdin.end();
  await h.done;

  const lines = h.lines;
  assert.equal(lines.length, 3, 'notification must not produce a response line');
  assert.equal(lines[0].id, 1);
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.tools.length, 3);
  assert.equal(lines[2].id, 3);
  assert.deepEqual(JSON.parse(lines[2].result.content[0].text), { ok: true, results: [] });
  assert.equal(calls.length, 1);
  // every line is a complete JSON-RPC 2.0 object and output ends with a newline
  assert.equal(h.raw.endsWith('\n'), true);
  for (const line of lines) assert.equal(line.jsonrpc, '2.0');
});

test('start() handles chunk-split lines, blank lines, CRLF and a final line without newline', async () => {
  const { handlers, calls } = makeFakes();
  const h = startServer(handlers);
  const init = JSON.stringify(req('a', 'initialize'));
  const validate = JSON.stringify(req('b', 'tools/call', { name: 'plugtest_validate', arguments: { files: ['/p.json'] } }));
  const list = JSON.stringify(req('c', 'tools/call', { name: 'plugtest_list', arguments: { files: ['/p.json'] } }));
  const payload = `\n\r\n${init}\n\n${validate}\r\n${list}`; // no trailing newline

  // Feed in small, awkward chunks that cut across JSON and newline boundaries.
  for (let i = 0; i < payload.length; i += 5) {
    h.stdin.write(payload.slice(i, i + 5));
    await new Promise((resolve) => setImmediate(resolve));
  }
  h.stdin.end();
  await h.done;

  const lines = h.lines;
  assert.equal(lines.length, 3, `expected 3 responses, got ${lines.length}: ${h.raw}`);
  assert.equal(lines[0].id, 'a');
  assert.equal(lines[1].id, 'b');
  assert.equal(lines[2].id, 'c');
  assert.equal(calls.length, 2);
  assert.equal(JSON.parse(lines[1].result.content[0].text).ok, true);
  assert.equal(JSON.parse(lines[2].result.content[0].text).ok, true);
});

test('start() writes a -32700 response for malformed lines and keeps processing later lines', async () => {
  const { handlers, calls } = makeFakes();
  const h = startServer(handlers);
  h.stdin.write(
    `not json at all\n` +
      `${JSON.stringify(req(1, 'tools/call', { name: 'plugtest_run', arguments: { files: ['/p.json'] } }))}\n` +
      `${JSON.stringify(req(2, 'unknown/method'))}\n`,
  );
  h.stdin.end();
  await h.done;

  const lines = h.lines;
  assert.equal(lines.length, 3);
  assert.equal(lines[0].error.code, -32700);
  assert.equal(lines[0].id, null);
  assert.equal(lines[1].id, 1);
  assert.equal(lines[1].result.isError, false);
  assert.equal(lines[2].id, 2);
  assert.equal(lines[2].error.code, -32601);
  assert.equal(calls.length, 1);
});

test('start() resolves with no output when stdin ends empty or with only blank lines', async () => {
  const h = startServer(makeFakes().handlers);
  h.stdin.write('\n\n  \n');
  h.stdin.end();
  await h.done;
  assert.equal(h.raw, '');

  const h2 = startServer(makeFakes().handlers);
  h2.stdin.end();
  await h2.done;
  assert.equal(h2.raw, '');
});

test('start() keeps responses ordered even with slow async handlers', async () => {
  const { handlers } = makeFakes({
    async plugtest_run(args) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { tool: 'slow', files: args.files };
    },
    plugtest_list(args) {
      return { tool: 'fast', files: args.files };
    },
  });
  const h = startServer(handlers);
  h.stdin.write(
    `${JSON.stringify(req(1, 'tools/call', { name: 'plugtest_run', arguments: { files: ['/slow'] } }))}\n` +
      `${JSON.stringify(req(2, 'tools/call', { name: 'plugtest_list', arguments: { files: ['/fast'] } }))}\n`,
  );
  h.stdin.end();
  await h.done;
  const lines = h.lines;
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.content[0].text, JSON.stringify({ tool: 'slow', files: ['/slow'] }));
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].result.content[0].text, JSON.stringify({ tool: 'fast', files: ['/fast'] }));
});

/* ------------------------------------------------------------------ */
/* Default handlers against the bundled examples (offline)             */
/* ------------------------------------------------------------------ */

test('default plugtest_validate handler validates the bundled examples', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage(
    req(30, 'tools/call', {
      name: 'plugtest_validate',
      arguments: {
        files: [path.join(EXAMPLES, 'join-and-chat.plugtest.json'), path.join(EXAMPLES, 'fail.plugtest.json')],
      },
    }),
  );
  const payload = JSON.parse(textOf(res));
  assert.equal(payload.ok, true);
  assert.equal(payload.results.length, 2);
  assert.equal(payload.results[0].name, 'join-and-chat');
  assert.equal(payload.results[1].name, 'fail-demo');
});

test('default plugtest_validate handler reports explicit error paths', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage(
    req(31, 'tools/call', {
      name: 'plugtest_validate',
      arguments: { files: [path.join(EXAMPLES, 'does-not-exist.plugtest.json')] },
    }),
  );
  const payload = JSON.parse(textOf(res));
  assert.equal(payload.ok, false);
  assert.equal(payload.results[0].ok, false);
  assert.equal(payload.results[0].errors[0].path, '$');
});

test('default plugtest_list handler lists steps for the bundled example', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage(
    req(32, 'tools/call', {
      name: 'plugtest_list',
      arguments: { files: ['join-and-chat.plugtest.json'], cwd: EXAMPLES },
    }),
  );
  const payload = JSON.parse(textOf(res));
  assert.equal(payload.ok, true);
  assert.equal(payload.tests[0].name, 'join-and-chat');
  assert.deepEqual(
    payload.tests[0].steps.map((s) => s.label),
    ['join', 'wait 500ms', 'chat "/plugins"', 'expect chat contains "PlugTest"', 'expect noError'],
  );
});

test('default plugtest_run handler runs the examples on the mock backend', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage(
    req(33, 'tools/call', {
      name: 'plugtest_run',
      arguments: {
        files: [path.join(EXAMPLES, 'join-and-chat.plugtest.json'), path.join(EXAMPLES, 'fail.plugtest.json')],
      },
    }),
  );
  const payload = JSON.parse(textOf(res));
  assert.equal(payload.ok, false);
  assert.equal(payload.total, 2);
  assert.equal(payload.passed, 1);
  assert.equal(payload.failed, 1);
  assert.equal(payload.tests[0].ok, true);
  assert.equal(payload.tests[1].failure.stepIndex, 2);
  assert.equal(payload.tests[1].failure.expected, 'chat contains "NotInstalledPlugin"');
});

test('default plugtest_run handler reports invalid files without throwing', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage(
    req(34, 'tools/call', {
      name: 'plugtest_run',
      arguments: { files: ['definitely-missing.plugtest.json'], cwd: EXAMPLES },
    }),
  );
  const payload = JSON.parse(textOf(res));
  assert.equal(payload.ok, false);
  assert.equal(payload.invalid.length, 1);
  assert.equal(payload.tests.length, 0);
});

/* ------------------------------------------------------------------ */
/* bin/plugtest.js mcp subprocess smoke test                           */
/* ------------------------------------------------------------------ */

test('plugtest mcp serves JSON-RPC over stdio with logs on stderr only', async () => {
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd: ROOT });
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

  const messages = [
    req(1, 'initialize', { protocolVersion: '2024-11-05' }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    req(2, 'tools/list'),
    req(3, 'bogus/method'),
  ];
  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });

  assert.equal(exitCode, 0);
  const lines = stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, 'plugtest');
  assert.equal(lines[1].id, 2);
  assert.deepEqual(
    lines[1].result.tools.map((tool) => tool.name),
    ['plugtest_run', 'plugtest_validate', 'plugtest_list'],
  );
  assert.equal(lines[2].error.code, -32601);
  assert.match(stderr, /plugtest mcp/);
  for (const line of stdout.split('\n').filter(Boolean)) {
    assert.equal(JSON.parse(line).jsonrpc, '2.0');
  }
});
