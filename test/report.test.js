import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  renderMarkdownReport,
  renderJsonReport,
  selectReportFormat,
  writeReport,
  summarize,
  formatDuration,
  defaultDate,
  formatConsole,
  fence,
} from '../src/core/report.js';

function okResult(name, overrides = {}) {
  return {
    name,
    file: `${name}.plugtest.json`,
    ok: true,
    backend: 'mock',
    durationMs: 12,
    passed: 2,
    failed: 0,
    total: 2,
    steps: [
      { index: 0, kind: 'action', label: 'join', ok: true, skipped: false, durationMs: 1, error: null },
      { index: 1, kind: 'expect', label: 'expect noError', ok: true, skipped: false, durationMs: 1, error: null },
    ],
    failure: null,
    transcript: { chat: [], console: [], errors: [], playerCount: 1 },
    ...overrides,
  };
}

function failResult(name, overrides = {}) {
  return {
    name,
    file: `${name}.plugtest.json`,
    ok: false,
    backend: 'mock',
    durationMs: 5,
    passed: 2,
    failed: 1,
    total: 4,
    steps: [
      { index: 0, kind: 'action', label: 'join', ok: true, skipped: false, durationMs: 0, error: null },
      { index: 1, kind: 'action', label: 'chat "/plugins"', ok: true, skipped: false, durationMs: 0, error: null },
      {
        index: 2,
        kind: 'expect',
        label: 'expect chat contains "NotInstalledPlugin"',
        ok: false,
        skipped: false,
        durationMs: 0,
        error: {
          expected: 'chat contains "NotInstalledPlugin"',
          actual: 'last 3 chat line(s):\n<TestBot> /plugins\nPlugins (1): PlugTest v0.1.0',
          message: 'expected chat to contain "NotInstalledPlugin" but it did not',
        },
      },
      { index: 3, kind: 'expect', label: 'expect noError', ok: false, skipped: true, durationMs: 0, error: { message: 'skipped' } },
    ],
    failure: {
      phase: 'step',
      stepIndex: 2,
      label: 'expect chat contains "NotInstalledPlugin"',
      expected: 'chat contains "NotInstalledPlugin"',
      actual: 'last 3 chat line(s):\n<TestBot> /plugins\nPlugins (1): PlugTest v0.1.0',
      message: 'expected chat to contain "NotInstalledPlugin" but it did not',
    },
    transcript: {
      chat: ['TestBot joined the game', '<TestBot> /plugins', 'Plugins (1): PlugTest v0.1.0'],
      console: ['[12:00:00 INFO]: Done (0.123s)! For help, type "help"'],
      errors: [],
      playerCount: 1,
    },
    ...overrides,
  };
}

function summaryOf(tests) {
  const passed = tests.filter((t) => t.ok).length;
  return { ok: passed === tests.length, total: tests.length, passed, failed: tests.length - passed, durationMs: 100, tests };
}

/* ------------------------------------------------------------------ */
/* Markdown                                                            */
/* ------------------------------------------------------------------ */

test('renderMarkdownReport renders a passing run with summary table and no failure section', () => {
  const md = renderMarkdownReport(summaryOf([okResult('alpha')]), { date: '2026-01-02' });
  assert.match(md, /^# PlugTest Report\n/);
  assert.match(md, /Date: 2026-01-02/);
  assert.match(md, /Total: 1 .* Passed: 1 .* Failed: 0/);
  assert.match(md, /\*\*Result:\*\* PASS/);
  assert.match(md, /\| Test \| File \| Backend \| Steps \| Passed \| Failed \| Duration \| Status \|/);
  assert.match(md, /\| alpha \| alpha\.plugtest\.json \| mock \| 2 \| 2 \| 0 \| 12ms \| PASS \|/);
  assert.equal(md.includes('Failure details'), false);
  assert.equal(md.includes('Expected:'), false);
});

test('renderMarkdownReport renders failure details with step index, expected and actual', () => {
  const md = renderMarkdownReport(summaryOf([failResult('failing')]), { date: '2026-01-02' });
  assert.match(md, /\*\*Result:\*\* FAIL — 1 of 1 test failed\./);
  assert.match(md, /\| failing \| failing\.plugtest\.json \| mock \| 4 \| 2 \| 1 \| 5ms \| FAIL \(step 2\) \|/);
  assert.match(md, /## Failure details: failing/);
  assert.match(md, /\*\*Location:\*\* Step 2 — expect chat contains "NotInstalledPlugin"/);
  assert.match(md, /\*\*Message:\*\* expected chat to contain "NotInstalledPlugin" but it did not/);
  assert.match(md, /\*\*Expected:\*\*\n```text\nchat contains "NotInstalledPlugin"\n```/);
  assert.match(md, /\*\*Actual:\*\*\n```text\nlast 3 chat line\(s\):\n<TestBot> \/plugins\nPlugins \(1\): PlugTest v0\.1\.0\n```/);
  assert.match(md, /\| 2 \| expect chat contains "NotInstalledPlugin" \| FAIL \| 0ms \|/);
  assert.match(md, /\| 3 \| expect noError \| SKIPPED \| 0ms \|/);
  assert.match(md, /\*\*Console \(tail\):\*\*/);
  assert.match(md, /\*\*Chat \(tail\):\*\*/);
});

test('renderMarkdownReport renders setup failures without a fake step index', () => {
  const setupFail = failResult('boot', {
    failure: {
      phase: 'setup',
      stepIndex: null,
      label: 'start server',
      expected: 'server output matches /Done/ within 60000ms',
      actual: 'timed out after 60000ms; last 2 console line(s):\nStarting server\nLoading plugins',
      message: 'Server did not become ready within 60000ms',
    },
    steps: [],
    passed: 0,
    failed: 0,
  });
  const md = renderMarkdownReport(summaryOf([setupFail]), { date: '2026-01-02' });
  assert.match(md, /FAIL \(setup\)/);
  assert.match(md, /\*\*Location:\*\* Setup phase \(server start \/ readiness\)/);
  assert.match(md, /timed out after 60000ms/);
});

test('renderMarkdownReport aggregates mixed results and escapes pipes in table cells', () => {
  const tricky = failResult('name|with|pipes', {
    steps: [
      { index: 0, kind: 'action', label: 'join', ok: true, skipped: false, durationMs: 0, error: null },
      { index: 1, kind: 'action', label: 'chat "a|b"', ok: false, skipped: false, durationMs: 0, error: null },
    ],
    failure: {
      phase: 'step',
      stepIndex: 1,
      label: 'chat "a|b"',
      expected: 'chat contains "a|b"',
      actual: 'line | with | pipes',
      message: 'expected "a|b"',
    },
  });
  const md = renderMarkdownReport(summaryOf([okResult('good'), tricky]), { date: '2026-01-02' });
  assert.match(md, /Total: 2 .* Passed: 1 .* Failed: 1/);
  assert.match(md, /name\\\|with\\\|pipes/);
  assert.match(md, /\| 1 \| chat "a\\\|b" \| FAIL \|/);
  // Fenced expected/actual keep raw pipes (no escaping inside code blocks).
  assert.match(md, /\*\*Expected:\*\*\n```text\nchat contains "a\|b"\n```/);
  assert.equal(md.includes('## Failure details: good'), false);
});

test('renderMarkdownReport handles an empty run', () => {
  const md = renderMarkdownReport(summaryOf([]), { date: '2026-01-02' });
  assert.match(md, /Total: 0/);
  assert.match(md, /No tests were run\./);
});

test('renderMarkdownReport truncates long transcripts and notes omitted lines', () => {
  const consoleLines = Array.from({ length: 20 }, (_, i) => `[INFO]: line ${i}`);
  const md = renderMarkdownReport(summaryOf([failResult('long', { transcript: { chat: [], console: consoleLines, errors: [] } })]), {
    date: '2026-01-02',
  });
  assert.match(md, /\.\.\. 14 earlier line\(s\) omitted/);
  assert.match(md, /\[INFO\]: line 19/);
  assert.equal(md.includes('[INFO]: line 0\n'), false);
});

test('renderMarkdownReport defaults the date to today (UTC)', () => {
  const md = renderMarkdownReport(summaryOf([okResult('alpha')]));
  assert.match(md, new RegExp(`Date: ${defaultDate()}`));
});

/* ------------------------------------------------------------------ */
/* JSON                                                                */
/* ------------------------------------------------------------------ */

test('renderJsonReport outputs parseable JSON with tool metadata and full tests', () => {
  const input = summaryOf([okResult('alpha'), failResult('beta')]);
  const text = renderJsonReport(input, { date: '2026-01-02' });
  assert.equal(text.endsWith('\n'), true);
  const parsed = JSON.parse(text);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.date, '2026-01-02');
  assert.deepEqual(parsed.tool, { name: 'plugtest', version: '0.1.0' });
  assert.equal(parsed.total, 2);
  assert.equal(parsed.passed, 1);
  assert.equal(parsed.failed, 1);
  assert.equal(parsed.tests.length, 2);
  assert.equal(parsed.tests[1].failure.stepIndex, 2);
  assert.equal(parsed.tests[1].failure.expected, 'chat contains "NotInstalledPlugin"');
});

test('renderJsonReport accepts a single runTest result as well as a summary', () => {
  const parsed = JSON.parse(renderJsonReport(okResult('solo'), { date: '2026-01-02' }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.total, 1);
  assert.equal(parsed.tests.length, 1);
  assert.equal(parsed.tests[0].name, 'solo');
});

test('summarize normalizes single results and summaries', () => {
  const single = summarize(okResult('solo'));
  assert.deepEqual({ ok: single.ok, total: single.total, passed: single.passed, failed: single.failed }, { ok: true, total: 1, passed: 1, failed: 0 });
  const multi = summarize({ ok: false, total: 2, passed: 1, failed: 1, durationMs: 55, tests: [okResult('a'), failResult('b')] });
  assert.equal(multi.durationMs, 55);
  assert.equal(multi.ok, false);
});

/* ------------------------------------------------------------------ */
/* Writers and helpers                                                 */
/* ------------------------------------------------------------------ */

test('selectReportFormat maps .json to json and everything else to markdown', () => {
  assert.equal(selectReportFormat('report.json'), 'json');
  assert.equal(selectReportFormat('REPORT.JSON'), 'json');
  assert.equal(selectReportFormat('/tmp/a/b.json'), 'json');
  assert.equal(selectReportFormat('report.md'), 'markdown');
  assert.equal(selectReportFormat('report.markdown'), 'markdown');
  assert.equal(selectReportFormat('report.txt'), 'markdown');
  assert.equal(selectReportFormat('report'), 'markdown');
});

test('writeReport writes markdown or json by extension and creates parent directories', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugtest-report-'));
  try {
    const input = summaryOf([okResult('alpha')]);
    const md = writeReport(path.join(dir, 'nested', 'deep', 'run.md'), input, { date: '2026-01-02' });
    assert.equal(md.format, 'markdown');
    assert.match(fs.readFileSync(md.file, 'utf8'), /^# PlugTest Report/);

    const json = writeReport(path.join(dir, 'out', 'run.json'), input, { date: '2026-01-02' });
    assert.equal(json.format, 'json');
    const parsed = JSON.parse(fs.readFileSync(json.file, 'utf8'));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.date, '2026-01-02');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fence picks a longer backtick run when the content contains fences', () => {
  assert.equal(fence('hello', 'text'), '```text\nhello\n```');
  const nested = fence('```js\nx\n```', 'text');
  assert.match(nested, /^````text\n/);
  assert.match(nested, /\n````$/);
});

test('formatDuration formats ms, seconds and minutes deterministically', () => {
  assert.equal(formatDuration(0), '0ms');
  assert.equal(formatDuration(999), '999ms');
  assert.equal(formatDuration(1000), '1s');
  assert.equal(formatDuration(1234), '1.2s');
  assert.equal(formatDuration(59999), '60s');
  assert.equal(formatDuration(60000), '1m00s');
  assert.equal(formatDuration(125000), '2m05s');
  assert.equal(formatDuration(-1), '-');
  assert.equal(formatDuration('x'), '-');
});

test('formatConsole prints a compact multi-test summary', () => {
  const out = formatConsole(summaryOf([okResult('alpha'), failResult('beta')]));
  assert.match(out, /Summary: 1 passed, 1 failed, 2 total/);
  assert.match(out, /\[PASS        \] alpha \(2\/2 steps/);
  assert.match(out, /\[FAIL \(step 2\)\] beta \(2\/4 steps/);
  assert.equal(formatConsole(okResult('solo')), '');
});
