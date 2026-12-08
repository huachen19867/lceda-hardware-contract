import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContract } from '../src/contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRESETS_DIR = path.resolve(__dirname, '../presets');

const EXPECTED_PRESETS = [
  'esp32-s3-i2c-minimal.yaml',
  'stm32f103-swd-uart.yaml',
  'rp2040-qspi-usb.yaml',
  'ra6e2-core-board.yaml',
  'spi-flash-3v3-guard.yaml',
];

for (const file of EXPECTED_PRESETS) {
  test(`预设模板校验：presets/${file} 通过零依赖 YAML 解析与严格 Schema 验证`, () => {
    const fullPath = path.join(PRESETS_DIR, file);
    assert.equal(fs.existsSync(fullPath), true, `预设文件应存在: ${file}`);
    const { contract } = loadContract(fullPath);
    assert.equal(contract.schemaVersion, '1.1');
    assert.ok(typeof contract.name === 'string' && contract.name.length > 0);
    assert.ok(Array.isArray(contract.rules) && contract.rules.length >= 4, `${file} 至少包含 4 条核心规则`);
    const ids = new Set(contract.rules.map(r => r.id));
    assert.equal(ids.size, contract.rules.length, `${file} 规则 ID 不得重复`);
  });
}
