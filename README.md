# TraceSlim

Turn a large agent trace into a smaller, shareable bug report.

TraceSlim keeps a selected error, its parent ancestors, and explicit retry chains in both directions. Everything else is dropped. Event ids are preserved, so the result is still a valid RunLens v1 run.

- No dependencies at runtime.
- Input is parsed, never executed.
- Best-effort redaction of common credentials; review before sharing.
- Does **not** claim causal minimality. It only follows explicit `parent_id` and `retry_of` links.

## Usage

```bash
node bin/traceslim.mjs examples/synthetic-run.json --failed-id fetch --out minimal.json
node bin/traceslim.mjs examples/synthetic-run.json --first-error --out minimal.json
```

The example has 6 events; keeping the failed `fetch` produces 3:

```json
{
  "target": "fetch",
  "kept": 3,
  "removed": 3,
  "redactions": 0,
  "events_in": 6,
  "events_out": 3
}
```

Output is a RunLens v1 run with the same event ids and a `(minimal)` name suffix. Existing output files are never overwritten unless you pass `--force`.

## What is kept

- The target error event.
- Its ancestors through `parent_id`, recursively.
- Any event that `retry_of` points into the kept set, plus its ancestors.
- The original event a kept retry points to, plus its ancestors.

Everything else is removed. Unrelated but possibly relevant events are a deliberate user choice, not a hidden dependency guess.

## Input limits

- RunLens v1 JSON, or JSONL containing exactly one run.
- Max 10 MB and 5000 events.
- Duplicate ids, dangling `parent_id`/`retry_of`, cycles, a missing target, or a non-error target exit with a clear error and write nothing.

## Redaction

Common patterns are replaced: `Authorization`/`api_key`/`token`-like keys, `Bearer` tokens, `sk-` keys, URL credentials, query tokens, and emails. Structural event ids that contain sensitive patterns get unique stable replacements, and every `parent_id` / `retry_of` reference is rewritten to match; ordinary ids are left unchanged. This is best-effort; always review the output before sharing. The input file is never modified.

## Limits

- No automatic root-cause analysis.
- No cost calculation; unknown costs stay unknown.
- No web workbench; the minimal run imports directly into RunLens.

## License

MIT.
