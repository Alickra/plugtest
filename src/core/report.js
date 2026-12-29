/**
 * Reports for PlugTest runs.
 *
 * `renderMarkdownReport(summary, { date })` -> Markdown string
 * `renderJsonReport(summary, { date })`     -> JSON string
 * `selectReportFormat(file)`                -> 'json' | 'markdown' by extension
 * `writeReport(file, summary, opts)`        -> { file, format } (creates parent dirs)
 * `summarize(results)`                      -> aggregate passed/failed/durationMs
 *
 * Reports are deterministic: the only clock value is `date` (YYYY-MM-DD),
 * taken from options.date or today (UTC).
 */

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_SNIPPET_LINES = 6;
const DEFAULT_LINE_WIDTH = 200;

function escapePipes(value) {
  return String(value ?? '').replace(/\|/g, '\\|');
}

function escapeCell(value, maxWidth = DEFAULT_LINE_WIDTH) {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  return text.length > maxWidth ? `${text.slice(0, maxWidth - 3)}...` : text;
}

function codeSpan(value) {
  const text = String(value ?? '');
  // Escape backticks and pipes so markdown tables stay intact.
  return `\`${text.replace(/`/g, 'ˋ').replace(/\|/g, '\\|')}\``;
}

function cellCode(value) {
  // In a table cell, replace newlines with spaces before wrapping in backticks.
  return codeSpan(String(value ?? '').replace(/\r?\n/g, ' ⏎ '));
}

/** Wrap a string in a fenced block, picking a fence longer than any inside the content. */
export function fence(text, language = 'text') {
  const value = String(text ?? '');
  const longestRun = Math.max(0, ...(value.match(/`+/g) || []).map((s) => s.length));
  const ticks = '`'.repeat(Math.max(3, longestRun + 1));
  return `${ticks}${language}\n${value.replace(/\n$/, '')}\n${ticks}`;
}

/** Deterministic human duration. */
export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '-';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60000) {
    const seconds = Math.round(value / 100) / 10;
    return `${Number.isInteger(seconds) ? seconds.toFixed(0) : seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(value / 60000);
  const seconds = Math.round((value % 60000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}

function padLeft(text, width) {
  return String(text).padStart(width, ' ');
}

function padRight(text, width) {
  return String(text).padEnd(width, ' ');
}

/** Default report date: today in UTC, YYYY-MM-DD. */
export function defaultDate(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Summarize a single test result or a multi-test summary.
 * Accepts either a `runTests` summary `{tests:[...]}` or a single `runTest` result.
 */
export function summarize(input) {
  const isSummary = input && Array.isArray(input.tests);
  const tests = isSummary ? input.tests : input ? [input] : [];
  const passed = tests.filter((t) => t && t.ok === true).length;
  const failed = tests.length - passed;
  const durationMs = isSummary && Number.isFinite(input.durationMs)
    ? input.durationMs
    : tests.reduce((sum, t) => sum + (Number.isFinite(t?.durationMs) ? t.durationMs : 0), 0);
  return {
    ok: failed === 0,
    total: tests.length,
    passed,
    failed,
    durationMs,
    tests,
  };
}

function shortName(result) {
  const raw = result?.name ?? 'unnamed';
  const clean = String(raw).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
}

function fileLabel(result) {
  const raw = result?.file;
  if (!raw) return '-';
  return path.basename(String(raw));
}

function failureStatus(result) {
  if (result?.ok === true) return 'PASS';
  const failure = result?.failure;
  if (!failure) return 'FAIL';
  if (failure.phase === 'setup') return 'FAIL (setup)';
  return `FAIL (step ${failure.stepIndex})`;
}

function transcriptLines(lines, max = DEFAULT_SNIPPET_LINES) {
  const list = Array.isArray(lines) ? lines : [];
  if (list.length === 0) return ['  (no output captured)'];
  const shown = list.slice(-max).map((line) => {
    const text = String(line).replace(/\r/g, '');
    return `  ${text.length > DEFAULT_LINE_WIDTH ? `${text.slice(0, DEFAULT_LINE_WIDTH - 3)}...` : text}`;
  });
  if (list.length > shown.length) {
    shown.unshift(`  ... ${list.length - shown.length} earlier line(s) omitted`);
  }
  return shown;
}

/**
 * Render the full Markdown report.
 * @param {object} input single result or runTests summary
 * @param {{ date?: string }} [options]
 */
export function renderMarkdownReport(input, options = {}) {
  const summary = summarize(input);
  const date = options.date ?? defaultDate();
  const lines = [];

  lines.push('# PlugTest Report');
  lines.push('');
  lines.push(`Date: ${date}  ·  Total: ${summary.total}  ·  Passed: ${summary.passed}  ·  Failed: ${summary.failed}  ·  Duration: ${formatDuration(summary.durationMs)}`);
  lines.push('');
  lines.push(
    summary.ok
      ? `**Result:** PASS — all ${summary.total} test${summary.total === 1 ? '' : 's'} passed.`
      : `**Result:** FAIL — ${summary.failed} of ${summary.total} test${summary.total === 1 ? '' : 's'} failed.`,
  );
  lines.push('');

  if (summary.tests.length === 0) {
    lines.push('No tests were run.');
    lines.push('');
    return lines.join('\n');
  }

  lines.push('## Summary');
  lines.push('');
  lines.push('| Test | File | Backend | Steps | Passed | Failed | Duration | Status |');
  lines.push('|---|---|---|---:|---:|---:|---:|---|');
  for (const result of summary.tests) {
    const stepCount = Array.isArray(result?.steps) ? result.steps.length : 0;
    lines.push(
      `| ${shortName(result)} | ${escapePipes(fileLabel(result))} | ${escapePipes(result?.backend ?? 'unknown')} | ${stepCount} | ${result?.passed ?? 0} | ${result?.failed ?? 0} | ${escapePipes(formatDuration(result?.durationMs))} | ${escapePipes(failureStatus(result))} |`,
    );
  }
  lines.push('');

  for (const result of summary.tests) {
    if (result?.ok === true) continue;

    lines.push(`## Failure details: ${shortName(result)}`);
    lines.push('');

    const failure = result?.failure;
    if (failure) {
      const where =
        failure.phase === 'setup'
          ? 'Setup phase (server start / readiness)'
          : `Step ${failure.stepIndex} — ${failure.label ?? ''}`;
      lines.push(`**Location:** ${escapePipes(where)}`);
      lines.push('');
      lines.push(`**Message:** ${escapePipes(failure.message ?? 'step failed')}`);
      lines.push('');

      const expected = failure.expected ?? failure.message ?? '';
      const actual = failure.actual ?? failure.message ?? '';
      lines.push('**Expected:**');
      lines.push(fence(String(expected), 'text'));
      lines.push('**Actual:**');
      lines.push(fence(String(actual), 'text'));
      lines.push('');
    } else {
      lines.push('No failure details were recorded.');
      lines.push('');
    }

    if (Array.isArray(result?.steps) && result.steps.length > 0) {
      lines.push('### Steps');
      lines.push('');
      lines.push('| # | Step | Result | Duration |');
      lines.push('|---:|---|---|---:|');
      for (const step of result.steps) {
        const status = step.ok ? 'PASS' : step.skipped ? 'SKIPPED' : 'FAIL';
        lines.push(`| ${step.index} | ${escapeCell(step.label)} | ${status} | ${escapePipes(formatDuration(step.durationMs))} |`);
      }
      lines.push('');
    }

    const transcript = result?.transcript;
    if (transcript) {
      lines.push('### Transcript');
      lines.push('');
      const consoleLines = transcriptLines(transcript.console);
      if (consoleLines.length > 0) {
        lines.push('**Console (tail):**');
        lines.push(fence(consoleLines.join('\n'), 'text'));
      }
      const chatLines = transcriptLines(transcript.chat);
      if (chatLines.length > 0) {
        lines.push('**Chat (tail):**');
        lines.push(fence(chatLines.join('\n'), 'text'));
      }
      if (Array.isArray(transcript.errors) && transcript.errors.length > 0) {
        lines.push('**Errors:**');
        lines.push(fence(transcriptLines(transcript.errors).join('\n'), 'text'));
      }
      lines.push('');
    }
  }

  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

/**
 * Render the JSON report. `ok` mirrors summary.ok; the full summary is embedded.
 * @param {object} input single result or runTests summary
 * @param {{ date?: string, tool?: { name?: string, version?: string } }} [options]
 */
export function renderJsonReport(input, options = {}) {
  const summary = summarize(input);
  const payload = {
    ok: summary.ok,
    date: options.date ?? defaultDate(),
    tool: { name: options.tool?.name ?? 'plugtest', version: options.tool?.version ?? '0.1.0' },
    total: summary.total,
    passed: summary.passed,
    failed: summary.failed,
    durationMs: summary.durationMs,
    tests: summary.tests,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Pick a report format from the file extension.
 * `.json` (case-insensitive) -> 'json'; everything else -> 'markdown' (`.md`, `.markdown`, ...).
 * @param {string} file
 * @returns {'json'|'markdown'}
 */
export function selectReportFormat(file) {
  const ext = path.extname(String(file ?? '')).toLowerCase();
  return ext === '.json' ? 'json' : 'markdown';
}

/**
 * Write a report to disk, creating parent directories as needed.
 * @param {string} file absolute or cwd-relative path
 * @param {object} input single result or runTests summary
 * @param {{ date?: string, cwd?: string, format?: 'json'|'markdown' }} [options]
 * @returns {{ file: string, format: 'json'|'markdown' }}
 */
export function writeReport(file, input, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const abs = path.resolve(cwd, file);
  const format = options.format ?? selectReportFormat(abs);
  const content =
    format === 'json'
      ? renderJsonReport(input, { date: options.date })
      : renderMarkdownReport(input, { date: options.date });
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return { file: abs, format };
}

/**
 * Human-readable console output for a run (non-JSON mode).
 * @param {object} input single result or runTests summary
 * @returns {string}
 */
export function formatConsole(input) {
  const summary = summarize(input);
  const lines = [];
  multiple: {
    if (summary.total <= 1) break multiple;
    lines.push('');
    lines.push(
      `Summary: ${summary.passed} passed, ${summary.failed} failed, ${summary.total} total (${formatDuration(summary.durationMs)})`,
    );
    for (const result of summary.tests) {
      const status = result.ok ? 'PASS' : failureStatus(result);
      lines.push(`  [${padRight(status, 12)}] ${result.name} (${result.passed}/${result.steps?.length ?? 0} steps, ${formatDuration(result.durationMs)})`);
    }
  }
  return lines.join('\n');
}

export { padLeft, padRight, escapePipes };
