import fs from 'node:fs';
import path from 'node:path';
import { indexNetlist } from './netlist.mjs';

/**
 * Firmware-to-Schematic Pin Contract Parser & Verifier.
 * Supports:
 *   1. C/C++ header pin definitions (ESP-IDF / Arduino / PlatformIO):
 *        #define I2C_SDA_PIN 21
 *        #define PIN_I2C_SCL GPIO_NUM_22
 *        static constexpr int SPI_MOSI_PIN = 11;
 *   2. STM32CubeMX .ioc configuration files:
 *        PB6.Signal=I2C1_SCL
 *        PB7.Signal=I2C1_SDA
 *        PA9.Signal=USART1_TX
 */

const C_DEFINE_RE = /^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:\(?\s*(?:GPIO_NUM_|GPIO|IO)?(\d+)|(P[A-K]\d+))\s*\)?/;
const C_CONST_RE = /^\s*(?:static\s+)?(?:const|constexpr)\s+(?:int|uint8_t|gpio_num_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:(?:GPIO_NUM_|GPIO|IO)?(\d+)|(P[A-K]\d+))\s*;/;
const IOC_SIGNAL_RE = /^\s*(P[A-K]\d+)(?:-[A-Za-z0-9_]+)?\.Signal\s*=\s*([A-Za-z0-9_]+)\s*$/;
const IOC_LABEL_RE = /^\s*(P[A-K]\d+)(?:-[A-Za-z0-9_]+)?\.GPIO_Label\s*=\s*(.+?)\s*$/;

function normalizeSignalName(macroName) {
  return String(macroName || '')
    .trim()
    .replace(/^(PIN_|GPIO_|BOARD_|CONFIG_)/i, '')
    .replace(/(_PIN|_GPIO|_NUM)$/i, '')
    .toUpperCase();
}

export function parseFirmwarePins(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`固件引脚定义文件不存在: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();
  const content = fs.readFileSync(abs, 'utf8');
  const lines = content.split(/\r?\n/);

  if (ext === '.ioc') {
    return {
      format: 'stm32-cubemx-ioc',
      file: abs,
      bindings: parseCubeMxIoc(lines)
    };
  }
  return {
    format: 'c-header',
    file: abs,
    bindings: parseCHeader(lines)
  };
}

function parseCubeMxIoc(lines) {
  const signals = new Map();
  const labels = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const mSig = IOC_SIGNAL_RE.exec(line);
    if (mSig) {
      const gpio = mSig[1].toUpperCase();
      const signal = mSig[2].trim();
      if (!/^GPIO_(Input|Output|Analog|EXTI)/i.test(signal)) {
        signals.set(gpio, { gpio, signal: signal.toUpperCase(), rawSignal: signal, line: i + 1 });
      } else if (!signals.has(gpio)) {
        signals.set(gpio, { gpio, signal: signal.toUpperCase(), rawSignal: signal, line: i + 1 });
      }
      continue;
    }
    const mLbl = IOC_LABEL_RE.exec(line);
    if (mLbl) {
      labels.set(mLbl[1].toUpperCase(), mLbl[2].trim());
    }
  }
  const bindings = [];
  for (const [gpio, info] of signals.entries()) {
    const label = labels.get(gpio);
    const signal = label ? label.toUpperCase().replace(/[^A-Z0-9_]+/g, '_') : info.signal;
    bindings.push({
      gpio,
      signal,
      rawSymbol: label || info.rawSignal,
      line: info.line
    });
  }
  return bindings;
}

function parseCHeader(lines) {
  const bindings = [];
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].replace(/\/\/.*$/, '').trim();
    if (!clean) continue;
    const m = C_DEFINE_RE.exec(clean) || C_CONST_RE.exec(clean);
    if (!m) continue;
    const macro = m[1];
    const num = m[2];
    const portPin = m[3];
    // Only treat macros that look like pin/bus definitions (skip generic constants like BAUD_RATE)
    if (!/(PIN|GPIO|SDA|SCL|TX|RX|MOSI|MISO|SCK|SCLK|CS|SS|RST|RESET|LED|BTN|INT|IRQ|PWM|ADC|EN)/i.test(macro)) {
      continue;
    }
    const gpio = portPin ? portPin.toUpperCase() : `IO${num}`;
    const signal = normalizeSignalName(macro);
    if (!signal) continue;
    bindings.push({
      gpio,
      signal,
      rawSymbol: macro,
      line: i + 1
    });
  }
  return bindings;
}

function signalMatchesNet(signal, actualNet) {
  if (!actualNet) return false;
  const s = String(signal).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const n = String(actualNet).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s === n) return true;
  if (n.includes(s) || s.includes(n)) return true;
  return false;
}

/**
 * Verify that firmware pin definitions match the actual schematic netlist on the specified MCU ref (e.g. U1).
 */
export function evaluateFirmwareSync(normalizedNetlist, firmwareInfo, opts = {}) {
  const mcuRef = String(opts.mcuRef || 'U1').trim();
  const index = indexNetlist(normalizedNetlist);
  const results = [];

  for (const binding of firmwareInfo.bindings) {
    const spec = `${mcuRef}:${binding.gpio}`;
    const lookup = index.lookupEndpoint(spec);
    const id = `fw-${binding.gpio.toLowerCase()}-${binding.signal.toLowerCase()}`;

    if (!lookup.partExists) {
      results.push({
        id,
        type: 'firmware-sync',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        passed: false,
        firmware: binding,
        actual: lookup,
        reason: `原理图网表中未找到主控器件 ${mcuRef}`,
        fixHint: `请通过 --mcu <位号> 指定正确的主控位号`
      });
      continue;
    }

    if (!lookup.pinExists) {
      results.push({
        id,
        type: 'firmware-sync',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        passed: false,
        firmware: binding,
        actual: lookup,
        reason: `主控 ${mcuRef} 上未找到匹配 "${binding.gpio}" 的引脚名`,
        fixHint: `请核对原理图 ${mcuRef} 符号引脚命名或固件第 ${binding.line} 行定义 (${binding.rawSymbol})`
      });
      continue;
    }

    if (!lookup.net) {
      results.push({
        id,
        type: 'firmware-sync',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        passed: false,
        firmware: binding,
        actual: lookup,
        reason: `原理图 ${lookup.endpoint} 当前悬空未连接网络，但固件将其分配为 ${binding.signal}`,
        fixHint: `请在原理图连接 ${lookup.endpoint} 至 ${binding.signal}，或修正固件第 ${binding.line} 行`
      });
      continue;
    }

    const matched = signalMatchesNet(binding.signal, lookup.net);
    results.push({
      id,
      type: 'firmware-sync',
      description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
      passed: matched,
      firmware: binding,
      actual: lookup,
      reason: matched
        ? `软硬一致：固件 ${binding.rawSymbol} (${binding.gpio}) 与原理图 ${lookup.endpoint} 均对应网络 ${lookup.net}`
        : `软硬不一致：固件第 ${binding.line} 行将 ${binding.gpio} 定义为 ${binding.signal}，但原理图 ${lookup.endpoint} 实际连接到网络 "${lookup.net}"`,
      fixHint: matched
        ? null
        : `请核对并统一固件 (${path.basename(firmwareInfo.file)}:${binding.line}) 或原理图 ${lookup.endpoint} 的信号分配`
    });
  }

  // Also check if two distinct firmware signals accidentally land on the exact same schematic net!
  const netToBindings = new Map();
  for (const r of results) {
    if (r.actual && r.actual.net) {
      if (!netToBindings.has(r.actual.net)) netToBindings.set(r.actual.net, []);
      netToBindings.get(r.actual.net).push(r);
    }
  }
  for (const [netName, group] of netToBindings.entries()) {
    const distinctSignals = [...new Set(group.map((g) => g.firmware.signal))];
    if (distinctSignals.length > 1) {
      results.push({
        id: `fw-conflict-${netName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        type: 'firmware-isolation',
        description: `固件不同信号在原理图上不得短接至同一网络`,
        passed: false,
        actual: {
          sharedNet: netName,
          signals: group.map((g) => `${g.firmware.rawSymbol}(${g.actual.endpoint})`)
        },
        reason: `软硬冲突：固件中独立的信号 ${distinctSignals.join('、')} 在原理图上被短接到了同一网络 "${netName}"`,
        fixHint: `请断开原理图网络 "${netName}" 上的短接连线，使 ${distinctSignals.join(' 与 ')} 保持独立`
      });
    }
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  return {
    ok: failedCount === 0,
    status: failedCount === 0 ? 'PASS' : 'VIOLATION',
    exitCode: failedCount === 0 ? 0 : 1,
    mcuRef,
    firmware: {
      file: firmwareInfo.file,
      format: firmwareInfo.format,
      bindingsCount: firmwareInfo.bindings.length
    },
    summary: {
      total: results.length,
      passed: passedCount,
      failed: failedCount
    },
    netlistStats: normalizedNetlist.stats,
    results
  };
}
