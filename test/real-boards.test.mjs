import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadProjectSnapshot } from '../src/snapshot.mjs';
import { extractPcbPadsFromSnapshot, evaluateDecouplingDistance } from '../src/pcb-physics.mjs';
import { indexNetlist, normalizeNetlist } from '../src/netlist.mjs';
import { GateExecutionError } from '../src/gate.mjs';

const RA6E2_DIR = path.resolve('..', '.references', 'easyeda-viewer', 'samples', 'RA6E2-eprj3');
const H610_DIR = path.resolve('..', '.references', 'easyeda-viewer', 'samples', 'H610-eprj3');
const HAS_REAL_REFS = fs.existsSync(RA6E2_DIR) && fs.existsSync(H610_DIR);

// Independent ground-truth pad world coordinates captured live from JLCEDA Pro editor
// (`eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId`) on RA6E2 PCB1 across top, bottom, and all angles.
const RA6E2_LIVE_GROUND_TRUTH = [
  { ref: 'U1', padNum: '1', compLayer: 1, compRot: -135, xMm: 134.6251, yMm: -66.8655, net: 'P402' },
  { ref: 'U1', padNum: '2', compLayer: 1, compRot: -135, xMm: 134.272, yMm: -66.5124, net: 'P403' },
  { ref: 'U1', padNum: '3', compLayer: 1, compRot: -135, xMm: 133.919, yMm: -66.1594, net: '$1N5874' },
  { ref: 'U1', padNum: '4', compLayer: 1, compRot: -135, xMm: 133.5634, yMm: -65.8063, net: 'XCIN' },
  { ref: 'U1', padNum: '5', compLayer: 1, compRot: -135, xMm: 133.2103, yMm: -65.4533, net: 'XOUT' },
  { ref: 'U1', padNum: '6', compLayer: 1, compRot: -135, xMm: 132.8572, yMm: -65.0977, net: 'GND' },
  { ref: 'U1', padNum: '7', compLayer: 1, compRot: -135, xMm: 132.5042, yMm: -64.7446, net: 'P213' },
  { ref: 'U1', padNum: '8', compLayer: 1, compRot: -135, xMm: 132.1511, yMm: -64.3915, net: 'P212' },
  { ref: 'H1', padNum: '1', compLayer: 1, compRot: -90, xMm: 151.2468, yMm: -63.5, net: 'GND' },
  { ref: 'H1', padNum: '2', compLayer: 1, compRot: -90, xMm: 151.2468, yMm: -66.04, net: 'SWCLK' },
  { ref: 'H1', padNum: '3', compLayer: 1, compRot: -90, xMm: 151.2468, yMm: -68.58, net: 'SWDIO' },
  { ref: 'H1', padNum: '4', compLayer: 1, compRot: -90, xMm: 151.2468, yMm: -71.12, net: '3V3' },
  { ref: 'LED2', padNum: '1', compLayer: 1, compRot: -90, xMm: 146.9009, yMm: -63.18, net: 'GND' },
  { ref: 'H2', padNum: '20', compLayer: 1, compRot: 0, xMm: 153.7868, yMm: -59.69, net: '3V3' },
  { ref: 'H2', padNum: '19', compLayer: 1, compRot: 0, xMm: 151.2468, yMm: -59.69, net: 'GND' },
  { ref: 'H2', padNum: '18', compLayer: 1, compRot: 0, xMm: 148.7068, yMm: -59.69, net: 'P402' },
  { ref: 'H2', padNum: '17', compLayer: 1, compRot: 0, xMm: 146.1668, yMm: -59.69, net: 'P403' },
  { ref: 'H2', padNum: '16', compLayer: 1, compRot: 0, xMm: 143.6268, yMm: -59.69, net: 'P213' },
  { ref: 'H3', padNum: '20', compLayer: 1, compRot: 180, xMm: 105.5268, yMm: -74.93, net: 'P109' },
  { ref: 'H3', padNum: '19', compLayer: 1, compRot: 180, xMm: 108.0668, yMm: -74.93, net: 'P110' },
  { ref: 'H3', padNum: '18', compLayer: 1, compRot: 180, xMm: 110.6068, yMm: -74.93, net: 'P111' },
  { ref: 'H3', padNum: '17', compLayer: 1, compRot: 180, xMm: 113.1468, yMm: -74.93, net: 'P112' },
  { ref: 'H3', padNum: '16', compLayer: 1, compRot: 180, xMm: 115.6868, yMm: -74.93, net: 'P104' },
  { ref: 'LED1', padNum: '1', compLayer: 1, compRot: 90, xMm: 146.9161, yMm: -71.5137, net: 'GND' },
  { ref: 'LED1', padNum: '2', compLayer: 1, compRot: 90, xMm: 146.9111, yMm: -69.9135, net: '$1N2278' },
  { ref: 'X1', padNum: '1', compLayer: 1, compRot: 90, xMm: 140.5788, yMm: -70.7898, net: 'XCIN' },
  { ref: 'X1', padNum: '2', compLayer: 1, compRot: 90, xMm: 140.5788, yMm: -68.2396, net: 'XOUT' },
  { ref: 'X2', padNum: '1', compLayer: 1, compRot: 90, xMm: 141.4755, yMm: -66.2051, net: 'P213' },
  { ref: 'R8', padNum: '2', compLayer: 2, compRot: 180, xMm: 116.525, yMm: -68.072, net: 'MD' },
  { ref: 'R8', padNum: '1', compLayer: 2, compRot: 180, xMm: 117.3912, yMm: -68.072, net: '$1N2980' },
  { ref: 'C1', padNum: '2', compLayer: 2, compRot: 270, xMm: 112.1308, yMm: -71.5518, net: '+5V' },
  { ref: 'C1', padNum: '1', compLayer: 2, compRot: 270, xMm: 112.1308, yMm: -70.6882, net: 'GND' },
  { ref: 'C2', padNum: '2', compLayer: 2, compRot: 270, xMm: 113.6548, yMm: -71.5518, net: '+5V' },
  { ref: 'C2', padNum: '1', compLayer: 2, compRot: 270, xMm: 113.6548, yMm: -70.6882, net: 'GND' },
  { ref: 'C3', padNum: '2', compLayer: 2, compRot: 270, xMm: 121.5288, yMm: -71.5518, net: '3V3' },
  { ref: 'C3', padNum: '1', compLayer: 2, compRot: 270, xMm: 121.5288, yMm: -70.6882, net: 'GND' },
  { ref: 'C4', padNum: '2', compLayer: 2, compRot: 270, xMm: 120.0048, yMm: -71.5518, net: '3V3' },
  { ref: 'C4', padNum: '1', compLayer: 2, compRot: 270, xMm: 120.0048, yMm: -70.6882, net: 'GND' },
  { ref: 'C7', padNum: '2', compLayer: 2, compRot: 90, xMm: 132.8318, yMm: -70.6882, net: '3V3' },
  { ref: 'C7', padNum: '1', compLayer: 2, compRot: 90, xMm: 132.8318, yMm: -71.5518, net: 'GND' },
  { ref: 'C8', padNum: '2', compLayer: 2, compRot: 90, xMm: 135.2448, yMm: -70.6882, net: '3V3' },
  { ref: 'C8', padNum: '1', compLayer: 2, compRot: 90, xMm: 135.2448, yMm: -71.5518, net: 'GND' },
  { ref: 'C12', padNum: '2', compLayer: 2, compRot: 90, xMm: 132.8318, yMm: -63.4746, net: '3V3' },
  { ref: 'C12', padNum: '1', compLayer: 2, compRot: 90, xMm: 132.8318, yMm: -64.3382, net: 'GND' },
  { ref: 'C13', padNum: '2', compLayer: 2, compRot: 90, xMm: 127.6248, yMm: -63.4746, net: '3V3' },
  { ref: 'C13', padNum: '1', compLayer: 2, compRot: 90, xMm: 127.6248, yMm: -64.3382, net: 'GND' }
];

test('真实多板工程 RA6E2：拒绝盲选 pcbs[0] 与盲选原理图，并精确锁定 Schematic1 + PCB1', { skip: !HAS_REAL_REFS }, () => {
  assert.throws(
    () => loadProjectSnapshot(RA6E2_DIR),
    (err) => err instanceof GateExecutionError && err.code === 'AMBIGUOUS_PCB_SELECTION'
  );
  assert.throws(
    () => loadProjectSnapshot(RA6E2_DIR, { pcb: 'PCB1' }),
    (err) => err instanceof GateExecutionError && err.code === 'AMBIGUOUS_SCHEMATIC_SELECTION'
  );

  const snap = loadProjectSnapshot(RA6E2_DIR, { board: '地奇星RA6E2', pcb: 'PCB1' });
  assert.equal(snap.pcb.title, 'PCB1');
  assert.equal(snap.schematic.name, 'Schematic1');
  assert.equal(snap.sheets.length, 1);
  assert.equal(snap.sheets[0].uuid, 'e6a2528e624140759706b28dea1a71e6');
  assert.equal(snap.corruptLines.length, 0);
  assert.equal(snap.conflicts.length, 0);

  const geom = extractPcbPadsFromSnapshot(snap);
  assert.equal(geom.pads.length, 175);
  assert.equal(geom.pads.filter((p) => p.face === 'bottom').length, 39);
});

test('真实开发板 RA6E2 坐标校准：46 个双面+多角度独立焊盘与编辑器真值误差 <= 0.01 mm', { skip: !HAS_REAL_REFS }, () => {
  const snap = loadProjectSnapshot(RA6E2_DIR, { board: '地奇星RA6E2', pcb: 'PCB1' });
  const geom = extractPcbPadsFromSnapshot(snap);
  let maxErr = 0;

  for (const truth of RA6E2_LIVE_GROUND_TRUTH) {
    const off = geom.pads.find((p) => p.ref === truth.ref && p.padNum === truth.padNum);
    assert.ok(off, `离线快照应解析出焊盘 ${truth.ref}.${truth.padNum}`);
    const expectedFace = truth.compLayer === 2 ? 'bottom' : 'top';
    assert.ok(off.face === expectedFace || off.face === 'both', `${truth.ref}.${truth.padNum} face=${off.face}`);
    assert.equal(off.net, truth.net);
    const errMm = Math.hypot(off.xMm - truth.xMm, off.yMm - truth.yMm);
    if (errMm > maxErr) maxErr = errMm;
    assert.ok(
      errMm <= 0.01,
      `焊盘 ${truth.ref}.${truth.padNum} (rot=${truth.compRot}, layer=${truth.compLayer}) 误差 ${errMm.toFixed(5)} mm 超过 0.01 mm`
    );
  }
  assert.ok(maxErr <= 0.005, `最大实测中心误差应 < 0.005 mm，实际 ${maxErr.toFixed(5)} mm`);
});

test('真实千器件工业主板 H610：全量解析 6529 个焊盘且 0 冲突，含 45° 斜置与底层封装', { skip: !HAS_REAL_REFS }, () => {
  const snap = loadProjectSnapshot(H610_DIR);
  assert.equal(snap.corruptLines.length, 0);
  assert.equal(snap.conflicts.length, 0);
  assert.equal(snap.sheets.length, 34);

  const geom = extractPcbPadsFromSnapshot(snap);
  assert.equal(geom.pads.length, 6529);
  assert.ok(geom.components.size > 1000);
  assert.ok([...geom.components.values()].some((c) => c.face === 'bottom'));
  const pc152 = geom.components.get('PC152');
  assert.ok(pc152);
  assert.equal(pc152.angleDeg, 45);
});

test('自制教学 7 套 .eprj3 离线物理快照：baseline 去耦合格、case6 移远后精准超限', () => {
  const synthNet = normalizeNetlist({
    parts: [
      { ref: 'U1', name: 'ESP32-S3', pins: { 1: '3V3', 2: 'GND', 3: 'I2C_SDA', 4: 'I2C_SCL' }, pinNames: { 1: '3V3', 2: 'GND', 3: 'IO8_SDA', 4: 'IO9_SCL' } },
      { ref: 'C1', name: '100nF', value: '100nF', pins: { 1: '3V3', 2: 'GND' } }
    ]
  });
  const idx = indexNetlist(synthNet);
  const rule = {
    id: 'dec-c1',
    type: 'decoupling_distance',
    powerNet: '3V3',
    gndNet: 'GND',
    icPins: ['U1.1'],
    capRangeFarads: [4.7e-8, 1.0e-5],
    maxDistanceMm: 5.0,
    sameFaceOnly: true,
    metric: 'pad_center_distance'
  };

  for (const name of ['baseline', 'case1-layout-moved', 'case2-pins-swapped', 'case3-signals-shorted', 'case4-illegal-gpio22', 'case5-zero-ohm-bridge']) {
    const snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo', name));
    const geom = extractPcbPadsFromSnapshot(snap);
    assert.ok(geom.ok && geom.pads.length >= 14, `${name} 应解析出至少 14 个焊盘`);
    const res = evaluateDecouplingDistance(rule, synthNet, geom, idx);
    assert.equal(res.state, 'PASS', `${name} 去耦距离应 <= 5.0 mm`);
  }

  const farSnap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/case6-decoupling-far'));
  const farGeom = extractPcbPadsFromSnapshot(farSnap);
  const farRes = evaluateDecouplingDistance(rule, synthNet, farGeom, idx);
  assert.equal(farRes.state, 'FAIL');
  assert.ok(farRes.actual.checks[0].actualMm > 15.0);
});
