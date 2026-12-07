import { parseCapacitanceFarads, parsePopulation } from './units.mjs';
import { indexNetlist } from './netlist.mjs';

const MIL_TO_MM = 0.0254;

function normalizeLayerId(raw) {
  if (Array.isArray(raw) && raw.length >= 2) return Number(raw[1]);
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  const s = String(raw || '');
  const parts = s.split(',');
  if (parts.length >= 2) return Number(parts[1]);
  return 1;
}

function parseFiniteCoord(val) {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Extract exact world coordinates (mil and mm) for every pad on the selected PCB segment
 * using the EasyEDA Pro doc-space affine transform:
 *   1. local point minus footprint canvas origin: (pad.centerX - ox, pad.centerY - oy)
 *   2. bottom-face Y mirror (when component layerId === 2): dy = -dy  (R(θ) · M_y)
 *   3. rotate CCW by component.angle and translate by (component.x, component.y)
 *   4. convert PCB mil -> mm (* 0.0254)
 * Never silently defaults missing x/y/centerX/centerY to 0!
 */
export function extractPcbPadsFromSnapshot(snapshot) {
  const pcbSeg = snapshot && snapshot.pcbSegment;
  if (!pcbSeg) {
    return { ok: false, reason: '工程快照中未找到目标 PCB 文档段', pads: [], components: new Map(), missingFootprints: [], invalidGeometry: [] };
  }

  const footprintDocs = new Map();
  const deviceDocs = new Map();
  for (const seg of snapshot.segmentsByUuid.values()) {
    if (seg.docType === 'FOOTPRINT') footprintDocs.set(seg.uuid, seg);
    else if (seg.docType === 'DEVICE') deviceDocs.set(seg.uuid, seg);
  }

  const recs = pcbSeg.liveRecords || [];

  // Index ATTR records by parentId
  const attrsByParent = new Map();
  for (const rec of recs) {
    if (rec.type === 'ATTR' && rec.data && rec.data.parentId) {
      const pid = String(rec.data.parentId);
      if (!attrsByParent.has(pid)) attrsByParent.set(pid, {});
      if (rec.data.key) attrsByParent.get(pid)[rec.data.key] = rec.data.value;
    }
  }

  // Index PAD_NET records strictly:
  //   - 4-tuple ['PAD_NET', compId, padNum, elemId] -> exact physical pad identity
  //   - 3-tuple ['PAD_NET', compId, padNum] -> pair identity ONLY when unique padNum on footprint
  const netByExact = new Map();
  const netByPairOnly = new Map();
  for (const rec of recs) {
    if (rec.type !== 'PAD_NET') continue;
    const tuple = rec.idTuple;
    if (!Array.isArray(tuple) || tuple[0] !== 'PAD_NET' || tuple.length < 3) continue;
    const compId = String(tuple[1]);
    const padNum = String(tuple[2]);
    const elemId = tuple[3] !== undefined && tuple[3] !== '' ? String(tuple[3]) : '';
    const padNet = (rec.data && rec.data.padNet) ? String(rec.data.padNet) : '';
    if (elemId) {
      netByExact.set(`${compId}|${padNum}|${elemId}`, padNet);
    } else if (!netByPairOnly.has(`${compId}|${padNum}`)) {
      netByPairOnly.set(`${compId}|${padNum}`, padNet);
    }
  }

  const pads = [];
  const components = new Map();
  const missingFootprints = [];
  const invalidGeometry = [];

  for (const rec of recs) {
    if (rec.type !== 'COMPONENT') continue;
    const d = rec.data || {};
    const compId = canonicalStr(rec.rawId);
    const attrs = attrsByParent.get(compId) || {};
    const ref = String(attrs.Designator || d.attrs?.Designator || compId).trim();
    const fpUuid = attrs.Footprint ? String(attrs.Footprint) : null;
    const devUuid = attrs.Device ? String(attrs.Device) : null;

    let fpSeg = fpUuid ? footprintDocs.get(fpUuid) : null;
    if (!fpSeg && devUuid) {
      const devSeg = deviceDocs.get(devUuid);
      const devFp = devSeg?.meta?.attributes?.Footprint;
      if (devFp) fpSeg = footprintDocs.get(String(devFp));
    }

    const compX = parseFiniteCoord(d.x);
    const compY = parseFiniteCoord(d.y);
    const angleDeg = (d.angle === undefined || d.angle === null || d.angle === '') ? 0 : parseFiniteCoord(d.angle);
    if (compX === null || compY === null || angleDeg === null) {
      invalidGeometry.push({ ref, compId, reason: '器件缺少有效的 PCB x/y/angle 坐标，拒绝默认当作原点 (0,0)' });
      continue;
    }

    const compLayer = normalizeLayerId(d.layerId ?? 1);
    const isBottom = compLayer === 2;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    components.set(ref, {
      ref,
      compId,
      layerId: compLayer,
      face: isBottom ? 'bottom' : 'top',
      xMil: compX,
      yMil: compY,
      xMm: round4(compX * MIL_TO_MM),
      yMm: round4(compY * MIL_TO_MM),
      angleDeg
    });

    if (!fpSeg) {
      missingFootprints.push({ ref, compId, footprintUuid: fpUuid });
      continue;
    }
    const ox = parseFiniteCoord(fpSeg.canvas?.originX) ?? 0;
    const oy = parseFiniteCoord(fpSeg.canvas?.originY) ?? 0;

    const fpPads = [];
    const padNumCount = new Map();
    for (const pr of fpSeg.liveRecords || []) {
      if (pr.type !== 'PAD' || !pr.data) continue;
      const padNum = String(pr.data.num ?? '').trim();
      if (!padNum) continue;
      fpPads.push(pr);
      padNumCount.set(padNum, (padNumCount.get(padNum) || 0) + 1);
    }

    for (const pr of fpPads) {
      const pb = pr.data;
      const padElemId = canonicalStr(pr.rawId);
      const padNum = String(pb.num ?? '').trim();

      const cx = parseFiniteCoord(pb.centerX);
      const cy = parseFiniteCoord(pb.centerY);
      if (cx === null || cy === null) {
        invalidGeometry.push({ ref, padNum, padElemId, reason: '封装焊盘缺少有效的 centerX/centerY 坐标，拒绝默认当作 0' });
        continue;
      }

      const localX = cx - ox;
      let localY = cy - oy;
      if (isBottom) localY = -localY; // R(θ) · M_y

      const xMil = compX + localX * cos - localY * sin;
      const yMil = compY + localX * sin + localY * cos;
      const xMm = xMil * MIL_TO_MM;
      const yMm = yMil * MIL_TO_MM;

      const rawPadLayer = normalizeLayerId(pb.layerId ?? 1);
      const face = rawPadLayer === 12
        ? 'both'
        : (isBottom ? (rawPadLayer === 1 ? 'bottom' : 'top') : (rawPadLayer === 2 ? 'bottom' : 'top'));

      const exactKey = `${compId}|${padNum}|${padElemId}`;
      const pairKey = `${compId}|${padNum}`;
      let net = '';
      let netSource = 'missing';
      if (netByExact.has(exactKey)) {
        net = netByExact.get(exactKey) || '';
        netSource = net ? 'exact' : 'empty';
      } else if (netByPairOnly.has(pairKey)) {
        if ((padNumCount.get(padNum) || 0) === 1) {
          net = netByPairOnly.get(pairKey) || '';
          netSource = net ? 'unique_pair' : 'empty';
        } else {
          net = '';
          netSource = 'ambiguous';
        }
      }

      pads.push({
        padId: `${ref}.${padNum}#${padElemId}`,
        ref,
        compId,
        padNum,
        padElemId,
        net,
        netSource,
        face,
        layerId: rawPadLayer === 12 ? 12 : (face === 'bottom' ? 2 : 1),
        xMil: round4(xMil),
        yMil: round4(yMil),
        xMm: round4(xMm),
        yMm: round4(yMm)
      });
    }
  }

  return {
    ok: true,
    pcbUuid: pcbSeg.uuid,
    pcbName: snapshot.pcb?.title || pcbSeg.meta?.title || pcbSeg.uuid,
    pads,
    components,
    missingFootprints,
    invalidGeometry
  };
}

function canonicalStr(rawId) {
  if (typeof rawId === 'string') return rawId;
  return String(rawId ?? '');
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function isFaceCompatible(padA, padB) {
  if (padA.face === 'both' || padB.face === 'both') return true;
  return padA.face === padB.face;
}

function hasVerifiedPadNet(pad, expectedNet) {
  if (!pad) return false;
  if (pad.netSource !== 'exact' && pad.netSource !== 'unique_pair') {
    return false;
  }
  return pad.net === expectedNet;
}

/**
 * Evaluate `decoupling_distance` rule:
 *   - Explicitly rejects unsupported metrics (e.g. 'copper_trace_length') with UNKNOWN instead of faking center-to-center!
 *   - Independently checks EVERY declared IC power pad (`icPins`) and every physical copper pad per pin.
 *   - Requires independent positive PCB `PAD_NET` evidence on IC power pad, cap power pad, and cap GND pad.
 */
export function evaluateDecouplingDistance(rule, normalizedNetlist, pcbGeom, index) {
  if (rule.metric && rule.metric !== 'pad_center_distance') {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      reason: `当前版本仅支持 pad_center_distance（焊盘中心欧氏距离），不支持契约请求的 "${rule.metric}"，拒绝替用其他指标放行`,
      fixHint: '请将 metric 设为 pad_center_distance 或等待实铜路径引擎支持'
    };
  }

  if (!pcbGeom || !pcbGeom.ok || !Array.isArray(pcbGeom.pads) || pcbGeom.pads.length === 0) {
    return {
      id: rule.id,
      type: rule.type,
      state: 'UNKNOWN',
      description: rule.description || '',
      reason: '缺少已解析的真实 PCB 焊盘几何快照，无法计算去耦电容物理距离',
      fixHint: '请对包含 .epcb2 的真实 .eprj3 工程目录运行并指定目标 --pcb'
    };
  }

  const powerNet = String(rule.powerNet);
  const gndNet = String(rule.gndNet);
  const maxDistMm = Number(rule.maxDistanceMm);
  const sameFaceOnly = rule.sameFaceOnly !== false;
  const allowSharedCap = rule.allowSharedCap !== false;
  const [minF, maxF] = Array.isArray(rule.capRangeFarads) ? rule.capRangeFarads : [1e-8, 1e-5];

  const invalidByRef = new Map();
  for (const inv of pcbGeom.invalidGeometry || []) {
    if (!inv?.ref) continue;
    const prev = invalidByRef.get(inv.ref);
    invalidByRef.set(inv.ref, prev ? `${prev}; ${inv.reason}` : inv.reason);
  }
  const hasInvalidGeometryOnRef = (ref) => invalidByRef.has(ref);

  // Collect all candidate decoupling capacitors from schematic/normalized netlist + verified PCB PAD_NETs
  const capCandidates = [];
  const unknownCaps = [];
  for (const part of normalizedNetlist.parts || []) {
    const isCap = /^(?:C|PC|YC|EC)\d+$/i.test(part.ref) || /\bCAP\b/i.test(String(part.name || part.device || ''));
    if (!isCap) continue;
    const pop = part.population || parsePopulation(part.props || {});
    if (pop === 'DNP') continue;

    const pinEntries = Object.entries(part.pins || {});
    const pwrPin = pinEntries.find(([, net]) => net === powerNet);
    const gndPin = pinEntries.find(([, net]) => net === gndNet);
    if (!pwrPin || !gndPin) continue;

    if (pop === 'UNKNOWN') {
      unknownCaps.push(`${part.ref}(装配未知)`);
      continue;
    }
    const farads = parseCapacitanceFarads(part.value || part.props?.Value || part.name || '');
    if (farads === null) {
      unknownCaps.push(`${part.ref}(容值 "${part.value || ''}" 无法解析)`);
      continue;
    }
    if (farads < minF || farads > maxF) continue;

    if (hasInvalidGeometryOnRef(part.ref)) {
      unknownCaps.push(`${part.ref}(PCB焊盘或器件坐标缺失: ${invalidByRef.get(part.ref)})`);
      continue;
    }

    const capPowerPads = pcbGeom.pads.filter((p) => p.ref === part.ref && p.padNum === pwrPin[0]);
    const capGndPads = pcbGeom.pads.filter((p) => p.ref === part.ref && p.padNum === gndPin[0]);
    if (capPowerPads.length === 0 || capGndPads.length === 0) continue;

    const conflictPwr = capPowerPads.some((p) => p.net && p.net !== powerNet);
    const conflictGnd = capGndPads.some((p) => p.net && p.net !== gndNet);
    if (conflictPwr || conflictGnd) {
      continue;
    }

    const unverifiedPwr = capPowerPads.some((p) => !hasVerifiedPadNet(p, powerNet));
    const unverifiedGnd = capGndPads.some((p) => !hasVerifiedPadNet(p, gndNet));
    if (unverifiedPwr || unverifiedGnd) {
      unknownCaps.push(`${part.ref}(PCB焊盘缺少独立PAD_NET归网证据)`);
      continue;
    }

    capCandidates.push({
      ref: part.ref,
      farads,
      valueStr: part.value,
      powerPads: capPowerPads,
      gndPads: capGndPads
    });
  }

  const eligibleItems = [];
  const checks = [];
  let hasFail = false;
  let hasUnknown = false;

  for (const epSpec of rule.icPins) {
    const ep = index.lookupEndpoint(epSpec);
    if (ep.ambiguous) {
      hasUnknown = true;
      checks.push({
        icPin: ep.endpoint,
        state: 'UNKNOWN',
        reason: `端点存在歧义 (${ep.candidates.join(', ')})`
      });
      continue;
    }
    if (!ep.partExists || !ep.pinExists) {
      hasFail = true;
      checks.push({
        icPin: ep.endpoint,
        state: 'FAIL',
        reason: 'IC 电源引脚在网表中缺失'
      });
      continue;
    }
    if (ep.net !== powerNet) {
      hasFail = true;
      checks.push({
        icPin: ep.endpoint,
        state: 'FAIL',
        reason: `引脚 ${ep.endpoint} 实际网络为 "${ep.net || '<未连接>'}"，而非预期电源轨 "${powerNet}"`
      });
      continue;
    }
    if (hasInvalidGeometryOnRef(ep.ref)) {
      hasUnknown = true;
      checks.push({
        icPin: ep.endpoint,
        state: 'UNKNOWN',
        reason: `PCB 快照中器件 ${ep.ref} 缺少有效位置坐标（${invalidByRef.get(ep.ref)}）`
      });
      continue;
    }

    const icPads = pcbGeom.pads.filter((p) => p.ref === ep.ref && p.padNum === ep.pin);
    if (icPads.length === 0) {
      hasUnknown = true;
      checks.push({
        icPin: ep.endpoint,
        state: 'UNKNOWN',
        reason: `PCB 快照中未找到焊盘 ${ep.ref}.${ep.pin} 的几何坐标`
      });
      continue;
    }

    for (const icPad of icPads) {
      if (icPad.net && icPad.net !== powerNet) {
        hasFail = true;
        checks.push({
          icPin: ep.endpoint,
          icPadId: icPad.padId,
          state: 'FAIL',
          reason: `跨链核对冲突：原理图引脚归网 ${powerNet}，但 PCB 快照焊盘 ${icPad.padId} 实际归网 ${icPad.net}`
        });
        continue;
      }
      if (!hasVerifiedPadNet(icPad, powerNet)) {
        hasUnknown = true;
        checks.push({
          icPin: ep.endpoint,
          icPadId: icPad.padId,
          state: 'UNKNOWN',
          reason: `PCB 焊盘 ${icPad.padId} 缺少独立 PAD_NET 归网证据（netSource=${icPad.netSource || 'missing'}），拒绝仅凭原理图网表放行`
        });
        continue;
      }
      eligibleItems.push({ endpoint: ep.endpoint, icPad });
    }
  }

  // Deterministic sorted candidates for order-independent matching
  const sortedCaps = [...capCandidates].sort((a, b) => a.ref.localeCompare(b.ref));
  const computeCompatList = (icPad) => {
    const out = [];
    for (let j = 0; j < sortedCaps.length; j += 1) {
      const c = sortedCaps[j];
      const compatPads = c.powerPads.filter((cp) => !sameFaceOnly || isFaceCompatible(icPad, cp));
      if (compatPads.length === 0) continue;
      let bestPad = null;
      let bestDist = Infinity;
      for (const cp of compatPads) {
        const d = round4(Math.hypot(icPad.xMm - cp.xMm, icPad.yMm - cp.yMm));
        if (d < bestDist) {
          bestDist = d;
          bestPad = cp;
        }
      }
      if (bestPad) out.push({ capIdx: j, cap: c, powerPad: bestPad, distMm: bestDist });
    }
    out.sort((a, b) => (a.distMm - b.distMm) || a.cap.ref.localeCompare(b.cap.ref));
    return out;
  };

  if (eligibleItems.length > 0 && allowSharedCap) {
    for (const item of eligibleItems) {
      const ranked = computeCompatList(item.icPad);
      if (ranked.length === 0) {
        if (unknownCaps.length > 0 || (pcbGeom.invalidGeometry || []).length > 0) {
          hasUnknown = true;
          const missingGeoRefs = [...invalidByRef.keys()].map((r) => `${r}(坐标缺失)`);
          checks.push({
            icPin: item.endpoint,
            icPadId: item.icPad.padId,
            state: 'UNKNOWN',
            reason: `未找到同时通过坐标与 PCB PAD_NET 归网校验的去耦电容（未决项: ${[...unknownCaps, ...missingGeoRefs].join('、') || '无'}）`
          });
        } else {
          hasFail = true;
          checks.push({
            icPin: item.endpoint,
            icPadId: item.icPad.padId,
            face: item.icPad.face,
            state: 'FAIL',
            reason: `未找到满足条件（${powerNet}↔${gndNet}、同面=${sameFaceOnly}、容值 [${minF},${maxF}]F）的去耦电容`
          });
        }
        continue;
      }
      const best = ranked[0];
      const passed = best.distMm <= maxDistMm;
      if (!passed) hasFail = true;
      checks.push({
        icPin: item.endpoint,
        icPadId: item.icPad.padId,
        icCoordMm: [item.icPad.xMm, item.icPad.yMm],
        icFace: item.icPad.face,
        capRef: best.cap.ref,
        capPadId: best.powerPad.padId,
        capCoordMm: [best.powerPad.xMm, best.powerPad.yMm],
        capFace: best.powerPad.face,
        capValue: best.cap.valueStr,
        actualMm: best.distMm,
        maxDistanceMm: maxDistMm,
        state: passed ? 'PASS' : 'FAIL',
        reason: passed
          ? `${item.icPad.padId} (${item.icPad.xMm},${item.icPad.yMm}mm, ${item.icPad.face}) ↔ ${best.powerPad.padId} (${best.powerPad.xMm},${best.powerPad.yMm}mm, ${best.powerPad.face}) 距离 ${best.distMm} mm <= ${maxDistMm} mm`
          : `去耦电容过远：${item.icPad.padId} (${item.icPad.xMm},${item.icPad.yMm}mm, ${item.icPad.face}) ↔ ${best.powerPad.padId} (${best.powerPad.xMm},${best.powerPad.yMm}mm) 实测 ${best.distMm} mm > 阈值 ${maxDistMm} mm`
      });
    }
  } else if (eligibleItems.length > 0 && !allowSharedCap) {
    // Exact order-independent maximum bipartite matching (Kuhn augmenting paths) within maxDistanceMm!
    const sortedItems = [...eligibleItems].sort((a, b) => a.icPad.padId.localeCompare(b.icPad.padId));
    const allLists = sortedItems.map((it) => computeCompatList(it.icPad));
    const validAdj = allLists.map((list) => list.filter((e) => e.distMm <= maxDistMm));

    const matchCapToItem = new Array(sortedCaps.length).fill(-1);
    const dfs = (u, visCap) => {
      for (const edge of validAdj[u]) {
        if (visCap[edge.capIdx]) continue;
        visCap[edge.capIdx] = true;
        if (matchCapToItem[edge.capIdx] === -1 || dfs(matchCapToItem[edge.capIdx], visCap)) {
          matchCapToItem[edge.capIdx] = u;
          return true;
        }
      }
      return false;
    };
    for (let u = 0; u < sortedItems.length; u += 1) {
      dfs(u, new Array(sortedCaps.length).fill(false));
    }

    const assignedCapForItem = new Map();
    for (let j = 0; j < sortedCaps.length; j += 1) {
      if (matchCapToItem[j] !== -1) {
        assignedCapForItem.set(matchCapToItem[j], j);
      }
    }

    for (let u = 0; u < sortedItems.length; u += 1) {
      const item = sortedItems[u];
      const ranked = allLists[u];
      if (assignedCapForItem.has(u)) {
        const capIdx = assignedCapForItem.get(u);
        const matchedEdge = validAdj[u].find((e) => e.capIdx === capIdx);
        checks.push({
          icPin: item.endpoint,
          icPadId: item.icPad.padId,
          icCoordMm: [item.icPad.xMm, item.icPad.yMm],
          icFace: item.icPad.face,
          capRef: matchedEdge.cap.ref,
          capPadId: matchedEdge.powerPad.padId,
          capCoordMm: [matchedEdge.powerPad.xMm, matchedEdge.powerPad.yMm],
          capFace: matchedEdge.powerPad.face,
          capValue: matchedEdge.cap.valueStr,
          actualMm: matchedEdge.distMm,
          maxDistanceMm: maxDistMm,
          state: 'PASS',
          reason: `${item.icPad.padId} (${item.icPad.xMm},${item.icPad.yMm}mm, ${item.icPad.face}) ↔ ${matchedEdge.powerPad.padId} (${matchedEdge.powerPad.xMm},${matchedEdge.powerPad.yMm}mm, ${matchedEdge.powerPad.face}) 距离 ${matchedEdge.distMm} mm <= ${maxDistMm} mm`
        });
      } else if (ranked.length === 0 && (unknownCaps.length > 0 || (pcbGeom.invalidGeometry || []).length > 0)) {
        hasUnknown = true;
        checks.push({
          icPin: item.endpoint,
          icPadId: item.icPad.padId,
          state: 'UNKNOWN',
          reason: `未找到合格去耦电容且存在未决电容或坐标缺失器件`
        });
      } else if (ranked.length === 0) {
        hasFail = true;
        checks.push({
          icPin: item.endpoint,
          icPadId: item.icPad.padId,
          face: item.icPad.face,
          state: 'FAIL',
          reason: `未找到满足条件（${powerNet}↔${gndNet}、同面=${sameFaceOnly}、容值 [${minF},${maxF}]F）的去耦电容`
        });
      } else {
        hasFail = true;
        const bestAny = ranked[0];
        checks.push({
          icPin: item.endpoint,
          icPadId: item.icPad.padId,
          icCoordMm: [item.icPad.xMm, item.icPad.yMm],
          icFace: item.icPad.face,
          capRef: bestAny.cap.ref,
          capPadId: bestAny.powerPad.padId,
          actualMm: bestAny.distMm,
          maxDistanceMm: maxDistMm,
          state: 'FAIL',
          reason: bestAny.distMm <= maxDistMm
            ? `独立去耦电容数量不足（allowSharedCap=false 无法为 ${item.icPad.padId} 分配独占去耦电容）`
            : `去耦电容过远：${item.icPad.padId} (${item.icPad.xMm},${item.icPad.yMm}mm, ${item.icPad.face}) ↔ ${bestAny.powerPad.padId} (${bestAny.powerPad.xMm},${bestAny.powerPad.yMm}mm) 实测 ${bestAny.distMm} mm > 阈值 ${maxDistMm} mm`
        });
      }
    }
  }

  const state = hasFail ? 'FAIL' : (hasUnknown ? 'UNKNOWN' : 'PASS');
  const badReasons = checks.filter((c) => c.state !== 'PASS').map((c) => c.reason);
  return {
    id: rule.id,
    type: rule.type,
    state,
    description: rule.description || '',
    actual: { pcbName: pcbGeom.pcbName, checks },
    reason: state === 'PASS'
      ? checks.map((c) => c.reason).join('；')
      : badReasons.join('；'),
    fixHint: state === 'PASS'
      ? null
      : `请在 PCB (${pcbGeom.pcbName}) 上将对应去耦电容移近芯片电源焊盘至 ${maxDistMm} mm 以内`
  };
}
