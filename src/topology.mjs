import { indexNetlist } from './netlist.mjs';
import { parseCapacitanceFarads, parsePopulation, parseResistanceOhms } from './units.mjs';
import { resolveDeviceModel } from './device-models.mjs';
import { GateExecutionError } from './gate.mjs';

const DEFAULT_RAILS = new Set(['GND', 'AGND', 'DGND', 'PGND', '3V3', '3.3V', 'VCC_3V3', '5V', 'VCC_5V', 'VBUS', 'VCC', 'VDD', 'VBAT']);

function classifyPartKind(part) {
  const ref = String(part.ref || '').toUpperCase();
  const name = String(part.name || part.device || '').toUpperCase();
  const pinCount = Object.keys(part.pins || {}).length;

  if (/^(?:RN|RP)\d+/i.test(ref) || (/^(?:R|PR|YR)\d+/i.test(ref) && pinCount >= 4 && pinCount % 2 === 0)) {
    return 'resistor_array';
  }
  if (/^(?:R|PR|YR)\d+/i.test(ref) || /\bRES\b/i.test(name)) return 'resistor';
  if (/^(?:C|PC|YC|EC)\d+/i.test(ref) || /\bCAP\b/i.test(name)) return 'capacitor';
  if (/^(?:L|PL|FB|LFB)\d+/i.test(ref)) return 'inductor';
  if (/^(?:J|CN|CON)\d+/i.test(ref)) return 'connector';
  return 'other';
}

function defaultArrayChannels(pinNums) {
  // Standard isolated resistor array pairing (e.g. 8-pin 4x22R: 1-8, 2-7, 3-6, 4-5)
  const nums = pinNums.map((p) => Number(p)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (nums.length < 4 || nums.length % 2 !== 0) return [];
  const channels = [];
  for (let i = 0; i < nums.length / 2; i += 1) {
    channels.push([String(nums[i]), String(nums[nums.length - 1 - i])]);
  }
  return channels;
}

/**
 * Build a labeled multi-edge circuit graph over logical net nodes (`net:<name>`).
 * Keeps every two-pin / array-channel component as a rich edge without union-find collapse.
 */
export function buildCircuitGraph(normalizedNetlist, ruleRails = null, channelOverrides = null) {
  const railSet = new Set(DEFAULT_RAILS);
  if (Array.isArray(ruleRails)) {
    for (const r of ruleRails) railSet.add(String(r));
  } else if (ruleRails && typeof ruleRails === 'object') {
    for (const r of Object.keys(ruleRails)) railSet.add(String(r));
  }

  const adj = new Map(); // netName -> Edge[]
  const allEdges = [];

  function addAdj(netName, edge) {
    if (!adj.has(netName)) adj.set(netName, []);
    adj.get(netName).push(edge);
  }

  for (const part of normalizedNetlist.parts || []) {
    const kind = classifyPartKind(part);
    const pop = part.population || parsePopulation(part.props || {});
    const valStr = part.value || part.props?.Value || part.name || '';
    const pinEntries = Object.entries(part.pins || {});

    if (kind === 'resistor' && pinEntries.length === 2) {
      const [[p1, n1], [p2, n2]] = pinEntries;
      if (!n1 || !n2) continue;
      const ohms = parseResistanceOhms(valStr);
      const edge = {
        id: `${part.ref}:${p1}-${p2}`,
        ref: part.ref,
        kind: 'resistor',
        ohms,
        farads: null,
        population: pop,
        pinA: `${part.ref}.${p1}`,
        pinB: `${part.ref}.${p2}`,
        netA: n1,
        netB: n2,
        channel: null,
        label: `${part.ref}(${ohms !== null ? `${ohms}Ω` : (valStr || '?')}${pop !== 'POPULATED' ? `,${pop}` : ''})`
      };
      allEdges.push(edge);
      addAdj(n1, edge);
      if (n2 !== n1) addAdj(n2, edge);
    } else if (kind === 'resistor_array') {
      const ohms = parseResistanceOhms(valStr);
      const override = (channelOverrides && channelOverrides[part.ref]) || part.channels;
      if (Array.isArray(override) && override.length > 0) {
        const coveredPins = new Set();
        const channels = override.map((pair) => {
          if (!Array.isArray(pair) || pair.length !== 2) {
            throw new GateExecutionError(
              'INVALID_CHANNEL_OVERRIDE',
              `排阻 ${part.ref} 的 channelOverrides 通道格式无效: ${JSON.stringify(pair)}（应为 [pinA, pinB] 二元组）`
            );
          }
          return [String(pair[0]).trim(), String(pair[1]).trim()];
        });
        for (let chIdx = 0; chIdx < channels.length; chIdx += 1) {
          const [pa, pb] = channels[chIdx];
          const hasPa = Object.prototype.hasOwnProperty.call(part.pins || {}, pa);
          const hasPb = Object.prototype.hasOwnProperty.call(part.pins || {}, pb);
          if (!hasPa || !hasPb || pa === pb) {
            throw new GateExecutionError(
              'INVALID_CHANNEL_OVERRIDE',
              `排阻 ${part.ref} 的 channelOverrides 引用了不存在或自环引脚 [${pa}, ${pb}]（实际引脚: ${Object.keys(part.pins || {}).join(', ')}）`
            );
          }
          coveredPins.add(pa);
          coveredPins.add(pb);
          const na = part.pins[pa];
          const nb = part.pins[pb];
          if (!na || !nb) continue;
          const edge = {
            id: `${part.ref}:ch${chIdx + 1}:${pa}-${pb}`,
            ref: part.ref,
            kind: 'resistor',
            ohms,
            farads: null,
            population: pop,
            pinA: `${part.ref}.${pa}`,
            pinB: `${part.ref}.${pb}`,
            netA: na,
            netB: nb,
            channel: `ch${chIdx + 1}(${pa}-${pb})`,
            label: `${part.ref}[${pa}-${pb}](${ohms !== null ? `${ohms}Ω` : (valStr || '?')}${pop !== 'POPULATED' ? `,${pop}` : ''})`
          };
          allEdges.push(edge);
          addAdj(na, edge);
          if (nb !== na) addAdj(nb, edge);
        }
        // Any connected pins on the resistor array NOT covered by channelOverrides remain unmodeled (UNKNOWN)
        const uncoveredConnected = pinEntries.filter(([p, n]) => Boolean(n) && !coveredPins.has(p));
        if (uncoveredConnected.length > 0) {
          const allConnected = pinEntries.filter(([, n]) => Boolean(n));
          for (const [pa, na] of uncoveredConnected) {
            for (const [pb, nb] of allConnected) {
              if (pa === pb || na === nb) continue;
              const edge = {
                id: `${part.ref}:uncovered:${pa}-${pb}`,
                ref: part.ref,
                kind: 'resistor',
                ohms: null,
                farads: null,
                population: pop === 'DNP' ? 'DNP' : 'UNKNOWN',
                pinA: `${part.ref}.${pa}`,
                pinB: `${part.ref}.${pb}`,
                netA: na,
                netB: nb,
                channel: `uncovered(${pa}-${pb})`,
                label: `${part.ref}[未覆盖通道 ${pa}-${pb}](UNKNOWN)`
              };
              allEdges.push(edge);
              addAdj(na, edge);
              addAdj(nb, edge);
            }
          }
        }
      } else {
        // Without an explicit pinout/channel model, cannot assume internal pin pairing proves isolation!
        const netPairs = pinEntries.filter(([, n]) => Boolean(n));
        for (let i = 0; i < netPairs.length; i += 1) {
          for (let j = i + 1; j < netPairs.length; j += 1) {
            const [pa, na] = netPairs[i];
            const [pb, nb] = netPairs[j];
            if (na === nb) continue;
            const edge = {
              id: `${part.ref}:unmodeled:${pa}-${pb}`,
              ref: part.ref,
              kind: 'resistor',
              ohms: null,
              farads: null,
              population: pop === 'DNP' ? 'DNP' : 'UNKNOWN',
              pinA: `${part.ref}.${pa}`,
              pinB: `${part.ref}.${pb}`,
              netA: na,
              netB: nb,
              channel: null,
              label: `${part.ref}(未建模排阻通道)`
            };
            allEdges.push(edge);
            addAdj(na, edge);
            addAdj(nb, edge);
          }
        }
      }
    } else if (kind === 'capacitor' && pinEntries.length === 2) {
      const [[p1, n1], [p2, n2]] = pinEntries;
      if (!n1 || !n2) continue;
      const farads = parseCapacitanceFarads(valStr);
      const edge = {
        id: `${part.ref}:${p1}-${p2}`,
        ref: part.ref,
        kind: 'capacitor',
        ohms: null,
        farads,
        population: pop,
        pinA: `${part.ref}.${p1}`,
        pinB: `${part.ref}.${p2}`,
        netA: n1,
        netB: n2,
        channel: null,
        label: `${part.ref}(${valStr || '?'}${pop !== 'POPULATED' ? `,${pop}` : ''})`
      };
      allEdges.push(edge);
      addAdj(n1, edge);
      if (n2 !== n1) addAdj(n2, edge);
    } else if (kind === 'inductor' && pinEntries.length === 2) {
      const [[p1, n1], [p2, n2]] = pinEntries;
      if (!n1 || !n2) continue;
      const edge = {
        id: `${part.ref}:${p1}-${p2}`,
        ref: part.ref,
        kind: 'inductor',
        ohms: 0,
        farads: null,
        population: pop,
        pinA: `${part.ref}.${p1}`,
        pinB: `${part.ref}.${p2}`,
        netA: n1,
        netB: n2,
        channel: null,
        label: `${part.ref}(${valStr || 'FB/L'}${pop !== 'POPULATED' ? `,${pop}` : ''})`
      };
      allEdges.push(edge);
      addAdj(n1, edge);
      if (n2 !== n1) addAdj(n2, edge);
    }
  }

  return {
    railSet,
    adj,
    allEdges,
    otherNet(edge, curNet) {
      return edge.netA === curNet ? edge.netB : edge.netA;
    },
    isRail(netName) {
      return railSet.has(netName);
    }
  };
}

function edgeMatchesStep(edge, step) {
  if (!edge || edge.population !== 'POPULATED') return { match: false, uncertain: edge?.population === 'UNKNOWN' };
  if (step.ref && edge.ref !== step.ref) return { match: false, uncertain: false };
  if (step.kind && edge.kind !== step.kind) return { match: false, uncertain: false };
  if (step.ohmsRange && Array.isArray(step.ohmsRange)) {
    if (edge.ohms === null) return { match: false, uncertain: true };
    const [minO, maxO] = step.ohmsRange;
    if (edge.ohms < minO || edge.ohms > maxO) return { match: false, uncertain: false };
  }
  if (step.exactOhms !== undefined) {
    if (edge.ohms === null) return { match: false, uncertain: true };
    if (Math.abs(edge.ohms - step.exactOhms) > 1e-6) return { match: false, uncertain: false };
  }
  return { match: true, uncertain: false };
}

function isLowOhmsBridge(edge, maxBridgeOhms = 1.0) {
  if (edge.population === 'DNP') return { passable: false, uncertain: false };
  if (edge.population === 'UNKNOWN') return { passable: false, uncertain: true };
  if (edge.kind === 'capacitor') return { passable: false, uncertain: false };
  if (edge.kind === 'resistor' || edge.kind === 'inductor') {
    if (edge.ohms === null) return { passable: false, uncertain: true };
    return { passable: edge.ohms <= maxBridgeOhms, uncertain: false };
  }
  return { passable: false, uncertain: false };
}

/**
 * Product-graph BFS: (netNode, viaStepIndex) -> shortest witness path.
 */
export function evaluateMustReachVia(rule, normalizedNetlist, index) {
  const fromEp = index.lookupEndpoint(rule.from);
  const toEp = index.lookupEndpoint(rule.to);

  if (fromEp.ambiguous || toEp.ambiguous) {
    const amb = [fromEp, toEp].filter((e) => e.ambiguous);
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      reason: `端点名称存在多候选歧义：${amb.map((e) => `${e.endpoint} -> [${e.candidates.join(', ')}]`).join('；')}`,
      fixHint: '请改用精确引脚号或完整引脚名消除歧义'
    };
  }
  if (!fromEp.partExists || !fromEp.pinExists || !toEp.partExists || !toEp.pinExists) {
    const missing = [fromEp, toEp].filter((e) => !e.partExists || !e.pinExists);
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      reason: `缺少端点的拓扑路径无法验证：${missing.map((m) => m.endpoint).join('、')}`,
      fixHint: '请检查契约指定的器件位号与引脚是否存在'
    };
  }
  if (!fromEp.net || !toEp.net) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      reason: `端点未连接到任何网络：${[!fromEp.net ? fromEp.endpoint : null, !toEp.net ? toEp.endpoint : null].filter(Boolean).join('、')}`,
      fixHint: '请先连通悬空端点'
    };
  }

  const graph = buildCircuitGraph(normalizedNetlist, rule.rails, rule.channelOverrides);
  const steps = rule.via || [];
  const K = steps.length;
  const maxDepth = Number(rule.maxHops || 64);
  const maxStates = Number(rule.maxStates || 4096);

  // BFS on (net, stepIdx, usedEdges) — forbids reusing any physical edge across steps or jumpers!
  const queue = [{ net: fromEp.net, step: 0, path: [fromEp.endpoint, `net:${fromEp.net}`], usedRefs: [], usedEdges: [] }];
  const visited = new Set([`${fromEp.net}#0#`]);
  let uncertainFound = false;
  let uncertainReason = null;
  let budgetExhausted = false;
  let witness = null;

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.net === toEp.net && cur.step === K) {
      witness = cur;
      break;
    }
    if (cur.path.length > maxDepth || visited.size > maxStates) {
      budgetExhausted = true;
      continue;
    }

    // Try advancing to next required via step (never reuse an already-traversed physical edge)
    if (cur.step < K) {
      const targetStep = steps[cur.step];
      for (const edge of graph.adj.get(cur.net) || []) {
        if (cur.usedEdges.includes(edge.id)) continue;
        const nextNet = graph.otherNet(edge, cur.net);
        if (nextNet === cur.net) continue;
        if (graph.isRail(nextNet) && nextNet !== toEp.net) continue;
        const m = edgeMatchesStep(edge, targetStep);
        if (m.uncertain) {
          uncertainFound = true;
          uncertainReason = `路径候选器件 ${edge.ref} 的阻值或装配状态未知，无法判定是否满足步骤 #${cur.step + 1}`;
          continue;
        }
        if (m.match) {
          const nextUsedEdges = [...cur.usedEdges, edge.id];
          const stateKey = `${nextNet}#${cur.step + 1}#${[...nextUsedEdges].sort().join(',')}`;
          if (!visited.has(stateKey)) {
            visited.add(stateKey);
            queue.push({
              net: nextNet,
              step: cur.step + 1,
              path: [...cur.path, edge.label, `net:${nextNet}`],
              usedRefs: [...cur.usedRefs, edge.id],
              usedEdges: nextUsedEdges
            });
          }
        }
      }
    }

    // Optionally traverse 0R low-ohm jumpers within the same step state (never reuse a traversed physical edge)
    for (const edge of graph.adj.get(cur.net) || []) {
      if (cur.usedEdges.includes(edge.id)) continue;
      const br = isLowOhmsBridge(edge, 1.0);
      if (!br.passable) continue;
      const nextNet = graph.otherNet(edge, cur.net);
      if (nextNet === cur.net) continue;
      if (graph.isRail(nextNet) && nextNet !== toEp.net) continue;
      const nextUsedEdges = [...cur.usedEdges, edge.id];
      const stateKey = `${nextNet}#${cur.step}#${[...nextUsedEdges].sort().join(',')}`;
      if (!visited.has(stateKey)) {
        visited.add(stateKey);
        queue.push({
          net: nextNet,
          step: cur.step,
          path: [...cur.path, edge.label, `net:${nextNet}`],
          usedRefs: cur.usedRefs,
          usedEdges: nextUsedEdges
        });
      }
    }
  }

  if (!witness) {
    if (uncertainFound || budgetExhausted) {
      return {
        id: rule.id,
        type: rule.type,
        state: 'UNKNOWN',
        description: rule.description || '',
        reason: uncertainFound
          ? uncertainReason
          : `拓扑搜索超出预算限制（maxHops=${maxDepth}, maxStates=${maxStates}），无法证明路径不存在`,
        fixHint: uncertainFound
          ? '请补全器件阻值或装配状态后再复验'
          : '请提高 maxHops/maxStates 预算或检查网表是否存在超大图环'
      };
    }
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      actual: { fromNet: fromEp.net, toNet: toEp.net },
      reason: `未找到从 ${fromEp.endpoint}(${fromEp.net}) 按约定经串联器件到达 ${toEp.endpoint}(${toEp.net}) 的有效路径`,
      fixHint: `请检查串联器件是否装配、阻值是否在契约范围内，或网络连线是否中断`
    };
  }

  // Check bypass: if forbidBypass !== false, prove EVERY required step i is a true cut-step between from and to.
  // Removing step i (both the witness edge and any edge matching steps[i]) must disconnect from from to
  // across ALL remaining conductive edges (low-ohm bridges across any net including GND/power + any other required step j != i).
  if (rule.forbidBypass !== false) {
    const searchCutBypass = (skipIdx, allowUncertain) => {
      const forbiddenEdgeId = witness.usedRefs[skipIdx];
      const forbiddenStep = steps[skipIdx];
      const bq = [{ net: fromEp.net, path: [fromEp.endpoint, `net:${fromEp.net}`], usedUncertain: false }];
      const bvis = new Set([`${fromEp.net}#0`]);

      while (bq.length > 0) {
        const cur = bq.shift();
        if (cur.net === toEp.net && (!allowUncertain || cur.usedUncertain)) {
          return [...cur.path, toEp.endpoint];
        }
        for (const edge of graph.adj.get(cur.net) || []) {
          if (edge.id === forbiddenEdgeId) continue;
          if (forbiddenStep.ref && edge.ref === forbiddenStep.ref) continue;
          const mForbidden = edgeMatchesStep(edge, forbiddenStep);
          if (mForbidden.match) continue;

          const nextNet = graph.otherNet(edge, cur.net);
          if (nextNet === cur.net) continue;

          // Edge is traversable in the cut-bypass graph if:
          // (a) it is a low-ohm bridge (definite, or uncertain when allowUncertain=true), OR
          // (b) it matches ANY OTHER required step j != skipIdx (definite, or uncertain when allowUncertain=true)
          let canTraverse = false;
          let edgeUncertain = false;
          const br = isLowOhmsBridge(edge, 1.0);
          if (br.passable) {
            canTraverse = true;
          } else if (allowUncertain && br.uncertain) {
            canTraverse = true;
            edgeUncertain = true;
          }

          if (!canTraverse) {
            for (let j = 0; j < K; j += 1) {
              if (j === skipIdx) continue;
              const mj = edgeMatchesStep(edge, steps[j]);
              if (mj.match) {
                canTraverse = true;
                edgeUncertain = false;
                break;
              }
              if (allowUncertain && mj.uncertain) {
                canTraverse = true;
                edgeUncertain = true;
              }
            }
          }

          if (!canTraverse) continue;
          const nextUnc = cur.usedUncertain || edgeUncertain;
          const sk = `${nextNet}#${nextUnc ? 1 : 0}`;
          if (!bvis.has(sk)) {
            bvis.add(sk);
            bq.push({
              net: nextNet,
              path: [...cur.path, edge.label, `net:${nextNet}`],
              usedUncertain: nextUnc
            });
          }
        }
      }
      return null;
    };

    for (let skipIdx = 0; skipIdx < K; skipIdx += 1) {
      const defBypass = searchCutBypass(skipIdx, false);
      if (defBypass) {
        return {
          id: rule.id,
          type: rule.type,
          state: 'FAIL',
          description: rule.description || '',
          actual: { witness: [...witness.path, toEp.endpoint], bypassWitness: defBypass, bypassedStep: skipIdx + 1 },
          reason: `发现绕过第 ${skipIdx + 1} 级必需器件 (${witness.usedRefs[skipIdx]}) 的局部旁路通路：${defBypass.join(' -> ')}`,
          fixHint: `请检查器件 ${witness.usedRefs[skipIdx]} 是否存在直连、0Ω 跳线（含经电源/地轨）或跨级旁路短接`
        };
      }
    }

    for (let skipIdx = 0; skipIdx < K; skipIdx += 1) {
      const uncBypass = searchCutBypass(skipIdx, true);
      if (uncBypass) {
        return {
          id: rule.id,
          type: rule.type,
          state: 'UNKNOWN',
          description: rule.description || '',
          actual: { witness: [...witness.path, toEp.endpoint], bypassWitness: uncBypass, bypassedStep: skipIdx + 1 },
          reason: `存在可能绕过第 ${skipIdx + 1} 级必需器件 (${witness.usedRefs[skipIdx]}) 的未知状态旁路：${uncBypass.join(' -> ')}`,
          fixHint: '请补全旁路候选器件的阻值与装配状态后再复验'
        };
      }
    }
  }

  const fullWitness = [...witness.path, toEp.endpoint];
  return {
    id: rule.id,
    type: rule.type,
    state: 'PASS',
    description: rule.description || '',
    actual: { witness: fullWitness },
    reason: `拓扑路径验证通过：${fullWitness.join(' -> ')}`,
    fixHint: null
  };
}

/**
 * Component-aware isolation check: detects same-net shorts AND cross-net 0-ohm bridge shorts!
 * Also returns UNKNOWN when an un-modeled or ambiguous component bridges groupA and groupB.
 */
export function evaluateMustNotReach(rule, normalizedNetlist, index) {
  const detailsA = rule.groupA.map((ep) => index.lookupEndpoint(ep));
  const detailsB = rule.groupB.map((ep) => index.lookupEndpoint(ep));

  const amb = [...detailsA, ...detailsB].filter((d) => d.ambiguous);
  if (amb.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      reason: `端点名称存在歧义，无法裁决隔离性：${amb.map((e) => e.endpoint).join('、')}`,
      fixHint: '请改用明确引脚号消除歧义'
    };
  }

  const missing = [...detailsA, ...detailsB].filter((d) => !d.partExists || !d.pinExists);
  if (missing.length > 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'FAIL',
      description: rule.description || '',
      reason: `拓扑隔离检查涉及的端点缺失：${missing.map((d) => d.endpoint).join('、')}`,
      fixHint: '请先确认缺失端点'
    };
  }

  const graph = buildCircuitGraph(normalizedNetlist, rule.rails, rule.channelOverrides);
  const maxBridgeOhms = typeof rule.maxBridgeOhms === 'number' ? rule.maxBridgeOhms : 1.0;

  const targetNets = new Map();
  for (const d of detailsB) {
    if (d.net) {
      if (!targetNets.has(d.net)) targetNets.set(d.net, []);
      targetNets.get(d.net).push(d.endpoint);
    }
  }

  // BFS from every net in groupA across passable low-ohm bridge edges (never crossing power rails unless target itself is a rail)
  const queue = [];
  const visited = new Set();
  for (const d of detailsA) {
    if (!d.net) continue;
    if (!visited.has(d.net)) {
      visited.add(d.net);
      queue.push({ net: d.net, path: [d.endpoint, `net:${d.net}`] });
    }
  }

  let uncertainBridge = null;

  while (queue.length > 0) {
    const cur = queue.shift();
    if (targetNets.has(cur.net)) {
      const targetEp = targetNets.get(cur.net)[0];
      const fullPath = [...cur.path, targetEp];
      return {
        id: rule.id,
        type: rule.type,
        state: 'FAIL',
        description: rule.description || '',
        actual: { witness: fullPath, groupA: detailsA, groupB: detailsB },
        reason: `拓扑隔离失败（含同网或低阻器件桥接）：${fullPath.join(' -> ')}`,
        fixHint: `请断开或将桥接路径上的低阻跳线设为 DNP：${fullPath.join(' -> ')}`
      };
    }

    for (const edge of graph.adj.get(cur.net) || []) {
      const nextNet = graph.otherNet(edge, cur.net);
      if (nextNet === cur.net) continue;
      // Only high-ohm edges never reach here anyway (`isLowOhmsBridge` is false);
      // do NOT block entering GND/3V3 across genuine 0R shorts (e.g. A - 0R - GND - 0R - B)!
      const br = isLowOhmsBridge(edge, maxBridgeOhms);
      if (br.uncertain && targetNets.has(nextNet)) {
        uncertainBridge = edge;
      }
      if (!br.passable) continue;
      if (!visited.has(nextNet)) {
        visited.add(nextNet);
        queue.push({ net: nextNet, path: [...cur.path, edge.label, `net:${nextNet}`] });
      }
    }
  }

  // Secondary pass: check if ANY multi-hop path exists when allowing uncertain (unmodeled/UNKNOWN) edges
  const uQueue = [];
  const uVisited = new Set();
  for (const d of detailsA) {
    if (!d.net) continue;
    if (!uVisited.has(d.net)) {
      uVisited.add(d.net);
      uQueue.push({ net: d.net, path: [d.endpoint, `net:${d.net}`], uncertainEdges: [] });
    }
  }
  while (uQueue.length > 0) {
    const cur = uQueue.shift();
    if (targetNets.has(cur.net) && cur.uncertainEdges.length > 0) {
      const targetEp = targetNets.get(cur.net)[0];
      const fullPath = [...cur.path, targetEp];
      return {
        id: rule.id,
        type: rule.type,
        state: 'UNKNOWN',
        description: rule.description || '',
        actual: { witness: fullPath, uncertainEdges: cur.uncertainEdges },
        reason: `两组信号间存在阻值或装配状态未知的桥接路径（${cur.uncertainEdges.join('、')}），无法证明绝对隔离：${fullPath.join(' -> ')}`,
        fixHint: `请明确标注 ${cur.uncertainEdges.join('、')} 的阻值与装配状态（如 4k7 / DNP）`
      };
    }
    for (const edge of graph.adj.get(cur.net) || []) {
      const nextNet = graph.otherNet(edge, cur.net);
      if (nextNet === cur.net) continue;
      const br = isLowOhmsBridge(edge, maxBridgeOhms);
      if (!br.passable && !br.uncertain) continue;
      if (!uVisited.has(nextNet)) {
        uVisited.add(nextNet);
        uQueue.push({
          net: nextNet,
          path: [...cur.path, edge.label, `net:${nextNet}`],
          uncertainEdges: br.uncertain ? [...cur.uncertainEdges, edge.label] : cur.uncertainEdges
        });
      }
    }
  }

  if (uncertainBridge) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      reason: `两组信号间存在阻值或装配状态未知的跨接器件 ${uncertainBridge.label}，无法证明绝对隔离`,
      fixHint: `请明确标注 ${uncertainBridge.ref} 的阻值与装配状态（如 4k7 / DNP）`
    };
  }

  return {
    id: rule.id,
    type: rule.type,
    state: 'PASS',
    description: rule.description || '',
    actual: { groupA: detailsA, groupB: detailsB },
    reason: '两组端点既不同网，也无已装配低阻桥接路径，拓扑隔离通过',
    fixHint: null
  };
}

function findPartSupplyRail(part, model, rails) {
  const pinEntries = Object.entries(part?.pins || {});
  const matchSupplyName = (supplyName) => {
    const targetUpper = supplyName.toUpperCase();
    // Pass 1: Match strictly by explicit device pin identity (pinName) — net names NEVER override pin identity!
    for (const [pinNum, net] of pinEntries) {
      if (!net || !rails[net]) continue;
      const pinName = String(part?.pinNames?.[pinNum] || '').trim().toUpperCase();
      if (!pinName) continue;
      if (pinName === targetUpper || pinName.split(/[\/,\s_]+/).includes(targetUpper)) {
        return { rail: net, range: rails[net], pinName };
      }
    }
    // Pass 2: Only if NO pin has explicit pinName matching, allow net-name match ONLY on pins without a conflicting pinName
    for (const [pinNum, net] of pinEntries) {
      if (!net || !rails[net]) continue;
      const pinName = String(part?.pinNames?.[pinNum] || '').trim().toUpperCase();
      if (pinName) continue;
      const netUpper = String(net).toUpperCase();
      if (netUpper === targetUpper) {
        return { rail: net, range: rails[net], pinName: pinNum };
      }
    }
    return null;
  };

  if (model.hasSeparateIoSupply && Array.isArray(model.ioSupplyPinNames)) {
    for (const ioName of model.ioSupplyPinNames) {
      const found = matchSupplyName(ioName);
      if (found) return found;
    }
    // Dual-supply chip (e.g. BME280 with separate VDD & VDDIO) without an identified VDDIO pin:
    // NEVER silently fall back to core VDD, and NEVER ignore unnamed pins on another declared rail!
    const nonGndRailPins = pinEntries.filter(([, net]) => net && rails[net] && Number(rails[net][1]) > 0);
    const hasUnnamedRailPin = nonGndRailPins.some(([pinNum]) => !String(part?.pinNames?.[pinNum] || '').trim());
    const distinctRails = new Set(nonGndRailPins.map(([, net]) => net));
    if (hasUnnamedRailPin || distinctRails.size > 1) {
      return null;
    }
    // Only allow single-supply module breakout fallback when there is a single unified VCC pin (not bare core VDD)
    return matchSupplyName('VCC');
  }

  const candidates = model.supplyPinNames || ['VDDIO', 'VDD', 'VCC', '3V3'];
  for (const supplyName of candidates) {
    const found = matchSupplyName(supplyName);
    if (found) return found;
  }
  return null;
}

function isSupplyPinEndpoint(ep, model) {
  const pinUpper = String(ep.pinName || '').toUpperCase();
  const names = (model.supplyPinNames || []).map((s) => s.toUpperCase());
  if (names.includes(pinUpper)) return true;
  if (/^(VCC|VDD|VDDIO|AVCC|VREFH|VDD3P3)/.test(pinUpper)) return true;
  return false;
}

function assessRailForEndpoint(ep, part, model, rails, railEntry) {
  const vMax = Number(railEntry.range[1]);
  const opMax = model.vddRange[1];
  const absMax = model.absMaxV;
  const pinUpper = String(ep.pinName || ep.pin || '').toUpperCase();
  const isSupply = isSupplyPinEndpoint(ep, model);
  const isFt = !isSupply && Boolean(model.fiveVoltTolerant || (model.fiveVoltTolerantPins && model.fiveVoltTolerantPins.has(pinUpper)));

  if (isSupply) {
    if (vMax > absMax) {
      return {
        state: 'FAIL',
        detail: `必然超过电源绝对最大额定值！${railEntry.via} 到 ${railEntry.rail}(最大 ${vMax}V) > ${model.modelId} 绝对极限 ${absMax}V（依据：${model.datasheetRef}）`
      };
    }
    if (vMax > opMax) {
      return {
        state: 'FAIL',
        detail: `超出电源工作电压规格！${railEntry.via} 到 ${railEntry.rail}(最大 ${vMax}V) > ${model.modelId} 工作上限 ${opMax}V（依据：${model.datasheetRef}）`
      };
    }
    return {
      state: 'PASS',
      detail: `电源电压域安全：${railEntry.via} 至 ${railEntry.rail}(最大 ${vMax}V) <= ${model.modelId} 限制 ${opMax}V`
    };
  }

  const supply = findPartSupplyRail(part, model, rails);

  if (isFt) {
    const ftOffset = model.ftOffsetV ?? 4.0;
    const ftHardMax = model.ftHardAbsMaxV ?? 5.5;
    if (!supply) {
      const hardCeiling = Math.min(ftHardMax, model.vddRange[1] + ftOffset);
      if (vMax > hardCeiling) {
        return {
          state: 'FAIL',
          detail: `超出 5V 容忍引脚绝对耐压极限！${railEntry.via} 到 ${railEntry.rail}(${vMax}V) > ${model.modelId} FT 硬上限 ${hardCeiling}V（依据：${model.datasheetRef}）`
        };
      }
      return {
        state: 'UNKNOWN',
        detail: `器件 ${ep.ref} 未检测到 VDD 供电域，无法验证 FT 引脚 VDD+${ftOffset}V 有限耐压安全余量`
      };
    }

    const ftAbsMax = Number((supply.range[0] + ftOffset).toFixed(4));
    const ftOpMax = Math.min(ftHardMax, ftAbsMax);
    if (vMax > ftAbsMax || vMax > ftHardMax) {
      return {
        state: 'FAIL',
        detail: `超出 FT 引脚耐压限制！${railEntry.via} 到 ${railEntry.rail}(${vMax}V) > min(${ftHardMax}V, ${supply.rail}_min+${ftOffset}V=${ftAbsMax}V)（依据：${model.datasheetRef}）`
      };
    }
    if (vMax > ftOpMax) {
      return {
        state: 'FAIL',
        detail: `超出 FT 引脚工作电压上限！${railEntry.via} 到 ${railEntry.rail}(${vMax}V) > ${ftOpMax}V`
      };
    }
    return {
      state: 'PASS',
      detail: `FT 引脚电压域安全：${railEntry.via} 至 ${railEntry.rail}(${vMax}V) <= ${ftOpMax}V (${supply.rail}=${supply.range[0]}..${supply.range[1]}V)`
    };
  }

  if (vMax > absMax) {
    return {
      state: 'FAIL',
      detail: `必然超过绝对最大额定值！${railEntry.via} 到 ${railEntry.rail}(最大 ${vMax}V) > ${model.modelId} 绝对极限 ${absMax}V（依据：${model.datasheetRef}）`
    };
  }
  if (!supply) {
    return {
      state: 'UNKNOWN',
      detail: `器件 ${ep.ref} 缺少在契约 rails 中声明的供电域（${(model.supplyPinNames || []).join('/')}），无法裁决 IO 接口 VDDIO+${model.ioOffsetV ?? 0.3}V 耐压边界`
    };
  }

  const ioOffset = model.ioOffsetV ?? 0.3;
  if (railEntry.rail === supply.rail) {
    if (vMax > opMax) {
      return {
        state: 'FAIL',
        detail: `超出工作电压规格！${railEntry.via} 到 ${railEntry.rail}(最大 ${vMax}V) > ${model.modelId} 工作上限 ${opMax}V（依据：${model.datasheetRef}）`
      };
    }
    return {
      state: 'PASS',
      detail: `电压域安全：${railEntry.via} 至 ${railEntry.rail}(最大 ${vMax}V) 与供电域同轨且 <= ${opMax}V`
    };
  }

  const ioAbsMax = Number((supply.range[0] + ioOffset).toFixed(4));
  const ioOpMax = Number(supply.range[1]);
  if (vMax > ioAbsMax) {
    return {
      state: 'FAIL',
      detail: `跨域上拉过压！${railEntry.via} 到 ${railEntry.rail}(${vMax}V) > ${supply.rail}_min + ${ioOffset}V (${ioAbsMax}V)（依据：${model.datasheetRef}）`
    };
  }
  if (vMax > ioOpMax) {
    return {
      state: 'FAIL',
      detail: `跨域上拉超出当前供电域上限：${railEntry.via} 到 ${railEntry.rail}(${vMax}V) > ${supply.rail}_max (${ioOpMax}V)`
    };
  }
  return {
    state: 'PASS',
    detail: `跨域电压域安全：${railEntry.via} 至 ${railEntry.rail}(${vMax}V) <= ${supply.rail}_max(${ioOpMax}V)`
  };
}

/**
 * Cross-voltage-domain tolerance check backed by curated device models.
 * - Explores the FULL definite 0R DC cluster AND any uncertain bridge cluster around each endpoint
 *   (so a 1.8V pull-up cannot mask a simultaneous 3.3V driver across 0R jumpers!)
 * - Requires genuine resistor pull-ups (never counts capacitors as DC pull-ups)
 * - Distinguishes supply pins vs standard IO pins (`VDDIO + ioOffsetV`) vs FT pins (`min(ftHardAbsMaxV, VDD + ftOffsetV)`)
 */
export function evaluateVoltageDomain(rule, normalizedNetlist, index) {
  const rails = rule.rails || {};
  const graph = buildCircuitGraph(normalizedNetlist, Object.keys(rails), rule.channelOverrides);
  const deviceMap = rule.deviceMap || {};

  const endpointFindings = [];
  let hasFail = false;
  let hasUnknown = false;

  for (const epSpec of rule.endpoints) {
    const ep = index.lookupEndpoint(epSpec);
    if (ep.ambiguous) {
      hasUnknown = true;
      endpointFindings.push({ endpoint: ep.endpoint, state: 'UNKNOWN', detail: `引脚名存在多候选歧义 (${ep.candidates.join(', ')})` });
      continue;
    }
    if (!ep.partExists || !ep.pinExists || !ep.net) {
      hasFail = true;
      endpointFindings.push({ endpoint: ep.endpoint, state: 'FAIL', detail: '端点缺失或未连接网络' });
      continue;
    }

    const part = index.partByRef.get(ep.ref);
    const actualCandidates = [
      part?.props?.['Manufacturer Part'],
      part?.props?.Value,
      part?.value,
      part?.device,
      part?.name
    ].filter(Boolean);
    let actualModel = null;
    let actualModelSource = null;
    for (const cand of actualCandidates) {
      const m = resolveDeviceModel(cand);
      if (m) {
        actualModel = m;
        actualModelSource = cand;
        break;
      }
    }
    const mapHint = deviceMap[ep.ref] || null;
    const mapModel = mapHint ? resolveDeviceModel(mapHint) : null;

    if (mapHint && !mapModel) {
      hasUnknown = true;
      endpointFindings.push({
        endpoint: ep.endpoint,
        state: 'UNKNOWN',
        detail: `契约 deviceMap 为器件 ${ep.ref} 声明了无法识别的型号 "${mapHint}"`
      });
      continue;
    }

    if (actualModel && mapModel && actualModel.modelId !== mapModel.modelId) {
      hasFail = true;
      endpointFindings.push({
        endpoint: ep.endpoint,
        state: 'FAIL',
        detail: `器件型号冲突！工程网表实际料号为 ${actualModel.modelId}（"${actualModelSource}"），与契约 deviceMap 声明的 ${mapModel.modelId}（"${mapHint}"）不一致，拒绝用旧契约映射覆盖工程实际料号`
      });
      continue;
    }

    const model = actualModel || mapModel;
    const modelHint = actualModelSource || mapHint || part?.value || part?.device || part?.name;
    if (!model) {
      hasUnknown = true;
      endpointFindings.push({ endpoint: ep.endpoint, state: 'UNKNOWN', detail: `器件 ${ep.ref} (${modelHint || '未知型号'}) 缺少耐压数据手册模型` });
      continue;
    }

    // 1. Collect definite low-ohm (<= 1R populated) DC cluster starting from ep.net
    const definiteCluster = new Map([[ep.net, []]]);
    const dq = [ep.net];
    while (dq.length > 0) {
      const curNet = dq.shift();
      const curPath = definiteCluster.get(curNet);
      for (const edge of graph.adj.get(curNet) || []) {
        const br = isLowOhmsBridge(edge, 1.0);
        if (!br.passable) continue;
        const nextNet = graph.otherNet(edge, curNet);
        if (!definiteCluster.has(nextNet)) {
          definiteCluster.set(nextNet, [...curPath, edge.label]);
          dq.push(nextNet);
        }
      }
    }

    // 2. Collect ALL definite drivers/pull-ups across the entire definite cluster
    const connectedRails = [];
    for (const [cNet, viaEdges] of definiteCluster.entries()) {
      const viaPrefix = viaEdges.length > 0 ? `经 ${viaEdges.join(' -> ')} ` : '';
      if (rails[cNet]) {
        connectedRails.push({ rail: cNet, range: rails[cNet], via: `${viaPrefix}直接接入` });
      }
      for (const edge of graph.adj.get(cNet) || []) {
        if (edge.population !== 'POPULATED') continue;
        if (edge.kind !== 'resistor' || edge.ohms === null) continue;
        const peer = graph.otherNet(edge, cNet);
        if (rails[peer] && Array.isArray(rails[peer]) && Number(rails[peer][1]) > 0) {
          connectedRails.push({ rail: peer, range: rails[peer], via: `${viaPrefix}经 ${edge.label} 上拉` });
        }
      }
    }

    // 3. Also check uncertain low-ohm bridges & unknown-state resistor pull-ups
    const uncertainRails = [];
    const uq = [{ net: ep.net, path: [], usedUncertain: false }];
    const uVis = new Set([`${ep.net}#0`]);
    while (uq.length > 0) {
      const cur = uq.shift();
      const prefix = cur.path.length > 0 ? `经未决路径 ${cur.path.join(' -> ')} ` : '';
      if (cur.usedUncertain && rails[cur.net] && Number(rails[cur.net][1]) > 0) {
        uncertainRails.push({ rail: cur.net, range: rails[cur.net], via: `${prefix}接入` });
      }
      for (const edge of graph.adj.get(cur.net) || []) {
        const peer = graph.otherNet(edge, cur.net);
        const br = isLowOhmsBridge(edge, 1.0);
        if (cur.usedUncertain && edge.kind === 'resistor' && edge.population !== 'DNP' && rails[peer] && Number(rails[peer][1]) > 0) {
          uncertainRails.push({ rail: peer, range: rails[peer], via: `${prefix}经 ${edge.label} 上拉` });
        } else if (!cur.usedUncertain && edge.kind === 'resistor' && (edge.population === 'UNKNOWN' || edge.ohms === null) && rails[peer] && Number(rails[peer][1]) > 0) {
          uncertainRails.push({ rail: peer, range: rails[peer], via: `经状态未知电阻 ${edge.label} 上拉` });
        }
        if (!br.passable && !br.uncertain) continue;
        const nextUnc = cur.usedUncertain || br.uncertain;
        const sk = `${peer}#${nextUnc ? 1 : 0}`;
        if (!uVis.has(sk)) {
          uVis.add(sk);
          uq.push({ net: peer, path: [...cur.path, edge.label], usedUncertain: nextUnc });
        }
      }
    }

    // 4. Assess EVERY definite rail first so any dangerous higher driver is NEVER masked by a safe pull-up!
    const definiteAssessments = connectedRails.map((r) => ({ railEntry: r, res: assessRailForEndpoint(ep, part, model, rails, r) }));
    const worstDefFail = definiteAssessments.find((x) => x.res.state === 'FAIL');
    if (worstDefFail) {
      hasFail = true;
      endpointFindings.push({ endpoint: ep.endpoint, ...worstDefFail.res });
      continue;
    }

    // 5. If any uncertain branch reaches a non-GND rail that would fail (or is unknown), refuse PASS -> UNKNOWN!
    const uncDanger = uncertainRails.find((ur) => assessRailForEndpoint(ep, part, model, rails, ur).state !== 'PASS');
    if (uncDanger) {
      hasUnknown = true;
      endpointFindings.push({
        endpoint: ep.endpoint,
        state: 'UNKNOWN',
        detail: `存在未决支路连接至电源域 ${uncDanger.rail}(${uncDanger.via})，无法证明不存在跨域过压`
      });
      continue;
    }

    if (connectedRails.length === 0) {
      hasUnknown = true;
      endpointFindings.push({
        endpoint: ep.endpoint,
        state: 'UNKNOWN',
        detail: `网络 ${ep.net} 未检测到明确的供电/电阻上拉电压域，无法判定是否越限`
      });
      continue;
    }

    const worstDefUnknown = definiteAssessments.find((x) => x.res.state === 'UNKNOWN');
    if (worstDefUnknown) {
      hasUnknown = true;
      endpointFindings.push({ endpoint: ep.endpoint, ...worstDefUnknown.res });
      continue;
    }

    const bestSafe = definiteAssessments.reduce((best, cur) => (cur.railEntry.range[1] > best.railEntry.range[1] ? cur : best));
    endpointFindings.push({ endpoint: ep.endpoint, ...bestSafe.res });
  }

  const state = hasFail ? 'FAIL' : (hasUnknown ? 'UNKNOWN' : 'PASS');
  const failDetails = endpointFindings.filter((f) => f.state !== 'PASS').map((f) => `${f.endpoint}: ${f.detail}`);
  return {
    id: rule.id,
    type: rule.type,
    state,
    description: rule.description || '',
    actual: { endpoints: endpointFindings },
    reason: state === 'PASS'
      ? `全部 ${endpointFindings.length} 个端点均处于器件数据手册安全电压域内`
      : failDetails.join('；'),
    fixHint: state === 'PASS' ? null : '请调整上拉电源域或增加电平转换器，勿依赖串阻降压'
  };
}
