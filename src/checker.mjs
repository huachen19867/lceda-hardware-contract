import { indexNetlist } from './netlist.mjs';
import { GateExecutionError, finalizeVerdict } from './gate.mjs';
import {
  evaluateMustNotReach,
  evaluateMustReachVia,
  evaluateVoltageDomain
} from './topology.mjs';
import { evaluateDecouplingDistance } from './pcb-physics.mjs';

function checkConnectedRule(rule, index) {
  const details = rule.endpoints.map((ep) => index.lookupEndpoint(ep));
  const ambiguous = details.filter((d) => d.ambiguous);
  if (ambiguous.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      actual: { endpoints: details },
      reason: `端点名称存在多候选歧义，无法裁决：${ambiguous.map((d) => `${d.endpoint} -> [${d.candidates.join(', ')}]`).join('；')}`,
      fixHint: '请改用精确引脚号或完整引脚名消除歧义'
    };
  }

  const missing = details.filter((d) => !d.partExists || !d.pinExists);
  const unconnected = details.filter((d) => d.partExists && d.pinExists && !d.net);
  const distinctNets = [...new Set(details.filter((d) => d.net).map((d) => d.net))];

  if (missing.length > 0) {
    const desc = missing
      .map((d) => (!d.partExists ? `${d.endpoint}（器件 ${d.ref} 不存在）` : `${d.endpoint}（器件 ${d.ref} 无引脚 ${d.pin}）`))
      .join('、');
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        sameNet: true,
        expectedNet: rule.expectedNet || null,
        endpoints: details.map((d) => d.endpoint)
      },
      actual: { distinctNets, endpoints: details },
      reason: `缺少必需端点：${desc}`,
      fixHint: `请在原理图中确认器件位号与引脚编号是否存在：${missing.map((d) => d.endpoint).join(', ')}`
    };
  }

  if (unconnected.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        sameNet: true,
        expectedNet: rule.expectedNet || null,
        endpoints: details.map((d) => d.endpoint)
      },
      actual: { distinctNets, endpoints: details },
      reason: `存在未连接网络的端点：${unconnected.map((d) => d.endpoint).join('、')}`,
      fixHint: `请将 ${unconnected.map((d) => d.endpoint).join('、')} 连接到目标网络${rule.expectedNet ? ` ${rule.expectedNet}` : ''}`
    };
  }

  if (distinctNets.length !== 1) {
    const summary = details.map((d) => `${d.endpoint}=${d.net}`).join(', ');
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        sameNet: true,
        expectedNet: rule.expectedNet || null,
        endpoints: details.map((d) => d.endpoint)
      },
      actual: { distinctNets, endpoints: details },
      reason: `端点未处于同一网络（实际分布于 ${distinctNets.join(' / ')}）：${summary}`,
      fixHint: `请检查并修正错接引脚，使 ${details.map((d) => d.endpoint).join('、')} 连通至同一网络${rule.expectedNet ? ` (${rule.expectedNet})` : ''}`
    };
  }

  const actualNet = distinctNets[0];
  if (rule.expectedNet && actualNet !== rule.expectedNet) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        sameNet: true,
        expectedNet: rule.expectedNet,
        endpoints: details.map((d) => d.endpoint)
      },
      actual: { distinctNets, endpoints: details },
      reason: `端点虽已连通，但实际网络名为 "${actualNet}"，与预期网络名 "${rule.expectedNet}" 不符`,
      fixHint: `请检查网络标签或连线，将网络名修正为 "${rule.expectedNet}" 或更新契约 expectedNet`
    };
  }

  return {
    id: rule.id,
    type: rule.type,
    state: 'PASS',
    description: rule.description || '',
    expected: {
      sameNet: true,
      expectedNet: rule.expectedNet || null,
      endpoints: details.map((d) => d.endpoint)
    },
    actual: { distinctNets, endpoints: details },
    reason: `全部 ${details.length} 个端点连通于网络 ${actualNet}`,
    fixHint: null
  };
}

function checkIsolatedRule(rule, index) {
  const detailsA = rule.groupA.map((ep) => index.lookupEndpoint(ep));
  const detailsB = rule.groupB.map((ep) => index.lookupEndpoint(ep));

  const ambiguous = [...detailsA, ...detailsB].filter((d) => d.ambiguous);
  if (ambiguous.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      actual: { groupA: detailsA, groupB: detailsB },
      reason: `端点名称存在歧义，无法裁决隔离性：${ambiguous.map((d) => d.endpoint).join('、')}`,
      fixHint: '请改用精确引脚号或完整引脚名'
    };
  }

  const missing = [...detailsA, ...detailsB].filter((d) => !d.partExists || !d.pinExists);
  if (missing.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        isolated: true,
        groupA: detailsA.map((d) => d.endpoint),
        groupB: detailsB.map((d) => d.endpoint)
      },
      actual: { groupA: detailsA, groupB: detailsB, sharedNets: [] },
      reason: `隔离检查涉及的端点缺失：${missing.map((d) => d.endpoint).join('、')}`,
      fixHint: `请先修复缺失端点后再校验网络隔离：${missing.map((d) => d.endpoint).join(', ')}`
    };
  }

  const netsA = new Set(detailsA.filter((d) => d.net).map((d) => d.net));
  const netsB = new Set(detailsB.filter((d) => d.net).map((d) => d.net));
  const sharedNets = [...netsA].filter((n) => netsB.has(n)).sort();

  if (sharedNets.length > 0) {
    const offendersA = detailsA.filter((d) => sharedNets.includes(d.net)).map((d) => d.endpoint);
    const offendersB = detailsB.filter((d) => sharedNets.includes(d.net)).map((d) => d.endpoint);
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        isolated: true,
        groupA: detailsA.map((d) => d.endpoint),
        groupB: detailsB.map((d) => d.endpoint)
      },
      actual: { groupA: detailsA, groupB: detailsB, sharedNets },
      reason: `独立网络约束失败：groupA (${offendersA.join('、')}) 与 groupB (${offendersB.join('、')}) 误接在同一网络 ${sharedNets.join(' / ')}`,
      fixHint: `请断开 ${offendersA.join('、')} 与 ${offendersB.join('、')} 在网络 ${sharedNets.join('/')} 上的短接连线或冲突网络标签`
    };
  }

  return {
    id: rule.id,
    type: rule.type,
    state: 'PASS',
    description: rule.description || '',
    expected: {
      isolated: true,
      groupA: detailsA.map((d) => d.endpoint),
      groupB: detailsB.map((d) => d.endpoint)
    },
    actual: { groupA: detailsA, groupB: detailsB, sharedNets: [] },
    reason: `两组信号保持独立（groupA: ${[...netsA].join('/') || '无网络'}；groupB: ${[...netsB].join('/') || '无网络'}）`,
    fixHint: null
  };
}

function checkRequiredRule(rule, index) {
  const refChecks = (rule.refs || []).map((ref) => {
    const cleanRef = String(ref).trim();
    const part = index.partByRef.get(cleanRef) || null;
    return {
      ref: cleanRef,
      exists: Boolean(part),
      partName: part ? (part.name || part.device || null) : null
    };
  });

  const endpointChecks = (rule.endpoints || []).map((ep) => index.lookupEndpoint(ep));
  const ambiguous = endpointChecks.filter((e) => e.ambiguous);
  if (ambiguous.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      actual: { refs: refChecks, endpoints: endpointChecks },
      reason: `必需端点名称存在多候选歧义：${ambiguous.map((e) => `${e.endpoint} -> [${e.candidates.join(', ')}]`).join('；')}`,
      fixHint: '请改用精确引脚号或完整引脚名'
    };
  }

  const missingRefs = refChecks.filter((r) => !r.exists);
  const missingEndpoints = endpointChecks.filter((e) => !e.partExists || !e.pinExists);
  const mustBeConnected = Boolean(rule.mustBeConnected);
  const floatingEndpoints = mustBeConnected
    ? endpointChecks.filter((e) => e.partExists && e.pinExists && !e.net)
    : [];

  const problems = [];
  if (missingRefs.length > 0) problems.push(`缺少器件位号：${missingRefs.map((r) => r.ref).join('、')}`);
  if (missingEndpoints.length > 0) problems.push(`缺少端点：${missingEndpoints.map((e) => e.endpoint).join('、')}`);
  if (floatingEndpoints.length > 0) problems.push(`必需端点未连接网络：${floatingEndpoints.map((e) => e.endpoint).join('、')}`);

  if (problems.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      expected: {
        refs: rule.refs || [],
        endpoints: (rule.endpoints || []).map((e) => (typeof e === 'string' ? e : `${e.ref}.${e.pin}`)),
        mustBeConnected
      },
      actual: { refs: refChecks, endpoints: endpointChecks },
      reason: problems.join('；'),
      fixHint: '请在原理图中补齐缺失器件/引脚或确认位号未被误改'
    };
  }

  return {
    id: rule.id,
    type: rule.type,
    state: 'PASS',
    description: rule.description || '',
    expected: {
      refs: rule.refs || [],
      endpoints: (rule.endpoints || []).map((e) => (typeof e === 'string' ? e : `${e.ref}.${e.pin}`)),
      mustBeConnected
    },
    actual: { refs: refChecks, endpoints: endpointChecks },
    reason: `必需检查全部满足（器件 ${refChecks.length} 个，端点 ${endpointChecks.length} 个）`,
    fixHint: null
  };
}

export function evaluateContract(normalizedNetlist, contract, opts = {}) {
  if (!normalizedNetlist || !Array.isArray(normalizedNetlist.parts) || normalizedNetlist.parts.length === 0) {
    throw new GateExecutionError('EMPTY_NETLIST', '网表中没有任何有效器件，拒绝执行契约并放行');
  }

  const index = indexNetlist(normalizedNetlist);
  const results = [];

  for (const conflict of normalizedNetlist.pinConflicts || []) {
    results.push({
      id: `netlist-pin-conflict-${conflict.ref.toLowerCase()}-${conflict.pin}`,
      type: 'netlist-integrity',
      state: 'FAIL',
      description: `多单元器件 ${conflict.ref} 引脚合并完整性`,
      reason: `多单元符号 ${conflict.ref}.${conflict.pin} 合并时发现冲突网络（${conflict.nets.join(' vs ')}）`,
      fixHint: `请检查多单元器件 ${conflict.ref} 的同名引脚编号是否接到了不同网络`
    });
  }

  if (opts.provenanceCheck && opts.provenanceCheck.verified !== true) {
    results.push({
      id: 'source-provenance-binding',
      type: 'snapshot-integrity',
      state: 'UNKNOWN',
      description: '离线网表与 PCB 快照同源版本绑定验证',
      reason: opts.provenanceCheck.reason || `provenanceCheck.verified 必须为严格布尔值 true（实际: ${JSON.stringify(opts.provenanceCheck.verified)}）`,
      fixHint: '请对同一工程目录直接运行 --project，或先通过 dump-netlist --project 生成同源 .manifest.json 清单后回放'
    });
  } else if (opts.snapshot && !(opts.provenanceCheck && opts.provenanceCheck.verified === true)) {
    results.push({
      id: 'source-provenance-binding',
      type: 'snapshot-integrity',
      state: 'UNKNOWN',
      description: '离线网表与 PCB 快照同源版本绑定验证',
      reason: '传入了工程快照 snapshot 但未提供经密码学验证的 provenanceCheck（verified === true），拒绝直接签发工程级 PASS',
      fixHint: '请通过 CLI/MCP --project 运行，或在离线调用时传入 verifyOfflinePairManifest() 返回的 provenanceCheck'
    });
  }

  for (const rule of contract.rules) {
    if (rule.type === 'connected') {
      results.push(checkConnectedRule(rule, index));
    } else if (rule.type === 'isolated') {
      results.push(checkIsolatedRule(rule, index));
    } else if (rule.type === 'required') {
      results.push(checkRequiredRule(rule, index));
    } else if (rule.type === 'must_reach_via') {
      results.push(evaluateMustReachVia(rule, normalizedNetlist, index));
    } else if (rule.type === 'must_not_reach') {
      results.push(evaluateMustNotReach(rule, normalizedNetlist, index));
    } else if (rule.type === 'voltage_domain') {
      results.push(evaluateVoltageDomain(rule, normalizedNetlist, index));
    } else if (rule.type === 'decoupling_distance') {
      results.push(evaluateDecouplingDistance(rule, normalizedNetlist, opts.pcbGeom || null, index));
    } else {
      throw new GateExecutionError(
        'UNHANDLED_RULE_TYPE',
        `规则 "${rule.id}" 的类型 ${JSON.stringify(rule.type)} 未被执行器支持`
      );
    }
  }

  // Enforce 1:1 rule execution invariant: every declared contract rule ID MUST have an evaluated verdict.
  const evaluatedIds = new Set(results.map((r) => r.id));
  const missingRuleIds = contract.rules.map((r) => r.id).filter((id) => !evaluatedIds.has(id));
  if (missingRuleIds.length > 0) {
    throw new GateExecutionError(
      'RULE_EVALUATION_MISMATCH',
      `部分契约规则未被执行引擎裁决: ${missingRuleIds.join(', ')}`
    );
  }

  return finalizeVerdict(results, {
    netlistStats: normalizedNetlist.stats
  });
}
