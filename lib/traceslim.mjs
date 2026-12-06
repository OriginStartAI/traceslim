/**
 * TraceSlim core: validate a RunLens v1 run, compute the minimal closure for a
 * selected error, and best-effort redact common credentials.
 */

export class TraceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TraceError';
  }
}

const EVENT_TYPES = new Set(['tool', 'model', 'decision', 'check', 'handoff']);
const EVENT_STATUSES = new Set(['success', 'error', 'running', 'skipped']);
const MAX_EVENTS = 5000;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 500;
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function validateRun(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) {
    throw new TraceError('Run must be a JSON object');
  }
  if (run.version !== 1) throw new TraceError('Unsupported run version: expected 1');
  if (!isNonEmptyString(run.id)) throw new TraceError('Run is missing a valid id');
  if (!isNonEmptyString(run.name)) throw new TraceError('Run is missing a valid name');
  if (!Array.isArray(run.events)) throw new TraceError('Run is missing an events array');
  if (run.events.length === 0) throw new TraceError('Run has no events');
  if (run.events.length > MAX_EVENTS) throw new TraceError(`Run has more than ${MAX_EVENTS} events`);

  const byId = new Map();
  for (const [index, event] of run.events.entries()) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new TraceError(`Event at index ${index} is not an object`);
    }
    if (!isNonEmptyString(event.id)) throw new TraceError(`Event at index ${index} is missing a valid id`);
    if (byId.has(event.id)) throw new TraceError(`Duplicate event id: ${event.id}`);
    if (!isNonEmptyString(event.name)) throw new TraceError(`Event "${event.id}" is missing a valid name`);
    if (!EVENT_TYPES.has(event.type)) throw new TraceError(`Event "${event.id}" has invalid type`);
    if (!EVENT_STATUSES.has(event.status)) throw new TraceError(`Event "${event.id}" has invalid status`);
    if (!isNonNegativeNumber(event.start_ms)) throw new TraceError(`Event "${event.id}" has invalid start_ms`);
    if (!isNonNegativeNumber(event.duration_ms)) throw new TraceError(`Event "${event.id}" has invalid duration_ms`);
    if (event.parent_id !== undefined && !isNonEmptyString(event.parent_id)) {
      throw new TraceError(`Event "${event.id}" has invalid parent_id`);
    }
    if (event.retry_of !== undefined && !isNonEmptyString(event.retry_of)) {
      throw new TraceError(`Event "${event.id}" has invalid retry_of`);
    }
    if (event.parent_id === event.id) throw new TraceError(`Event "${event.id}" is its own parent`);
    if (event.retry_of === event.id) throw new TraceError(`Event "${event.id}" retries itself`);
    byId.set(event.id, event);
  }

  for (const event of run.events) {
    if (event.parent_id && !byId.has(event.parent_id)) {
      throw new TraceError(`Event "${event.id}" references a missing parent: ${event.parent_id}`);
    }
    if (event.retry_of && !byId.has(event.retry_of)) {
      throw new TraceError(`Event "${event.id}" retries a missing event: ${event.retry_of}`);
    }
  }

  assertNoCycle(run.events, byId, 'parent_id', 'parent');
  assertNoCycle(run.events, byId, 'retry_of', 'retry');
  return byId;
}

function assertNoCycle(events, byId, field, label) {
  const state = new Map();
  for (const event of events) {
    let node = event;
    const path = [];
    while (node) {
      if (state.get(node.id) === 'done') break;
      if (state.get(node.id) === 'visiting') {
        throw new TraceError(`Cycle detected in ${label} chain at "${node.id}"`);
      }
      state.set(node.id, 'visiting');
      path.push(node.id);
      node = field && node[field] ? byId.get(node[field]) : undefined;
    }
    for (const id of path) state.set(id, 'done');
  }
}

export function parseRunText(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new TraceError('Input is empty');
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      if (parsed.length === 1) return parsed[0];
      throw new TraceError('Input is a JSON array of runs; pass a single run');
    }
    return parsed;
  } catch (error) {
    if (error instanceof TraceError) throw error;
  }

  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim() !== '');
  const runs = lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new TraceError(`Invalid JSONL on line ${index + 1}`);
    }
  });
  if (runs.length === 1) return runs[0];
  throw new TraceError('JSONL input contains multiple runs; pass a single run');
}

/**
 * Compute the minimal closure for one error event.
 * Keeps: the target, its parent ancestors, explicit retry chains in both
 * directions, and their ancestors. Does not claim causal minimality.
 */
export function minimize(run, { targetId, firstError = false } = {}) {
  const byId = validateRun(run);

  let target;
  if (firstError) {
    const errors = run.events.filter((event) => event.status === 'error');
    if (errors.length === 0) throw new TraceError('No error event found in the run');
    errors.sort((a, b) => a.start_ms - b.start_ms || run.events.indexOf(a) - run.events.indexOf(b));
    target = errors[0];
  } else {
    if (!targetId) throw new TraceError('Provide --failed-id <id> or --first-error');
    target = byId.get(targetId);
    if (!target) throw new TraceError(`Target event not found: ${targetId}`);
    if (target.status !== 'error') throw new TraceError(`Target event "${targetId}" is not an error`);
  }

  const keep = new Set();
  const include = (event) => {
    const stack = [event];
    while (stack.length) {
      const current = stack.pop();
      if (!current || keep.has(current.id)) continue;
      keep.add(current.id);
      if (current.parent_id) stack.push(byId.get(current.parent_id));
    }
  };

  include(target);

  let changed = true;
  while (changed) {
    changed = false;
    for (const event of run.events) {
      if (event.retry_of && keep.has(event.retry_of) && !keep.has(event.id)) {
        include(event);
        changed = true;
      }
      if (event.retry_of && keep.has(event.id) && !keep.has(event.retry_of)) {
        include(byId.get(event.retry_of));
        changed = true;
      }
    }
  }

  const kept = run.events.filter((event) => keep.has(event.id));
  const report = {
    target: target.id,
    kept: kept.length,
    removed: run.events.length - kept.length,
    retries: kept.filter((event) => event.retry_of).map((event) => event.id),
  };

  return {
    run: {
      ...run,
      id: `${run.id}-minimal`,
      name: `${run.name} (minimal)`,
      description: `${run.description ? `${run.description} ` : ''}Minimized by TraceSlim for error "${target.id}". Not a causal-minimality claim.`,
      events: kept,
    },
    report,
  };
}

const SECRET_KEY = /(api[_-]?key|authorization|secret|password|passwd|cookie|session|credential|private[_-]?key|access[_-]?key)/i;

function redactString(value) {
  let out = value;
  let count = 0;
  const replace = (pattern, replacement) => {
    const next = out.replace(pattern, (...args) => {
      count += 1;
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
    out = next;
  };
  replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [REDACTED]');
  replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
  replace(/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/g, '$1[REDACTED]@');
  replace(/([?&](?:token|key|api_key|access_token|password)=)[^&\s]+/gi, '$1[REDACTED]');
  replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]');
  return { value: out, count };
}

function redactValue(value, key, stats) {
  if (key && SECRET_KEY.test(key) && key !== 'tokens' && typeof value === 'string' && value !== '') {
    stats.count += 1;
    return '[REDACTED]';
  }
  if (typeof value === 'string') {
    const result = redactString(value);
    stats.count += result.count;
    return result.value;
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key, stats));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      out[childKey] = redactValue(childValue, childKey, stats);
    }
    return out;
  }
  return value;
}

/** Best-effort redaction. Returns a new run and a count of replacements. */
export function redactRun(run) {
  const stats = { count: 0 };
  const clone = JSON.parse(JSON.stringify(run));
  const used = new Set(clone.events.map((event) => event.id));
  const idMap = new Map();
  let counter = 0;

  // Structural ids that contain sensitive patterns get unique replacements.
  // Ordinary ids are preserved, and all parent_id / retry_of references are
  // rewritten through the same one-to-one map.
  for (const event of clone.events) {
    const result = redactString(event.id);
    if (result.count > 0) {
      let candidate;
      do {
        counter += 1;
        candidate = `redacted-id-${counter}`;
      } while (used.has(candidate));
      used.add(candidate);
      idMap.set(event.id, candidate);
      stats.count += 1;
    }
  }

  for (const event of clone.events) {
    if (idMap.has(event.id)) event.id = idMap.get(event.id);
    if (event.parent_id && idMap.has(event.parent_id)) event.parent_id = idMap.get(event.parent_id);
    if (event.retry_of && idMap.has(event.retry_of)) event.retry_of = idMap.get(event.retry_of);
  }

  for (const event of clone.events) {
    for (const key of Object.keys(event)) {
      if (key === 'id' || key === 'parent_id' || key === 'retry_of') continue;
      event[key] = redactValue(event[key], key, stats);
    }
  }

  validateRun(clone);
  return { run: clone, redactions: stats.count };
}
