import fs from 'node:fs';
import path from 'node:path';
import {
  exportProjectDualNetlists,
  exportProjectNetlist
} from './cli-bridge.mjs';
import { normalizeNetlist } from './netlist.mjs';
import {
  buildContractTemplateFromNetlist,
  loadContract
} from './contract.mjs';
import { evaluateContract } from './checker.mjs';
import {
  evaluateFirmwareSync,
  parseFirmwarePins
} from './firmware.mjs';
import { evaluateSchPcbSync } from './pcb-sync.mjs';
import {
  loadProjectSnapshot,
  verifyOfflinePairManifest,
  verifyPostExportSnapshotUnchanged
} from './snapshot.mjs';
import { extractPcbPadsFromSnapshot } from './pcb-physics.mjs';
import { GateExecutionError } from './gate.mjs';

const SERVER_INFO = {
  name: 'lceda-hardware-contract',
  version: '0.3.0'
};

const TOOL_DEFINITIONS = [
  {
    name: 'lceda_check_contract',
    description: '打开嘉立创 EDA 专业版真实 .eprj3 工程导出原理图网表并结合物理快照执行回归检查（也支持离线 fromNetlist/snapshotDir 回放，支持 JSON/YAML 契约、拓扑路径、耐压与去耦距离），返回确定性三态判决 PASS/VIOLATION/UNKNOWN。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录或 .eprj3 入口文件路径' },
        fromNetlist: { type: 'string', description: '可选：离线回放时指定已导出网表 JSON 路径' },
        snapshotDir: { type: 'string', description: '可选：与 fromNetlist 配合使用的工程快照目录路径' },
        manifest: { type: 'string', description: '可选：离线回放时指定来源配对清单 (.manifest.json) 路径' },
        contract: { type: 'string', description: '硬件连接契约 JSON/YAML 文件路径' },
        sheet: { type: 'string', description: '可选：指定原理图页名称或 UUID' },
        board: { type: 'string', description: '可选：指定 Board 名称或 UUID' },
        pcb: { type: 'string', description: '可选：多 PCB 工程中显式指定 PCB 名称或 UUID' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      },
      required: ['contract']
    }
  },
  {
    name: 'lceda_init_contract',
    description: '从已验证的原理图 .eprj3 工程或网表 JSON 生成初始连接契约模板。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '基准工程目录或 .eprj3 入口文件路径' },
        fromNetlist: { type: 'string', description: '可选：直接从网表 JSON 生成' },
        sheet: { type: 'string', description: '可选：指定原理图页名称或 UUID' },
        board: { type: 'string', description: '可选：指定 Board 名称或 UUID' },
        pcb: { type: 'string', description: '可选：指定 PCB 名称或 UUID' },
        out: { type: 'string', description: '可选：将生成的契约写入指定 JSON 文件路径' },
        name: { type: 'string', description: '可选：契约名称' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      }
    }
  },
  {
    name: 'lceda_firmware_sync',
    description: '严格解析嵌入式固件引脚定义（C/C++ 头文件或 STM32CubeMX .ioc），校验芯片 GPIO 合法性并与嘉立创 EDA 原理图真实网表对账。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录或 .eprj3 入口文件路径' },
        fromNetlist: { type: 'string', description: '可选：离线网表 JSON 路径' },
        firmware: { type: 'string', description: '固件引脚定义文件（.h/.hpp/.c/.ioc）路径' },
        mcu: { type: 'string', description: '主控器件位号，默认为 U1' },
        mcuModel: { type: 'string', description: '可选：显式指定主控型号（如 ESP32-S3）' },
        signalMap: { type: 'object', description: '可选：显式固件信号到原理图网络映射表' },
        sheet: { type: 'string', description: '可选：指定原理图页名称或 UUID' },
        board: { type: 'string', description: '可选：指定 Board 名称或 UUID' },
        pcb: { type: 'string', description: '可选：指定 PCB 名称或 UUID' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      },
      required: ['firmware']
    }
  },
  {
    name: 'lceda_pcb_sync',
    description: '在单次嘉立创 EDA 会话内同时导出原理图网表与指定 PCB 网表（或离线对比双网表），逐位号逐引脚核对封装缺失、孤立封装及焊盘网络不一致。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录或 .eprj3 入口文件路径' },
        fromSchNetlist: { type: 'string', description: '可选：离线原理图网表 JSON' },
        fromPcbNetlist: { type: 'string', description: '可选：离线 PCB 网表 JSON' },
        sheet: { type: 'string', description: '可选：指定原理图页名称或 UUID' },
        board: { type: 'string', description: '可选：指定 Board 名称或 UUID' },
        pcb: { type: 'string', description: '多 PCB 工程中指定目标 PCB 名称或 UUID' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      }
    }
  }
];

function readJsonFileMcp(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    const err = new Error(`文件不存在: ${abs}`);
    err.code = 'NETLIST_FILE_NOT_FOUND';
    throw err;
  }
  return { abs, data: JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '')) };
}

function loadMcpNetlistSource(args, defaultSheet = null, snapshotOpts = {}) {
  const effectiveSheet = args.sheet || defaultSheet || null;
  if (args.fromNetlist) {
    const { abs, data } = readJsonFileMcp(args.fromNetlist);
    let snapshot = null;
    let pcbGeom = null;
    let provenanceCheck = null;
    if (args.snapshotDir) {
      snapshot = loadProjectSnapshot(args.snapshotDir, { ...snapshotOpts, sheet: effectiveSheet });
      pcbGeom = extractPcbPadsFromSnapshot(snapshot);
      provenanceCheck = verifyOfflinePairManifest(abs, snapshot, args.manifest || null);
    }
    return {
      project: abs,
      snapshot,
      pcbGeom,
      provenanceCheck,
      normalized: normalizeNetlist(data)
    };
  }
  if (!args.project) {
    const err = new Error('请提供 project 工程路径或 fromNetlist 网表文件路径');
    err.code = 'MISSING_PROJECT';
    throw err;
  }
  const snapshot = loadProjectSnapshot(args.project, { ...snapshotOpts, sheet: effectiveSheet });
  const pcbGeom = extractPcbPadsFromSnapshot(snapshot);
  const sheetUuids = (snapshot.sheets || []).map((s) => s.uuid);
  const requireExplicitSheets = sheetUuids.length > 0 || Boolean(snapshot.schematic || args.board || effectiveSheet);
  const exported = exportProjectNetlist(args.project, {
    cli: args.cli,
    sheet: effectiveSheet,
    sheetUuids: sheetUuids.length > 0 ? sheetUuids : null,
    requireExplicitSheets
  });
  verifyPostExportSnapshotUnchanged(args.project, snapshot);
  return {
    project: exported.projectEntry,
    snapshot,
    pcbGeom,
    provenanceCheck: { verified: true, state: 'PASS' },
    normalized: normalizeNetlist(exported.rawNetlist)
  };
}

function executeTool(name, args = {}) {
  if (name === 'lceda_check_contract') {
    const { contract, path: contractPath } = loadContract(args.contract);
    const snapshotOpts = {
      board: args.board || contract.board || null,
      pcb: args.pcb || contract.pcb || null
    };
    const data = loadMcpNetlistSource(args, contract.sheet || null, snapshotOpts);
    const result = evaluateContract(data.normalized, contract, {
      pcbGeom: data.pcbGeom,
      snapshot: data.snapshot,
      provenanceCheck: data.provenanceCheck || null
    });
    return {
      ok: result.ok,
      status: result.status,
      exitCode: result.exitCode,
      project: data.project,
      pcb: data.snapshot?.pcb ? { title: data.snapshot.pcb.title, uuid: data.snapshot.pcb.uuid } : null,
      bindingProvenance: data.snapshot?.bindingProvenance || null,
      inputHashes: data.snapshot?.inputHashes || null,
      contract: { path: contractPath, name: contract.name || null },
      summary: result.summary,
      netlistStats: result.netlistStats,
      highlightTargets: result.highlightTargets,
      results: result.results
    };
  }

  if (name === 'lceda_init_contract') {
    const data = loadMcpNetlistSource(args, null, {
      board: args.board || null,
      pcb: args.pcb || null
    });
    const template = buildContractTemplateFromNetlist(data.normalized, {
      name: args.name,
      sheet: args.sheet || null,
      board: data.snapshot?.board?.title || null,
      pcb: data.snapshot?.pcb?.title || null
    });
    if (args.out) {
      const outPath = path.resolve(args.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
    }
    return {
      ok: true,
      exitCode: 0,
      project: data.project,
      out: args.out ? path.resolve(args.out) : null,
      rulesCount: template.rules.length,
      template
    };
  }

  if (name === 'lceda_firmware_sync') {
    const fwInfo = parseFirmwarePins(args.firmware);
    const data = loadMcpNetlistSource(args, null, {
      board: args.board || null,
      pcb: args.pcb || null
    });
    const result = evaluateFirmwareSync(data.normalized, fwInfo, {
      mcuRef: args.mcu || 'U1',
      mcuModel: args.mcuModel || null,
      signalMap: args.signalMap || null
    });
    return {
      ok: result.ok,
      status: result.status,
      exitCode: result.exitCode,
      project: data.project,
      mcuRef: result.mcuRef,
      deviceModel: result.deviceModel,
      firmware: result.firmware,
      summary: result.summary,
      netlistStats: result.netlistStats,
      highlightTargets: result.highlightTargets,
      results: result.results
    };
  }

  if (name === 'lceda_pcb_sync') {
    let projectPath = null;
    let pcbInfo = null;
    let inputHashes = null;
    let schNorm;
    let pcbNorm;

    if (args.fromSchNetlist && args.fromPcbNetlist) {
      const schFile = readJsonFileMcp(args.fromSchNetlist);
      const pcbFile = readJsonFileMcp(args.fromPcbNetlist);
      schNorm = normalizeNetlist(schFile.data);
      pcbNorm = normalizeNetlist(pcbFile.data);
      projectPath = schFile.abs;
    } else {
      if (!args.project) {
        const err = new Error('请提供 project 或同时提供 fromSchNetlist 与 fromPcbNetlist');
        err.code = 'MISSING_PROJECT';
        throw err;
      }
      const snapshot = loadProjectSnapshot(args.project, {
        board: args.board || null,
        pcb: args.pcb || null,
        sheet: args.sheet || null
      });
      inputHashes = snapshot.inputHashes;
      const targetPcbId = snapshot.pcb ? snapshot.pcb.uuid : (args.pcb || null);
      const sheetUuids = (snapshot.sheets || []).map((s) => s.uuid);
      const requireExplicitSheets = sheetUuids.length > 0 || Boolean(snapshot.schematic || args.board || args.sheet);
      const dual = exportProjectDualNetlists(args.project, {
        cli: args.cli,
        sheet: args.sheet || null,
        sheetUuids: sheetUuids.length > 0 ? sheetUuids : null,
        requireExplicitSheets,
        pcb: targetPcbId
      });
      verifyPostExportSnapshotUnchanged(args.project, snapshot);
      schNorm = normalizeNetlist(dual.schRawNetlist);
      pcbNorm = normalizeNetlist(dual.pcbRawNetlist);
      projectPath = dual.projectEntry;
      pcbInfo = dual.pcb;
    }

    const result = evaluateSchPcbSync(schNorm, pcbNorm);
    return {
      ok: result.ok,
      status: result.status,
      exitCode: result.exitCode,
      project: projectPath,
      pcb: pcbInfo,
      inputHashes,
      summary: result.summary,
      netlistStats: result.netlistStats,
      highlightTargets: result.highlightTargets,
      results: result.results
    };
  }

  throw new Error(`未知 MCP 工具: ${name}`);
}

export function startMcpServer() {
  let useContentLength = false;
  let buffer = Buffer.alloc(0);

  function writeMessage(msg) {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const body = Buffer.from(json, 'utf8');
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
      process.stdout.write(Buffer.concat([header, body]));
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  function handleMessage(req) {
    if (!req || typeof req !== 'object') return;
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined;
    const { id, method, params } = req;

    if (method === 'initialize') {
      const protocolVersion = (params && params.protocolVersion) || '2024-11-05';
      if (hasId) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO
          }
        });
      }
      return;
    }

    if (method === 'notifications/initialized') return;
    if (method === 'ping') {
      if (hasId) writeMessage({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (hasId) {
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS }
        });
      }
      return;
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      try {
        const result = executeTool(toolName, toolArgs);
        if (hasId) {
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              isError: result.exitCode === 2
            }
          });
        }
      } catch (err) {
        if (hasId) {
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  status: 'ERROR',
                  exitCode: 2,
                  error: { code: err?.code || 'MCP_TOOL_ERROR', message: err?.message || String(err) }
                }, null, 2)
              }],
              isError: true
            }
          });
        }
      }
      return;
    }

    if (hasId) {
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  }

  function processBuffer() {
    while (buffer.length > 0) {
      const str = buffer.toString('utf8');
      if (/^Content-Length:\s*\d+/i.test(str)) {
        useContentLength = true;
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const sepLen = headerEnd !== -1 ? 4 : 2;
        const altEnd = headerEnd !== -1 ? headerEnd : buffer.indexOf('\n\n');
        if (altEnd === -1) break;
        const headerStr = buffer.slice(0, altEnd).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!m) {
          buffer = buffer.slice(altEnd + sepLen);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = altEnd + sepLen;
        if (buffer.length < bodyStart + len) break;
        const bodyBytes = buffer.slice(bodyStart, bodyStart + len).toString('utf8');
        buffer = buffer.slice(bodyStart + len);
        try {
          handleMessage(JSON.parse(bodyBytes));
        } catch (err) {
          process.stderr.write(`MCP parse error: ${err.message}\n`);
        }
      } else {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).toString('utf8').trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          handleMessage(JSON.parse(line));
        } catch (err) {
          process.stderr.write(`MCP line parse error: ${err.message}\n`);
        }
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  process.stdin.resume();
}
