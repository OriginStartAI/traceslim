#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';

import { TraceError, minimize, parseRunText, redactRun, validateRun } from '../lib/traceslim.mjs';

const MAX_BYTES = 10 * 1024 * 1024;

function usage() {
  return `TraceSlim — keep a selected error and its explicit dependency chain.

Usage:
  traceslim <input.json> --failed-id <event-id> --out <minimal.json> [--force]
  traceslim <input.json> --first-error --out <minimal.json> [--force]

Options:
  --failed-id <id>   Error event to keep
  --first-error      Keep the earliest error event
  --out <path>       Output file (never overwritten unless --force)
  --force            Overwrite an existing output file
  -h, --help         Show this help

Input: RunLens v1 JSON, or JSONL containing exactly one run. Max 10 MB / 5000 events.
Output: a smaller RunLens v1 run. Original event ids are preserved.
Redaction is best-effort; review the output before sharing.
`;
}

function parseArgs(argv) {
  const options = { input: '', out: '', failedId: '', firstError: false, force: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') options.help = true;
    else if (arg === '--first-error') options.firstError = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--failed-id') options.failedId = argv[++index] ?? '';
    else if (arg === '--out') options.out = argv[++index] ?? '';
    else if (arg.startsWith('--failed-id=')) options.failedId = arg.slice('--failed-id='.length);
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length);
    else if (arg.startsWith('-')) throw new TraceError(`Unknown option: ${arg}`);
    else if (!options.input) options.input = arg;
    else throw new TraceError(`Unexpected argument: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (!options.input) throw new TraceError('Missing input file');
  if (!options.out) throw new TraceError('Missing --out <path>');
  if (options.firstError && options.failedId) {
    throw new TraceError('Use either --first-error or --failed-id, not both');
  }
  if (!options.firstError && !options.failedId) {
    throw new TraceError('Provide --failed-id <id> or --first-error');
  }

  const inputPath = options.input;
  if (!existsSync(inputPath)) throw new TraceError(`Input file not found: ${inputPath}`);
  const size = statSync(inputPath).size;
  if (size > MAX_BYTES) throw new TraceError('Input is larger than 10 MB');

  const text = readFileSync(inputPath, 'utf8');
  const run = parseRunText(text);
  const { run: minimal, report } = minimize(run, {
    targetId: options.failedId,
    firstError: options.firstError,
  });
  const { run: redacted, redactions } = redactRun(minimal);
  validateRun(redacted);

  const outPath = options.out;
  if (existsSync(outPath) && !options.force) {
    throw new TraceError(`Output already exists: ${outPath} (use --force to overwrite)`);
  }
  writeFileSync(outPath, `${JSON.stringify(redacted, null, 2)}\n`, {
    encoding: 'utf8',
    flag: options.force ? 'w' : 'wx',
  });

  process.stderr.write('Redaction is best-effort; review the output before sharing.\n');
  process.stdout.write(
    `${JSON.stringify({
      input: inputPath,
      out: outPath,
      target: report.target,
      kept: report.kept,
      removed: report.removed,
      redactions,
      events_in: run.events.length,
      events_out: redacted.events.length,
    }, null, 2)}\n`,
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  if (error instanceof TraceError) {
    process.stderr.write(`traceslim: ${error.message}\n`);
  } else {
    process.stderr.write(`traceslim: ${error && error.message ? error.message : String(error)}\n`);
  }
  process.exitCode = 1;
}
