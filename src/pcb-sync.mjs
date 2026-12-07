import { GateExecutionError, finalizeVerdict } from './gate.mjs';

/**
 * Schematic <-> PCB Netlist Consistency Verifier.
 * Strictly rejects empty netlists and detects multi-unit schematic pin conflicts.
 */
export function evaluateSchPcbSync(schNormalized, pcbNormalized) {
  const schParts = (schNormalized && schNormalized.parts) || [];
  const pcbParts = (pcbNormalized && pcbNormalized.parts) || [];

  if (schParts.length === 0 && pcbParts.length === 0) {
    throw new GateExecutionError(
      'EMPTY_NETLIST_PAIR',
      '原理图网表与 PCB 网表均为空（0 个器件），拒绝返回 PASS。'
    );
  }
  if (schParts.length === 0 || pcbParts.length === 0) {
    throw new GateExecutionError(
      'INCOMPLETE_NETLIST_PAIR',
      `网表不完整（原理图 ${schParts.length} 个器件，PCB ${pcbParts.length} 个器件），无法完成贯通核验。`
    );
  }

  const schMap = new Map(schParts.map((p) => [p.ref, p]));
  const pcbMap = new Map(pcbParts.map((p) => [p.ref, p]));
  const allRefs = [...new Set([...schMap.keys(), ...pcbMap.keys()])].sort();

  const results = [];

  for (const conflict of schNormalized.pinConflicts || []) {
    results.push({
      id: `sch-conflict-${conflict.ref.toLowerCase()}-${conflict.pin}`,
      type: 'pcb-sync',
      state: 'FAIL',
      ref: conflict.ref,
      reason: `原理图多单元器件 ${conflict.ref}.${conflict.pin} 存在内部网络冲突（${conflict.nets.join(' vs ')}）`,
      fixHint: `请检查多单元符号 ${conflict.ref} 的同一引脚号是否被重复连到了不同网络`
    });
  }
  for (const conflict of pcbNormalized.pinConflicts || []) {
    results.push({
      id: `pcb-conflict-${conflict.ref.toLowerCase()}-${conflict.pin}`,
      type: 'pcb-sync',
      state: 'FAIL',
      ref: conflict.ref,
      reason: `PCB 侧多单元/多焊盘器件 ${conflict.ref}.${conflict.pin} 存在内部网络冲突（${conflict.nets.join(' vs ')}）`,
      fixHint: `请检查 PCB 上 ${conflict.ref}.${conflict.pin} 的焊盘网络分配`
    });
  }

  for (const ref of allRefs) {
    const schPart = schMap.get(ref) || null;
    const pcbPart = pcbMap.get(ref) || null;

    if (schPart && !pcbPart) {
      results.push({
        id: `pcb-missing-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        state: 'FAIL',
        ref,
        description: `器件 ${ref} 在原理图与 PCB 中的同步状态`,
        reason: `原理图存在器件 ${ref} (${schPart.name || schPart.device || '未命名'})，但 PCB 网表中缺失该封装`,
        fixHint: `请在嘉立创 EDA 中执行“设计 -> 更新/转换原理图到 PCB”，将 ${ref} 导入版图`
      });
      continue;
    }

    if (!schPart && pcbPart) {
      results.push({
        id: `pcb-orphan-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        state: 'FAIL',
        ref,
        description: `器件 ${ref} 在原理图与 PCB 中的同步状态`,
        reason: `PCB 中存在孤立封装 ${ref}，但原理图网表中已无此器件`,
        fixHint: `请检查是否原理图已删除 ${ref} 但未同步清理 PCB`
      });
      continue;
    }

    const allPins = [...new Set([...Object.keys(schPart.pins || {}), ...Object.keys(pcbPart.pins || {})])];
    if (allPins.length === 0) {
      results.push({
        id: `pcb-sync-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        state: 'UNKNOWN',
        ref,
        description: `器件 ${ref} 原理图引脚与 PCB 焊盘网络一致性`,
        reason: `器件 ${ref} 在两端均无任何引脚/焊盘记录，无法核验网络连接`,
        fixHint: `请检查 ${ref} 的器件库映射`
      });
      continue;
    }

    const mismatches = [];
    for (const pin of allPins) {
      const hasSchPin = Boolean(schPart.pins && Object.prototype.hasOwnProperty.call(schPart.pins, pin));
      const hasPcbPin = Boolean(pcbPart.pins && Object.prototype.hasOwnProperty.call(pcbPart.pins, pin));
      const sNet = hasSchPin ? (schPart.pins[pin] || '') : '';
      const pNet = hasPcbPin ? (pcbPart.pins[pin] || '') : '';
      if (hasSchPin !== hasPcbPin || sNet !== pNet) {
        mismatches.push({
          pin,
          schNet: hasSchPin ? (sNet || '<未连接>') : '<缺失引脚>',
          pcbNet: hasPcbPin ? (pNet || '<未连接>') : '<缺失焊盘>'
        });
      }
    }

    if (mismatches.length > 0) {
      const detailStr = mismatches
        .map((m) => `${ref}.${m.pin} (原理图=${m.schNet} vs PCB=${m.pcbNet})`)
        .join('；');
      results.push({
        id: `pcb-net-mismatch-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        state: 'FAIL',
        ref,
        description: `器件 ${ref} 原理图引脚与 PCB 焊盘网络一致性`,
        actual: { mismatches },
        reason: `图板网络不一致：${detailStr}`,
        fixHint: `请在编辑器中同步原理图变更到 PCB 并重新核验 ${ref} 的焊盘网络`
      });
    } else {
      results.push({
        id: `pcb-sync-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        state: 'PASS',
        ref,
        description: `器件 ${ref} 原理图引脚与 PCB 焊盘网络一致性`,
        reason: `${ref} 全部 ${allPins.length} 个引脚/焊盘网络在原理图与 PCB 间完全一致`,
        fixHint: null
      });
    }
  }

  return finalizeVerdict(results, {
    netlistStats: {
      schematic: schNormalized.stats,
      pcb: pcbNormalized.stats
    }
  });
}
