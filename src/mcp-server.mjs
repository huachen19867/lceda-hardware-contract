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

const SERVER_INFO = {
  name: 'lceda-hardware-contract',
  version: '0.2.0'
};

const TOOL_DEFINITIONS = [
  {
    name: 'lceda_check_contract',
    description: '打开嘉立创 EDA 专业版真实 .eprj3 工程导出原理图网表，对照连接契约文件执行回归检查，定位错接位号、引脚和实际网络。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录或 .eprj3 入口文件路径' },
        contract: { type: 'string', description: '硬件连接契约 JSON 文件路径' },
        sheet: { type: 'string', description: '可选：指定原理图页名称或 UUID' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      },
      required: ['project', 'contract']
    }
  },
  {
    name: 'lceda_init_contract',
    description: '从已验证的原理图 .eprj3 工程导出真实网表并一键生成初始连接契约模板（包含器件存在、连通性与隔离断言）。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '基准工程目录或 .eprj3 入口文件路径' },
        out: { type: 'string', description: '可选：将生成的契约写入指定 JSON 文件路径' },
        name: { type: 'string', description: '可选：契约名称' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      },
      required: ['project']
    }
  },
  {
    name: 'lceda_firmware_sync',
    description: '直接解析嵌入式固件引脚定义（C/C++ 头文件或 STM32CubeMX .ioc），与嘉立创 EDA 原理图真实网表对账，发现软硬 GPIO 错配与短接冲突。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录或 .eprj3 入口文件路径' },
        firmware: { type: 'string', description: '固件引脚定义文件（.h/.hpp/.c/.ioc）路径' },
        mcu: { type: 'string', description: '主控器件位号，默认为 U1' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      },
      required: ['project', 'firmware']
    }
  },
  {
    name: 'lceda_pcb_sync',
    description: '在单次嘉立创 EDA 会话内同时导出原理图网表与 PCB 网表，逐位号逐引脚核对封装缺失、孤立封装及焊盘网络不一致。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '工程目录或 .eprj3 入口文件路径' },
        cli: { type: 'string', description: '可选：lceda-pro 可执行文件路径' }
      },
      required: ['project']
    }
  }
];

function executeTool(name, args = {}) {
  if (name === 'lceda_check_contract') {
    const { contract, path: contractPath } = loadContract(args.contract);
    const exported = exportProjectNetlist(args.project, {
      cli: args.cli,
      sheet: args.sheet || contract.sheet || null
    });
    const normalized = normalizeNetlist(exported.rawNetlist);
    const result = evaluateContract(normalized, contract);
    return {
      ...result,
      project: exported.projectEntry,
      contract: { path: contractPath, name: contract.name || null }
    };
  }

  if (name === 'lceda_init_contract') {
    const exported = exportProjectNetlist(args.project, { cli: args.cli });
    const normalized = normalizeNetlist(exported.rawNetlist);
    const template = buildContractTemplateFromNetlist(normalized, { name: args.name });
    if (args.out) {
      const outPath = path.resolve(args.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
    }
    return {
      ok: true,
      project: exported.projectEntry,
      out: args.out ? path.resolve(args.out) : null,
      rulesCount: template.rules.length,
      template
    };
  }

  if (name === 'lceda_firmware_sync') {
    const fwInfo = parseFirmwarePins(args.firmware);
    const exported = exportProjectNetlist(args.project, { cli: args.cli });
    const normalized = normalizeNetlist(exported.rawNetlist);
    const result = evaluateFirmwareSync(normalized, fwInfo, { mcuRef: args.mcu || 'U1' });
    return {
      ...result,
      project: exported.projectEntry
    };
  }

  if (name === 'lceda_pcb_sync') {
    const dual = exportProjectDualNetlists(args.project, { cli: args.cli });
    const schNorm = normalizeNetlist(dual.schRawNetlist);
    const pcbNorm = normalizeNetlist(dual.pcbRawNetlist);
    const result = evaluateSchPcbSync(schNorm, pcbNorm);
    return {
      ...result,
      project: dual.projectEntry,
      pcb: dual.pcb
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

    if (method === 'notifications/initialized') {
      return;
    }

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
              isError: result.ok === false && result.exitCode === 2
            }
          });
        }
      } catch (err) {
        if (hasId) {
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2) }],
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
