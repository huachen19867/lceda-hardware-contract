import fs from 'node:fs';
import path from 'node:path';
import { parseEndpoint } from './netlist.mjs';

export class ContractValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContractValidationError';
    this.code = 'CONTRACT_INVALID';
  }
}

export function loadContract(contractPath) {
  const abs = path.resolve(contractPath);
  if (!fs.existsSync(abs)) {
    throw new ContractValidationError(`契约文件不存在: ${abs}`);
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new ContractValidationError(`契约文件 JSON 解析失败 (${abs}): ${err.message}`);
  }
  validateContract(data);
  return {
    path: abs,
    contract: data
  };
}

export function validateContract(contract) {
  if (!contract || typeof contract !== 'object') {
    throw new ContractValidationError('契约根节点必须是 JSON 对象');
  }
  if (!Array.isArray(contract.rules) || contract.rules.length === 0) {
    throw new ContractValidationError('契约必须包含非空的 rules 数组');
  }
  const seenIds = new Set();
  for (let i = 0; i < contract.rules.length; i += 1) {
    const rule = contract.rules[i];
    const prefix = `rules[${i}]`;
    if (!rule || typeof rule !== 'object') {
      throw new ContractValidationError(`${prefix} 必须是对象`);
    }
    const id = String(rule.id || '').trim();
    if (!id) {
      throw new ContractValidationError(`${prefix} 缺少非空 id`);
    }
    if (seenIds.has(id)) {
      throw new ContractValidationError(`规则 id 重复: ${id}`);
    }
    seenIds.add(id);

    const type = String(rule.type || '').trim();
    if (type === 'connected') {
      if (!Array.isArray(rule.endpoints) || rule.endpoints.length < 2) {
        throw new ContractValidationError(`规则 "${id}" (connected) 需要至少 2 个 endpoints`);
      }
      for (const ep of rule.endpoints) {
        try {
          parseEndpoint(ep);
        } catch (err) {
          throw new ContractValidationError(`规则 "${id}": ${err.message}`);
        }
      }
    } else if (type === 'isolated') {
      if (!Array.isArray(rule.groupA) || rule.groupA.length === 0 || !Array.isArray(rule.groupB) || rule.groupB.length === 0) {
        throw new ContractValidationError(`规则 "${id}" (isolated) 需要非空的 groupA 与 groupB`);
      }
      for (const ep of [...rule.groupA, ...rule.groupB]) {
        try {
          parseEndpoint(ep);
        } catch (err) {
          throw new ContractValidationError(`规则 "${id}": ${err.message}`);
        }
      }
    } else if (type === 'required') {
      const hasEndpoints = Array.isArray(rule.endpoints) && rule.endpoints.length > 0;
      const hasRefs = Array.isArray(rule.refs) && rule.refs.length > 0;
      if (!hasEndpoints && !hasRefs) {
        throw new ContractValidationError(`规则 "${id}" (required) 至少需要提供 endpoints 或 refs`);
      }
      if (hasEndpoints) {
        for (const ep of rule.endpoints) {
          try {
            parseEndpoint(ep);
          } catch (err) {
            throw new ContractValidationError(`规则 "${id}": ${err.message}`);
          }
        }
      }
    } else {
      throw new ContractValidationError(`规则 "${id}" 使用了不支持的类型 "${type}"（支持: connected, isolated, required）`);
    }
  }
}

/**
 * Generate an initial hardware contract template from a verified baseline netlist.
 */
export function buildContractTemplateFromNetlist(normalized, opts = {}) {
  const rules = [];
  const multiPinNets = Object.entries(normalized.nets || {})
    .filter(([, endpoints]) => Array.isArray(endpoints) && endpoints.length >= 2)
    .sort((a, b) => a[0].localeCompare(b[0]));

  // 1. Required components rule
  const refs = (normalized.parts || []).map((p) => p.ref);
  if (refs.length > 0) {
    rules.push({
      id: 'req-components',
      type: 'required',
      description: '核心器件位号必须存在于原理图网表中',
      refs
    });
  }

  // 2. Connected rules for each multi-pin net (prioritize named non-auto nets first)
  const namedNets = multiPinNets.filter(([netName]) => !/^(\$|\$1N|N\$)/i.test(netName));
  const selectedNets = namedNets.length > 0 ? namedNets : multiPinNets;

  for (const [netName, endpoints] of selectedNets) {
    const safeId = netName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'net';
    rules.push({
      id: `conn-${safeId}`,
      type: 'connected',
      description: `关键网络 ${netName} 的声明端点必须保持连通`,
      expectedNet: netName,
      endpoints
    });
  }

  // 3. Heuristic isolation rule for common paired signals (e.g., SDA/SCL, TX/RX, DP/DM)
  const pairPatterns = [
    [/SDA/i, /SCL/i, 'i2c-sda-scl-isolated', 'I2C 总线 SDA 与 SCL 必须保持独立网络'],
    [/TXD?/i, /RXD?/i, 'uart-tx-rx-isolated', 'UART TX 与 RX 必须保持独立网络'],
    [/3V3|VCC|VDD|5V/i, /^GND$/i, 'power-gnd-isolated', '主电源网络与 GND 必须保持隔离']
  ];

  for (const [reA, reB, ruleId, desc] of pairPatterns) {
    const netA = selectedNets.find(([name]) => reA.test(name));
    const netB = selectedNets.find(([name]) => reB.test(name));
    if (netA && netB && netA[0] !== netB[0]) {
      rules.push({
        id: ruleId,
        type: 'isolated',
        description: desc,
        groupA: netA[1],
        groupB: netB[1]
      });
    }
  }

  return {
    schemaVersion: '1.0',
    name: opts.name || '硬件原理图连接契约（由基准网表初始化）',
    description: opts.description || '请按实际软硬接口意图删减无关网络，并保留关键断言纳入版本管理。',
    sheet: opts.sheet || null,
    rules
  };
}
