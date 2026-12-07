import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizeNetlist } from '../src/netlist.mjs';
import { evaluateContract } from '../src/checker.mjs';
import { ContractValidationError, loadContract, parseContractText } from '../src/contract.mjs';
import { evaluateFirmwareSync, parseFirmwarePins } from '../src/firmware.mjs';
import { evaluateSchPcbSync } from '../src/pcb-sync.mjs';
import {
  buildOfflineProvenanceManifest,
  canonicalizeRecordId,
  loadProjectSnapshot,
  parseAndMergeLogFile,
  selectTargetBoardAndPcb,
  verifyOfflinePairManifest
} from '../src/snapshot.mjs';
import { resolveDeviceModel } from '../src/device-models.mjs';
import { extractPcbPadsFromSnapshot } from '../src/pcb-physics.mjs';
import { parseCapacitanceFarads, parsePopulation, parseResistanceOhms } from '../src/units.mjs';
import { parseYaml, YamlParseError } from '../src/yaml-lite.mjs';
import { EXIT_ERROR, EXIT_PASS, EXIT_UNKNOWN, EXIT_VIOLATION, GateExecutionError } from '../src/gate.mjs';

const CLI_ENTRY = path.resolve('bin/lceda-contract.mjs');

function mkNetlist(parts) {
  return normalizeNetlist({ parts });
}

function mkBaseParts(extra = []) {
  return [
    {
      ref: 'U1',
      name: 'ESP32-S3',
      value: 'ESP32-S3-MINI-1',
      pins: { 1: '3V3', 2: 'GND', 3: 'I2C_SDA', 4: 'I2C_SCL' },
      pinNames: { 1: '3V3', 2: 'GND', 3: 'IO8_SDA', 4: 'IO9_SCL' }
    },
    {
      ref: 'U2',
      name: 'BME280',
      value: 'BME280',
      pins: { 1: '3V3', 2: 'GND', 3: 'I2C_SDA', 4: 'I2C_SCL' },
      pinNames: { 1: 'VCC', 2: 'GND', 3: 'SDA', 4: 'SCL' }
    },
    { ref: 'R1', name: '4k7', value: '4k7', pins: { 1: '3V3', 2: 'I2C_SDA' } },
    { ref: 'R2', name: '4k7', value: '4k7', pins: { 1: '3V3', 2: 'I2C_SCL' } },
    { ref: 'C1', name: '100nF', value: '100nF', pins: { 1: '3V3', 2: 'GND' } },
    ...extra
  ];
}

function mkGeom(pads, pcbName = 'TEST_PCB') {
  const enriched = pads.map((p) => ({
    ...p,
    netSource: p.netSource ?? (p.net ? 'exact' : 'missing')
  }));
  return { ok: true, pcbUuid: 'pcb1', pcbName, pads: enriched, components: new Map() };
}

function tempFile(dir, name, content) {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
  return p;
}

const corpusTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lceda-golden-corpus-'));

// Build frozen test cases: each declares expected { kind: 'PASS'|'VIOLATION'|'UNKNOWN'|'ERROR', exitCode, check }
const CASES = [
  // ---- A. Firmware Sync & Chip Datasheet Legality (10 cases) ----
  {
    id: 'GC-01-fw-s3-legal-io8-io9-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw1.h', '// @mcu ESP32-S3\n#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-02-fw-s3-illegal-gpio22-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => r.results.some((x) => x.type === 'firmware-device-model' && x.state === 'FAIL' && /GPIO22/i.test(x.reason)),
    run() {
      const parts = mkBaseParts();
      parts[0].pinNames[4] = 'IO22_SCL';
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins_s3_gpio22.h'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1', mcuModel: 'ESP32-S3' });
    }
  },
  {
    id: 'GC-03-fw-s3-illegal-gpio25-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => r.results.some((x) => x.type === 'firmware-device-model' && x.state === 'FAIL'),
    run() {
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw3.h', '// @mcu ESP32-S3\n#define SPI_CS_PIN 25\n'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-04-fw-classic-esp32-gpio22-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const parts = [{ ref: 'U1', name: 'ESP32', pins: { 1: 'I2C_SDA', 2: 'I2C_SCL' }, pinNames: { 1: 'IO21', 2: 'IO22' } }];
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw4.h', '// @mcu ESP32\n#define I2C_SDA_PIN 21\n#define I2C_SCL_PIN 22\n'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-05-fw-substring-backup-no-false-green-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => r.results.some((x) => x.state === 'FAIL' && /软硬不一致/.test(x.reason)),
    run() {
      const parts = mkBaseParts();
      parts[0].pins[3] = 'I2C_SDA_BACKUP';
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw5.h', '#define I2C_SDA_PIN 8\n'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-06-fw-explicit-signalmap-override-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const parts = mkBaseParts();
      parts[0].pins[3] = 'I2C_SDA_BACKUP';
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw6.h', '#define I2C_SDA_PIN 8\n'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1', signalMap: { I2C_SDA: 'I2C_SDA_BACKUP' } });
    }
  },
  {
    id: 'GC-07-fw-zero-bindings-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'EMPTY_FIRMWARE_BINDINGS',
    run() {
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw7_empty.h', '// nothing useful\n#define VERSION_MAJOR 1\n'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-08-fw-ambiguous-pin-name-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    assertRule: (r) => r.results.some((x) => x.state === 'UNKNOWN'),
    run() {
      const parts = [{
        ref: 'U1', name: 'STM32F103',
        pins: { 10: 'I2C_SDA', 11: 'UART_TX' },
        pinNames: { 10: 'PA8/TIM1_CH1', 11: 'USART_PA8_ALT' }
      }];
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw8.h', '#define I2C_SDA_PIN PA8\n'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-09-fw-ioc-mismatch-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const ioc = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/stm32_demo.ioc'));
      const parts = [{ ref: 'U1', name: 'STM32F103C8T6', pins: { 42: 'I2C_SDA', 43: 'I2C_SCL', 30: 'USART1_TX' }, pinNames: { 42: 'PB6', 43: 'PB7', 30: 'PA9' } }];
      return evaluateFirmwareSync(mkNetlist(parts), ioc, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-10-fw-empty-netlist-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'EMPTY_NETLIST',
    run() {
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h'));
      return evaluateFirmwareSync(normalizeNetlist({ parts: [] }), fw, { mcuRef: 'U1' });
    }
  },

  // ---- B. Connected / Isolated / Required & Pin Ambiguity / Multi-Unit Conflicts (10 cases) ----
  {
    id: 'GC-11-core-contract-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const { contract } = loadContract('examples/esp32-i2c-demo/contract.json');
      return evaluateContract(mkNetlist(mkBaseParts()), contract);
    }
  },
  {
    id: 'GC-12-connected-wrong-netname-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'c1', type: 'connected', expectedNet: 'I2C_SDA_ALT', endpoints: ['U1.3', 'U2.3'] }]
      });
    }
  },
  {
    id: 'GC-13-connected-floating-pin-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = mkBaseParts();
      parts[1].pins[3] = '';
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'c1', type: 'connected', endpoints: ['U1.3', 'U2.3'] }]
      });
    }
  },
  {
    id: 'GC-14-connected-missing-part-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'c1', type: 'connected', endpoints: ['U1.3', 'U99.1'] }]
      });
    }
  },
  {
    id: 'GC-15-connected-ambiguous-pin-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const parts = [{ ref: 'U1', name: 'CHIP', pins: { 1: 'VCC', 2: 'VCC' }, pinNames: { 1: 'VDD_IO', 2: 'VDD_CORE' } }];
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'c1', type: 'connected', endpoints: ['U1:VDD'] }]
      });
    }
  },
  {
    id: 'GC-16-isolated-ambiguous-pin-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const parts = [{ ref: 'U1', name: 'CHIP', pins: { 1: 'A', 2: 'B', 3: 'C' }, pinNames: { 1: 'GPIO0_A', 2: 'GPIO0_B', 3: 'GND' } }];
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'i1', type: 'isolated', groupA: ['U1:GPIO0'], groupB: ['U1:GND'] }]
      });
    }
  },
  {
    id: 'GC-17-multi-unit-pin-conflict-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => r.results.some((x) => x.type === 'netlist-integrity' && x.state === 'FAIL'),
    run() {
      const net = normalizeNetlist({
        components: {
          a: { props: { Designator: 'U1' }, pinInfoMap: { 1: { net: '3V3' } } },
          b: { props: { Designator: 'U1' }, pinInfoMap: { 1: { net: 'GND' } } }
        }
      });
      return evaluateContract(net, { rules: [{ id: 'req', type: 'required', refs: ['U1'] }] });
    }
  },
  {
    id: 'GC-18-pcb-sync-dual-empty-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'EMPTY_NETLIST_PAIR',
    run() {
      return evaluateSchPcbSync(normalizeNetlist({ parts: [] }), normalizeNetlist({ parts: [] }));
    }
  },
  {
    id: 'GC-19-pcb-sync-missing-pcb-part-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const sch = mkNetlist(mkBaseParts());
      const pcb = mkNetlist(mkBaseParts().slice(0, 4));
      return evaluateSchPcbSync(sch, pcb);
    }
  },
  {
    id: 'GC-20-pcb-sync-orphan-pcb-part-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const sch = mkNetlist(mkBaseParts());
      const pcb = mkNetlist(mkBaseParts([{ ref: 'R99', name: '0R', pins: { 1: 'A', 2: 'B' } }]));
      return evaluateSchPcbSync(sch, pcb);
    }
  },

  // ---- C. YAML & Dimensional Units Parser Boundaries (9 cases) ----
  {
    id: 'GC-21-yaml-valid-nested-flow-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const { contract } = loadContract('examples/esp32-i2c-demo/contract-advanced.yaml');
      const parts = mkBaseParts();
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 3.556, yMm: 7.366 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e15', face: 'top', net: '3V3', xMm: 5.396, yMm: 8.636 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e14', face: 'top', net: 'GND', xMm: 6.796, yMm: 8.636 }
      ]);
      return evaluateContract(mkNetlist(parts), contract, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-22-yaml-reject-tabs-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      return parseContractText('schemaVersion: "1.1"\nrules:\n\t- id: a\n', '.yaml', 'tab.yaml');
    }
  },
  {
    id: 'GC-23-yaml-reject-anchor-alias-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      return parseContractText('schemaVersion: "1.1"\nbase: &b\n  type: required\nrules: [*b]\n', '.yaml', 'anchor.yaml');
    }
  },
  {
    id: 'GC-24-yaml-reject-block-scalar-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      return parseContractText('schemaVersion: "1.1"\ndesc: |\n  hello\nrules: []\n', '.yaml', 'block.yaml');
    }
  },
  {
    id: 'GC-25-units-resistance-never-defaults-zero-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      assert.equal(parseResistanceOhms('0R'), 0);
      assert.equal(parseResistanceOhms('22R'), 22);
      assert.equal(parseResistanceOhms('4k7'), 4700);
      assert.equal(parseResistanceOhms('1M5'), 1500000);
      assert.equal(parseResistanceOhms('TBD'), null);
      assert.ok(Math.abs(parseCapacitanceFarads('100nF') - 1e-7) < 1e-12);
      assert.ok(Math.abs(parseCapacitanceFarads('4u7') - 4.7e-6) < 1e-11);
      assert.equal(parsePopulation({ Value: 'DNP' }), 'DNP');
      assert.equal(parsePopulation({ Mounted: 'TBD' }), 'UNKNOWN');
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'SIG_A', 2: 'SIG_B' } },
        { ref: 'R99', name: 'TBD', value: 'TBD', pins: { 1: 'SIG_A', 2: 'SIG_B' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'iso', type: 'must_not_reach', groupA: ['U1.1'], groupB: ['U1.2'] }]
      });
    }
  },
  {
    id: 'GC-26-yaml-unknown-rule-type-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      return parseContractText('rules:\n  - id: bad\n    type: magic_ai_guess\n', '.yaml', 'badtype.yaml');
    }
  },
  {
    id: 'GC-27-yaml-duplicate-rule-id-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      return parseContractText('rules:\n  - id: r1\n    type: required\n    refs: [U1]\n  - id: r1\n    type: required\n    refs: [U2]\n', '.yaml', 'dup.yaml');
    }
  },
  {
    id: 'GC-28-yaml-comments-quoted-hash-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const parsed = parseYaml('name: "hash # inside" # trailing comment\nrules: [1, 2, true, null]\n');
      assert.equal(parsed.name, 'hash # inside');
      assert.deepEqual(parsed.rules, [1, 2, true, null]);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-29-json-bom-contract-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const c = parseContractText('\uFEFF{"rules":[{"id":"req","type":"required","refs":["U1"]}]}', '.json', 'bom.json');
      return evaluateContract(mkNetlist(mkBaseParts()), c);
    }
  },

  // ---- D. Topology (`must_reach_via` & `must_not_reach` & Resistor Arrays) (14 cases) ----
  {
    id: 'GC-30-via-22r-series-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'SPI_CLK_MCU' } },
        { ref: 'R17', value: '22R', pins: { 1: 'SPI_CLK_MCU', 2: 'SPI_CLK_FLASH' } },
        { ref: 'U2', pins: { 6: 'SPI_CLK_FLASH' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'spi', type: 'must_reach_via', from: 'U1.1', to: 'U2.6', via: [{ kind: 'resistor', ohmsRange: [15, 33] }] }]
      });
    }
  },
  {
    id: 'GC-31-via-dnp-series-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'SPI_CLK_MCU' } },
        { ref: 'R17', value: '22R', props: { Population: 'DNP' }, pins: { 1: 'SPI_CLK_MCU', 2: 'SPI_CLK_FLASH' } },
        { ref: 'U2', pins: { 6: 'SPI_CLK_FLASH' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'spi', type: 'must_reach_via', from: 'U1.1', to: 'U2.6', via: [{ ref: 'R17', ohmsRange: [15, 33] }] }]
      });
    }
  },
  {
    id: 'GC-32-via-out-of-range-resistor-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'SPI_CLK_MCU' } },
        { ref: 'R17', value: '10k', pins: { 1: 'SPI_CLK_MCU', 2: 'SPI_CLK_FLASH' } },
        { ref: 'U2', pins: { 6: 'SPI_CLK_FLASH' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'spi', type: 'must_reach_via', from: 'U1.1', to: 'U2.6', via: [{ ohmsRange: [15, 33] }] }]
      });
    }
  },
  {
    id: 'GC-33-via-bypass-same-net-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /旁路/.test(r.results[0].reason),
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'SPI_CLK' } },
        { ref: 'R17', value: '22R', pins: { 1: 'SPI_CLK_AUX', 2: 'SPI_CLK' } },
        { ref: 'R18', value: '0R', pins: { 1: 'SPI_CLK', 2: 'SPI_CLK_AUX' } },
        { ref: 'U2', pins: { 6: 'SPI_CLK' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'spi', type: 'must_reach_via', from: 'U1.1', to: 'U2.6', via: [{ ref: 'R17', ohmsRange: [15, 33] }], forbidBypass: true }]
      });
    }
  },
  {
    id: 'GC-34-via-bypass-0r-jumper-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /旁路/.test(r.results[0].reason),
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'CLK_IN' } },
        { ref: 'R17', value: '22R', pins: { 1: 'CLK_IN', 2: 'CLK_OUT' } },
        { ref: 'R98', value: '0R', pins: { 1: 'CLK_IN', 2: 'CLK_OUT' } },
        { ref: 'U2', pins: { 6: 'CLK_OUT' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'spi', type: 'must_reach_via', from: 'U1.1', to: 'U2.6', via: [{ ref: 'R17', ohmsRange: [15, 33] }], forbidBypass: true }]
      });
    }
  },
  {
    id: 'GC-35-via-allow-bypass-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'CLK_IN' } },
        { ref: 'R17', value: '22R', pins: { 1: 'CLK_IN', 2: 'CLK_OUT' } },
        { ref: 'R98', value: '0R', pins: { 1: 'CLK_IN', 2: 'CLK_OUT' } },
        { ref: 'U2', pins: { 6: 'CLK_OUT' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'spi', type: 'must_reach_via', from: 'U1.1', to: 'U2.6', via: [{ ref: 'R17', ohmsRange: [15, 33] }], forbidBypass: false }]
      });
    }
  },
  {
    id: 'GC-36-via-2step-chain-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'N1' } },
        { ref: 'R10', value: '22R', pins: { 1: 'N1', 2: 'N2' } },
        { ref: 'FB1', value: '0R', pins: { 1: 'N2', 2: 'N3' } },
        { ref: 'U2', pins: { 1: 'N3' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'chain', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ kind: 'resistor', ohmsRange: [10, 30] }, { kind: 'inductor' }] }]
      });
    }
  },
  {
    id: 'GC-37-via-resistor-array-channel-pass-no-cross',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'D0', 2: 'D1' } },
        {
          ref: 'RN1',
          value: '33R',
          channels: [[1, 8], [2, 7], [3, 6], [4, 5]],
          pins: { 1: 'D0', 8: 'D0_R', 2: 'D1', 7: 'D1_R', 3: 'NC1', 6: 'NC2', 4: 'NC3', 5: 'NC4' }
        },
        { ref: 'U2', pins: { 1: 'D0_R', 2: 'D1_R' } }
      ]);
      return evaluateContract(net, {
        rules: [
          { id: 'ch1', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ ref: 'RN1', ohmsRange: [25, 40] }] },
          { id: 'iso-ch', type: 'must_not_reach', groupA: ['U1.1'], groupB: ['U2.2'] }
        ]
      });
    }
  },
  {
    id: 'GC-38-via-budget-exhausted-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'N0' } },
        { ref: 'R1', value: '0R', pins: { 1: 'N0', 2: 'N1' } },
        { ref: 'R2', value: '0R', pins: { 1: 'N1', 2: 'N2' } },
        { ref: 'R3', value: '22R', pins: { 1: 'N2', 2: 'N3' } },
        { ref: 'U2', pins: { 1: 'N3' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'lim', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ ref: 'R3' }], maxHops: 3 }]
      });
    }
  },
  {
    id: 'GC-39-not-reach-0r-bridge-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /R99\(0Ω\)/.test(r.results[0].reason),
    run() {
      const parts = mkBaseParts([{ ref: 'R99', name: '0R', value: '0R', pins: { 1: 'I2C_SDA', 2: 'I2C_SCL' } }]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1:IO8_SDA'], groupB: ['U1:IO9_SCL'], maxBridgeOhms: 1.0 }]
      });
    }
  },
  {
    id: 'GC-40-not-reach-4k7-pullups-on-3v3-do-not-bridge-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1:IO8_SDA'], groupB: ['U1:IO9_SCL'], maxBridgeOhms: 1.0, rails: ['3V3', 'GND'] }]
      });
    }
  },
  {
    id: 'GC-41-not-reach-dnp-0r-bridge-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const parts = mkBaseParts([{ ref: 'R99', name: '0R', value: '0R', props: { Population: 'DNP' }, pins: { 1: 'I2C_SDA', 2: 'I2C_SCL' } }]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1:IO8_SDA'], groupB: ['U1:IO9_SCL'], maxBridgeOhms: 1.0 }]
      });
    }
  },
  {
    id: 'GC-42-not-reach-2hop-unknown-bridge-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const parts = mkBaseParts([
        { ref: 'R98', name: '0R', value: '0R', pins: { 1: 'I2C_SDA', 2: 'MID_NET' } },
        { ref: 'R99', name: 'TBD', value: 'TBD', pins: { 1: 'MID_NET', 2: 'I2C_SCL' } }
      ]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1:IO8_SDA'], groupB: ['U1:IO9_SCL'], maxBridgeOhms: 1.0 }]
      });
    }
  },
  {
    id: 'GC-43-not-reach-capacitor-dc-isolated-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const parts = mkBaseParts([{ ref: 'C99', name: '100nF', value: '100nF', pins: { 1: 'I2C_SDA', 2: 'I2C_SCL' } }]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1:IO8_SDA'], groupB: ['U1:IO9_SCL'], maxBridgeOhms: 1.0 }]
      });
    }
  },

  // ---- E. Cross-Voltage Domain & Datasheet Models (7 cases) ----
  {
    id: 'GC-44-vdomain-3v3-safe-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.135, 3.465] }, endpoints: ['U1:IO8_SDA', 'U2:SDA'] }]
      });
    }
  },
  {
    id: 'GC-45-vdomain-5v-pullup-bme280-absmax-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /绝对最大/.test(r.results[0].reason),
    run() {
      const parts = mkBaseParts();
      parts[2].pins[1] = '5V';
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.135, 3.465], '5V': [4.75, 5.25] }, endpoints: ['U2:SDA'] }]
      });
    }
  },
  {
    id: 'GC-46-vdomain-3v8-exceeds-operating-max-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /工作电压|跨域上拉/.test(r.results[0].reason),
    run() {
      const parts = mkBaseParts();
      parts[2].pins[1] = 'VDD_3V8';
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.135, 3.465], VDD_3V8: [3.7, 3.8] }, endpoints: ['U2:SDA'] }]
      });
    }
  },
  {
    id: 'GC-47-vdomain-stm32-ft-pin-pb6-5v-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'STM32F103C8T6', pins: { 1: '3V3', 42: 'I2C_SCL' }, pinNames: { 1: 'VDD', 42: 'PB6' } },
        { ref: 'R1', name: '4k7', pins: { 1: '5V', 2: 'I2C_SCL' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.0, 3.6], '5V': [4.75, 5.25] }, endpoints: ['U1:PB6'] }]
      });
    }
  },
  {
    id: 'GC-48-vdomain-stm32-non-ft-pin-pa0-5v-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'STM32F103C8T6', pins: { 10: 'SIG_IN' }, pinNames: { 10: 'PA0' } },
        { ref: 'R1', name: '4k7', pins: { 1: '5V', 2: 'SIG_IN' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '5V': [4.75, 5.25] }, endpoints: ['U1:PA0'] }]
      });
    }
  },
  {
    id: 'GC-49-vdomain-unknown-chip-model-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        { ref: 'U9', name: 'MYSTERY_SENSOR_XYZ', pins: { 1: 'I2C_SDA' }, pinNames: { 1: 'SDA' } },
        { ref: 'R1', name: '4k7', pins: { 1: '3V3', 2: 'I2C_SDA' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.135, 3.465] }, endpoints: ['U9:SDA'] }]
      });
    }
  },
  {
    id: 'GC-50-vdomain-missing-rail-info-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { OTHER_RAIL: [1.7, 1.9] }, endpoints: ['U2:SDA'] }]
      });
    }
  },

  // ---- F. Snapshot Eventual Consistency & Selection Strictness (9 cases) ----
  {
    id: 'GC-51-snapshot-tuple-id-no-comma-collision-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const a = canonicalizeRecordId('["PAD_NET","c1","1","e1"]');
      const b = canonicalizeRecordId('PAD_NET,c1,1,e1');
      assert.notEqual(a.key, b.key);
      assert.deepEqual(a.tuple, ['PAD_NET', 'c1', '1', 'e1']);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-52-snapshot-deleted-higher-ticket-wins-over-old-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const logText = [
        '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","client":"cA","uuid":"p1"}|',
        '{"type":"COMPONENT","ticket":10,"id":"k1"}||{"x":100,"y":200}|',
        '{"type":"COMPONENT","ticket":20,"id":"k1"}||""|',
        '{"type":"PAD_NET","ticket":5,"id":["PAD_NET","k1","1","e1"]}|||'
      ].join('\n');
      const parsed = parseAndMergeLogFile(logText, 'test.epcb2');
      assert.equal(parsed.corruptLines.length, 0);
      assert.equal(parsed.conflicts.length, 0);
      assert.equal(parsed.segments[0].liveRecords.some((r) => r.canonicalId === '"k1"'), false);
      assert.equal(parsed.segments[0].liveRecords.some((r) => r.type === 'PAD_NET' && r.payloadKind === 'empty'), true);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-53-snapshot-ticket-tie-smaller-client-wins-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const logText = [
        '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","client":"cZ","uuid":"p1"}|',
        '{"type":"COMPONENT","ticket":50,"id":"k1"}||{"x":999}|',
        '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","client":"cA","uuid":"p1"}|',
        '{"type":"COMPONENT","ticket":50,"id":"k1"}||{"x":111}|'
      ].join('\n');
      const parsed = parseAndMergeLogFile(logText, 'tie.epcb2');
      assert.equal(parsed.conflicts.length, 0);
      assert.equal(parsed.segments.length, 1);
      const comp = parsed.segments[0].liveRecords.find((r) => r.type === 'COMPONENT');
      assert.equal(comp.data.x, 111);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-54-snapshot-same-ticket-same-client-conflict-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'SNAPSHOT_EVENTUAL_CONFLICT',
    run() {
      const d = path.join(corpusTmp, 'proj_conflict');
      fs.mkdirSync(path.join(d, 'pcb'), { recursive: true });
      fs.writeFileSync(path.join(d, 'demo.eprj3'), JSON.stringify({ name: 'c', profile: { boards: {}, pcbs: {}, schematics: {}, sheets: {} } }));
      fs.writeFileSync(path.join(d, 'pcb/PCB1.epcb2'), [
        '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","client":"cA","uuid":"p1"}|',
        '{"type":"COMPONENT","ticket":10,"id":"k1"}||{"x":100}|',
        '{"type":"COMPONENT","ticket":10,"id":"k1"}||{"x":200}|'
      ].join('\n'));
      return loadProjectSnapshot(d);
    }
  },
  {
    id: 'GC-55-snapshot-corrupt-json-line-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'SNAPSHOT_CORRUPT_RECORD',
    run() {
      const d = path.join(corpusTmp, 'proj_corrupt');
      fs.mkdirSync(path.join(d, 'pcb'), { recursive: true });
      fs.writeFileSync(path.join(d, 'demo.eprj3'), JSON.stringify({ name: 'c', profile: { boards: {}, pcbs: {}, schematics: {}, sheets: {} } }));
      fs.writeFileSync(path.join(d, 'pcb/PCB1.epcb2'), '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","uuid":"p1"}|\n{BROKEN_JSON\n');
      return loadProjectSnapshot(d);
    }
  },
  {
    id: 'GC-56-snapshot-multi-pcb-no-flag-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'AMBIGUOUS_PCB_SELECTION',
    run() {
      return selectTargetBoardAndPcb({
        boards: { b1: { uuid: 'b1', title: 'B1' } },
        pcbs: { p1: { uuid: 'p1', title: 'PCB_A', board: 'b1' }, p2: { uuid: 'p2', title: 'PCB_B', board: 'b1' } },
        schematics: { s1: { uuid: 's1', name: 'Sch1', board: 'b1' } },
        sheets: { sh1: { uuid: 'sh1', title: 'P1', schematic_uuid: 's1' } }
      });
    }
  },
  {
    id: 'GC-57-snapshot-multi-schematic-no-flag-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'AMBIGUOUS_SCHEMATIC_SELECTION',
    run() {
      return selectTargetBoardAndPcb({
        boards: { b1: { uuid: 'b1', title: 'B1' }, b2: { uuid: 'b2', title: 'B2' } },
        pcbs: { p1: { uuid: 'p1', title: 'PCB1', board: '' } },
        schematics: { s1: { uuid: 's1', name: 'Sch1', board: 'b1' }, s2: { uuid: 's2', name: 'Sch2', board: 'b2' } },
        sheets: { sh1: { uuid: 'sh1', title: 'P1', schematic_uuid: 's1' }, sh2: { uuid: 'sh2', title: 'P1', schematic_uuid: 's2' } }
      });
    }
  },
  {
    id: 'GC-58-snapshot-target-pcb-not-found-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'TARGET_PCB_NOT_FOUND',
    run() {
      return selectTargetBoardAndPcb({ pcbs: { p1: { uuid: 'p1', title: 'PCB1' } } }, { pcb: 'NON_EXISTENT' });
    }
  },
  {
    id: 'GC-59-snapshot-empty-profile-synthetic-pcb-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const sel = selectTargetBoardAndPcb({
        boards: { b1: { uuid: 'b1', title: 'Board1' } },
        pcbs: { p1: { uuid: 'p1', title: 'PCB1', board: 'b1' } },
        schematics: { s1: { uuid: 's1', name: 'Sch1', board: 'b1' } },
        sheets: { sh1: { uuid: 'sh1', title: 'P1', schematic_uuid: 's1' } }
      });
      assert.equal(sel.pcb.title, 'PCB1');
      assert.equal(sel.sheets[0].uuid, 'sh1');
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },

  // ---- G. PCB Physical Decoupling, Mirroring, Thresholds & Contradictions (11 cases) ----
  {
    id: 'GC-60-phys-threshold-just-under-495mm-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 4.95, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 6.0, yMm: 0 }
      ]);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-61-phys-threshold-just-over-505mm-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 5.05, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 6.0, yMm: 0 }
      ]);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-62-phys-multi-vdd-second-pin-far-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = [
        { ref: 'U1', name: 'MCU', pins: { 1: '3V3', 20: '3V3', 2: 'GND' } },
        { ref: 'C1', name: '100nF', pins: { 1: '3V3', 2: 'GND' } }
      ];
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'U1', padNum: '20', padId: 'U1.20#e20', face: 'top', net: '3V3', xMm: 12.0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 1.0, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 1.0, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1', 'U1.20'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-63-phys-same-face-rejects-bottom-cap-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'bottom', net: '3V3', xMm: 0.5, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'bottom', net: 'GND', xMm: 0.5, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0, sameFaceOnly: true }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-64-phys-opposite-face-allowed-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'bottom', net: '3V3', xMm: 0.5, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'bottom', net: 'GND', xMm: 0.5, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0, sameFaceOnly: false }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-65-phys-allow-shared-cap-false-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = [
        { ref: 'U1', name: 'MCU', pins: { 1: '3V3', 20: '3V3', 2: 'GND' } },
        { ref: 'C1', name: '100nF', pins: { 1: '3V3', 2: 'GND' } }
      ];
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'U1', padNum: '20', padId: 'U1.20#e20', face: 'top', net: '3V3', xMm: 2.0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 1.0, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 1.0, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1', 'U1.20'], maxDistanceMm: 5.0, allowSharedCap: false }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-66-phys-unsupported-copper-trace-metric-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 1.0, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 1.0, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0, metric: 'copper_trace_length' }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-67-phys-missing-geom-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: null });
    }
  },
  {
    id: 'GC-68-phys-sch-pcb-pad-net-contradiction-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /跨链核对冲突/.test(r.results[0].reason),
    run() {
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: 'GND', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 1.0, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 1.0, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-69-phys-bottom-face-affine-mirror-and-origin-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      // Synthetic minimal snapshot verifying non-zero footprint canvas origin (10,20) + bottom M_y + 90deg CCW rotation:
      // local pad (110, 50) - origin (10, 20) = (100, 30) -> M_y (100, -30) -> rot 90deg CCW (30, 100) + comp (1000, 2000) = (1030, 2100) mil
      const snap = {
        pcb: { title: 'SYNTH', uuid: 'pcb_s' },
        pcbSegment: {
          uuid: 'pcb_s',
          liveRecords: [
            { type: 'ATTR', data: { parentId: 'comp1', key: 'Designator', value: 'C1' } },
            { type: 'ATTR', data: { parentId: 'comp1', key: 'Footprint', value: 'fp1' } },
            { type: 'COMPONENT', rawId: 'comp1', data: { layerId: 2, angle: 90, x: 1000, y: 2000 } },
            { type: 'PAD_NET', idTuple: ['PAD_NET', 'comp1', '1', 'p1'], data: { padNet: '3V3' } }
          ]
        },
        segmentsByUuid: new Map([[
          'fp1',
          {
            uuid: 'fp1',
            docType: 'FOOTPRINT',
            canvas: { originX: 10, originY: 20 },
            liveRecords: [{ type: 'PAD', rawId: 'p1', data: { num: '1', centerX: 110, centerY: 50, layerId: 1 } }]
          }
        ]])
      };
      const geom = extractPcbPadsFromSnapshot(snap);
      const pad = geom.pads[0];
      assert.equal(pad.face, 'bottom');
      assert.equal(pad.net, '3V3');
      assert.ok(Math.abs(pad.xMil - 1030) < 1e-6);
      assert.ok(Math.abs(pad.yMil - 2100) < 1e-6);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-70-phys-dnp-cap-ignored-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = mkBaseParts();
      parts[4].props = { Population: 'DNP' };
      parts[4].population = 'DNP';
      const geom = mkGeom([
        { ref: 'U1', padNum: '1', padId: 'U1.1#e1', face: 'top', net: '3V3', xMm: 0, yMm: 0 },
        { ref: 'C1', padNum: '1', padId: 'C1.1#e2', face: 'top', net: '3V3', xMm: 1.0, yMm: 0 },
        { ref: 'C1', padNum: '2', padId: 'C1.2#e3', face: 'top', net: 'GND', xMm: 1.0, yMm: 1.0 }
      ]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-71-isolated-same-net-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = mkBaseParts();
      parts[0].pins[4] = 'I2C_SDA';
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'iso', type: 'isolated', groupA: ['U1.3'], groupB: ['U1.4'] }]
      });
    }
  },
  {
    id: 'GC-72-required-missing-ref-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'req', type: 'required', refs: ['U1', 'U99'] }]
      });
    }
  },
  {
    id: 'GC-73-required-floating-endpoint-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = mkBaseParts();
      parts[1].pins[4] = '';
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'req', type: 'required', refs: ['U2'], endpoints: ['U2:SCL'], mustBeConnected: true }]
      });
    }
  },
  {
    id: 'GC-74-fw-missing-mcu-ref-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U99' });
    }
  },
  {
    id: 'GC-75-fw-floating-mcu-pin-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const parts = mkBaseParts();
      parts[0].pins[3] = '';
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-76-fw-shorted-signals-isolation-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => r.results.some((x) => x.type === 'firmware-isolation' && x.state === 'FAIL'),
    run() {
      const parts = mkBaseParts();
      parts[0].pins[4] = 'I2C_SDA';
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h'));
      return evaluateFirmwareSync(mkNetlist(parts), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-77-pcb-sync-pad-net-mismatch-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const sch = mkNetlist(mkBaseParts());
      const pcbParts = mkBaseParts();
      pcbParts[1].pins[3] = 'I2C_SCL';
      pcbParts[1].pins[4] = 'I2C_SDA';
      return evaluateSchPcbSync(sch, mkNetlist(pcbParts));
    }
  },
  {
    id: 'GC-78-via-missing-target-endpoint-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'v', type: 'must_reach_via', from: 'U1.3', to: 'U99.1', via: [{ kind: 'resistor' }] }]
      });
    }
  },
  {
    id: 'GC-79-not-reach-multi-hop-0r-bridge-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /R98\(0Ω\)/.test(r.results[0].reason) && /R99\(0Ω\)/.test(r.results[0].reason),
    run() {
      const parts = mkBaseParts([
        { ref: 'R98', name: '0R', value: '0R', pins: { 1: 'I2C_SDA', 2: 'MID_BRIDGE' } },
        { ref: 'R99', name: '0R', value: '0R', pins: { 1: 'MID_BRIDGE', 2: 'I2C_SCL' } }
      ]);
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1.3'], groupB: ['U1.4'], maxBridgeOhms: 1.0 }]
      });
    }
  },
  {
    id: 'GC-80-vdomain-direct-pin-overvoltage-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /绝对最大/.test(r.results[0].reason),
    run() {
      const parts = mkBaseParts();
      parts[1].pins[1] = '5V';
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '5V': [4.75, 5.25] }, endpoints: ['U2.1'] }]
      });
    }
  },

  // ---- H. Round 2 Astra Counterexample Regressions (P0-1..6 & Boundaries) (18 cases) ----
  {
    id: 'GC-81-p01-baseline-without-pad-net-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    assertRule: (r) => r.results.some((x) => x.id === 'phys-decoupling-c1' && x.state === 'UNKNOWN' && /PAD_NET/.test(x.reason)),
    run() {
      const copyDir = path.join(corpusTmp, 'baseline_no_padnet');
      fs.cpSync(path.resolve('examples/esp32-i2c-demo/baseline'), copyDir, { recursive: true });
      const epcbPath = path.join(copyDir, 'pcb/PCB1.epcb2');
      const stripped = fs.readFileSync(epcbPath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => !l.includes('"type":"PAD_NET"'))
        .join('\n');
      fs.writeFileSync(epcbPath, stripped, 'utf8');
      const snap = loadProjectSnapshot(copyDir);
      const geom = extractPcbPadsFromSnapshot(snap);
      const { contract } = loadContract('examples/esp32-i2c-demo/contract-advanced.yaml');
      return evaluateContract(mkNetlist(mkBaseParts()), contract, { pcbGeom: geom, snapshot: snap });
    }
  },
  {
    id: 'GC-82-p01-multi-pad-pin-cannot-borrow-first-pad-net-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const snap = {
        pcb: { title: 'MULTI_PAD', uuid: 'p_mp' },
        pcbSegment: {
          uuid: 'p_mp',
          liveRecords: [
            { type: 'ATTR', data: { parentId: 'cu1', key: 'Designator', value: 'U1' } },
            { type: 'ATTR', data: { parentId: 'cu1', key: 'Footprint', value: 'fp_u1' } },
            { type: 'COMPONENT', rawId: 'cu1', data: { layerId: 1, angle: 0, x: 0, y: 0 } },
            { type: 'PAD_NET', idTuple: ['PAD_NET', 'cu1', '1'], data: { padNet: '3V3' } },
            { type: 'ATTR', data: { parentId: 'cc1', key: 'Designator', value: 'C1' } },
            { type: 'ATTR', data: { parentId: 'cc1', key: 'Footprint', value: 'fp_c1' } },
            { type: 'COMPONENT', rawId: 'cc1', data: { layerId: 1, angle: 0, x: 50, y: 0 } },
            { type: 'PAD_NET', idTuple: ['PAD_NET', 'cc1', '1', 'cp1'], data: { padNet: '3V3' } },
            { type: 'PAD_NET', idTuple: ['PAD_NET', 'cc1', '2', 'cp2'], data: { padNet: 'GND' } }
          ]
        },
        segmentsByUuid: new Map([
          ['fp_u1', { uuid: 'fp_u1', docType: 'FOOTPRINT', canvas: { originX: 0, originY: 0 }, liveRecords: [
            { type: 'PAD', rawId: 'up1a', data: { num: '1', centerX: 0, centerY: 0, layerId: 1 } },
            { type: 'PAD', rawId: 'up1b', data: { num: '1', centerX: 20, centerY: 0, layerId: 1 } }
          ] }],
          ['fp_c1', { uuid: 'fp_c1', docType: 'FOOTPRINT', canvas: { originX: 0, originY: 0 }, liveRecords: [
            { type: 'PAD', rawId: 'cp1', data: { num: '1', centerX: 0, centerY: 0, layerId: 1 } },
            { type: 'PAD', rawId: 'cp2', data: { num: '2', centerX: 20, centerY: 0, layerId: 1 } }
          ] }]
        ])
      };
      const geom = extractPcbPadsFromSnapshot(snap);
      return evaluateContract(mkNetlist(mkBaseParts()), {
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom });
    }
  },
  {
    id: 'GC-83-p02-stm32-ft-pin-24v-overvoltage-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'STM32F103C8T6', pins: { 1: '3V3', 42: 'HV_BUS' }, pinNames: { 1: 'VDD', 42: 'PB6' } },
        { ref: 'R1', name: '4k7', pins: { 1: '24V', 2: 'HV_BUS' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.0, 3.6], '24V': [23.0, 25.0] }, endpoints: ['U1:PB6'] }]
      });
    }
  },
  {
    id: 'GC-84-p02-bme280-vddio-1v8-pullup-3v3-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /跨域上拉过压/.test(r.results[0].reason),
    run() {
      const net = mkNetlist([
        { ref: 'U2', name: 'BME280', pins: { 1: 'VDD_1V8', 2: 'GND', 3: 'I2C_SDA', 4: 'VDD_1V8' }, pinNames: { 1: 'VCC', 2: 'GND', 3: 'SDA', 4: 'VDDIO' } },
        { ref: 'R1', name: '4k7', pins: { 1: '3V3', 2: 'I2C_SDA' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { VDD_1V8: [1.7, 1.9], '3V3': [3.135, 3.465] }, endpoints: ['U2:SDA'] }]
      });
    }
  },
  {
    id: 'GC-85-p02-capacitor-not-counted-as-dc-pullup-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        { ref: 'U2', name: 'BME280', pins: { 1: '3V3', 3: 'I2C_SDA' }, pinNames: { 1: 'VCC', 3: 'SDA' } },
        { ref: 'C9', name: '100nF', pins: { 1: '5V', 2: 'I2C_SDA' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '3V3': [3.1, 3.5], '5V': [4.8, 5.2] }, endpoints: ['U2:SDA'] }]
      });
    }
  },
  {
    id: 'GC-86-p02-w25q128jw-1v8-on-3v3-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U18', name: 'W25Q128JWSIQ', pins: { 8: '+3V3_DUAL' }, pinNames: { 8: 'VCC' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '+3V3_DUAL': [3.135, 3.465] }, endpoints: ['U18:VCC'] }]
      });
    }
  },
  {
    id: 'GC-87-p03-partial-step-bypass-across-r1-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /局部旁路/.test(r.results[0].reason),
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'N_A' } },
        { ref: 'R1', value: '22R', pins: { 1: 'N_A', 2: 'N_B' } },
        { ref: 'R3', value: '0R', pins: { 1: 'N_A', 2: 'N_B' } },
        { ref: 'R2', value: '22R', pins: { 1: 'N_B', 2: 'N_C' } },
        { ref: 'U2', pins: { 1: 'N_C' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'v', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ ref: 'R1' }, { ref: 'R2' }], forbidBypass: true }]
      });
    }
  },
  {
    id: 'GC-88-p03-must-not-reach-two-0r-shorts-via-gnd-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => /GND/.test(r.results[0].reason),
    run() {
      const parts = [
        { ref: 'U1', pins: { 1: 'SIG_A', 2: 'SIG_B' } },
        { ref: 'R1', value: '0R', pins: { 1: 'SIG_A', 2: 'GND' } },
        { ref: 'R2', value: '0R', pins: { 1: 'SIG_B', 2: 'GND' } }
      ];
      return evaluateContract(mkNetlist(parts), {
        rules: [{ id: 'nb', type: 'must_not_reach', groupA: ['U1.1'], groupB: ['U1.2'], rails: ['GND', '3V3'] }]
      });
    }
  },
  {
    id: 'GC-89-p03-unmodeled-resistor-array-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'D0', 2: 'D1' } },
        { ref: 'RN1', value: '33R', pins: { 1: 'D0', 8: 'D0_R', 2: 'D1', 7: 'D1_R' } },
        { ref: 'U2', pins: { 2: 'D1_R' } }
      ]);
      return evaluateContract(net, {
        rules: [{ id: 'iso', type: 'must_not_reach', groupA: ['U1.1'], groupB: ['U2.2'] }]
      });
    }
  },
  {
    id: 'GC-90-p04-typo-mcu-model-cannot-bypass-gpio22-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'UNKNOWN_DEVICE_MODEL',
    run() {
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins_s3_gpio22.h'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1', mcuModel: 'TYPO_UNSUPPORTED' });
    }
  },
  {
    id: 'GC-91-p04-c-expression-not-truncated-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    assertRule: (r) => r.results.some((x) => x.type === 'firmware-parse' && x.state === 'UNKNOWN'),
    run() {
      const fw = parseFirmwarePins(tempFile(corpusTmp, 'fw_expr.h', '#define I2C_SDA_PIN (8 + 1)\n#define I2C_SCL_PIN 9\n'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-92-p05-normalized-roundtrip-preserves-pin-conflicts-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const raw = {
        components: {
          a: { props: { Designator: 'U1' }, pinInfoMap: { 1: { net: 'A' } } },
          b: { props: { Designator: 'U1' }, pinInfoMap: { 1: { net: 'B' } } }
        }
      };
      const firstNorm = normalizeNetlist(raw);
      const replayedNorm = normalizeNetlist(JSON.parse(JSON.stringify(firstNorm)));
      const r1 = evaluateContract(firstNorm, { rules: [{ id: 'req', type: 'required', refs: ['U1'] }] });
      const r2 = evaluateContract(replayedNorm, { rules: [{ id: 'req', type: 'required', refs: ['U1'] }] });
      assert.equal(r1.exitCode, r2.exitCode);
      assert.deepEqual(r1.summary, r2.summary);
      return r2;
    }
  },
  {
    id: 'GC-93-p05-pcb-side-pin-conflict-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    assertRule: (r) => r.results.some((x) => x.id.startsWith('pcb-conflict-')),
    run() {
      const sch = mkNetlist(mkBaseParts());
      const pcb = normalizeNetlist({
        components: {
          a: { props: { Designator: 'U1' }, pinInfoMap: { 1: { net: '3V3' } } },
          b: { props: { Designator: 'U1' }, pinInfoMap: { 1: { net: 'GND' } } }
        }
      });
      return evaluateSchPcbSync(sch, pcb);
    }
  },
  {
    id: 'GC-94-p06-cross-board-pcb-mismatch-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'BOARD_PCB_MISMATCH',
    run() {
      return selectTargetBoardAndPcb({
        boards: {
          b1: { uuid: 'b1', title: '地奇星RA6E2' },
          b2: { uuid: 'b2', title: 'Board1' }
        },
        pcbs: {
          p1: { uuid: 'p1', title: 'PCB1', board: 'b1' },
          p3: { uuid: 'p3', title: 'PCB3', board: 'b2' }
        },
        schematics: { s1: { uuid: 's1', name: 'Schematic1', board: 'b1' } },
        sheets: { sh1: { uuid: 'sh1', title: 'P1', schematic_uuid: 's1' } }
      }, { board: '地奇星RA6E2', pcb: 'PCB3' });
    }
  },
  {
    id: 'GC-95-b1-order-independent-log-merge-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const head = '{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","client":"cA","uuid":"p1"}|';
      const e1a = '{"type":"COMPONENT","ticket":1,"id":"k1"}||{"val":"A"}|';
      const e1b = '{"type":"COMPONENT","ticket":1,"id":"k1"}||{"val":"B"}|';
      const e2c = '{"type":"COMPONENT","ticket":2,"id":"k1"}||{"val":"C"}|';
      const pForward = parseAndMergeLogFile([head, e1a, e1b, e2c].join('\n'), 'f1.epcb2');
      const pReverse = parseAndMergeLogFile([head, e2c, e1b, e1a].join('\n'), 'f2.epcb2');
      assert.equal(pForward.conflicts.length, 1);
      assert.equal(pReverse.conflicts.length, 1);
      assert.equal(pForward.segments[0].liveRecords[0].data.val, 'C');
      assert.equal(pReverse.segments[0].liveRecords[0].data.val, 'C');
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-96-b2-yaml-duplicate-key-space-tab-and-unknown-field-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      assert.throws(() => parseYaml('a: 1\na: 2\n'), YamlParseError);
      assert.throws(() => parseYaml('root:\n  \tchild: 1\n'), YamlParseError);
      assert.throws(
        () => parseContractText('rules:\n  - id: r\n    type: decoupling_distance\n    powerNet: 3V3\n    gndNet: GND\n    icPins: [U1.1]\n    maxDistMm: 5\n', '.yaml', 'typo.yaml'),
        ContractValidationError
      );
      return parseContractText(
        'rules:\n  - id: v\n    type: voltage_domain\n    rails:\n      HV: [0, "bad"]\n    endpoints: [U1.1]\n',
        '.yaml',
        'badrail.yaml'
      );
    }
  },
  {
    id: 'GC-97-b2-microfarad-unicode-parse-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const f1 = parseCapacitanceFarads('0.1µF'); // U+00B5
      const f2 = parseCapacitanceFarads('0.1μF'); // U+03BC
      const f3 = parseCapacitanceFarads('0.1uF');
      assert.ok(f1 !== null && Math.abs(f1 - 1e-7) < 1e-12);
      assert.ok(f2 !== null && Math.abs(f2 - 1e-7) < 1e-12);
      assert.ok(f3 !== null && Math.abs(f3 - 1e-7) < 1e-12);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-98-b3-highlight-targets-cover-topology-and-physics-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const netPath = tempFile(corpusTmp, 'hl_net.json', JSON.stringify({ parts: mkBaseParts() }));
      const contractPath = path.resolve('examples/esp32-i2c-demo/contract-advanced.yaml');
      const farDir = path.resolve('examples/esp32-i2c-demo/case6-decoupling-far');
      const cliOut = spawnSync(process.execPath, [
        CLI_ENTRY, 'check', '--from-netlist', netPath, '--snapshot-dir', farDir, '--contract', contractPath, '--json'
      ], { encoding: 'utf8', timeout: 15000 });
      assert.equal(cliOut.status, EXIT_VIOLATION);
      const parsed = JSON.parse(cliOut.stdout);
      assert.ok(parsed.highlightTargets.schRefs.includes('C1'));
      assert.ok(parsed.highlightTargets.schRefs.includes('U1'));
      assert.ok(parsed.highlightTargets.pcbPads.some((id) => id.startsWith('C1.1#')));
      return parsed;
    }
  },
  {
    id: 'GC-99-p01-untrimmed-rule-type-rejected-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      return parseContractText(
        'rules:\n  - id: r_space\n    type: "must_not_reach "\n    groupA: [U1.3]\n    groupB: [U1.4]\n',
        '.yaml',
        'untrimmed.yaml'
      );
    }
  },
  {
    id: 'GC-100-p01-json-duplicate-keys-rejected-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'CONTRACT_INVALID',
    run() {
      const dupJson = '{"name":"dup","rules":[{"id":"r1","type":"required","refs":["U1"],"refs":["U999"]}]}';
      return parseContractText(dupJson, '.json', 'dup.json');
    }
  },
  {
    id: 'GC-101-p01-unhandled-rule-type-throws-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'UNHANDLED_RULE_TYPE',
    run() {
      return evaluateContract(mkNetlist(mkBaseParts()), {
        name: 'unhandled',
        rules: [{ id: 'r_future', type: 'future_unhandled' }]
      });
    }
  },
  {
    id: 'GC-102-p02-offline-pair-without-manifest-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const netPath = tempFile(corpusTmp, 'p02_nomani_net.json', JSON.stringify({ parts: mkBaseParts() }));
      const contractPath = path.resolve('examples/esp32-i2c-demo/contract-advanced.yaml');
      const case5Dir = path.resolve('examples/esp32-i2c-demo/case5-zero-ohm-bridge');
      const cliOut = spawnSync(process.execPath, [
        CLI_ENTRY, 'check', '--from-netlist', netPath, '--snapshot-dir', case5Dir, '--contract', contractPath, '--json'
      ], { encoding: 'utf8', timeout: 15000 });
      assert.equal(cliOut.status, EXIT_UNKNOWN);
      return JSON.parse(cliOut.stdout);
    },
    assertRule: (res) => res.results.some((r) => r.id === 'source-provenance-binding' && r.state === 'UNKNOWN')
  },
  {
    id: 'GC-103-p02-offline-pair-cross-board-manifest-mismatch-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'OFFLINE_MANIFEST_MISMATCH',
    run() {
      const baseSnap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/baseline'));
      const case5Snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/case5-zero-ohm-bridge'));
      const netText = JSON.stringify({ parts: mkBaseParts() });
      const netPath = tempFile(corpusTmp, 'p02_mismatch_net.json', netText);
      const manifest = buildOfflineProvenanceManifest(netText, baseSnap);
      const manPath = tempFile(corpusTmp, 'p02_mismatch_net.json.manifest.json', JSON.stringify(manifest));
      return verifyOfflinePairManifest(netPath, case5Snap, manPath);
    }
  },
  {
    id: 'GC-104-p02-offline-pair-same-snapshot-manifest-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const baseDir = path.resolve('examples/esp32-i2c-demo/baseline');
      const baseSnap = loadProjectSnapshot(baseDir);
      const netText = JSON.stringify({ parts: mkBaseParts() });
      const netPath = tempFile(corpusTmp, 'p02_ok_net.json', netText);
      const manPath = tempFile(corpusTmp, 'p02_ok_net.json.manifest.json', JSON.stringify(buildOfflineProvenanceManifest(netText, baseSnap)));
      const contractPath = path.resolve('examples/esp32-i2c-demo/contract-advanced.yaml');
      const cliOut = spawnSync(process.execPath, [
        CLI_ENTRY, 'check', '--from-netlist', netPath, '--snapshot-dir', baseDir, '--manifest', manPath, '--contract', contractPath, '--json'
      ], { encoding: 'utf8', timeout: 15000 });
      assert.equal(cliOut.status, EXIT_PASS);
      return JSON.parse(cliOut.stdout);
    }
  },
  {
    id: 'GC-105-p03-via-bypass-across-gnd-0r-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'MCU', pins: { 1: 'NET_A' } },
        { ref: 'U2', name: 'DEV', pins: { 1: 'NET_B' } },
        { ref: 'R1', name: '22R', value: '22R', pins: { 1: 'NET_A', 2: 'NET_B' } },
        { ref: 'R2', name: '0R', value: '0R', pins: { 1: 'NET_A', 2: 'GND' } },
        { ref: 'R3', name: '0R', value: '0R', pins: { 1: 'GND', 2: 'NET_B' } }
      ]);
      return evaluateContract(net, {
        name: 'via-gnd-bypass',
        rules: [{ id: 'via_r1', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ ref: 'R1', maxOhms: 30 }], forbidBypass: true }]
      });
    }
  },
  {
    id: 'GC-106-p03-via-bypass-parallel-unknown-resistor-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'MCU', pins: { 1: 'NET_A' } },
        { ref: 'U2', name: 'DEV', pins: { 1: 'NET_B' } },
        { ref: 'R1', name: '22R', value: '22R', pins: { 1: 'NET_A', 2: 'NET_B' } },
        { ref: 'R2', name: 'R_TBD', value: 'TBD', pins: { 1: 'NET_A', 2: 'NET_B' } }
      ]);
      return evaluateContract(net, {
        name: 'via-unknown-bypass',
        rules: [{ id: 'via_r1', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ ref: 'R1', maxOhms: 30 }], forbidBypass: true }]
      });
    }
  },
  {
    id: 'GC-107-p03-via-required-0r-does-not-self-bypass-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'MCU', pins: { 1: 'NET_A' } },
        { ref: 'U2', name: 'DEV', pins: { 1: 'NET_B' } },
        { ref: 'R1', name: '0R', value: '0R', pins: { 1: 'NET_A', 2: 'NET_B' } }
      ]);
      return evaluateContract(net, {
        name: 'via-0r-no-self-bypass',
        rules: [{ id: 'via_r1_0r', type: 'must_reach_via', from: 'U1.1', to: 'U2.1', via: [{ ref: 'R1', maxOhms: 0 }], forbidBypass: true }]
      });
    }
  },
  {
    id: 'GC-108-p04-vdomain-1v8-pullup-plus-two-0r-to-3v3-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U2', name: 'BME280', value: 'BME280', pins: { 1: '1V8', 2: 'GND', 3: 'SDA', 4: '1V8' }, pinNames: { 1: 'VDD', 2: 'GND', 3: 'SDI', 4: 'VDDIO' } },
        { ref: 'R1', name: '4k7', value: '4k7', pins: { 1: 'SDA', 2: '1V8' } },
        { ref: 'R2', name: '0R', value: '0R', pins: { 1: 'SDA', 2: 'MID' } },
        { ref: 'R3', name: '0R', value: '0R', pins: { 1: 'MID', 2: '3V3' } }
      ]);
      return evaluateContract(net, {
        name: 'vdomain-3v3-drive',
        rules: [{
          id: 'vd_bme',
          type: 'voltage_domain',
          rails: { '1V8': [1.71, 1.89], '3V3': [3.0, 3.6] },
          endpoints: ['U2.3']
        }]
      });
    }
  },
  {
    id: 'GC-109-p04-vdomain-1v8-pullup-plus-unknown-0r-to-3v3-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        { ref: 'U2', name: 'BME280', value: 'BME280', pins: { 1: '1V8', 2: 'GND', 3: 'SDA', 4: '1V8' }, pinNames: { 1: 'VDD', 2: 'GND', 3: 'SDI', 4: 'VDDIO' } },
        { ref: 'R1', name: '4k7', value: '4k7', pins: { 1: 'SDA', 2: '1V8' } },
        { ref: 'R2', name: '0R', value: '0R', population: 'UNKNOWN', pins: { 1: 'SDA', 2: '3V3' } }
      ]);
      return evaluateContract(net, {
        name: 'vdomain-unknown-0r',
        rules: [{
          id: 'vd_bme',
          type: 'voltage_domain',
          rails: { '1V8': [1.71, 1.89], '3V3': [3.0, 3.6] },
          endpoints: ['U2.3']
        }]
      });
    }
  },
  {
    id: 'GC-110-p05-fw-if-0-disabled-bindings-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'EMPTY_FIRMWARE_BINDINGS',
    run() {
      const fwPath = tempFile(corpusTmp, 'fw_if0.h', '#if 0\n#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n#endif\n');
      const fw = parseFirmwarePins(fwPath);
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-111-p05-fw-unknown-ifdef-branch-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const fwPath = tempFile(
        corpusTmp,
        'fw_ifdef.h',
        '#ifndef BOARD_H\n#define BOARD_H\n#define I2C_SDA_PIN 8\n#ifdef BOARD_V2\n#define I2C_SCL_PIN 10\n#else\n#define I2C_SCL_PIN 9\n#endif\n#endif\n'
      );
      const fw = parseFirmwarePins(fwPath);
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-112-p05-fw-pin-conflict-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const fwPath = tempFile(corpusTmp, 'fw_ok_for_conflict.h', '#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n');
      const fw = parseFirmwarePins(fwPath);
      const conflictParts = mkBaseParts([
        { ref: 'U1', name: 'ESP32-S3', value: 'ESP32-S3-MINI-1', pins: { 3: 'GND' }, pinNames: { 3: 'IO8_SDA' } }
      ]);
      return evaluateFirmwareSync(mkNetlist(conflictParts), fw, { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-113-p05-fw-unlisted-typo-and-esp32c3-isolation',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'UNKNOWN_DEVICE_MODEL',
    run() {
      assert.equal(resolveDeviceModel('ESP32-S3-UNLISTED-TYPO'), null);
      assert.equal(resolveDeviceModel('ESP32-C3'), null);
      assert.equal(resolveDeviceModel('R7FA6E2BB3CFM')?.modelId, 'RA6E2');
      assert.equal(resolveDeviceModel('STM32F103C8T6')?.modelId, 'STM32F103C8T6');
      const fw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h'));
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), fw, { mcuRef: 'U1', mcuModel: 'ESP32-S3-UNLISTED-TYPO' });
    }
  },
  {
    id: 'GC-114-p06-pcb-missing-component-coords-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/baseline'));
      for (const rec of snap.pcbSegment.liveRecords) {
        if (rec.type === 'COMPONENT') {
          delete rec.data.x;
          delete rec.data.y;
          delete rec.data.centerX;
          delete rec.data.centerY;
        }
      }
      const geom = extractPcbPadsFromSnapshot(snap);
      const net = mkNetlist(mkBaseParts());
      return evaluateContract(net, {
        name: 'missing-coords',
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom, snapshot: snap });
    }
  },
  {
    id: 'GC-115-p11-decoupling-bipartite-order-independent-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const net = mkNetlist([
        { ref: 'U1', name: 'MCU', pins: { 1: '3V3', 2: '3V3' } },
        { ref: 'C1', name: '100nF', value: '100nF', pins: { 1: '3V3', 2: 'GND' } },
        { ref: 'C2', name: '100nF', value: '100nF', pins: { 1: '3V3', 2: 'GND' } }
      ]);
      const geom = {
        ok: true,
        pads: [
          { padId: 'U1.1#e1', ref: 'U1', padNum: '1', net: '3V3', netSource: 'exact', xMm: 0, yMm: 0, face: 'top' },
          { padId: 'U1.2#e2', ref: 'U1', padNum: '2', net: '3V3', netSource: 'exact', xMm: 2.5, yMm: 0, face: 'top' },
          { padId: 'C1.1#e3', ref: 'C1', padNum: '1', net: '3V3', netSource: 'exact', xMm: 1.0, yMm: 0, face: 'top' },
          { padId: 'C1.2#e4', ref: 'C1', padNum: '2', net: 'GND', netSource: 'exact', xMm: 1.0, yMm: 1.0, face: 'top' },
          { padId: 'C2.1#e5', ref: 'C2', padNum: '1', net: '3V3', netSource: 'exact', xMm: -1.5, yMm: 0, face: 'top' },
          { padId: 'C2.2#e6', ref: 'C2', padNum: '2', net: 'GND', netSource: 'exact', xMm: -1.5, yMm: 1.0, face: 'top' }
        ],
        missingFootprints: [],
        invalidGeometry: []
      };
      const rFwd = evaluateContract(net, {
        name: 'bp-fwd',
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1', 'U1.2'], allowSharedCap: false, maxDistanceMm: 2.0 }]
      }, { pcbGeom: geom });
      const rRev = evaluateContract(net, {
        name: 'bp-rev',
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.2', 'U1.1'], allowSharedCap: false, maxDistanceMm: 2.0 }]
      }, { pcbGeom: geom });
      assert.equal(rFwd.status, 'PASS');
      assert.equal(rRev.status, 'PASS');
      return rFwd;
    }
  },
  {
    id: 'GC-116-p12-p13-empty-target-sheets-and-bad-ticket-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'TARGET_SHEETS_EMPTY',
    run() {
      const head = '{"type":"DOCHEAD","ticket":1,"id":"h1"}||{"docType":"PCB","editorVersion":"2.2","uuid":"seg1","client":"c1"}|';
      const good = '{"type":"PAD_NET","ticket":5,"id":"pn1"}||{"net":"3V3"}|';
      const badTicket = '{"type":"DELETE","ticket":"bad","id":"pn1"}|||';
      const parsed = parseAndMergeLogFile([head, good, badTicket].join('\n'), 'bad_ticket.epcb2');
      assert.equal(parsed.corruptLines.length, 1);
      const profile = {
        boards: { B1: { uuid: 'B1', title: 'Board1' }, B2: { uuid: 'B2', title: 'Board2' } },
        schematics: {
          S1: { uuid: 'S1', name: 'Sch1', board: 'B1' },
          S2: { uuid: 'S2', name: 'Sch2', board: 'B2' }
        },
        sheets: {
          SH2: { uuid: 'u2', schematic_uuid: 'S2', title: 'P2', zIndex: 0 }
        },
        pcbs: { P1: { uuid: 'P1', title: 'PCB1', board: 'B1' } }
      };
      return selectTargetBoardAndPcb(profile, { board: 'Board1' });
    }
  },
  {
    id: 'GC-117-r4-p01-devicemap-cannot-override-actual-part-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        {
          ref: 'U18',
          name: 'W25Q128JWSIQ',
          value: 'W25Q128JWSIQ',
          device: 'W25Q128JWSIQ',
          props: { 'Manufacturer Part': 'W25Q128JWSIQ', Value: 'W25Q128JWSIQ' },
          pins: { 1: 'SPI_CS', 4: 'GND', 8: '3V3' },
          pinNames: { 1: 'CS', 4: 'GND', 8: 'VCC' }
        }
      ]);
      return evaluateContract(net, {
        name: 'stale-devicemap',
        rules: [{
          id: 'vd_flash',
          type: 'voltage_domain',
          rails: { '3V3': [3.135, 3.465] },
          deviceMap: { U18: 'W25Q128JV' },
          endpoints: ['U18.8']
        }]
      });
    }
  },
  {
    id: 'GC-118-r4-p02-negated-dnp-comment-does-not-hide-short-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      assert.equal(parsePopulation({ Name: '0R', Mounted: 'yes', DNP: 'false', Comment: 'DNP: No' }), 'POPULATED');
      assert.equal(parsePopulation({ Name: '0R', Mounted: 'yes', Comment: 'DNP' }), 'UNKNOWN');
      const net = mkNetlist(mkBaseParts([
        {
          ref: 'R99',
          name: '0R',
          value: '0R',
          props: { Name: '0R', Mounted: 'yes', DNP: 'false', Comment: 'DNP: No' },
          pins: { 1: 'I2C_SDA', 2: 'I2C_SCL' }
        }
      ]));
      return evaluateContract(net, {
        name: 'comment-dnp-no',
        rules: [{ id: 'iso', type: 'must_not_reach', groupA: ['U1.3'], groupB: ['U1.4'], maxOhms: 1.0 }]
      });
    }
  },
  {
    id: 'GC-119-r4-p03-via-bypass-skipping-two-steps-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'A' } },
        { ref: 'U2', pins: { 1: 'D' } },
        { ref: 'R1', value: '22R', pins: { 1: 'A', 2: 'B' } },
        { ref: 'R2', value: '33R', pins: { 1: 'B', 2: 'C' } },
        { ref: 'R3', value: '47R', pins: { 1: 'C', 2: 'D' } },
        { ref: 'R4', value: '0R', pins: { 1: 'A', 2: 'C' } }
      ]);
      return evaluateContract(net, {
        name: 'via-skip-two',
        rules: [{
          id: 'chain3',
          type: 'must_reach_via',
          from: 'U1.1',
          to: 'U2.1',
          via: [{ ref: 'R1' }, { ref: 'R2' }, { ref: 'R3' }],
          forbidBypass: true
        }]
      });
    }
  },
  {
    id: 'GC-120-r4-p04-cap-pad-missing-centerX-stays-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/baseline'));
      // Inject an extra pad on C1 footprint (num="2") without centerX to mirror Astra Round 4 P0-4
      const c1Desig = snap.pcbSegment.liveRecords.find((r) => r.type === 'ATTR' && r.data?.key === 'Designator' && r.data?.value === 'C1');
      const c1FpAttr = snap.pcbSegment.liveRecords.find((r) => r.type === 'ATTR' && r.data?.parentId === c1Desig?.data?.parentId && r.data?.key === 'Footprint');
      const fpSeg = c1FpAttr ? snap.segmentsByUuid.get(String(c1FpAttr.data.value)) : null;
      assert.ok(fpSeg, 'should locate C1 footprint segment');
      fpSeg.liveRecords.push({
        type: 'PAD',
        rawId: 'e_bad_cap_pad',
        data: { num: '2', layerId: 1, centerY: 0 }
      });
      const geom = extractPcbPadsFromSnapshot(snap);
      assert.ok(geom.invalidGeometry.some((g) => g.ref === 'C1'));
      return evaluateContract(mkNetlist(mkBaseParts()), {
        name: 'cap-bad-pad',
        rules: [{ id: 'dec', type: 'decoupling_distance', powerNet: '3V3', gndNet: 'GND', icPins: ['U1.1'], maxDistanceMm: 5.0 }]
      }, { pcbGeom: geom, snapshot: snap, provenanceCheck: { verified: true, state: 'PASS' } });
    }
  },
  {
    id: 'GC-121-r4-p05-fw-if-paren0-multiline-comment-undef-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'EMPTY_FIRMWARE_BINDINGS',
    run() {
      const f1 = tempFile(corpusTmp, 'fw_if_paren0.h', '#if(0)\n#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n#endif\n');
      assert.throws(() => evaluateFirmwareSync(mkNetlist(mkBaseParts()), parseFirmwarePins(f1), { mcuRef: 'U1' }), GateExecutionError);
      const f2 = tempFile(corpusTmp, 'fw_block_comment.h', '/*\n#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n*/\n');
      assert.throws(() => evaluateFirmwareSync(mkNetlist(mkBaseParts()), parseFirmwarePins(f2), { mcuRef: 'U1' }), GateExecutionError);
      const f3 = tempFile(corpusTmp, 'fw_undef.h', '#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n#undef I2C_SDA_PIN\n#undef I2C_SCL_PIN\n');
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), parseFirmwarePins(f3), { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-122-r4-p06-bme280-missing-vddio-pinname-does-not-fallback-to-vdd-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const net = mkNetlist([
        {
          ref: 'U2',
          name: 'BME280',
          value: 'BME280',
          pins: { 1: '3V3', 2: 'GND', 3: 'SDA', 4: '1V8' },
          pinNames: { 1: 'VDD', 2: 'GND', 3: 'SDI', 4: '' }
        },
        { ref: 'R1', value: '4k7', pins: { 1: 'SDA', 2: '3V3' } }
      ]);
      return evaluateContract(net, {
        name: 'bme-vddio-hidden',
        rules: [{ id: 'vd', type: 'voltage_domain', rails: { '1V8': [1.71, 1.89], '3V3': [3.0, 3.6] }, endpoints: ['U2.3'] }]
      });
    }
  },
  {
    id: 'GC-123-r4-p07-invalid-channel-override-pin-error',
    expectedStatus: 'ERROR',
    expectedExitCode: EXIT_ERROR,
    expectedErrorCode: 'INVALID_CHANNEL_OVERRIDE',
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'A' } },
        { ref: 'U2', pins: { 1: 'D' } },
        { ref: 'RN1', value: '0R', pins: { 1: 'A', 2: 'D', 3: 'NC1', 4: 'NC2' } }
      ]);
      return evaluateContract(net, {
        name: 'bad-ch-override',
        rules: [{
          id: 'iso_rn',
          type: 'must_not_reach',
          groupA: ['U1.1'],
          groupB: ['U2.1'],
          channelOverrides: { RN1: [['1', '99']] }
        }]
      });
    }
  },
  {
    id: 'GC-124-r4-p11-kernel-snapshot-without-provenance-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/case5-zero-ohm-bridge'));
      const geom = extractPcbPadsFromSnapshot(snap);
      const { contract } = loadContract('examples/esp32-i2c-demo/contract-advanced.yaml');
      return evaluateContract(mkNetlist(mkBaseParts()), contract, { snapshot: snap, pcbGeom: geom });
    },
    assertRule: (res) => res.results.some((r) => r.id === 'source-provenance-binding' && r.state === 'UNKNOWN')
  },
  {
    id: 'GC-125-r4-p12-manifest-doc-hashes-key-order-independent-pass',
    expectedStatus: 'PASS',
    expectedExitCode: EXIT_PASS,
    run() {
      const snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/baseline'));
      const netText = JSON.stringify({ parts: mkBaseParts() });
      const netPath = tempFile(corpusTmp, 'p12_order_net.json', netText);
      const manifest = buildOfflineProvenanceManifest(netText, snap);
      manifest.snapshotDocHashes = Object.fromEntries(Object.entries(manifest.snapshotDocHashes).reverse());
      const manPath = tempFile(corpusTmp, 'p12_order_net.json.manifest.json', JSON.stringify(manifest));
      const res = verifyOfflinePairManifest(netPath, snap, manPath);
      assert.equal(res.verified, true);
      return { status: 'PASS', exitCode: EXIT_PASS };
    }
  },
  {
    id: 'GC-126-r4-p13-fw-esp32-input-only-tx-fail-and-mcu-conflict',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const fwUnk = tempFile(corpusTmp, 'fw_unk_mcu.h', '// @mcu NOT_LISTED\n#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n');
      const unkRes = evaluateFirmwareSync(mkNetlist(mkBaseParts()), parseFirmwarePins(fwUnk), { mcuRef: 'U1', mcuModel: 'ESP32-S3' });
      assert.equal(unkRes.status, 'UNKNOWN');
      assert.equal(unkRes.exitCode, EXIT_UNKNOWN);

      const fwTx = tempFile(corpusTmp, 'fw_io34_tx.h', '// @mcu ESP32\n#define UART_TX_PIN 34\n');
      const esp32Net = mkNetlist([
        { ref: 'U1', name: 'ESP32', value: 'ESP32', pins: { 1: 'UART_TX' }, pinNames: { 1: 'IO34' } }
      ]);
      return evaluateFirmwareSync(esp32Net, parseFirmwarePins(fwTx), { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-127-r4-p14-pcb-sync-missing-pcb-pad-vs-unconnected-sch-pin-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const sch = mkNetlist([{ ref: 'U1', pins: { 1: 'V', 2: '' } }]);
      const pcb = mkNetlist([{ ref: 'U1', pins: { 1: 'V' } }]);
      return evaluateSchPcbSync(sch, pcb);
    }
  },
  {
    id: 'GC-128-r5-p01-single-resistor-cannot-satisfy-3-step-via-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        { ref: 'U1', pins: { 1: 'A' } },
        { ref: 'U2', pins: { 1: 'B' } },
        { ref: 'R1', value: '22R', pins: { 1: 'A', 2: 'B' } }
      ]);
      return evaluateContract(net, {
        name: 'no-edge-reuse',
        rules: [{
          id: 'chain3_same_r',
          type: 'must_reach_via',
          from: 'U1.1',
          to: 'U2.1',
          via: [
            { kind: 'resistor', exactOhms: 22 },
            { kind: 'resistor', exactOhms: 22 },
            { kind: 'resistor', exactOhms: 22 }
          ],
          forbidBypass: true
        }]
      });
    }
  },
  {
    id: 'GC-129-r5-p02-net-named-vddio-cannot-override-vddio-pin-fail',
    expectedStatus: 'VIOLATION',
    expectedExitCode: EXIT_VIOLATION,
    run() {
      const net = mkNetlist([
        {
          ref: 'U2',
          name: 'BME280',
          value: 'BME280',
          pins: { 1: 'VDDIO', 2: 'GND', 3: 'VDDIO', 4: 'LOW_1V8' },
          pinNames: { 1: 'VDD', 2: 'GND', 3: 'SDI', 4: 'VDDIO' }
        }
      ]);
      return evaluateContract(net, {
        name: 'netname-vs-pinname',
        rules: [{
          id: 'vd_bme_rename',
          type: 'voltage_domain',
          rails: { VDDIO: [3.0, 3.6], LOW_1V8: [1.71, 1.89] },
          endpoints: ['U2.3']
        }]
      });
    }
  },
  {
    id: 'GC-130-r5-p03-elif-1-after-unknown-if-stays-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const fwPath = tempFile(
        corpusTmp,
        'fw_elif1_after_unk.h',
        '#define BOARD_REV 2\n#if BOARD_REV == 2\n// no bindings\n#elif 1\n#define I2C_SDA_PIN 8\n#define I2C_SCL_PIN 9\n#endif\n'
      );
      return evaluateFirmwareSync(mkNetlist(mkBaseParts()), parseFirmwarePins(fwPath), { mcuRef: 'U1' });
    }
  },
  {
    id: 'GC-131-r5-p11-provenance-string-false-rejected-unknown',
    expectedStatus: 'UNKNOWN',
    expectedExitCode: EXIT_UNKNOWN,
    run() {
      const snap = loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/case5-zero-ohm-bridge'));
      const geom = extractPcbPadsFromSnapshot(snap);
      const { contract } = loadContract('examples/esp32-i2c-demo/contract-advanced.yaml');
      return evaluateContract(mkNetlist(mkBaseParts()), contract, {
        snapshot: snap,
        pcbGeom: geom,
        provenanceCheck: { verified: 'false' }
      });
    },
    assertRule: (res) => res.results.some((r) => r.id === 'source-provenance-binding' && r.state === 'UNKNOWN')
  }
];

test('黄金语料计数验证（至少 32 失败 / 22 通过 / 12 未知或异常）', () => {
  const passCount = CASES.filter((c) => c.expectedStatus === 'PASS').length;
  const failCount = CASES.filter((c) => c.expectedStatus === 'VIOLATION').length;
  const unkErrCount = CASES.filter((c) => c.expectedStatus === 'UNKNOWN' || c.expectedStatus === 'ERROR').length;
  assert.ok(CASES.length >= 90, `总用例数应 >= 90，当前 ${CASES.length}`);
  assert.ok(failCount >= 32, `失败用例应 >= 32，当前 ${failCount}`);
  assert.ok(passCount >= 22, `通过用例应 >= 22，当前 ${passCount}`);
  assert.ok(unkErrCount >= 12, `未知/异常用例应 >= 12，当前 ${unkErrCount}`);
});

for (const tc of CASES) {
  test(`黄金语料 [${tc.id}] -> ${tc.expectedStatus} (exit=${tc.expectedExitCode})`, () => {
    if (tc.expectedStatus === 'ERROR') {
      let caught = null;
      try {
        tc.run();
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, `${tc.id} 应抛出异常并返回 ERROR 语义，不应安静放行`);
      if (tc.expectedErrorCode) {
        assert.equal(caught.code, tc.expectedErrorCode);
      }
      assert.ok(caught instanceof GateExecutionError || caught instanceof ContractValidationError || caught instanceof YamlParseError);
      return;
    }

    const res = tc.run();
    assert.equal(res.status, tc.expectedStatus, `${tc.id}: expected ${tc.expectedStatus}, got ${res.status}`);
    assert.equal(res.exitCode, tc.expectedExitCode, `${tc.id}: expected exit ${tc.expectedExitCode}, got ${res.exitCode}`);
    assert.notEqual(res.exitCode, EXIT_PASS && tc.expectedStatus !== 'PASS' ? EXIT_PASS : -1);
    if (tc.expectedStatus === 'UNKNOWN') {
      assert.notEqual(res.exitCode, 0, '任何未知条件严禁返回退出码 0');
    }
    if (tc.assertRule) {
      assert.ok(tc.assertRule(res), `${tc.id}: 未命中预期证据/规则断言`);
    }
  });
}

test('CLI / MCP / 离线回放 三端同构一致性（含 --signal-map 与同一输入完全一致判决）', () => {
  const parityNetText = JSON.stringify({ parts: mkBaseParts() });
  const parityNetPath = tempFile(corpusTmp, 'parity_net.json', parityNetText);
  const sigMapParts = mkBaseParts();
  sigMapParts[0].pins[3] = 'I2C_SDA_BACKUP';
  const sigMapNetPath = tempFile(corpusTmp, 'sigmap_net.json', JSON.stringify({ parts: sigMapParts }));
  const emptyNetPath = tempFile(corpusTmp, 'empty_net.json', JSON.stringify({ parts: [] }));
  const fwGoodPath = path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h');
  const fwZeroPath = tempFile(corpusTmp, 'fw_zero.h', '#define BOARD_REVISION 1\n// nothing here\n');
  const contractPath = path.resolve('examples/esp32-i2c-demo/contract-advanced.yaml');
  const farSnapDir = path.resolve('examples/esp32-i2c-demo/case6-decoupling-far');

  // 1. Direct API oracle (with same-source manifest sidecar)
  const snapFar = loadProjectSnapshot(farSnapDir);
  tempFile(corpusTmp, 'parity_net.json.manifest.json', JSON.stringify(buildOfflineProvenanceManifest(parityNetText, snapFar)));
  const provFar = verifyOfflinePairManifest(parityNetPath, snapFar);
  const geomFar = extractPcbPadsFromSnapshot(snapFar);
  const apiFar = evaluateContract(
    normalizeNetlist(JSON.parse(fs.readFileSync(parityNetPath, 'utf8'))),
    loadContract(contractPath).contract,
    { pcbGeom: geomFar, snapshot: snapFar, provenanceCheck: provFar }
  );
  assert.equal(apiFar.exitCode, EXIT_VIOLATION);

  // 2. CLI subprocess
  const cliFar = spawnSync(process.execPath, [
    CLI_ENTRY, 'check', '--from-netlist', parityNetPath, '--snapshot-dir', farSnapDir, '--contract', contractPath, '--json'
  ], { encoding: 'utf8', timeout: 15000 });
  assert.equal(cliFar.status, apiFar.exitCode);
  const cliFarJson = JSON.parse(cliFar.stdout);
  assert.equal(cliFarJson.status, apiFar.status);
  assert.deepEqual(cliFarJson.summary, apiFar.summary);
  assert.deepEqual(cliFarJson.highlightTargets, apiFar.highlightTargets);

  const cliFwZero = spawnSync(process.execPath, [
    CLI_ENTRY, 'firmware-sync', '--from-netlist', parityNetPath, '--firmware', fwZeroPath, '--json'
  ], { encoding: 'utf8', timeout: 15000 });
  assert.equal(cliFwZero.status, EXIT_ERROR);

  const cliSigMap = spawnSync(process.execPath, [
    CLI_ENTRY, 'firmware-sync', '--from-netlist', sigMapNetPath, '--firmware', fwGoodPath, '--signal-map', 'I2C_SDA=I2C_SDA_BACKUP', '--json'
  ], { encoding: 'utf8', timeout: 15000 });
  assert.equal(cliSigMap.status, EXIT_PASS);

  const cliPcbEmpty = spawnSync(process.execPath, [
    CLI_ENTRY, 'pcb-sync', '--from-sch-netlist', emptyNetPath, '--from-pcb-netlist', emptyNetPath, '--json'
  ], { encoding: 'utf8', timeout: 15000 });
  assert.equal(cliPcbEmpty.status, EXIT_ERROR);

  // 3. MCP server subprocess
  const mcpReqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'parity', version: '1.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lceda_check_contract', arguments: { fromNetlist: parityNetPath, snapshotDir: farSnapDir, contract: contractPath } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lceda_firmware_sync', arguments: { fromNetlist: parityNetPath, firmware: fwZeroPath } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lceda_pcb_sync', arguments: { fromSchNetlist: emptyNetPath, fromPcbNetlist: emptyNetPath } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'lceda_firmware_sync', arguments: { fromNetlist: sigMapNetPath, firmware: fwGoodPath, mcu: 'U1', signalMap: { I2C_SDA: 'I2C_SDA_BACKUP' } } } })
  ].join('\n') + '\n';

  const mcpProc = spawnSync(process.execPath, [CLI_ENTRY, 'mcp'], { input: mcpReqs, encoding: 'utf8', timeout: 15000 });
  assert.equal(mcpProc.status, 0);
  const lines = mcpProc.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const callCheck = JSON.parse(lines.find((l) => l.id === 2).result.content[0].text);
  const callFwZero = lines.find((l) => l.id === 3);
  const callPcbEmpty = lines.find((l) => l.id === 4);
  const callSigMap = JSON.parse(lines.find((l) => l.id === 5).result.content[0].text);

  assert.equal(callCheck.status, apiFar.status);
  assert.equal(callCheck.exitCode, apiFar.exitCode);
  assert.deepEqual(callCheck.summary, apiFar.summary);
  assert.deepEqual(callCheck.highlightTargets, apiFar.highlightTargets);

  assert.equal(callFwZero.result.isError, true);
  assert.equal(JSON.parse(callFwZero.result.content[0].text).exitCode, EXIT_ERROR);
  assert.equal(callPcbEmpty.result.isError, true);
  assert.equal(JSON.parse(callPcbEmpty.result.content[0].text).exitCode, EXIT_ERROR);
  assert.equal(callSigMap.status, 'PASS');
  assert.equal(callSigMap.exitCode, EXIT_PASS);
});

test('20 次连续确定性复现验证：固定同一组磁盘快照、配对清单与独立导出网表文件运行 20 次，证据 SHA-256 哈希 20/20 一致', () => {
  const { contract } = loadContract('examples/esp32-i2c-demo/contract-advanced.yaml');
  const netBaseText = JSON.stringify({ parts: mkBaseParts() });
  const netBridgeText = JSON.stringify({ parts: mkBaseParts([{ ref: 'R99', name: '0R', value: '0R', pins: { 1: 'I2C_SDA', 2: 'I2C_SCL' } }]) });
  const netBase = tempFile(corpusTmp, 'det_base_net.json', netBaseText);
  const netBridge = tempFile(corpusTmp, 'det_bridge_net.json', netBridgeText);
  const netFar = tempFile(corpusTmp, 'det_far_net.json', netBaseText);
  const manBase = tempFile(
    corpusTmp,
    'det_base_net.json.manifest.json',
    JSON.stringify(buildOfflineProvenanceManifest(netBaseText, loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/baseline'))))
  );
  const manBridge = tempFile(
    corpusTmp,
    'det_bridge_net.json.manifest.json',
    JSON.stringify(buildOfflineProvenanceManifest(netBridgeText, loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/case5-zero-ohm-bridge'))))
  );
  const manFar = tempFile(
    corpusTmp,
    'det_far_net.json.manifest.json',
    JSON.stringify(buildOfflineProvenanceManifest(netBaseText, loadProjectSnapshot(path.resolve('examples/esp32-i2c-demo/case6-decoupling-far'))))
  );
  const fixtures = [
    { dir: 'examples/esp32-i2c-demo/baseline', netFile: netBase, manFile: manBase },
    { dir: 'examples/esp32-i2c-demo/case5-zero-ohm-bridge', netFile: netBridge, manFile: manBridge },
    { dir: 'examples/esp32-i2c-demo/case6-decoupling-far', netFile: netFar, manFile: manFar }
  ];
  const hashes = [];

  for (let i = 0; i < 20; i += 1) {
    const bundles = fixtures.map(({ dir, netFile, manFile }) => {
      const snap = loadProjectSnapshot(path.resolve(dir));
      const prov = verifyOfflinePairManifest(netFile, snap, manFile);
      const geom = extractPcbPadsFromSnapshot(snap);
      const norm = normalizeNetlist(JSON.parse(fs.readFileSync(netFile, 'utf8')));
      const res = evaluateContract(norm, contract, { pcbGeom: geom, snapshot: snap, provenanceCheck: prov });
      return {
        dir,
        inputHashes: snap.inputHashes,
        bindingProvenance: snap.bindingProvenance,
        status: res.status,
        exitCode: res.exitCode,
        summary: res.summary,
        highlightTargets: res.highlightTargets,
        results: res.results
      };
    });
    const digest = crypto.createHash('sha256').update(JSON.stringify(bundles)).digest('hex');
    hashes.push(digest);
  }

  assert.equal(new Set(hashes).size, 1, `20 次重复运行应产生完全一致的证据哈希，实际出现了 ${new Set(hashes).size} 个不同哈希`);
});
