import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizeNetlist, indexNetlist } from '../src/netlist.mjs';
import { evaluateContract } from '../src/checker.mjs';
import { buildContractTemplateFromNetlist, validateContract } from '../src/contract.mjs';
import { evaluateFirmwareSync, parseFirmwarePins } from '../src/firmware.mjs';
import { evaluateSchPcbSync } from '../src/pcb-sync.mjs';
import { formatCheckReportHtml } from '../src/reporter.mjs';

function makeSampleRawNetlist(overrides = {}) {
  const u2Sda = overrides.u2Sda ?? 'I2C_SDA';
  const u2Scl = overrides.u2Scl ?? 'I2C_SCL';
  const u1Scl = overrides.u1Scl ?? 'I2C_SCL';
  const r2Net = overrides.r2Net ?? 'I2C_SCL';
  return {
    version: '1.0',
    components: {
      c1: {
        props: { Designator: 'U1', Name: 'ESP32-S3' },
        pinInfoMap: {
          1: { name: '3V3', net: '3V3' },
          2: { name: 'GND', net: 'GND' },
          3: { name: 'IO8_SDA', net: 'I2C_SDA' },
          4: { name: 'IO9_SCL', net: u1Scl }
        }
      },
      c2: {
        props: { Designator: 'U2', Name: 'BME280' },
        pinInfoMap: {
          1: { name: 'VCC', net: '3V3' },
          2: { name: 'GND', net: 'GND' },
          3: { name: 'SDA', net: u2Sda },
          4: { name: 'SCL', net: u2Scl }
        }
      },
      c3: {
        props: { Designator: 'R1', Name: '4.7k' },
        pinInfoMap: { 1: { net: '3V3' }, 2: { net: 'I2C_SDA' } }
      },
      c4: {
        props: { Designator: 'R2', Name: '4.7k' },
        pinInfoMap: { 1: { net: '3V3' }, 2: { net: r2Net } }
      }
    }
  };
}

const SAMPLE_CONTRACT = {
  schemaVersion: '1.0',
  name: 'ESP32 I2C 测试契约',
  rules: [
    { id: 'req-core', type: 'required', refs: ['U1', 'U2'], endpoints: ['U1.3', 'U2.3'], mustBeConnected: true },
    { id: 'conn-sda', type: 'connected', expectedNet: 'I2C_SDA', endpoints: ['U1.3', 'U2.3', 'R1.2'] },
    { id: 'conn-scl', type: 'connected', expectedNet: 'I2C_SCL', endpoints: ['U1.4', 'U2.4', 'R2.2'] },
    { id: 'iso-i2c', type: 'isolated', groupA: ['U1.3', 'U2.3'], groupB: ['U1.4', 'U2.4'] }
  ]
};

test('基准网表全部契约通过并返回退出码 0', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist());
  const report = evaluateContract(netlist, SAMPLE_CONTRACT);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.summary.failed, 0);
});

test('支持按引脚名寻址（如 U1:IO8_SDA / U1:IO9）', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist());
  const idx = indexNetlist(netlist);
  const byFull = idx.lookupEndpoint('U1:IO8_SDA');
  const byShort = idx.lookupEndpoint('U1:IO9');
  assert.equal(byFull.pinExists, true);
  assert.equal(byFull.pin, '3');
  assert.equal(byFull.net, 'I2C_SDA');
  assert.equal(byShort.pinExists, true);
  assert.equal(byShort.pin, '4');
  assert.equal(byShort.net, 'I2C_SCL');

  const nameContract = {
    schemaVersion: '1.0',
    name: '引脚名契约',
    rules: [
      { id: 'conn-sda-byname', type: 'connected', expectedNet: 'I2C_SDA', endpoints: ['U1:IO8_SDA', 'U2:SDA', 'R1.2'] }
    ]
  };
  const report = evaluateContract(netlist, nameContract);
  assert.equal(report.ok, true);
});

test('引脚接反触发 connected 违例并返回退出码 1', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist({ u2Sda: 'I2C_SCL', u2Scl: 'I2C_SDA' }));
  const report = evaluateContract(netlist, SAMPLE_CONTRACT);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const sdaRule = report.results.find((r) => r.id === 'conn-sda');
  assert.equal(sdaRule.passed, false);
  assert.match(sdaRule.reason, /U2\.3=I2C_SCL/);
});

test('SDA 与 SCL 短接同网触发 isolated 违例并返回退出码 1', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist({ u1Scl: 'I2C_SDA', u2Scl: 'I2C_SDA', r2Net: 'I2C_SDA' }));
  const report = evaluateContract(netlist, SAMPLE_CONTRACT);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  const isoRule = report.results.find((r) => r.id === 'iso-i2c');
  assert.equal(isoRule.passed, false);
  assert.deepEqual(isoRule.actual.sharedNets, ['I2C_SDA']);
});

test('init 模板生成器输出合法契约且能通过自身基准校验', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist());
  const template = buildContractTemplateFromNetlist(netlist, { name: '自动生成模板' });
  validateContract(template);
  const report = evaluateContract(netlist, template);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
});

test('固件-原理图对账：C 头文件正常通过、错配拦截与短接冲突检测', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist());
  const okFw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins.h'));
  const okReport = evaluateFirmwareSync(netlist, okFw, { mcuRef: 'U1' });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.exitCode, 0);

  const badFw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins_wrong.h'));
  const badReport = evaluateFirmwareSync(netlist, badFw, { mcuRef: 'U1' });
  assert.equal(badReport.ok, false);
  assert.equal(badReport.exitCode, 1);
  assert.match(badReport.results[0].reason, /软硬不一致/);

  // Shorted net triggers firmware-isolation conflict
  const shortedNetlist = normalizeNetlist(makeSampleRawNetlist({ u1Scl: 'I2C_SDA', u2Scl: 'I2C_SDA', r2Net: 'I2C_SDA' }));
  const shortReport = evaluateFirmwareSync(shortedNetlist, okFw, { mcuRef: 'U1' });
  assert.equal(shortReport.ok, false);
  assert.ok(shortReport.results.some((r) => r.type === 'firmware-isolation' && !r.passed));
});

test('固件-原理图对账：支持 STM32CubeMX .ioc 解析与校验', () => {
  const iocInfo = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/stm32_demo.ioc'));
  assert.equal(iocInfo.format, 'stm32-cubemx-ioc');
  assert.equal(iocInfo.bindings.length, 3);

  const stmNetlist = normalizeNetlist({
    components: {
      u1: {
        props: { Designator: 'U1', Name: 'STM32F103C8T6' },
        pinInfoMap: {
          42: { name: 'PB6', net: 'I2C_SCL' },
          43: { name: 'PB7', net: 'I2C_SDA' },
          30: { name: 'PA9', net: 'USART1_TX' }
        }
      }
    }
  });
  const report = evaluateFirmwareSync(stmNetlist, iocInfo, { mcuRef: 'U1' });
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
});

test('原理图 <-> PCB 网表贯通校验：一致通过、缺封装报错与焊盘网络错配报错', () => {
  const sch = normalizeNetlist(makeSampleRawNetlist());
  const pcbSame = normalizeNetlist(makeSampleRawNetlist());
  const passReport = evaluateSchPcbSync(sch, pcbSame);
  assert.equal(passReport.ok, true);
  assert.equal(passReport.exitCode, 0);

  const rawMissing = makeSampleRawNetlist();
  delete rawMissing.components.c4;
  const pcbMissing = normalizeNetlist(rawMissing);
  const missReport = evaluateSchPcbSync(sch, pcbMissing);
  assert.equal(missReport.ok, false);
  assert.ok(missReport.results.some((r) => r.id === 'pcb-missing-r2' && !r.passed));

  const pcbMismatch = normalizeNetlist(makeSampleRawNetlist({ u2Sda: 'I2C_SCL', u2Scl: 'I2C_SDA' }));
  const mmReport = evaluateSchPcbSync(sch, pcbMismatch);
  assert.equal(mmReport.ok, false);
  assert.ok(mmReport.results.some((r) => r.id === 'pcb-net-mismatch-u2' && !r.passed));
});

test('交互式 HTML 报告生成与 XSS 安全转义', () => {
  const netlist = normalizeNetlist(makeSampleRawNetlist());
  const res = evaluateContract(netlist, SAMPLE_CONTRACT);
  const html = formatCheckReportHtml({
    ...res,
    project: 'C:\\demo\\<unsafe>.eprj3',
    contract: { name: '测试<script>契约' }
  });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /data-filter="fail"/);
});

test('内置标准 MCP Server 协议握手与 tools/list 返回 4 个核心工具', () => {
  const reqs = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  ].join('\n') + '\n';

  const proc = spawnSync(process.execPath, ['bin/lceda-contract.mjs', 'mcp'], {
    input: reqs,
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(proc.status, 0);
  const lines = proc.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.serverInfo.name, 'lceda-hardware-contract');
  assert.equal(lines[1].id, 2);
  const toolNames = lines[1].result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, [
    'lceda_check_contract',
    'lceda_init_contract',
    'lceda_firmware_sync',
    'lceda_pcb_sync'
  ]);
});

test('ESP32-S3 GPIO22 非法引脚回归：同时错在固件和原理图时仍坚决拒签并报 FAIL/1', () => {
  const s3BadNetlist = normalizeNetlist({
    components: {
      c1: {
        props: { Designator: 'U1', Name: 'ESP32-S3-MINI-1' },
        pinInfoMap: {
          3: { name: 'IO21_SDA', net: 'I2C_SDA' },
          4: { name: 'IO22_SCL', net: 'I2C_SCL' }
        }
      }
    }
  });
  const badFw = parseFirmwarePins(path.resolve('examples/esp32-i2c-demo/firmware/board_pins_s3_gpio22.h'));
  const report = evaluateFirmwareSync(s3BadNetlist, badFw, { mcuRef: 'U1' });
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, 1);
  assert.ok(report.results.some((r) => r.type === 'firmware-device-model' && r.state === 'FAIL'));
});
