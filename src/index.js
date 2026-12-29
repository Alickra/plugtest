/**
 * PlugTest public library API.
 *
 * Zero runtime dependencies, Node >= 20 ESM.
 */

export {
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
} from './core/dsl.js';

export { runTest, runTests, createBackend, snippetLines } from './core/runner.js';

export { createMockBackend, createMockSession } from './core/backend-mock.js';

export { createSpawnBackend, createSpawnSession, splitCommandLine } from './core/backend-spawn.js';

export {
  renderMarkdownReport,
  renderJsonReport,
  selectReportFormat,
  writeReport,
  summarize,
  formatDuration,
  defaultDate,
  formatConsole,
  fence,
} from './core/report.js';

export { main } from './cli.js';

export { createMcpServer, startMcpServer } from './mcp/server.js';
