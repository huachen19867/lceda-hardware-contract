/**
 * Schematic <-> PCB Netlist Consistency Verifier.
 * Catches classic board-spin disasters:
 *   - Component exists in schematic but missing on PCB (unimported footprint)
 *   - Pin/pad net mismatch between schematic and PCB (forgot "Update PCB from Schematic")
 *   - Extra orphan component on PCB not present in schematic
 */
export function evaluateSchPcbSync(schNormalized, pcbNormalized) {
  const schMap = new Map((schNormalized.parts || []).map((p) => [p.ref, p]));
  const pcbMap = new Map((pcbNormalized.parts || []).map((p) => [p.ref, p]));
  const allRefs = [...new Set([...schMap.keys(), ...pcbMap.keys()])].sort();

  const results = [];

  for (const ref of allRefs) {
    const schPart = schMap.get(ref) || null;
    const pcbPart = pcbMap.get(ref) || null;

    if (schPart && !pcbPart) {
      results.push({
        id: `pcb-missing-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        description: `器件 ${ref} 在原理图与 PCB 中的同步状态`,
        passed: false,
        ref,
        reason: `原理图存在器件 ${ref} (${schPart.name || schPart.device || '未命名'})，但 PCB 网表中缺失该封装`,
        fixHint: `请在嘉立创 EDA 中执行“设计 -> 更新/转换原理图到 PCB”，将 ${ref} 导入版图`
      });
      continue;
    }

    if (!schPart && pcbPart) {
      results.push({
        id: `pcb-orphan-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        description: `器件 ${ref} 在原理图与 PCB 中的同步状态`,
        passed: false,
        ref,
        reason: `PCB 中存在孤立封装 ${ref}，但原理图网表中已无此器件`,
        fixHint: `请检查是否原理图已删除 ${ref} 但未同步清理 PCB`
      });
      continue;
    }

    // Both exist: compare every connected pin net
    const allPins = [...new Set([...Object.keys(schPart.pins || {}), ...Object.keys(pcbPart.pins || {})])];
    const mismatches = [];
    for (const pin of allPins) {
      const sNet = (schPart.pins && schPart.pins[pin]) || '';
      const pNet = (pcbPart.pins && pcbPart.pins[pin]) || '';
      if (sNet !== pNet) {
        mismatches.push({
          pin,
          schNet: sNet || '<未连接>',
          pcbNet: pNet || '<未连接>'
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
        description: `器件 ${ref} 原理图引脚与 PCB 焊盘网络一致性`,
        passed: false,
        ref,
        actual: { mismatches },
        reason: `图板网络不一致：${detailStr}`,
        fixHint: `请在编辑器中同步原理图变更到 PCB 并重新核验 ${ref} 的焊盘网络`
      });
    } else {
      results.push({
        id: `pcb-sync-${ref.toLowerCase()}`,
        type: 'pcb-sync',
        description: `器件 ${ref} 原理图引脚与 PCB 焊盘网络一致性`,
        passed: true,
        ref,
        reason: `${ref} 全部 ${allPins.length} 个引脚/焊盘网络在原理图与 PCB 间完全一致`,
        fixHint: null
      });
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  return {
    ok: failedCount === 0,
    status: failedCount === 0 ? 'PASS' : 'VIOLATION',
    exitCode: failedCount === 0 ? 0 : 1,
    summary: {
      total: results.length,
      passed: passedCount,
      failed: failedCount
    },
    netlistStats: {
      schematic: schNormalized.stats,
      pcb: pcbNormalized.stats
    },
    results
  };
}
