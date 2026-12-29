/**
 * PlugTest stdio MCP server.
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout.
 * stdout carries protocol messages only; any diagnostics go to stderr.
 *
 * `createMcpServer({ handlers })` accepts injected handlers keyed by tool name
 * (useful for tests). `handleMessage(msg)` resolves to a JSON-RPC response
 * object, or `null` for notifications (messages without an `id` and
 * `notifications/initialized`).
 *
 * Tools: plugtest_run, plugtest_validate, plugtest_list.
 */

import path from 'node:path';

const SERVER_NAME = 'plugtest';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const FILES_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  description: 'Paths to PlugTest files (*.plugtest.json)',
};

/** Tools exposed through `tools/list`. */
const TOOLS = [
  {
    name: 'plugtest_run',
    description:
      'Run PlugTest files against the mock backend (deterministic, offline) or the spawn backend (real server process + optional bot runner). Returns per-test pass/fail, step index and expected/actual snippets for failures.',
    inputSchema: {
      type: 'object',
      properties: {
        files: FILES_SCHEMA,
        backend: {
          type: 'string',
          enum: ['mock', 'spawn'],
          description: 'Backend to use (default: mock)',
        },
        timeoutMs: {
          type: 'number',
          description: 'Server ready timeout in milliseconds (spawn backend)',
        },
        cwd: {
          type: 'string',
          description: 'Working directory used to resolve relative file paths and run commands',
        },
      },
      required: ['files'],
    },
  },
  {
    name: 'plugtest_validate',
    description:
      'Schema-check PlugTest files and return per-file validity with explicit JSON error paths (for example steps[2].text).',
    inputSchema: {
      type: 'object',
      properties: {
        files: FILES_SCHEMA,
        cwd: {
          type: 'string',
          description: 'Working directory used to resolve relative file paths',
        },
      },
      required: ['files'],
    },
  },
  {
    name: 'plugtest_list',
    description: 'List test names, descriptions and steps for PlugTest files without running them.',
    inputSchema: {
      type: 'object',
      properties: {
        files: FILES_SCHEMA,
        cwd: {
          type: 'string',
          description: 'Working directory used to resolve relative file paths',
        },
      },
      required: ['files'],
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Default handlers call the real core modules lazily, so importing this module
 * never pulls in or executes the runner/report code until a tool is called.
 */
const DEFAULT_HANDLERS = {
  async plugtest_run(args) {
    const { runTests } = await import('../core/runner.js');
    const { loadTestFile, errorsOf } = await import('../core/dsl.js');
    const cwd = isNonEmptyString(args.cwd) ? path.resolve(args.cwd) : process.cwd();
    const files = Array.isArray(args.files) ? args.files : [];
    const invalid = [];
    const entries = [];
    for (const file of files) {
      try {
        entries.push({ file, test: loadTestFile(path.resolve(cwd, String(file))) });
      } catch (err) {
        invalid.push({ file, errors: errorsOf(err), message: err && err.message ? err.message : String(err) });
      }
    }
    if (invalid.length > 0) {
      return { ok: false, error: 'Invalid test file(s)', invalid, total: 0, passed: 0, failed: 0, tests: [] };
    }
    const backend = args.backend === 'spawn' ? 'spawn' : 'mock';
    const options = { backend, cwd };
    if (Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0) {
      options.timeoutMs = Math.round(Number(args.timeoutMs));
    }
    return runTests(entries, options);
  },

  async plugtest_validate(args) {
    const { validateTestFiles } = await import('../core/dsl.js');
    const cwd = isNonEmptyString(args.cwd) ? path.resolve(args.cwd) : process.cwd();
    const files = Array.isArray(args.files) ? args.files.map(String) : [];
    const results = validateTestFiles(files, { cwd });
    return { ok: results.every((r) => r.ok), results };
  },

  async plugtest_list(args) {
    const { listTestFiles } = await import('../core/dsl.js');
    const cwd = isNonEmptyString(args.cwd) ? path.resolve(args.cwd) : process.cwd();
    const files = Array.isArray(args.files) ? args.files.map(String) : [];
    const tests = listTestFiles(files, { cwd });
    return { ok: tests.every((t) => t.ok), tests };
  },
};

function errorResponse(id, code, message, data) {
  /** @type {{ jsonrpc: string, id: any, error: { code: number, message: string, data?: any } }} */
  const response = { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
  if (data !== undefined) response.error.data = data;
  return response;
}

function errorText(err) {
  if (err instanceof Error && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

/**
 * Create an MCP server instance with JSON-RPC message handling and a stdio loop.
 * @param {{ handlers?: Record<string, (args: Record<string, any>) => any> }} [options]
 * @returns {{ handleMessage(msg: string | object): Promise<object | null>, start(stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream): Promise<void> }}
 */
export function createMcpServer({ handlers = {} } = {}) {
  /** @type {Record<string, (args: Record<string, any>) => any>} */
  const resolvedHandlers = { ...DEFAULT_HANDLERS };
  if (handlers && typeof handlers === 'object') {
    for (const [name, handler] of Object.entries(handlers)) {
      if (typeof handler === 'function') resolvedHandlers[name] = handler;
    }
  }

  /**
   * Handle one JSON-RPC message.
   * @param {string | object | Buffer} raw
   * @returns {Promise<object | null>} response object, or null for notifications
   */
  async function handleMessage(raw) {
    let msg = raw;
    if (typeof raw === 'string') {
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        return errorResponse(null, -32700, `Parse error: ${errorText(err)}`);
      }
    } else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        return errorResponse(null, -32700, `Parse error: ${errorText(err)}`);
      }
    }

    if (!isPlainObject(msg)) {
      return errorResponse(null, -32600, 'Invalid Request: expected a JSON object');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const id = hasId ? msg.id : null;
    const method = msg.method;
    const params = isPlainObject(msg.params) ? msg.params : {};

    if (typeof method !== 'string' || method.length === 0) {
      return errorResponse(id, -32600, 'Invalid Request: missing method');
    }

    // MCP handshake notification: never responds.
    if (method === 'notifications/initialized') return null;

    // Any JSON-RPC notification (no id) gets no response.
    if (!hasId) return null;

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
                  ? params.protocolVersion
                  : DEFAULT_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string' || name.length === 0) {
            return errorResponse(id, -32602, 'Invalid params: tools/call requires a tool name');
          }
          if (!TOOL_NAMES.has(name)) {
            return errorResponse(id, -32602, `Unknown tool: ${name}`);
          }
          const handler = resolvedHandlers[name];
          if (typeof handler !== 'function') {
            return errorResponse(id, -32601, `Tool handler not available: ${name}`);
          }
          const args = isPlainObject(params.arguments) ? params.arguments : {};
          if (!Array.isArray(args.files) || args.files.length === 0 || !args.files.every(isNonEmptyString)) {
            return errorResponse(id, -32602, 'Invalid params: "files" must be a non-empty array of strings');
          }
          try {
            const result = await handler(args);
            const text = JSON.stringify(result === undefined ? null : result);
            return {
              jsonrpc: '2.0',
              id,
              result: { content: [{ type: 'text', text }], isError: false },
            };
          } catch (err) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: `Error: ${errorText(err)}`,
                  },
                ],
                isError: true,
              },
            };
          }
        }

        default:
          return errorResponse(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return errorResponse(id, -32603, `Internal error: ${errorText(err)}`);
    }
  }

  /**
   * Process newline-delimited JSON-RPC from `stdin`, writing responses to `stdout`.
   * Handles chunked lines, blank lines and a final line without a trailing newline.
   * Resolves once the input stream has ended and all queued responses were written.
   * @param {NodeJS.ReadableStream} stdin
   * @param {NodeJS.WritableStream} stdout
   * @returns {Promise<void>}
   */
  function start(stdin, stdout) {
    return new Promise((resolve) => {
      let buffer = '';
      let queue = Promise.resolve();
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        queue.then(
          () => resolve(),
          () => resolve(),
        );
      };

      const writeResponse = (response) => {
        if (!response) return;
        try {
          stdout.write(`${JSON.stringify(response)}\n`);
        } catch (err) {
          process.stderr.write(`plugtest mcp: failed to write response: ${errorText(err)}\n`);
        }
      };

      const enqueueLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '').trim();
        if (!line) return;
        queue = queue.then(async () => {
          let response = null;
          try {
            response = await handleMessage(line);
          } catch (err) {
            response = errorResponse(null, -32603, `Internal error: ${errorText(err)}`);
          }
          writeResponse(response);
        });
        // A failed line must never break the queue for subsequent lines.
        queue = queue.catch((err) => {
          process.stderr.write(`plugtest mcp: line processing failed: ${errorText(err)}\n`);
        });
      };

      const drainBuffer = () => {
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          enqueueLine(line);
          idx = buffer.indexOf('\n');
        }
      };

      const onData = (chunk) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        drainBuffer();
      };

      const flushLeftover = () => {
        if (buffer.length > 0) {
          const leftover = buffer;
          buffer = '';
          enqueueLine(leftover);
        }
      };

      const onEnd = () => {
        flushLeftover();
        finish();
      };

      const onClose = () => {
        flushLeftover();
        finish();
      };

      if (typeof stdin.setEncoding === 'function') {
        try {
          stdin.setEncoding('utf8');
        } catch {
          // Some custom streams are not encodable; fall back to Buffer#toString.
        }
      }
      stdin.on('data', onData);
      stdin.once('end', onEnd);
      stdin.once('close', onClose);
      stdin.once('error', (err) => {
        process.stderr.write(`plugtest mcp: stdin error: ${errorText(err)}\n`);
        finish();
      });
    });
  }

  return { handleMessage, start };
}

/**
 * Start the MCP server on the process's stdin/stdout.
 * Diagnostic output goes to stderr only.
 */
export async function startMcpServer() {
  const server = createMcpServer();
  process.stderr.write(`plugtest mcp: listening on stdio (${TOOLS.length} tools)\n`);
  await server.start(process.stdin, process.stdout);
}
