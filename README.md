# PlugTest

**End-to-end tests for Paper plugins against a real server — a zero-dependency Node 20+ CLI, library and MCP server driven by a JSON DSL.**

中文 | [English](#english)

Paper 官方不给插件提供 GameTest；MockBukkit 覆盖不到 NMS 和真实服务端行为；Plugwright 证明了「真实服务器 + 机器人（bot）」这条路可行，但只支持 JS、体量很小且停在 26.1。PlugTest 把这条路线做成一个可复用的小工具：**一份 JSON 测试文件，描述启动哪个服务端、bot 怎么加入、发什么聊天/控制台命令、断言什么输出**。

v0.1 = harness + runner + DSL + report。自带确定性 **mock backend**，所有示例和测试离线可跑；**spawn backend** 负责对接真实服务器进程（外部命令 + 可选的外部 bot runner），已用注入式 fake `spawnImpl` 完整测试。

```
validate → list → run (mock | spawn) → report (markdown | json) → MCP
```

---

## 中文文档

### 快速开始

```bash
# 需要 Node >= 20，零依赖，无需 npm install
git clone https://github.com/Alickra/plugtest && cd plugtest

node bin/plugtest.js validate examples/join-and-chat.plugtest.json examples/fail.plugtest.json
node bin/plugtest.js list     examples/join-and-chat.plugtest.json
node bin/plugtest.js run      examples/join-and-chat.plugtest.json          # PASS，退出码 0
node bin/plugtest.js run      examples/fail.plugtest.json                   # FAIL，退出码 1，报告 step 2
node bin/plugtest.js run      examples/join-and-chat.plugtest.json --json   # stdout 纯 JSON
node bin/plugtest.js run      examples/fail.plugtest.json --report report.md
node bin/plugtest.js init     my-plugin-tests
node bin/plugtest.js mcp
```

也可以 `npm link` 后直接使用 `plugtest run ...`。

### CLI 命令

| 命令 | 作用 |
|---|---|
| `plugtest run <files...> [--json] [--backend mock\|spawn] [--timeout <ms>] [--report <file>]` | 运行测试。默认 `mock`（离线、确定性）。`--timeout` 覆盖服务端就绪超时（毫秒）。`--report <file>` 按扩展名写报告：`.json` 写 JSON，其它（`.md` 等）写 Markdown。 |
| `plugtest list <files...> [--json]` | 列出每个文件的测试名和带序号的步骤，不执行。 |
| `plugtest validate <files...> [--json]` | 校验 DSL，逐条打印精确错误路径（如 `steps[2].text`）。 |
| `plugtest init <dir> [--json]` | 在 `<dir>` 写 starter `example.plugtest.json` 和 README 片段；不覆盖已有文件。 |
| `plugtest mcp` | 启动 stdio MCP server（newline-delimited JSON-RPC 2.0），暴露 `plugtest_run`、`plugtest_validate`、`plugtest_list`。 |
| `plugtest --help` / `--version` | 帮助 / 版本。 |

**退出码**：`0` 全部通过或命令成功；`1` 任一测试失败或文件校验失败；`2` 用法错误（未知命令/选项、参数缺失、文件不存在）。
加 `--json` 时 **stdout 只输出 JSON**，所有诊断信息走 stderr。

### DSL 参考（`*.plugtest.json` 或 `*.test.js` 内联）

```json
{
  "name": "join-and-chat",
  "description": "可选说明",
  "server": {
    "command": "java -jar server.jar nogui",
    "readyRegex": "Done \\(.*\\)! For help",
    "timeoutMs": 60000
  },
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

顶层字段：`name`（必填，非空字符串）、`description`（可选）、`server`（必填）、`bot`（可选）、`steps`（必填，至少 1 步）。未知字段会被拒绝并给出路径，避免拼写错误（例如把 `steps` 写成 `step`）被静默忽略。

**`server`**
- `command`（必填）：外部命令字符串，按空白切分（支持 `"..."` / `'...'` 引号包裹含空格的路径），`shell: false` 直接 spawn。
- `readyRegex`（可选）：逐行匹配 stdout/stderr；命中即视为服务端就绪。省略时，进程成功 spawn 后即视为就绪。
- `timeoutMs`（可选，默认 60000）：服务端就绪超时；`--timeout` / `options.timeoutMs` 优先。

**`bot`**（均可选，默认 `TestBot` / `127.0.0.1` / `25565`）：`username`、`host`、`port`（1–65535 的整数）。

**步骤**（每个步骤对象只能有 `do` 或 `expect` 之一）：

| `do` 动作 | 参数 | 含义 |
|---|---|---|
| `join` | — | bot 加入服务器 |
| `chat` | `text`（必填，非空字符串） | bot 发送聊天消息（`/` 开头即执行命令） |
| `wait` | `ms`（必填，>= 0） | 等待若干毫秒 |
| `command` | `text`（必填，非空字符串） | 写入服务端控制台 stdin（末尾自动加 `\n`） |
| `quit` | — | bot 退出服务器 |

| `expect` 断言 | 参数 | 通过条件 |
|---|---|---|
| `chat` | `contains` 和/或 `regex`（至少一个） | 任一聊天行包含 / 匹配 |
| `console` | `contains` 和/或 `regex`（至少一个） | 任一控制台行包含 / 匹配 |
| `noError` | 无 | 聊天、控制台、后端错误中都不含错误行（`ERROR` / `SEVERE` 日志级别、`Exception`、`Caused by:`、`Unknown command`） |
| `playerCount` | `gte` 和/或 `eq`（至少一个） | 当前在线人数满足 `>= gte` 且/或 `== eq` |

**校验错误路径**：例如 `name`、`server.readyRegex`、`bot.port`、`steps[2].text`、`steps[4].expect`。一次校验会收集所有错误（最多 100 条），不是只报第一个。

**失败的运行结果**包含：`failure.stepIndex`、`failure.label`、`failure.expected`、`failure.actual`（最近 8 行 transcript 片段，单行截断到 240 字符）、`failure.message`；之后的步骤标为 `skipped`。

**内联用法（`*.test.js`）**：在你的 `node:test` 文件里：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { defineTest, runTest } from 'plugtest';

const joinAndChat = defineTest({ /* 与 JSON 相同结构 */ });

test('plugin lists itself', async () => {
  const result = await runTest(joinAndChat, { backend: 'mock' });
  assert.equal(result.ok, true, JSON.stringify(result.failure));
});
```

### 三种运行方式

#### 1) Mock backend（默认，离线）

```bash
plugtest run examples/join-and-chat.plugtest.json
```

确定性模拟一台 Paper 服务器和一个叫 `PlugTest` 的插件（固定时钟前缀、无随机数）：

- `/plugins` → 聊天里出现 `Plugins (1): PlugTest v0.1.0`
- `/plugtest` → `[PlugTest] Plugin is running.`
- `/list` → `There are 1 of a max of 20 players online: TestBot`
- 控制台 `say <msg>` / `list` / `plugtest [reload]` / `op <name>` / `save-all` / `stop` 都有固定回复
- `join` 前 `chat`、重复 `join`、`stop` 后 `command` 会以带 `expected/actual` 的错误失败

`server.command` 在 mock 模式下不执行，仅用于保持文件在两种后端间通用。

#### 2) 真实服务器（`--backend spawn`）

`spawn` backend 启动你 `server.command` 指定的真实进程，等待 `readyRegex`，然后把 `command` 步骤写进它的 stdin，把 stdout/stderr 收集为控制台 transcript。**bot 相关步骤（`join` / `chat` / `quit` / `playerCount`）需要一个外部 bot runner**，PlugTest 不捆绑任何 bot 依赖。

**接法示例**（需要你自己准备，PlugTest 不提供）：

```bash
# 1) 准备 Paper 服务端与插件
mkdir -p demo-server/plugins
cp server.jar demo-server/
cp build/libs/MyPlugin.jar demo-server/plugins/
printf 'eula=true\nonline-mode=false\n' > demo-server/eula.txt

# 2) 写测试文件
cat > my.plugtest.json <<'JSON'
{
  "name": "my-plugin-join-and-chat",
  "server": {
    "command": "java -Xms1G -Xmx1G -jar server.jar nogui",
    "readyRegex": "Done \\(.*\\)! For help",
    "timeoutMs": 120000
  },
  "bot": { "username": "TestBot", "host": "127.0.0.1", "port": 25565 },
  "steps": [
    { "do": "join" },
    { "do": "chat", "text": "/plugins" },
    { "expect": "chat", "contains": "MyPlugin" },
    { "expect": "noError" },
    { "do": "quit" }
  ]
}
JSON

# 3) 在 demo-server 目录下运行；bot runner 由环境变量指定
cd demo-server
PLUGTEST_BOT_RUNNER="node ../my-bot-runner.js" node ../bin/plugtest.js run ../my.plugtest.json --backend spawn --report report.md
```

（工作目录：spawn 启动的服务端进程和 bot runner 的 `cwd` 是调用 `plugtest` 时所在目录；JS API 可传 `cwd` 选项。）

**Bot runner 协议**（newline-delimited JSON，stdin 收请求，stdout 回响应）：

```text
PlugTest → runner : {"id":1,"action":"join","username":"TestBot","host":"127.0.0.1","port":25565}
                     {"id":2,"action":"chat","text":"/plugins"}
                     {"id":3,"action":"playerCount"}
                     {"id":4,"action":"quit"}
runner → PlugTest : {"id":1,"ok":true}                              # 必需响应
                     {"id":2,"ok":true,"chat":["<Bot> /plugins","Plugins (1): ..."]}   # 可选：把聊天行回传
                     {"id":3,"ok":true,"playerCount":1}             # playerCount 响应
                     {"event":"chat","text":"<Alice> hello"}        # 可选：异步聊天事件
                     {"event":"playerCount","playerCount":2}        # 可选：异步人数事件
                     {"id":4,"ok":false,"error":"connection reset"} # ok:false 会让该步骤失败
```

- 非 JSON 行或 stderr 内容会被当作 runner 日志（忽略，不进入报告）。
- `options.botRunner`（JS）或环境变量 `PLUGTEST_BOT_RUNNER`（CLI）指定 runner 命令，同样按空白切分并支持引号。
- 一个最小 runner 用任意语言/库（例如 Node + mineflayer）都能写：逐行读 stdin，按 `action` 调 bot，写回带同一个 `id` 的响应。
- 没有配置 runner 时，只含 `command`/`expect console` 的测试仍可跑；一旦遇到 `join` 会明确报 `no bot runner configured`。

**spawn 行为细节**

- 服务端启动超时、提前退出、spawn 失败都以 setup 阶段失败报告（含 `expected`/`actual`，超时时附带当前控制台尾部）。
- 测试未结束时服务端意外退出会记录为后端错误，`expect noError` 会失败并显示退出码。
- 测试结束时先尝试向 stdin 写 `stop\n` 礼貌关闭，等待 3s 后 SIGTERM，再等 1s 后 SIGKILL。
- 所有超时/宽限时间都可以用 JS 选项覆盖：`timeoutMs`、`stopGraceMs`、`killGraceMs`、`giveUpMs`、`actionTimeoutMs`。

#### 3) MCP server

```bash
node bin/plugtest.js mcp
```

stdio 上的 newline-delimited JSON-RPC 2.0；stdout 只输出协议消息，日志走 stderr。工具：

| 工具 | 参数 | 返回 |
|---|---|---|
| `plugtest_run` | `files`（必填，字符串数组）、`backend`（`mock`/`spawn`，默认 `mock`）、`timeoutMs`、`cwd` | 与 `plugtest run --json` 相同的 summary |
| `plugtest_validate` | `files`（必填）、`cwd` | `{ ok, results:[{file, ok, name, stepCount, errors}] }` |
| `plugtest_list` | `files`（必填）、`cwd` | `{ ok, tests:[{file, ok, name, description, steps}] }` |

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "plugtest": {
      "command": "node",
      "args": ["/absolute/path/to/plugtest/bin/plugtest.js", "mcp"]
    }
  }
}
```

### 报告

`--report <file>`：扩展名 `.json` → JSON 报告；其它 → Markdown 报告。父目录会自动创建。

- Markdown：标题、日期、汇总表（Test / File / Backend / Steps / Passed / Failed / Duration / Status）、每个失败测试的 `Location`（step 索引或 setup）、`Expected` / `Actual` 代码块、步骤表、transcript 尾部。
- JSON：`{ ok, date, tool, total, passed, failed, durationMs, tests:[完整结果] }`。
- `--json` 时报告路径会出现在 stdout JSON 的 `report` 字段 `{ file, format }` 中。

### 限制（v0.1）

- **真实后端需要你自己提供 Paper 服务器和 bot runner**：仓库不包含 Minecraft 服务端，也不捆绑任何 bot 依赖（如 mineflayer）。`spawn` backend 只负责进程编排、输出捕获和协议中转。
- spawn 后端测试完全通过注入的 fake `spawnImpl` 离线验证；本仓库的自动化测试**不会**真的启动 Java/Paper 服务器。
- `server.command` 只是按空白+引号切分，不经过 shell：管道、重定向、`&&`、环境变量展开都不支持；需要时请自己包一层脚本。
- `wait` 只支持固定毫秒数，没有 HTTP 轮询 / 条件等待。
- 失败即停（fail-fast）：某个步骤失败后剩余步骤标为 skipped，不会继续执行。
- 不支持多 bot 并发、没有重连逻辑；跨平台行为以 Node 20/22 的 Linux 和 Windows CI 为准。
- DSL 是 JSON（不支持注释）。
- 握手/协议实现对齐 PortLoop 风格：`initialize`、`notifications/initialized`、`tools/list`、`tools/call`，另有 `ping`。

### 开发与测试

```bash
node --test                 # 全部测试，离线
node --test test/dsl.test.js
node --test test/runner.test.js test/backend-mock.test.js
node --test test/backend-spawn.test.js
node --test test/report.test.js test/cli.test.js test/mcp.test.js
```

零运行时依赖；Node >= 20 ESM。目录：

```
bin/plugtest.js              可执行入口
src/cli.js                   CLI：解析参数、退出码、--json / --report
src/core/dsl.js              DSL 校验（精确路径）、加载、步骤描述
src/core/runner.js           执行引擎：动作/断言/失败记录/transcript
src/core/backend-mock.js     确定性 mock 服务器
src/core/backend-spawn.js    spawn 真实服务器 + 外部 bot runner 协议
src/core/report.js           Markdown / JSON 报告
src/mcp/server.js            stdio MCP server
src/index.js                 库导出
examples/                    示例：通过 + 故意失败
test/                        node:test 测试（全离线）
```

---

## English

### Quick start

```bash
# Node >= 20, zero dependencies, no npm install needed
git clone https://github.com/Alickra/plugtest && cd plugtest

node bin/plugtest.js validate examples/join-and-chat.plugtest.json examples/fail.plugtest.json
node bin/plugtest.js list     examples/join-and-chat.plugtest.json
node bin/plugtest.js run      examples/join-and-chat.plugtest.json          # PASS, exit 0
node bin/plugtest.js run      examples/fail.plugtest.json                   # FAIL at step 2, exit 1
node bin/plugtest.js run      examples/join-and-chat.plugtest.json --json   # pure JSON on stdout
node bin/plugtest.js run      examples/fail.plugtest.json --report report.md
node bin/plugtest.js init     my-plugin-tests
node bin/plugtest.js mcp
```

`npm link` gives you the `plugtest` binary directly.

### CLI commands

| Command | What it does |
|---|---|
| `plugtest run <files...> [--json] [--backend mock\|spawn] [--timeout <ms>] [--report <file>]` | Run tests. Default backend is `mock` (offline, deterministic). `--timeout` overrides the server ready timeout in ms. `--report <file>` writes by extension: `.json` → JSON, anything else → Markdown. |
| `plugtest list <files...> [--json]` | List test names and indexed steps without running. |
| `plugtest validate <files...> [--json]` | Schema-check files and print exact error paths (e.g. `steps[2].text`). |
| `plugtest init <dir> [--json]` | Write a starter `example.plugtest.json` + README snippet; never overwrites existing files. |
| `plugtest mcp` | Start the stdio MCP server (newline-delimited JSON-RPC 2.0) with `plugtest_run`, `plugtest_validate`, `plugtest_list`. |
| `plugtest --help` / `--version` | Help / version. |

**Exit codes**: `0` all pass / success, `1` any test or validation failure, `2` usage error (unknown command/option, missing argument, file not found).
With `--json`, **stdout carries only JSON**; diagnostics go to stderr.

### DSL reference (`*.plugtest.json` or inline in `*.test.js`)

```json
{
  "name": "join-and-chat",
  "description": "optional",
  "server": {
    "command": "java -jar server.jar nogui",
    "readyRegex": "Done \\(.*\\)! For help",
    "timeoutMs": 60000
  },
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

Top-level fields: `name` (required non-empty string), `description` (optional), `server` (required), `bot` (optional), `steps` (required, at least one). Unknown fields are rejected with a path so typos (like `step` instead of `steps`) never pass silently.

**`server`**
- `command` (required): external command split on whitespace, with `"..."` / `'...'` quoting for paths with spaces; spawned with `shell: false`.
- `readyRegex` (optional): tested line by line against stdout/stderr; the first match means the server is ready. When omitted, readiness means the process spawned successfully.
- `timeoutMs` (optional, default 60000): readiness timeout; `--timeout` / `options.timeoutMs` take precedence.

**`bot`** (all optional; defaults `TestBot` / `127.0.0.1` / `25565`): `username`, `host`, `port` (integer 1–65535).

**Steps** (each step object has exactly one of `do` or `expect`):

| `do` action | Fields | Meaning |
|---|---|---|
| `join` | — | bot joins the server |
| `chat` | `text` (required non-empty string) | bot sends a chat message (`/` runs a command) |
| `wait` | `ms` (required, >= 0) | sleep |
| `command` | `text` (required non-empty string) | write to server console stdin (a trailing `\n` is added) |
| `quit` | — | bot leaves the server |

| `expect` assertion | Fields | Passes when |
|---|---|---|
| `chat` | `contains` and/or `regex` (at least one) | any chat line contains / matches |
| `console` | `contains` and/or `regex` (at least one) | any console line contains / matches |
| `noError` | none | no error line in chat, console or backend errors (`ERROR` / `SEVERE` level tokens, `Exception`, `Caused by:`, `Unknown command`) |
| `playerCount` | `gte` and/or `eq` (at least one) | online count is `>= gte` and/or `== eq` |

**Validation error paths** look like `name`, `server.readyRegex`, `bot.port`, `steps[2].text`, `steps[4].expect`. All errors are collected in one pass (up to 100), not just the first.

**Failure shape**: `failure.stepIndex`, `failure.label`, `failure.expected`, `failure.actual` (snippet of up to the last 8 transcript lines, each truncated to 240 chars), `failure.message`; later steps are marked `skipped`.

**Inline use (`*.test.js`)**:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { defineTest, runTest } from 'plugtest';

const joinAndChat = defineTest({ /* same shape as JSON */ });

test('plugin lists itself', async () => {
  const result = await runTest(joinAndChat, { backend: 'mock' });
  assert.equal(result.ok, true, JSON.stringify(result.failure));
});
```

### Backends

#### Mock (default, offline)

A deterministic fake Paper server with one plugin named `PlugTest` (fixed clock prefixes, no randomness): `/plugins` replies `Plugins (1): PlugTest v0.1.0`, `/plugtest` replies `[PlugTest] Plugin is running.`, `/list` reports the online count, and console `say` / `list` / `plugtest [reload]` / `op` / `save-all` / `stop` have fixed replies. `chat` before `join`, a double `join`, and `command` after `stop` fail with `expected`/`actual`. `server.command` is ignored in mock mode so the same file works with both backends.

#### Real server (`--backend spawn`)

The spawn backend starts the process named by `server.command`, waits for `readyRegex`, writes `command` steps to its stdin, and captures stdout/stderr as the console transcript. **Bot steps (`join`, `chat`, `quit`, `playerCount`) need an external bot runner**; PlugTest bundles no bot dependencies.

**Wiring example** (you provide both pieces):

```bash
# 1) Prepare a Paper server and your plugin
mkdir -p demo-server/plugins
cp server.jar demo-server/
cp build/libs/MyPlugin.jar demo-server/plugins/
printf 'eula=true\nonline-mode=false\n' > demo-server/eula.txt

# 2) Write a test
cat > my.plugtest.json <<'JSON'
{
  "name": "my-plugin-join-and-chat",
  "server": {
    "command": "java -Xms1G -Xmx1G -jar server.jar nogui",
    "readyRegex": "Done \\(.*\\)! For help",
    "timeoutMs": 120000
  },
  "bot": { "username": "TestBot", "host": "127.0.0.1", "port": 25565 },
  "steps": [
    { "do": "join" },
    { "do": "chat", "text": "/plugins" },
    { "expect": "chat", "contains": "MyPlugin" },
    { "expect": "noError" },
    { "do": "quit" }
  ]
}
JSON

# 3) Run inside demo-server; point PLUGTEST_BOT_RUNNER at your runner
cd demo-server
PLUGTEST_BOT_RUNNER="node ../my-bot-runner.js" node ../bin/plugtest.js run ../my.plugtest.json --backend spawn --report report.md
```

Spawned processes inherit the working directory of the `plugtest` invocation (the JS API accepts a `cwd` option).

**Bot runner protocol** (newline-delimited JSON: requests on stdin, responses on stdout):

```text
PlugTest -> runner : {"id":1,"action":"join","username":"TestBot","host":"127.0.0.1","port":25565}
                     {"id":2,"action":"chat","text":"/plugins"}
                     {"id":3,"action":"playerCount"}
                     {"id":4,"action":"quit"}
runner -> PlugTest : {"id":1,"ok":true}                              # required reply
                     {"id":2,"ok":true,"chat":["<Bot> /plugins","Plugins (1): ..."]}   # optional chat lines
                     {"id":3,"ok":true,"playerCount":1}             # playerCount reply
                     {"event":"chat","text":"<Alice> hello"}        # optional async chat event
                     {"event":"playerCount","playerCount":2}        # optional async count event
                     {"id":4,"ok":false,"error":"connection reset"} # ok:false fails the step
```

- Non-JSON lines and stderr are treated as runner logs (ignored).
- The runner command comes from `options.botRunner` (JS) or `PLUGTEST_BOT_RUNNER` (CLI); it is split like `server.command` (whitespace + quotes).
- A runner can be written in any language/library (e.g. Node + mineflayer): read stdin line by line, perform the `action`, and reply with the same `id`.
- Without a runner, console-only tests still run; the first bot step fails clearly with `no bot runner configured`.

**Spawn behavior**

- Readiness timeout, early exit and spawn failures are reported as setup-phase failures with `expected`/`actual` (the timeout `actual` includes the console tail so far).
- An unexpected server exit while the test is running is recorded as a backend error; `expect noError` then fails and shows the exit status.
- Teardown writes `stop\n` to server stdin, waits 3s, sends SIGTERM, waits 1s, then SIGKILL.
- JS options override the timing knobs: `timeoutMs`, `stopGraceMs`, `killGraceMs`, `giveUpMs`, `actionTimeoutMs`.

#### MCP server

`node bin/plugtest.js mcp` speaks newline-delimited JSON-RPC 2.0 on stdio; stdout carries protocol messages only and logs go to stderr. Tools:

| Tool | Arguments | Returns |
|---|---|---|
| `plugtest_run` | `files` (required string array), `backend` (`mock`/`spawn`, default `mock`), `timeoutMs`, `cwd` | same summary as `plugtest run --json` |
| `plugtest_validate` | `files` (required), `cwd` | `{ ok, results:[{file, ok, name, stepCount, errors}] }` |
| `plugtest_list` | `files` (required), `cwd` | `{ ok, tests:[{file, ok, name, description, steps}] }` |

Client config example:

```json
{
  "mcpServers": {
    "plugtest": {
      "command": "node",
      "args": ["/absolute/path/to/plugtest/bin/plugtest.js", "mcp"]
    }
  }
}
```

### Reports

`--report <file>`: `.json` extension → JSON report; anything else → Markdown. Parent directories are created.

- Markdown: title, date, summary table (Test / File / Backend / Steps / Passed / Failed / Duration / Status), per-failure `Location` (step index or setup), `Expected` / `Actual` fenced blocks, step table, transcript tails.
- JSON: `{ ok, date, tool, total, passed, failed, durationMs, tests:[full results] }`.
- In `--json` mode the written report is echoed in the stdout payload as `report: { file, format }`.

### Limits (v0.1)

- **The real backend requires your own Paper server and bot runner.** The repo ships no Minecraft server and bundles no bot dependency (like mineflayer); the spawn backend only does process orchestration, output capture and protocol relay.
- Spawn-backend tests are verified offline with an injected fake `spawnImpl`; the automated test suite never starts a real Java/Paper server.
- `server.command` is whitespace/quote split and never runs through a shell: pipes, redirection, `&&` and env expansion are not supported. Wrap in a script when you need them.
- `wait` is a fixed millisecond sleep; there is no polling/conditional wait.
- Fail-fast: after a failed step the remaining steps are marked skipped and not executed.
- No multi-bot concurrency and no reconnect logic; cross-platform behavior targets Linux and Windows on Node 20/22 (CI matrix).
- The DSL is JSON (no comments).
- JSON-RPC surface: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, plus `ping`.

### Development

```bash
node --test                 # all tests, offline
node --test test/dsl.test.js
node --test test/runner.test.js test/backend-mock.test.js
node --test test/backend-spawn.test.js
node --test test/report.test.js test/cli.test.js test/mcp.test.js
```

Zero runtime dependencies; Node >= 20 ESM. Layout:

```
bin/plugtest.js              executable entry
src/cli.js                   CLI: args, exit codes, --json / --report
src/core/dsl.js              DSL validation (exact paths), loading, step labels
src/core/runner.js           execution engine: actions/assertions/failures/transcript
src/core/backend-mock.js     deterministic mock server
src/core/backend-spawn.js    real server process + external bot runner protocol
src/core/report.js           Markdown / JSON reports
src/mcp/server.js            stdio MCP server
src/index.js                 library exports
examples/                    passing + intentionally failing examples
test/                        node:test suite (all offline)
```

## License

MIT
