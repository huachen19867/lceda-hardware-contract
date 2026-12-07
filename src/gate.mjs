export const EXIT_PASS = 0;
export const EXIT_VIOLATION = 1;
export const EXIT_ERROR = 2;
export const EXIT_UNKNOWN = 3;

export class GateExecutionError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'GateExecutionError';
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Normalize a rule result so it always carries an explicit `state` ('PASS' | 'FAIL' | 'UNKNOWN')
 * and consistent boolean `passed` (only true when state === 'PASS').
 */
export function normalizeRuleResult(r) {
  const state = r.state
    ? String(r.state).toUpperCase()
    : (r.passed ? 'PASS' : 'FAIL');
  return {
    ...r,
    state,
    passed: state === 'PASS'
  };
}

function extractEndpointRef(spec) {
  if (typeof spec === 'string') {
    const m = /^([^.:]+)[.:]/.exec(spec.trim());
    return m ? m[1].trim() : null;
  }
  if (spec && typeof spec === 'object' && spec.ref) {
    return String(spec.ref).trim();
  }
  return null;
}

export function collectFailedTargets(results, fallbackRef = null) {
  const refs = new Set();
  const pcbPads = new Set();
  const addWitnessRefs = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const token of arr) {
      const m = /^([A-Za-z_]+\d+)(?:\.|\[|\(|#|$)/.exec(String(token || '').trim());
      if (m) refs.add(m[1]);
    }
  };

  for (const item of results || []) {
    if (item.passed) continue;
    if (item.ref) refs.add(item.ref);
    if (item.actual?.ref) refs.add(item.actual.ref);
    if (Array.isArray(item.actual?.endpoints)) {
      for (const ep of item.actual.endpoints) {
        if (ep?.ref) refs.add(ep.ref);
      }
    }
    if (Array.isArray(item.actual?.checks)) {
      for (const ck of item.actual.checks) {
        if (ck?.state === 'PASS') continue;
        if (ck?.capRef) refs.add(ck.capRef);
        if (ck?.icPadId) pcbPads.add(ck.icPadId);
        if (ck?.capPadId) pcbPads.add(ck.capPadId);
        if (ck?.icPin) {
          const r = extractEndpointRef(ck.icPin);
          if (r) refs.add(r);
        }
      }
    }
    addWitnessRefs(item.actual?.witness);
    addWitnessRefs(item.actual?.bypassWitness);
    for (const arrKey of ['groupA', 'groupB']) {
      if (Array.isArray(item.actual?.[arrKey])) {
        for (const ep of item.actual[arrKey]) {
          if (ep?.ref) refs.add(ep.ref);
        }
      }
    }
    if (Array.isArray(item.expected?.endpoints)) {
      for (const rawEp of item.expected.endpoints) {
        const r = extractEndpointRef(rawEp);
        if (r) refs.add(r);
      }
    }
    if (Array.isArray(item.expected?.refs)) {
      for (const r of item.expected.refs) refs.add(r);
    }
  }
  if (refs.size === 0 && fallbackRef) refs.add(fallbackRef);
  return { schRefs: [...refs].sort(), pcbPads: [...pcbPads].sort() };
}

/**
 * Unified tri-state verdict aggregator used identically by CLI, MCP, and offline snapshot replay.
 * Guarantees:
 *   - Empty rule results -> throws GateExecutionError('EMPTY_CHECK_RESULT', exitCode 2)
 *   - Any FAIL -> status 'VIOLATION', exitCode 1
 *   - Zero FAIL, >=1 UNKNOWN -> status 'UNKNOWN', exitCode 3 (never returns 0!)
 *   - All PASS (>0 items) -> status 'PASS', exitCode 0
 */
export function finalizeVerdict(rawResults, extra = {}) {
  const results = (rawResults || []).map(normalizeRuleResult);
  if (results.length === 0) {
    throw new GateExecutionError(
      'EMPTY_CHECK_RESULT',
      '检查未产生任何有效断言项（网表或规则为空），拒绝返回 PASS。'
    );
  }

  let passed = 0;
  let failed = 0;
  let unknown = 0;
  for (const r of results) {
    if (r.state === 'PASS') passed += 1;
    else if (r.state === 'FAIL') failed += 1;
    else unknown += 1;
  }

  let status = 'PASS';
  let exitCode = EXIT_PASS;
  if (failed > 0) {
    status = 'VIOLATION';
    exitCode = EXIT_VIOLATION;
  } else if (unknown > 0) {
    status = 'UNKNOWN';
    exitCode = EXIT_UNKNOWN;
  }

  const out = {
    ...extra,
    ok: status === 'PASS',
    status,
    exitCode,
    summary: {
      total: results.length,
      passed,
      failed,
      unknown
    },
    results
  };
  if (!out.ok) {
    const targets = collectFailedTargets(results, extra.mcuRef || null);
    if (targets.schRefs.length > 0 || targets.pcbPads.length > 0) {
      out.highlightTargets = targets;
    }
  }
  return out;
}
