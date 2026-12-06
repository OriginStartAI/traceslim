# Turn a big trace into a minimal bug report

A synthetic walkthrough. No customer data.

## The problem

A run has hundreds of events. The failure is one step, but the trace is too large to attach to an issue, and every extra step makes the report harder to read. Deleting events by hand is error-prone: it is easy to drop the parent that explains why the failing step ran, or the retry that shows the failure was recovered.

## The minimal reproduction

Keep:

1. the error event;
2. its `parent_id` ancestors, recursively;
3. every explicit `retry_of` link in both directions, and their ancestors.

Drop the rest. Do not rewrite ids.

```bash
node bin/traceslim.mjs run.json --failed-id fetch --out minimal.json
```

Example: a 6-event run where `fetch` failed and `retry` recovered.

```text
kept: plan, fetch, retry
removed: verify, summary, noise
```

The output is still a RunLens v1 run, so it imports directly into RunLens for a visual check.

## What this is not

- Not causal minimality. TraceSlim follows explicit links only; it does not infer hidden dependencies.
- Not a root-cause analyzer.
- Not a redaction guarantee. It removes common credential patterns, but you must review the result.

## Sharing checklist

- Run the tool; open the minimal file.
- Check `input`/`output` for anything sensitive.
- Confirm the failure still reproduces in the smaller run.
- Link the original run id and the tool version in the report.
