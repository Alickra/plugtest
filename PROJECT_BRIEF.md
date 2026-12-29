# Project brief: PlugTest (`plugtest`)

## Product
PlugTest is a zero-dependency Node 20+ ESM CLI + library + MCP server that runs **end-to-end tests for Paper plugins against a real server** using Mineflayer-style bot steps. Paper officially refuses to provide GameTest for plugins; MockBukkit misses NMS/real server; Plugwright proved the "real server + bot" idea but is JS-only, tiny, and stops at 26.1.

v0.1 is **harness + runner + DSL + report**, with a deterministic **mock backend** so every test runs offline; the real backend shells out to an external command (e.g. start a Paper server jar + bot script) and is covered by fake `spawnImpl` tests.

## DSL (`*.plugtest.json` or inline in `*.test.js`)
```json
{
  "name": "join-and-chat",
  "server": { "command": "java -jar server.jar nogui", "readyRegex": "Done \(.*\)! For help", "timeoutMs": 60000 },
  "bot": { "username": "TestBot", "host": "127.0.0.1", "port": 25565 },
  "steps": [
    { "do": "join" },
    { "do": "wait", "ms": 500 },
    { "do": "chat", "text": "/plugins" },
    { "expect": "chat", "contains": "PlugTest" },
    { "expect": "noError" }
  ]
}
```
Steps: `join`, `chat`, `wait`, `command` (server console stdin), `quit`. Expectations: `chat` contains/regex, `console` contains/regex, `noError`, `playerCount` (>=/==). Failures produce step index + expected/actual snippet.

## CLI
- `plugtest run <files...> [--json] [--backend mock|spawn] [--timeout <ms>] [--report <file>]`
- `plugtest list <files...>` — list test names/steps
- `plugtest validate <file>` — schema check
- `plugtest mcp` — stdio MCP server with `plugtest_run`, `plugtest_validate`, `plugtest_list`
- `plugtest init <dir>` — write a starter `example.plugtest.json` + README snippet
- Exit: 0 all pass, 1 any failure, 2 usage.

## Deliverable (repo root)
- `bin/plugtest.js`, `src/cli.js`, `src/core/{dsl,runner,report,backend-mock,backend-spawn}.js`, `src/mcp/server.js`, `src/index.js`, `package.json` (type module; `test`: `node --test`), `README.md` (中文 + English: quick start, DSL reference, real-server wiring example, limits: real backend requires your own Paper server + bot runner; no bundled bot deps), `LICENSE` (MIT), `.gitignore`, `.github/workflows/ci.yml`.
- Zero runtime deps. Tests `test/*.test.js` with `node:test`: DSL validate errors, mock backend runs example pass/fail, step failure report shape, spawn backend via injected fake `spawnImpl` (readyRegex, timeout, console step, exit code), report markdown/json, CLI exit codes + `--json`, MCP initialize/tools/list/tools/call. All offline.
- Examples: `examples/join-and-chat.plugtest.json`, `examples/fail.plugtest.json`.
- Report back: files, test command + counts, open issues.
