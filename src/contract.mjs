import fs from 'node:fs';
import path from 'node:path';
import { parseEndpoint } from './netlist.mjs';
import { YamlParseError, parseYaml } from './yaml-lite.mjs';

export class ContractValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContractValidationError';
    this.code = 'CONTRACT_INVALID';
  }
}

const SUPPORTED_RULE_TYPES = new Set([
  'connected',
  'isolated',
  'required',
  'must_reach_via',
  'must_not_reach',
  'voltage_domain',
  'decoupling_distance'
]);

function assertNoDuplicateJsonKeys(text, sourceLabel) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const n = clean.length;
  let i = 0;

  function skipWs() {
    while (i < n && /\s/.test(clean[i])) i += 1;
  }

  function readJsonString() {
    const start = i;
    i += 1; // opening quote
    while (i < n) {
      const ch = clean[i];
      if (ch === '\\') {
        i += 2;
      } else if (ch === '"') {
        i += 1;
        return JSON.parse(clean.slice(start, i));
      } else {
        i += 1;
      }
    }
    throw new ContractValidationError(`契约 JSON 字符串未闭合 (${sourceLabel})`);
  }

  function parseVal() {
    skipWs();
    if (i >= n) return;
    const ch = clean[i];
    if (ch === '"') {
      readJsonString();
      return;
    }
    if (ch === '{') {
      i += 1;
      const seen = new Set();
      skipWs();
      if (clean[i] === '}') {
        i += 1;
        return;
      }
      while (i < n) {
        skipWs();
        if (clean[i] !== '"') break;
        const key = readJsonString();
        if (seen.has(key)) {
          throw new ContractValidationError(`契约 JSON 存在重复键 "${key}" (${sourceLabel})`);
        }
        seen.add(key);
        skipWs();
        if (clean[i] === ':') i += 1;
        parseVal();
        skipWs();
        if (clean[i] === ',') {
          i += 1;
        } else if (clean[i] === '}') {
          i += 1;
          return;
        } else {
          break;
        }
      }
      return;
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (clean[i] === ']') {
        i += 1;
        return;
      }
      while (i < n) {
        parseVal();
        skipWs();
        if (clean[i] === ',') {
          i += 1;
        } else if (clean[i] === ']') {
          i += 1;
          return;
        } else {
          break;
        }
      }
      return;
    }
    while (i < n && !/[\s,\]\}]/.test(clean[i])) i += 1;
  }

  parseVal();
}

export function parseContractText(text, ext = '.json', sourceLabel = '<inline>') {
  const cleanExt = String(ext || '.json').toLowerCase();
  let data;
  if (cleanExt === '.yaml' || cleanExt === '.yml') {
    try {
      data = parseYaml(text);
    } catch (err) {
      if (err instanceof YamlParseError) {
        throw new ContractValidationError(`契约 YAML 解析失败 (${sourceLabel}): ${err.message}`);
      }
      throw new ContractValidationError(`契约 YAML 解析失败 (${sourceLabel}): ${err.message}`);
    }
  } else {
    const stripped = String(text).replace(/^\uFEFF/, '');
    try {
      data = JSON.parse(stripped);
    } catch (err) {
      throw new ContractValidationError(`契约 JSON 解析失败 (${sourceLabel}): ${err.message}`);
    }
    assertNoDuplicateJsonKeys(stripped, sourceLabel);
  }
  validateContract(data);
  return data;
}

export function loadContract(contractPath) {
  const abs = path.resolve(contractPath);
  if (!fs.existsSync(abs)) {
    throw new ContractValidationError(`契约文件不存在: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase() || '.json';
  const rawText = fs.readFileSync(abs, 'utf8');
  const contract = parseContractText(rawText, ext, abs);
  return {
    path: abs,
    contract
  };
}

function assertEndpoints(id, list, fieldName) {
  for (const ep of list) {
    try {
      parseEndpoint(ep);
    } catch (err) {
      throw new ContractValidationError(`规则 "${id}" (${fieldName}): ${err.message}`);
    }
  }
}

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'name',
  'description',
  'sheet',
  'board',
  'pcb',
  'rules'
]);

const ALLOWED_RULE_KEYS = {
  connected: new Set(['id', 'type', 'description', 'expectedNet', 'endpoints']),
  isolated: new Set(['id', 'type', 'description', 'groupA', 'groupB']),
  required: new Set(['id', 'type', 'description', 'refs', 'endpoints', 'mustBeConnected']),
  must_reach_via: new Set(['id', 'type', 'description', 'from', 'to', 'via', 'forbidBypass', 'maxHops', 'maxStates', 'rails', 'channelOverrides']),
  must_not_reach: new Set(['id', 'type', 'description', 'groupA', 'groupB', 'maxBridgeOhms', 'rails', 'channelOverrides']),
  voltage_domain: new Set(['id', 'type', 'description', 'rails', 'endpoints', 'deviceMap', 'channelOverrides']),
  decoupling_distance: new Set(['id', 'type', 'description', 'powerNet', 'gndNet', 'icPins', 'capRangeFarads', 'maxDistanceMm', 'sameFaceOnly', 'allowSharedCap', 'metric'])
};

function assertAllowedKeys(obj, allowed, context) {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new ContractValidationError(`${context} 包含未知或拼写错误的字段 "${k}"（允许字段: ${[...allowed].join(', ')}）`);
    }
  }
}

function assertFiniteRange(arr, minAllowed, context) {
  if (!Array.isArray(arr) || arr.length !== 2 || typeof arr[0] !== 'number' || typeof arr[1] !== 'number') {
    throw new ContractValidationError(`${context} 必须是包含 2 个数字的区间 [min, max]`);
  }
  if (!Number.isFinite(arr[0]) || !Number.isFinite(arr[1]) || arr[0] > arr[1] || arr[0] < minAllowed) {
    throw new ContractValidationError(`${context} 电压/数值区间无效: [${arr[0]}, ${arr[1]}]`);
  }
}

export function validateContract(contract) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    throw new ContractValidationError('契约根节点必须是 JSON/YAML 对象');
  }
  assertAllowedKeys(contract, ALLOWED_TOP_LEVEL_KEYS, '契约根节点');
  if (!Array.isArray(contract.rules) || contract.rules.length === 0) {
    throw new ContractValidationError('契约必须包含非空的 rules 数组');
  }
  const seenIds = new Set();
  for (let i = 0; i < contract.rules.length; i += 1) {
    const rule = contract.rules[i];
    const prefix = `rules[${i}]`;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      throw new ContractValidationError(`${prefix} 必须是对象`);
    }
    if (typeof rule.id !== 'string' || !rule.id.trim() || rule.id !== rule.id.trim()) {
      throw new ContractValidationError(`${prefix} 的 id 必须是非空且不含首尾空白的字符串`);
    }
    const id = rule.id;
    if (seenIds.has(id)) {
      throw new ContractValidationError(`规则 id 重复: ${id}`);
    }
    seenIds.add(id);

    if (typeof rule.type !== 'string' || rule.type !== rule.type.trim() || !SUPPORTED_RULE_TYPES.has(rule.type)) {
      throw new ContractValidationError(
        `规则 "${id}" 使用了不支持或含非法空白的类型 ${JSON.stringify(rule.type)}（支持: ${[...SUPPORTED_RULE_TYPES].join(', ')}）`
      );
    }
    const type = rule.type;
    assertAllowedKeys(rule, ALLOWED_RULE_KEYS[type], `规则 "${id}" (${type})`);

    if (type === 'connected') {
      if (!Array.isArray(rule.endpoints) || rule.endpoints.length < 2) {
        throw new ContractValidationError(`规则 "${id}" (connected) 需要至少 2 个 endpoints`);
      }
      assertEndpoints(id, rule.endpoints, 'endpoints');
    } else if (type === 'isolated' || type === 'must_not_reach') {
      if (!Array.isArray(rule.groupA) || rule.groupA.length === 0 || !Array.isArray(rule.groupB) || rule.groupB.length === 0) {
        throw new ContractValidationError(`规则 "${id}" (${type}) 需要非空的 groupA 与 groupB`);
      }
      assertEndpoints(id, rule.groupA, 'groupA');
      assertEndpoints(id, rule.groupB, 'groupB');
      if (rule.maxBridgeOhms !== undefined && (typeof rule.maxBridgeOhms !== 'number' || !Number.isFinite(rule.maxBridgeOhms) || rule.maxBridgeOhms < 0)) {
        throw new ContractValidationError(`规则 "${id}" (must_not_reach) maxBridgeOhms 必须为非负有限数字`);
      }
    } else if (type === 'required') {
      const hasEndpoints = Array.isArray(rule.endpoints) && rule.endpoints.length > 0;
      const hasRefs = Array.isArray(rule.refs) && rule.refs.length > 0;
      if (!hasEndpoints && !hasRefs) {
        throw new ContractValidationError(`规则 "${id}" (required) 至少需要提供 endpoints 或 refs`);
      }
      if (hasEndpoints) assertEndpoints(id, rule.endpoints, 'endpoints');
    } else if (type === 'must_reach_via') {
      if (!rule.from || !rule.to) {
        throw new ContractValidationError(`规则 "${id}" (must_reach_via) 必须指定 from 与 to 端点`);
      }
      assertEndpoints(id, [rule.from, rule.to], 'from/to');
      if (!Array.isArray(rule.via) || rule.via.length === 0) {
        throw new ContractValidationError(`规则 "${id}" (must_reach_via) 需要非空的 via 步骤数组`);
      }
      for (let vi = 0; vi < rule.via.length; vi += 1) {
        const step = rule.via[vi];
        if (!step || typeof step !== 'object' || Array.isArray(step)) {
          throw new ContractValidationError(`规则 "${id}" via[${vi}] 必须是对象`);
        }
        assertAllowedKeys(step, new Set(['ref', 'kind', 'ohmsRange', 'exactOhms']), `规则 "${id}" via[${vi}]`);
        if (step.ohmsRange !== undefined) assertFiniteRange(step.ohmsRange, 0, `规则 "${id}" via[${vi}].ohmsRange`);
        if (step.exactOhms !== undefined && (typeof step.exactOhms !== 'number' || !Number.isFinite(step.exactOhms) || step.exactOhms < 0)) {
          throw new ContractValidationError(`规则 "${id}" via[${vi}].exactOhms 必须为非负有限数字`);
        }
      }
    } else if (type === 'voltage_domain') {
      if (!Array.isArray(rule.endpoints) || rule.endpoints.length === 0) {
        throw new ContractValidationError(`规则 "${id}" (voltage_domain) 需要非空的 endpoints`);
      }
      assertEndpoints(id, rule.endpoints, 'endpoints');
      if (!rule.rails || typeof rule.rails !== 'object' || Array.isArray(rule.rails) || Object.keys(rule.rails).length === 0) {
        throw new ContractValidationError(`规则 "${id}" (voltage_domain) 需要非空 rails 电压范围映射`);
      }
      for (const [railName, range] of Object.entries(rule.rails)) {
        assertFiniteRange(range, 0, `规则 "${id}" rails["${railName}"]`);
      }
    } else if (type === 'decoupling_distance') {
      if (!Array.isArray(rule.icPins) || rule.icPins.length === 0) {
        throw new ContractValidationError(`规则 "${id}" (decoupling_distance) 需要非空的 icPins`);
      }
      assertEndpoints(id, rule.icPins, 'icPins');
      if (!rule.powerNet || !rule.gndNet) {
        throw new ContractValidationError(`规则 "${id}" (decoupling_distance) 必须指定 powerNet 与 gndNet`);
      }
      if (typeof rule.maxDistanceMm !== 'number' || !Number.isFinite(rule.maxDistanceMm) || rule.maxDistanceMm <= 0) {
        throw new ContractValidationError(`规则 "${id}" (decoupling_distance) 需要正有限数字 maxDistanceMm`);
      }
      if (rule.capRangeFarads !== undefined) {
        assertFiniteRange(rule.capRangeFarads, Number.MIN_VALUE, `规则 "${id}" capRangeFarads`);
      }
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

  const refs = (normalized.parts || []).map((p) => p.ref);
  if (refs.length > 0) {
    rules.push({
      id: 'req-components',
      type: 'required',
      description: '核心器件位号必须存在于原理图网表中',
      refs
    });
  }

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
    schemaVersion: '1.1',
    name: opts.name || '硬件原理图连接契约（由基准网表初始化）',
    description: opts.description || '注意：init 仅忠实记录当前工程现状，请按实际软硬接口意图审阅并补充拓扑/去耦契约。',
    sheet: opts.sheet || null,
    board: opts.board || null,
    pcb: opts.pcb || null,
    rules
  };
}
