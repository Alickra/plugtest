# AGENTS.md

> 维护协议：本文件由 AI 在每次任务收尾时自动更新（无需用户提醒）——新修 bug、未修问题、新踩的坑、状态变化写回对应章节。规则：稳定编号只追加不覆盖、已废弃标日期、合并重复、不贴大段日志、总行数 ≤400。

## 项目
PlugTest：面向 Paper 插件端到端测试的零依赖 Node 20+ ESM CLI + 库 + MCP server。用 JSON DSL 描述「启动真实服务器 + 机器人加入/聊天 + 断言」；v0.1 自带确定性 mock backend（离线）与 spawn backend（真实进程 + 外部 bot runner）。
技术栈：Node.js ESM（零运行时依赖）+ `node:test`。运行环境：Node 20+（本机 Node 24.22）。包管理器：无（无依赖，不用 npm install）。

## 常用命令
| 场景 | 命令 |
|---|---|
| 全量测试 | `node --test`（136 用例，全离线） |
| DSL 测试 | `node --test test/dsl.test.js` |
| runner / mock 测试 | `node --test test/runner.test.js test/backend-mock.test.js` |
| spawn backend 测试 | `node --test test/backend-spawn.test.js`（注入 fake `spawnImpl`，不启动真实服务器） |
| report / CLI / MCP 测试 | `node --test test/report.test.js test/cli.test.js test/mcp.test.js` |
| 校验示例 | `node bin/plugtest.js validate examples/join-and-chat.plugtest.json examples/fail.plugtest.json` |
| 运行示例（PASS，exit 0） | `node bin/plugtest.js run examples/join-and-chat.plugtest.json` |
| 运行示例（FAIL，exit 1） | `node bin/plugtest.js run examples/fail.plugtest.json` |
| 写报告 | `node bin/plugtest.js run examples/fail.plugtest.json --report report.md`（`.json` 扩展名写 JSON） |
| starter 目录 | `node bin/plugtest.js init <dir>` |
| MCP server | `node bin/plugtest.js mcp` |

## 完成定义（DoD）
1. `node --test` 全绿（零依赖、全离线）
2. 新增逻辑必须有对应 `test/*.test.js` 用例
3. CLI 退出码保持 0 全通过 / 1 测试或校验失败 / 2 用法错误；`--json` 时 stdout 纯 JSON
4. 不修改其它项目目录（尤其 `../portloop`）、不改根目录 `AGENTS.md`

## 目录地图
- `bin/plugtest.js` 可执行入口（`process.exitCode = await main(...)`）
- `src/cli.js` CLI：手写参数解析、退出码、人类/JSON 输出、`init`、隐藏依赖可注入 `deps`
- `src/core/dsl.js` DSL 校验（收集全部错误 + 精确路径）、`parsePlugTest`/`loadTestFile`/`validateTestFiles`/`listTestFiles`/`describeStep`
- `src/core/runner.js` 执行引擎：顺序步骤、fail-fast、失败记录（stepIndex/expected/actual）、transcript 快照
- `src/core/backend-mock.js` 确定性 mock 服务器（固定时钟、`PlugTest` 插件）
- `src/core/backend-spawn.js` 真实进程编排 + 外部 bot runner newline-delimited JSON 协议
- `src/core/report.js` Markdown/JSON 报告、`selectReportFormat`、`writeReport`
- `src/mcp/server.js` stdio MCP server（`plugtest_run`/`plugtest_validate`/`plugtest_list`）
- `src/index.js` 库导出
- `examples/` `join-and-chat.plugtest.json`（PASS）、`fail.plugtest.json`（故意 FAIL 于 step 2）
- `test/` node:test 套件（dsl/runner/backend-mock/backend-spawn/report/cli/mcp）
- `../portloop/` 参考风格来源（只读，勿改）

## 代码约定
- 零运行时依赖；只用 Node 内建模块 + `node:test`。
- 核心模块懒加载：CLI/MCP 在 handler 内 `await import(...)`，便于测试用 `deps` 替换。
- 错误对象带 `expected`/`actual`/`code`，runner 原样提升为失败报告字段。
- spawn 子进程 `shell:false`，命令字符串按空白+引号切分（`splitCommandLine`）；`spawnImpl` 可注入，测试永不起真实服务器。
- 测试临时文件用 `fs.mkdtempSync(path.join(os.tmpdir(), 'plugtest-'))` 并在 `finally` 清理。
- 反例：不要在 CLI 里直接 `process.stdout.write`，统一走传入的 `ctx.stdout`；不要在测试里真的 spawn Paper。

## 禁止事项
- 不修改 `../portloop/`、根目录 `AGENTS.md` 或任何其它项目目录。
- 不把真实服务器 jar、bot 依赖（mineflayer 等）或网络请求带进仓库/测试。
- 不绕过或删除 `test/*.test.js` 断言。

## 流程（Workflows）

### W-01 本地验证
1. `cd plugtest && node --test` → 应为 136 pass / 0 fail
2. `node bin/plugtest.js run examples/join-and-chat.plugtest.json` → exit 0
3. `node bin/plugtest.js run examples/fail.plugtest.json` → exit 1，报告 step 2 + expected/actual
4. `node bin/plugtest.js run examples/join-and-chat.plugtest.json --json` → stdout 可 `JSON.parse`

### W-02 新增 DSL 字段/步骤
1. 在 `src/core/dsl.js` 的 `validateStep`/`validateAction`/`validateExpectation` + `normalizeStep` + `describeStep` 同步加
2. 在 `src/core/runner.js` 的 `executeAction`/`evaluateExpectation` 实现执行
3. 在 `test/dsl.test.js` 加通过/错误路径用例，在 `test/runner.test.js` 加行为用例
4. `node --test` 全绿

### W-03 修 bug
1. 先写失败用例复现 → 修复 → 用例通过
2. 台账更新：根因、修复位置、验证方式

## Bug 台账

### 已修复
| 编号 | 现象 | 根因 | 修复位置 | 验证方式 | 日期 |
|---|---|---|---|---|---|
| BUG-001 | `report.test.js` 中 PASS 行状态显示为 `FAIL` | `failureStatus` 未先判 `result.ok === true` | `src/core/report.js` `failureStatus` | `node --test test/report.test.js` | 2026-12-29 |
| BUG-002 | `fence()` 对已含 ``` 的文本不升围栏长度（直接原样返回） | 错误的 `startsWith('```')` 短路 | `src/core/report.js` `fence` | `node --test test/report.test.js`（````text 用例） | 2026-12-29 |
| BUG-003 | mock backend 重复 `join` 的拒绝断言误判失败 | 测试断言回调返回字符串（truthy）而非布尔，`assert.rejects` 视作失败 | `test/backend-mock.test.js` | `node --test test/backend-mock.test.js` | 2026-12-29 |
| BUG-004 | spawn 测试中 fake server 未退出导致 teardown 等待 3s+，部分 bot 用例超时 | 假子进程没在 `stop\n`/kill 时 exit；`FakeStream.write` 不回调导致 `stdin.write` 永不 settle；happy path 未给服务端响应 `[PlugTest] Reloaded.` | `test/backend-spawn.test.js`（FakeChild.exit、setImmediate 回调、onWrite 脚本、缩短 grace） | `node --test test/backend-spawn.test.js` 20/20 | 2026-12-29 |
| BUG-005 | 纯 console 测试在 spawn 后端会因无 bot runner 的 `getPlayerCount` 副作用污染 transcript/超时 | runner 结尾无条件查 `getPlayerCount`；改为仅含 `playerCount` 断言时查询，否则读 `peekPlayerCount` | `src/core/runner.js` `needsPlayerCount` + `src/core/backend-spawn.js` `peekPlayerCount` | spawn 20 用例 + runner 用例 | 2026-12-29 |

### 已知未修复
| 编号 | 现象 | 影响范围 | 当前绕过方式 | 阻塞原因 |
|---|---|---|---|---|
| ISSUE-001 | 真实 spawn 后端（真 Paper 服务器 + 真 bot runner）未做端到端实测 | 真实环境可用性 | 用 `--backend mock` 离线跑；真实接线按 README 配 `java -jar` + `PLUGTEST_BOT_RUNNER` | 需要外部 Paper jar 与 bot 依赖（mineflayer），仓库不捆绑 |
| ISSUE-002 | `server.command` 不支持管道/重定向/`&&`/env 展开 | 复杂启动命令 | 包一层 shell/批处理脚本 | 设计取舍（不走 shell，避免注入与跨平台差异） |
| ISSUE-003 | `wait` 只支持固定毫秒，无条件/轮询等待 | 慢启动断言 | 加大 `wait.ms` 或断言 `chat`/`console` 时依赖服务端同步回复 | 待确认是否要加 `waitFor` 步骤 |
| ISSUE-004 | MCP/CLI 的 spawn 模式不暴露 `botRunner` 参数（仅 JS API/环境变量 `PLUGTEST_BOT_RUNNER`） | CLI/MCP 用户 | 用环境变量 | 待确认是否需要 `--bot-runner` 选项 |

## 踩过的坑
- 假子进程只在 `stop` 时退出、测试里没实现 → 为什么踩：teardown 先礼后兵 3s+1s，测试拖慢/超时 → 正确做法：FakeChild 在 stdin 收到 `stop` 或 kill 时 `exit()`，并在 `makeSpawn` 的 `calls` 里存 `child` 供脚本注入（PIT-001）
- `FakeStream.write(chunk, callback)` 不调 callback → 为什么踩：`writeServerStdin` 等 callback 永不 settle → 正确做法：fake write 里同步/立即调 callback，并 `emit('data')` 让 bot runner 脚本收得到请求（PIT-002）
- 在 spawn 测试里直接 `await createSpawnSession(...)` 后才 `stdout.push(...)` → 为什么踩：此时 session 还在等 readyRegex，导致 2s 超时 → 正确做法：用 `makeSpawn({ onSpawn })` 在子进程创建时 `queueMicrotask` 推 ready 行，或先拿 promise 再 `child.stdout.push`（PIT-003）
- 无 `readyRegex` 的 spawn 测试需要等服务端启动回退（50ms）→ 为什么踩：`bot.stdin.writeCalls.length` 在异步 `spawn` 事件前为 0，`waitFor` 超时 → 正确做法：`await waitFor(() => server.stdout.listenerCount('data') > 0)` 再推 ready 行（PIT-004）
- `report.js` 的 `escapePipes` 只用于表格单元格，代码块里保留原样 `|` → 为什么踩：以为所有输出都要转义，测试期望写错 → 正确做法：Expected/Actual 围栏内保持原文，表格行才转义（PIT-005）
- `backend-spawn.js` 的 `terminateServer` 不应重复 kill SIGTERM → 为什么踩：首版 polite 分支在多路径重复发送信号 → 正确做法：polite 只写 `stop\n` 等 `stopGraceMs`，之后统一 SIGTERM→SIGKILL（PIT-006）

## 当前状态
- [x] `src/core/dsl.js` DSL 校验（精确路径、收集全部错误）`test/dsl.test.js`
- [x] `src/core/runner.js` 执行引擎（fail-fast、stepIndex/expected/actual、transcript）
- [x] `src/core/backend-mock.js` 确定性 mock（`test/backend-mock.test.js`）
- [x] `src/core/backend-spawn.js` spawn 后端（readyRegex/超时/console/退出码，`test/backend-spawn.test.js` 注入 fake spawnImpl）
- [x] `src/core/report.js` Markdown/JSON 报告（`test/report.test.js`）
- [x] `src/cli.js` + `bin/plugtest.js`（run/list/validate/init/mcp，退出码 0/1/2，`--json` 纯 JSON，`--report` 按扩展名）
- [x] `src/mcp/server.js`（initialize/tools/list/tools/call，`test/mcp.test.js`）
- [x] `examples/` + `README.md`（中英）+ `LICENSE` + `.gitignore` + `.github/workflows/ci.yml`
- [x] `node --test` 全绿：136 tests / 136 pass / 0 fail（2026-12-29，本机 Node 24.22）
- [ ] 真实 Paper + bot runner 端到端实测 —— 卡在：缺外部 jar 与 bot 依赖；下一步：按 README「真实服务器」一节接 mineflayer runner 实测

**下一步（按优先级）**
1. 用真实 Paper 服务器 + mineflayer bot runner 跑一次 `--backend spawn`，把结果补进 README「限制」与 ISSUE-001
2. 视需要加 `waitFor` 条件等待步骤（ISSUE-003）
3. 视需要给 CLI/MCP 加 `--bot-runner` 透传（ISSUE-004）
4. 若发开源仓库：补 GitHub 元数据与 Release v0.1.0
