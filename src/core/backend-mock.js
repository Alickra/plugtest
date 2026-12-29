/**
 * Deterministic mock backend.
 *
 * Simulates a Paper server with one plugin named "PlugTest" so every example
 * and test can run offline. Output is fully deterministic (fixed clock in log
 * prefixes) which keeps reports and JSON snapshots stable.
 *
 * Session API (shared with backend-spawn.js):
 *   join() -> Promise<void>
 *   chat(text) -> Promise<void>
 *   command(text) -> Promise<void>      // server console stdin
 *   quit() -> Promise<void>
 *   getChat() -> string[]
 *   getConsole() -> string[]
 *   getErrors() -> string[]
 *   getPlayerCount() -> number|null
 *   close() -> Promise<void>
 */

const SERVER_STARTUP = [
  '[12:00:00 INFO]: Starting minecraft server version 1.21.4 (plugtest mock)',
  '[12:00:00 INFO]: Preparing level "world"',
  '[12:00:00 INFO]: Done (0.123s)! For help, type "help"',
];

const MAX_LINES = 1000;

function push(list, line) {
  list.push(String(line));
  if (list.length > MAX_LINES) list.splice(0, list.length - MAX_LINES);
}

function fail(message) {
  const err = new Error(message);
  err.expected = null;
  err.actual = null;
  return err;
}

function playerListLine(count, username) {
  const names = count > 0 && username ? `: ${username}` : '';
  return `There are ${count} of a max of 20 players online${names}`;
}

/**
 * Create the mock backend factory.
 * @returns {{ kind: 'mock', createSession: (test: object, options?: object) => Promise<object> }}
 */
export function createMockBackend() {
  return {
    kind: 'mock',
    async createSession(test /* , options */) {
      return createMockSession(test);
    },
  };
}

/**
 * Create a mock session directly (exported for focused unit tests).
 * @param {object} test normalized PlugTest document
 */
export function createMockSession(test) {
  const username = test?.bot?.username || 'TestBot';
  const state = {
    chat: [],
    console: [...SERVER_STARTUP],
    errors: [],
    playerCount: 0,
    joined: false,
    stopped: false,
  };

  function handleSlashCommand(text) {
    const body = text.slice(1).trim();
    const cmd = (body.split(/\s+/)[0] || '').toLowerCase();
    switch (cmd) {
      case 'plugins':
      case 'pl':
      case 'bukkit:plugins':
        push(state.chat, 'Plugins (1): PlugTest v0.1.0');
        break;
      case 'help':
        push(state.chat, 'PlugTest commands: /plugins, /plugtest');
        break;
      case 'plugtest':
        push(state.chat, '[PlugTest] Plugin is running.');
        break;
      case 'list':
        push(state.chat, playerListLine(state.playerCount, username));
        break;
      default:
        push(state.chat, 'Unknown command. Type "/help" for help.');
    }
  }

  function handleConsoleCommand(text) {
    const trimmed = String(text).trim();
    const parts = trimmed.split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    const rest = parts.slice(1).join(' ');
    switch (cmd) {
      case 'say':
        push(state.chat, `[Server] ${rest}`);
        push(state.console, `[12:00:02 INFO]: [Server] ${rest}`);
        break;
      case 'list':
        push(state.console, `[12:00:02 INFO]: ${playerListLine(state.playerCount, username)}`);
        break;
      case 'plugtest':
        if (/\breload\b/i.test(rest)) push(state.console, '[PlugTest] Reloaded.');
        else push(state.console, '[PlugTest] Plugin is running.');
        break;
      case 'op':
        push(state.console, `[12:00:02 INFO]: Made ${rest} a server operator`);
        break;
      case 'save-all':
        push(state.console, '[12:00:02 INFO]: Saved the game');
        break;
      case 'stop':
        push(state.console, '[12:00:02 INFO]: Stopping the server');
        state.stopped = true;
        break;
      default:
        push(state.console, `[MockServer] Executed console command: ${trimmed}`);
    }
  }

  return {
    async join() {
      if (state.stopped) throw fail('server has stopped; cannot join');
      if (state.joined) {
        const err = fail('bot is already joined');
        err.expected = 'bot not joined yet';
        err.actual = 'bot already joined';
        throw err;
      }
      state.joined = true;
      state.playerCount = 1;
      push(state.console, `[12:00:01 INFO]: ${username} joined the game`);
      push(state.chat, `${username} joined the game`);
    },

    async chat(text) {
      if (!state.joined) {
        const err = fail('bot has not joined the server; add a { "do": "join" } step first');
        err.expected = 'bot joined';
        err.actual = 'bot not joined';
        throw err;
      }
      const message = String(text);
      push(state.chat, `<${username}> ${message}`);
      if (message.startsWith('/')) {
        handleSlashCommand(message);
      } else {
        push(state.console, `[12:00:01 INFO]: <${username}> ${message}`);
      }
    },

    async command(text) {
      if (state.stopped) {
        const err = fail('server is not running (stopped)');
        err.expected = 'server running';
        err.actual = 'server stopped';
        throw err;
      }
      handleConsoleCommand(text);
    },

    async quit() {
      if (!state.joined) return;
      state.joined = false;
      state.playerCount = 0;
      push(state.chat, `${username} left the game`);
      push(state.console, `[12:00:03 INFO]: ${username} left the game`);
    },

    getChat: () => state.chat.slice(),
    getConsole: () => state.console.slice(),
    getErrors: () => state.errors.slice(),
    getPlayerCount: () => state.playerCount,

    async close() {
      state.stopped = true;
    },
  };
}
