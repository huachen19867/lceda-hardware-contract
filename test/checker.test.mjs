import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeNetlist } from '../src/netlist.mjs';
import { evaluateContract } from '../src/checker.mjs';
import { buildContractTemplateFromNetlist, validateContract } from '../src/contract.mjs';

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
          1: { net: '3V3' },
          2: { net: 'GND' },
          3: { net: 'I2C_SDA' },
          4: { net: u1Scl }
        }
      },
      c2: {
        props: { Designator: 'U2', Name: 'BME280' },
        pinInfoMap: {
          1: { net: '3V3' },
          2: { net: 'GND' },
          3: { net: u2Sda },
          4: { net: u2Scl }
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
