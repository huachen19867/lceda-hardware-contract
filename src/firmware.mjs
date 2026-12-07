import fs from 'node:fs';
import path from 'node:path';
import { indexNetlist } from './netlist.mjs';
import { GateExecutionError, finalizeVerdict } from './gate.mjs';
import { resolveDeviceModel, validateGpioOnModel } from './device-models.mjs';

/**
 * Firmware-to-Schematic Pin Contract Parser & Verifier.
 * Strict matching only: NO substring includes() guessing!
 * Supports:
 *   1. C/C++ header pin definitions (ESP-IDF / Arduino / PlatformIO)
 *   2. STM32CubeMX .ioc configuration files
 *   3. Optional @device / @mcu model header directive or explicit --mcu-model
 */

const C_DEFINE_DECL_RE = /^\s*#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.+?)\s*$/;
const C_CONST_DECL_RE = /^\s*(?:static\s+)?(?:const|constexpr)\s+(?:int|uint8_t|gpio_num_t)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*;\s*$/;
const IOC_SIGNAL_RE = /^\s*(P[A-K]\d+)(?:-[A-Za-z0-9_]+)?\.Signal\s*=\s*([A-Za-z0-9_]+)\s*$/;
const IOC_LABEL_RE = /^\s*(P[A-K]\d+)(?:-[A-Za-z0-9_]+)?\.GPIO_Label\s*=\s*(.+?)\s*$/;

function stripOuterParens(expr) {
  let s = String(expr || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrappedWhole = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        wrappedWhole = false;
        break;
      }
    }
    if (!wrappedWhole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function normalizeSignalToken(name) {
  return String(name || '')
    .trim()
    .replace(/^(PIN_|GPIO_|BOARD_|CONFIG_)/i, '')
    .replace(/(_PIN|_GPIO|_NUM)$/i, '')
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function canonicalNetKey(name) {
  return String(name || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

export function parseFirmwarePins(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new GateExecutionError('FIRMWARE_NOT_FOUND', `固件引脚定义文件不存在: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();
  const content = fs.readFileSync(abs, 'utf8');
  const lines = content.split(/\r?\n/);

  let declaredModel = null;
  for (const ln of lines) {
    const mModel = /@mcu\s+([A-Za-z0-9_-]+)/i.exec(ln) || /^Mcu\.Name\s*=\s*([A-Za-z0-9_-]+)/i.exec(ln);
    if (mModel) {
      declaredModel = mModel[1].trim();
      break;
    }
  }

  if (ext === '.ioc') {
    return {
      format: 'stm32-cubemx-ioc',
      file: abs,
      declaredModel,
      bindings: parseCubeMxIoc(lines),
      unsupportedBindings: []
    };
  }
  const parsed = parseCHeader(lines);
  return {
    format: 'c-header',
    file: abs,
    declaredModel,
    bindings: parsed.bindings,
    unsupportedBindings: parsed.unsupportedBindings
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
    const signal = label ? normalizeSignalToken(label) : info.signal;
    bindings.push({
      gpio,
      signal,
      rawSymbol: label || info.rawSignal,
      line: info.line
    });
  }
  return bindings;
}

function parseStaticIfExpr(expr) {
  const s = stripOuterParens(expr).trim();
  if (/^(0|false|0x0+)$/i.test(s)) return 'DEAD';
  if (/^(1|true)$/i.test(s)) return 'ACTIVE';
  return 'UNKNOWN';
}

function isIncludeGuardDefine(lines, idx, guardSym) {
  for (let j = idx + 1; j < lines.length; j += 1) {
    const clean = lines[j].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '').trim();
    if (!clean) continue;
    const m = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(clean);
    return Boolean(m && m[1] === guardSym);
  }
  return false;
}

function stripCCommentsPreservingLines(rawLines) {
  const src = rawLines.join('\n');
  let out = '';
  let inBlock = false;
  let inLine = false;
  let inStr = null;
  let unclosedBlockLine = null;
  let lineNo = 1;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        lineNo += 1;
        out += '\n';
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        out += '  ';
        i += 1;
      } else if (ch === '\n') {
        lineNo += 1;
        out += '\n';
      } else {
        out += ' ';
      }
      continue;
    }
    if (inStr) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        if (next === '\n') lineNo += 1;
        i += 1;
      } else if (ch === inStr) {
        inStr = null;
      } else if (ch === '\n') {
        lineNo += 1;
        inStr = null;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLine = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      unclosedBlockLine = lineNo;
      out += '  ';
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += ch;
      continue;
    }
    if (ch === '\n') lineNo += 1;
    out += ch;
  }

  return {
    lines: out.split('\n'),
    unclosedBlockLine: inBlock ? unclosedBlockLine : null
  };
}

function parseCHeader(rawLines) {
  const stripped = stripCCommentsPreservingLines(rawLines);
  const lines = stripped.lines;
  const bindings = [];
  const unsupportedBindings = [];
  const condStack = []; // elements: { state: 'ACTIVE'|'DEAD'|'UNKNOWN', hadActive: boolean, isGuard?: boolean }

  if (stripped.unclosedBlockLine !== null) {
    unsupportedBindings.push({
      rawSymbol: 'UNCLOSED_COMMENT',
      signal: 'UNCLOSED_COMMENT',
      rawExpr: `第 ${stripped.unclosedBlockLine} 行起存在未闭合的 /* 块注释`,
      line: stripped.unclosedBlockLine
    });
  }

  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i].trim();
    if (!clean) continue;

    // Preprocessor conditional directives (#if / #ifdef / #ifndef / #elif / #else / #endif)
    let mCond;
    if ((mCond = /^#\s*if(?:\s+|(?=\())(.+)$/.exec(clean))) {
      const parentDead = condStack.some((f) => f.state === 'DEAD');
      const st = parentDead ? 'DEAD' : parseStaticIfExpr(mCond[1]);
      condStack.push({ state: st, hadActive: st === 'ACTIVE', hadUnknown: st === 'UNKNOWN' });
      continue;
    }
    if ((mCond = /^#\s*ifndef\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(clean))) {
      const parentDead = condStack.some((f) => f.state === 'DEAD');
      const isGuard = !parentDead && isIncludeGuardDefine(lines, i, mCond[1]);
      const st = parentDead ? 'DEAD' : (isGuard ? 'ACTIVE' : 'UNKNOWN');
      condStack.push({ state: st, hadActive: isGuard, hadUnknown: st === 'UNKNOWN', isGuard });
      continue;
    }
    if (/^#\s*ifdef\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/.test(clean)) {
      const parentDead = condStack.some((f) => f.state === 'DEAD');
      const st = parentDead ? 'DEAD' : 'UNKNOWN';
      condStack.push({ state: st, hadActive: false, hadUnknown: st === 'UNKNOWN' });
      continue;
    }
    if ((mCond = /^#\s*elif(?:\s+|(?=\())(.+)$/.exec(clean))) {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1];
        const parentDead = condStack.slice(0, -1).some((f) => f.state === 'DEAD');
        if (parentDead || top.hadActive) {
          top.state = 'DEAD';
        } else {
          const st = parseStaticIfExpr(mCond[1]);
          if (st === 'DEAD') {
            top.state = 'DEAD';
          } else if (top.hadUnknown) {
            // An earlier branch might have been taken -> this #elif CANNOT be proven ACTIVE!
            top.state = 'UNKNOWN';
            if (st === 'ACTIVE') top.hadActive = true;
          } else {
            top.state = st;
            if (st === 'ACTIVE') top.hadActive = true;
            if (st === 'UNKNOWN') top.hadUnknown = true;
          }
        }
      }
      continue;
    }
    if (/^#\s*else\b/.test(clean)) {
      if (condStack.length > 0) {
        const top = condStack[condStack.length - 1];
        const parentDead = condStack.slice(0, -1).some((f) => f.state === 'DEAD');
        if (parentDead || top.hadActive) {
          top.state = 'DEAD';
        } else if (top.hadUnknown) {
          top.state = 'UNKNOWN';
        } else {
          top.state = 'ACTIVE';
          top.hadActive = true;
        }
      }
      continue;
    }
    if (/^#\s*endif\b/.test(clean)) {
      if (condStack.length > 0) condStack.pop();
      continue;
    }

    if (condStack.some((f) => f.state === 'DEAD')) {
      continue;
    }

    // Handle #undef SYMBOL
    const mUndef = /^#\s*undef\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(clean);
    if (mUndef) {
      const sym = mUndef[1];
      if (condStack.some((f) => f.state === 'UNKNOWN')) {
        unsupportedBindings.push({
          rawSymbol: sym,
          signal: normalizeSignalToken(sym) || sym,
          rawExpr: `${clean} [位于无法静态求值分支中的 #undef]`,
          line: i + 1
        });
      } else {
        for (let k = bindings.length - 1; k >= 0; k -= 1) {
          if (bindings[k].rawSymbol === sym) bindings.splice(k, 1);
        }
        for (let k = unsupportedBindings.length - 1; k >= 0; k -= 1) {
          if (unsupportedBindings[k].rawSymbol === sym) unsupportedBindings.splice(k, 1);
        }
      }
      continue;
    }

    const m = C_DEFINE_DECL_RE.exec(clean) || C_CONST_DECL_RE.exec(clean);
    if (!m) continue;
    const macro = m[1];
    const rhsRaw = m[2].trim();
    if (!/(PIN|GPIO|SDA|SCL|TX|RX|MOSI|MISO|SCK|SCLK|CS|SS|RST|RESET|LED|BTN|INT|IRQ|PWM|ADC|EN)/i.test(macro)) {
      continue;
    }
    const signal = normalizeSignalToken(macro);
    if (!signal) continue;

    if (condStack.some((f) => f.state === 'UNKNOWN')) {
      unsupportedBindings.push({
        rawSymbol: macro,
        signal,
        rawExpr: `${clean} [位于无法静态求值的条件编译分支]`,
        line: i + 1
      });
      continue;
    }

    const rhs = stripOuterParens(rhsRaw);
    const numMatch = /^(?:GPIO_NUM_|GPIO|IO)?(\d+)$/.exec(rhs);
    const portMatch = /^(P[A-K]\d+)$/i.exec(rhs);
    if (numMatch || portMatch) {
      const gpio = portMatch ? portMatch[1].toUpperCase() : `IO${numMatch[1]}`;
      bindings.push({
        gpio,
        signal,
        rawSymbol: macro,
        line: i + 1
      });
    } else {
      unsupportedBindings.push({
        rawSymbol: macro,
        signal,
        rawExpr: rhsRaw,
        line: i + 1
      });
    }
  }
  return { bindings, unsupportedBindings };
}

/**
 * Exact signal-to-net matching:
 *   - No bidirectional substring `includes()`! ("I2C_SDA" NEVER matches "I2C_SDA_BACKUP")
 *   - Supports exact normalized equality (ignoring punctuation/case: I2C_SDA === I2C_SDA / I2CSDA)
 *     OR explicit user/contract signalMap mapping.
 */
function matchSignalStrict(binding, actualNet, signalMap = null) {
  if (!actualNet) return false;
  if (signalMap && typeof signalMap === 'object') {
    const mapped = signalMap[binding.rawSymbol] || signalMap[binding.signal];
    if (mapped) {
      const allowed = Array.isArray(mapped) ? mapped : [mapped];
      return allowed.some((net) => String(net).trim().toUpperCase() === String(actualNet).trim().toUpperCase());
    }
  }
  const s = canonicalNetKey(binding.signal);
  const n = canonicalNetKey(actualNet);
  return Boolean(s && n && s === n);
}

/**
 * Verify firmware pin definitions against the schematic netlist on the specified MCU ref.
 * Enforces non-empty bindings, strict matching, device-model GPIO legality, and ambiguity detection.
 */
export function evaluateFirmwareSync(normalizedNetlist, firmwareInfo, opts = {}) {
  if (!normalizedNetlist || !Array.isArray(normalizedNetlist.parts) || normalizedNetlist.parts.length === 0) {
    throw new GateExecutionError('EMPTY_NETLIST', '原理图网表没有任何器件，无法执行固件对账');
  }
  const bindings = Array.isArray(firmwareInfo?.bindings) ? firmwareInfo.bindings : [];
  const unsupported = Array.isArray(firmwareInfo?.unsupportedBindings) ? firmwareInfo.unsupportedBindings : [];
  if (bindings.length === 0 && unsupported.length === 0) {
    throw new GateExecutionError(
      'EMPTY_FIRMWARE_BINDINGS',
      `未在固件文件 ${firmwareInfo?.file || '<unknown>'} 中提取到有效引脚绑定，拒绝放行。`
    );
  }

  const mcuRef = String(opts.mcuRef || 'U1').trim();
  const index = indexNetlist(normalizedNetlist);
  const mcuPart = index.partByRef.get(mcuRef) || null;
  const signalMap = opts.signalMap || null;

  const optModelHint = opts.mcuModel ? String(opts.mcuModel).trim() : null;
  const optModel = optModelHint ? resolveDeviceModel(optModelHint) : null;
  if (optModelHint && !optModel) {
    throw new GateExecutionError(
      'UNKNOWN_DEVICE_MODEL',
      `显式指定的 --mcu-model "${optModelHint}" 不在已验证器件模型库中，拒绝静默跳过 GPIO 合法性校验。`
    );
  }

  const fwModelHint = firmwareInfo.declaredModel ? String(firmwareInfo.declaredModel).trim() : null;
  const fwModel = fwModelHint ? resolveDeviceModel(fwModelHint) : null;
  const partModelHint = mcuPart?.value || mcuPart?.device || mcuPart?.name || null;
  const partModel = partModelHint ? resolveDeviceModel(partModelHint) : null;

  if (optModel && fwModel && optModel.modelId !== fwModel.modelId) {
    throw new GateExecutionError(
      'DEVICE_MODEL_CONFLICT',
      `显式 --mcu-model (${optModel.modelId}) 与固件声明 @mcu (${fwModel.modelId}) 冲突！`
    );
  }
  if (optModel && partModel && optModel.modelId !== partModel.modelId) {
    throw new GateExecutionError(
      'DEVICE_MODEL_CONFLICT',
      `显式 --mcu-model (${optModel.modelId}) 与原理图主控 ${mcuRef} 型号 (${partModel.modelId}) 冲突！`
    );
  }
  if (fwModel && partModel && fwModel.modelId !== partModel.modelId) {
    throw new GateExecutionError(
      'DEVICE_MODEL_CONFLICT',
      `固件声明 @mcu (${fwModel.modelId}) 与原理图主控 ${mcuRef} 型号 (${partModel.modelId}) 冲突！`
    );
  }

  const deviceModel = optModel || fwModel || partModel || null;
  const results = [];

  // Reject multi-unit internal pin conflicts on the target MCU immediately (P0-5)
  const mcuConflicts = (normalizedNetlist.pinConflicts || []).filter((c) => c.ref === mcuRef);
  for (const conflict of mcuConflicts) {
    results.push({
      id: `fw-mcu-pin-conflict-${mcuRef.toLowerCase()}-${conflict.pin}`,
      type: 'netlist-integrity',
      state: 'FAIL',
      description: `主控 ${mcuRef} 多单元引脚完整性校验`,
      reason: `主控 ${mcuRef}.${conflict.pin} 在多单元合并时存在冲突网络（${conflict.nets.join(' vs ')}），拒绝签发固件对账通过`,
      fixHint: `请检查并消除原理图 ${mcuRef}.${conflict.pin} 的多单元网络冲突`
    });
  }

  if (fwModelHint && !fwModel) {
    results.push({
      id: 'fw-declared-model-unknown',
      type: 'firmware-device-model',
      state: 'UNKNOWN',
      description: `固件声明主控型号识别 (${fwModelHint})`,
      reason: `固件声明的 @mcu "${fwModelHint}" 缺少已验证器件模型，无法验证其芯片合法性`,
      fixHint: '请确认型号拼写或在 src/device-models.mjs 注册该芯片的数据手册 GPIO 列表'
    });
  } else if (optModel && fwModel && optModel.modelId !== fwModel.modelId) {
    results.push({
      id: 'fw-declared-model-conflict',
      type: 'firmware-device-model',
      state: 'FAIL',
      description: `主控型号声明一致性 (${optModel.modelId} vs ${fwModel.modelId})`,
      reason: `显式参数 --mcu-model (${optModel.modelId}) 与固件文件 @mcu (${fwModel.modelId}) 冲突`,
      fixHint: '请统一 --mcu-model 与固件头部的 @mcu 声明'
    });
  }

  for (const u of unsupported) {
    results.push({
      id: `fw-expr-${u.rawSymbol.toLowerCase()}`,
      type: 'firmware-parse',
      state: 'UNKNOWN',
      description: `固件常量表达式解析 (${u.rawSymbol})`,
      firmware: u,
      reason: `不支持的固件常量表达式 "${u.rawExpr}"（${path.basename(firmwareInfo.file)}:${u.line}），拒绝截断猜测前缀`,
      fixHint: '请将固件引脚宏定义为明确单值常量（如 #define I2C_SDA_PIN 9），或使用显式硬件契约'
    });
  }

  const requiresOutputDriver = (sig, rawSym) => {
    const tokens = `${sig || ''} ${rawSym || ''}`;
    return /(?:^|[^A-Z0-9])(?:TX|TXD|UART_TX|MOSI|SCK|SCLK|SCL|CS|SS|RST|RESET|LED|PWM|EN|OUT|DOUT|SDA)(?:$|[^A-Z0-9])/i.test(tokens) ||
      /(?:_TX|_TXD|_MOSI|_SCK|_SCLK|_SCL|_CS|_SS|_RST|_RESET|_LED|_PWM|_EN|_OUT|_SDA)(?:$|_)/i.test(tokens);
  };

  for (const binding of bindings) {
    const id = `fw-${binding.gpio.toLowerCase()}-${binding.signal.toLowerCase()}`;

    // 1. Check chip GPIO legality AND output capability against datasheet model
    if (deviceModel) {
      const gpioCheck = validateGpioOnModel(deviceModel, binding.gpio);
      if (gpioCheck.known && !gpioCheck.legal) {
        results.push({
          id,
          type: 'firmware-device-model',
          state: 'FAIL',
          description: `芯片模型合法性核验 (${deviceModel.modelId}: ${binding.rawSymbol} -> ${binding.gpio})`,
          firmware: binding,
          deviceModel: deviceModel.modelId,
          datasheetRef: gpioCheck.datasheetRef,
          reason: `芯片引脚非法：${gpioCheck.reason}（固件 ${path.basename(firmwareInfo.file)}:${binding.line}）`,
          fixHint: `请核对 ${deviceModel.modelId} 数据手册并修改固件及原理图引脚分配`
        });
        continue;
      }
      if (gpioCheck.inputOnly && requiresOutputDriver(binding.signal, binding.rawSymbol)) {
        results.push({
          id,
          type: 'firmware-device-model',
          state: 'FAIL',
          description: `芯片引脚方向能力核验 (${deviceModel.modelId}: ${binding.rawSymbol} -> ${binding.gpio})`,
          firmware: binding,
          deviceModel: deviceModel.modelId,
          datasheetRef: gpioCheck.datasheetRef,
          reason: `引脚方向能力违例：${deviceModel.modelId} 的 ${binding.gpio} 为仅输入（input-only）引脚，不能驱动输出信号 ${binding.signal}（固件 ${path.basename(firmwareInfo.file)}:${binding.line}）`,
          fixHint: `请将 ${binding.signal} 改配到支持输出的 GPIO 引脚`
        });
        continue;
      }
    }

    const spec = `${mcuRef}:${binding.gpio}`;
    const lookup = index.lookupEndpoint(spec);

    if (!lookup.partExists) {
      results.push({
        id,
        type: 'firmware-sync',
        state: 'FAIL',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        firmware: binding,
        actual: lookup,
        reason: `原理图网表中未找到主控器件 ${mcuRef}`,
        fixHint: `请通过 --mcu <位号> 指定正确的主控位号`
      });
      continue;
    }

    if (lookup.ambiguous) {
      results.push({
        id,
        type: 'firmware-sync',
        state: 'UNKNOWN',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        firmware: binding,
        actual: lookup,
        reason: `主控 ${mcuRef} 上存在多个匹配 "${binding.gpio}" 的候选引脚（${lookup.candidates.join('、')}），无法唯一裁决`,
        fixHint: `请消除原理图引脚命名歧义或通过显式契约/引脚号指定`
      });
      continue;
    }

    if (!lookup.pinExists) {
      results.push({
        id,
        type: 'firmware-sync',
        state: 'FAIL',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        firmware: binding,
        actual: lookup,
        reason: `主控 ${mcuRef} 上未找到匹配 "${binding.gpio}" 的引脚`,
        fixHint: `请核对原理图 ${mcuRef} 符号引脚命名或固件第 ${binding.line} 行定义 (${binding.rawSymbol})`
      });
      continue;
    }

    if (!lookup.net) {
      results.push({
        id,
        type: 'firmware-sync',
        state: 'FAIL',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        firmware: binding,
        actual: lookup,
        reason: `原理图 ${lookup.endpoint} 当前悬空未连接网络，但固件将其分配为 ${binding.signal}`,
        fixHint: `请在原理图连接 ${lookup.endpoint} 至 ${binding.signal}，或修正固件第 ${binding.line} 行`
      });
      continue;
    }

    if (lookup.net && mcuConflicts.some((c) => String(c.pin) === String(lookup.pin))) {
      results.push({
        id,
        type: 'firmware-sync',
        state: 'FAIL',
        description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
        firmware: binding,
        actual: lookup,
        reason: `引脚 ${lookup.endpoint} 所属物理引脚 ${mcuRef}.${lookup.pin} 存在多单元冲突网络，无法确认唯一绑定`,
        fixHint: `请先消除 ${mcuRef}.${lookup.pin} 的原理图多单元网络冲突`
      });
      continue;
    }

    const matched = matchSignalStrict(binding, lookup.net, signalMap);
    results.push({
      id,
      type: 'firmware-sync',
      state: matched ? 'PASS' : 'FAIL',
      description: `固件 ${binding.rawSymbol} (${binding.gpio} -> ${binding.signal}) 与原理图 ${mcuRef} 对账`,
      firmware: binding,
      actual: lookup,
      reason: matched
        ? `软硬一致：固件 ${binding.rawSymbol} (${binding.gpio}) 与原理图 ${lookup.endpoint} 均精确对应网络 ${lookup.net}`
        : `软硬不一致：固件第 ${binding.line} 行将 ${binding.gpio} 定义为 ${binding.signal}，但原理图 ${lookup.endpoint} 实际连接到网络 "${lookup.net}"`,
      fixHint: matched
        ? null
        : `请核对并统一固件 (${path.basename(firmwareInfo.file)}:${binding.line}) 或原理图 ${lookup.endpoint} 的信号分配（或通过 signalMap 显式声明别名）`
    });
  }

  // Detect multiple distinct firmware signals landing on the exact same schematic net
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
        state: 'FAIL',
        description: `固件不同信号在原理图上不得短接至同一网络`,
        actual: {
          sharedNet: netName,
          signals: group.map((g) => `${g.firmware.rawSymbol}(${g.actual.endpoint})`)
        },
        reason: `软硬冲突：固件中独立的信号 ${distinctSignals.join('、')} 在原理图上被短接到了同一网络 "${netName}"`,
        fixHint: `请断开原理图网络 "${netName}" 上的短接连线，使 ${distinctSignals.join(' 与 ')} 保持独立`
      });
    }
  }

  return finalizeVerdict(results, {
    mcuRef,
    deviceModel: deviceModel ? deviceModel.modelId : null,
    firmware: {
      file: firmwareInfo.file,
      format: firmwareInfo.format,
      bindingsCount: firmwareInfo.bindings.length
    },
    netlistStats: normalizedNetlist.stats
  });
}
