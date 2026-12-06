import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { TraceError, minimize, parseRunText, redactRun, validateRun } from '../lib/traceslim.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'traceslim.mjs');
const EXAMPLE = join(HERE, '..', 'examples', 'synthetic-run.json');

function exampleRun() {
  return JSON.parse(readFileSync(EXAMPLE, 'utf8'));
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'traceslim-'));
}

test('minimize keeps the target, ancestors and retry chain only', () => {
  const { run, report } = minimize(exampleRun(), { targetId: 'fetch' });
  assert.deepEqual(run.events.map((event) => event.id), ['plan', 'fetch', 'retry']);
  assert.equal(report.kept, 3);
  assert.equal(report.removed, 3);
  assert.equal(report.target, 'fetch');
  assert.deepEqual(report.retries, ['retry']);
  assert.ok(run.name.endsWith('(minimal)'));
});

test('minimize first-error picks the earliest error', () => {
  const { report } = minimize(exampleRun(), { firstError: true });
  assert.equal(report.target, 'fetch');
});

test('minimize rejects a missing target and a non-error target', () => {
  assert.throws(() => minimize(exampleRun(), { targetId: 'nope' }), TraceError);
  assert.throws(() => minimize(exampleRun(), { targetId: 'plan' }), /not an error/);
});

test('validateRun rejects duplicate ids, missing references and cycles', () => {
  const duplicate = exampleRun();
  duplicate.events.push({ ...duplicate.events[0] });
  assert.throws(() => validateRun(duplicate), /Duplicate event id/);

  const missing = exampleRun();
  missing.events[0].parent_id = 'ghost';
  assert.throws(() => validateRun(missing), /missing parent/);

  const cycle = exampleRun();
  cycle.events[0].parent_id = cycle.events[1].id;
  cycle.events[1].parent_id = cycle.events[0].id;
  assert.throws(() => validateRun(cycle), /Cycle detected/);
});

test('redaction removes common credentials and preserves structure', () => {
  const run = exampleRun();
  run.events[1].input = {
    headers: { Authorization: 'Bearer abcdefghijklmnopqrstuvwxyz' },
    api_key: 'sk-test-abcdefgh1234',
    contact: 'dev@example.com',
    url: 'https://user:pass@example.com/x?token=secretvalue&a=1',
  };
  const original = JSON.stringify(run);
  const { run: redacted, redactions } = redactRun(run);

  const text = JSON.stringify(redacted);
  assert.ok(redactions >= 4);
  assert.ok(!text.includes('abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!text.includes('sk-test-abcdefgh1234'));
  assert.ok(!text.includes('dev@example.com'));
  assert.ok(!text.includes('pass@example.com'));
  assert.ok(!text.includes('secretvalue'));
  assert.ok(text.includes('"Authorization":"[REDACTED]"') || text.includes('"Authorization": "[REDACTED]"'));
  assert.ok(text.includes('"api_key":"[REDACTED]"') || text.includes('"api_key": "[REDACTED]"'));
  assert.equal(JSON.stringify(run), original, 'input run must not be mutated');
  validateRun(redacted);
});

test('redaction keeps structural ids unique and rewrites references', () => {
  const run = {
    version: 1,
    id: 'id-map',
    name: 'id map',
    events: [
      { id: 'user@a.com', name: 'a', type: 'tool', status: 'error', start_ms: 0, duration_ms: 1 },
      { id: 'user@b.com', name: 'b', type: 'tool', status: 'success', start_ms: 1, duration_ms: 1, parent_id: 'user@a.com' },
      { id: 'normal', name: 'c', type: 'check', status: 'success', start_ms: 2, duration_ms: 1, parent_id: 'user@b.com' },
    ],
  };
  const { run: out, redactions } = redactRun(run);
  const ids = out.events.map((event) => event.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.some((id) => id.includes('[EMAIL]')));
  assert.ok(ids.includes('normal'), 'ordinary ids are preserved');
  assert.equal(out.events[1].parent_id, ids[0]);
  assert.equal(out.events[2].parent_id, ids[1]);
  assert.ok(redactions >= 2);
  validateRun(out);
});

test('CLI writes a minimal run and preserves event ids', () => {
  const dir = tempDir();
  const out = join(dir, 'minimal.json');
  const result = spawnSync(process.execPath, [BIN, EXAMPLE, '--failed-id', 'fetch', '--out', out], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(written.events.map((event) => event.id), ['plan', 'fetch', 'retry']);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.kept, 3);
  assert.equal(summary.removed, 3);
  assert.ok(result.stderr.includes('best-effort'));
});

test('CLI supports JSONL with one run and --first-error', () => {
  const dir = tempDir();
  const input = join(dir, 'run.jsonl');
  writeFileSync(input, `${JSON.stringify(exampleRun())}\n`, 'utf8');
  const out = join(dir, 'minimal.jsonl-out.json');
  const result = spawnSync(process.execPath, [BIN, input, '--first-error', '--out', out], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(written.events.length, 3);
});

test('CLI refuses to overwrite an existing output without --force', () => {
  const dir = tempDir();
  const out = join(dir, 'minimal.json');
  writeFileSync(out, '{}', 'utf8');
  const result = spawnSync(process.execPath, [BIN, EXAMPLE, '--failed-id', 'fetch', '--out', out], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('already exists'));
  assert.equal(readFileSync(out, 'utf8'), '{}');
});

test('CLI fails clearly for a missing target and writes nothing', () => {
  const dir = tempDir();
  const out = join(dir, 'minimal.json');
  const result = spawnSync(process.execPath, [BIN, EXAMPLE, '--failed-id', 'ghost', '--out', out], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('not found'));
  assert.equal(existsSync(out), false);
});

test('parseRunText handles JSON and single-run JSONL', () => {
  const run = exampleRun();
  assert.equal(parseRunText(JSON.stringify(run)).id, run.id);
  assert.equal(parseRunText(JSON.stringify(run) + '\n').id, run.id);
  assert.throws(() => parseRunText('not json'), TraceError);
});
