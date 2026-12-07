#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  CliBridgeError,
  doctorCli,
  exportProjectDualNetlists,
  exportProjectNetlist,
  highlightRefsInEditor
} from '../src/cli-bridge.mjs';
import { normalizeNetlist } from '../src/netlist.mjs';
import {
  ContractValidationError,
  buildContractTemplateFromNetlist,
  loadContract
} from '../src/contract.mjs';
import { evaluateContract } from '../src/checker.mjs';
import { evaluateFirmwareSync, parseFirmwarePins } from '../src/firmware.mjs';
import { evaluateSchPcbSync } from '../src/pcb-sync.mjs';
import {
  buildOfflineProvenanceManifest,
  loadProjectSnapshot,
  verifyOfflinePairManifest,
  verifyPostExportSnapshotUnchanged
} from '../src/snapshot.mjs';
import { extractPcbPadsFromSnapshot } from '../src/pcb-physics.mjs';
import { startMcpServer } from '../src/mcp-server.mjs';
import { startWebUi } from '../src/web-ui.mjs';
import { EXIT_ERROR, EXIT_PASS, GateExecutionError, collectFailedTargets } from '../src/gate.mjs';
import {
  formatCheckReportHtml,
  formatCheckReportMarkdown,
  formatCheckReportText,
  formatErrorReportText
} from '../src/reporter.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 2) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command: positional[0] || 'help', positional, flags };
}

function printHelp() {
  const text = `
嘉立创 EDA 硬件契约回归检查工具 (lceda-contract)

用法:
  lceda-contract doctor [--cli <path>] [--boot] [--json]
  lceda-contract snapshot --project <path> [--board <name|uuid>] [--pcb <name|uuid>] [--json]
  lceda-contract dump-netlist --project <path> [--out <file>] [--board <name>] [--pcb <name>] [--sheet <name>] [--raw] [--cli <path>] [--json]
  lceda-contract init (--project <path> | --from-netlist <file>) [--out <file>] [--name <title>] [--board <name>] [--pcb <name>] [--sheet <name>] [--cli <path>] [--json]
  lceda-contract check (--project <path> | --from-netlist <file>) --contract <file> [--sheet <name>] [--board <name>] [--pcb <name>] [--cli <path>] [--keep-session] [--highlight] [--json | --format text|markdown|html] [--out-report <file>]
  lceda-contract firmware-sync (--project <path> | --from-netlist <file>) --firmware <pins.h|project.ioc> [--mcu <ref>] [--mcu-model <model>] [--signal-map <json|SIG=NET>] [--board <name>] [--pcb <name>] [--sheet <name>] [--cli <path>] [--highlight] [--json | --format text|markdown|html] [--out-report <file>]
  lceda-contract pcb-sync (--project <path> | --from-sch-netlist <file> --from-pcb-netlist <file>) [--board <name>] [--pcb <name>] [--cli <path>] [--highlight] [--json | --format text|markdown|html] [--out-report <file>]
  lceda-contract mcp

退出码约定:
  0  全部断言通过（PASS）
  1  存在明确契约违例 / 软硬错配 / 物理超标 / 图板不一致（VIOLATION）
  2  参数错误、契约格式错误、快照损坏冲突、空绑定或 CLI/导出异常（ERROR）
  3  存在无法裁决的未知条件（如引脚歧义、缺器件模型、缺前提）（UNKNOWN，绝不返 0）
`.trim();
  process.stdout.write(`${text}\n`);
}

function readJsonFile(filePath, missingCode = 'NETLIST_FILE_NOT_FOUND', parseCode = 'NETLIST_PARSE_FAILED') {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new CliBridgeError(missingCode, `文件不存在: ${abs}`);
  }
  try {
    return { abs, data: JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '')) };
  } catch (err) {
    throw new CliBridgeError(parseCode, `JSON 解析失败 (${abs}): ${err.message}`);
  }
}

function loadNetlistSource(flags, defaultSheet = null, snapshotOpts = {}) {
  const effectiveSheet = flags.sheet || defaultSheet || null;
  if (flags['from-netlist']) {
    const { abs, data } = readJsonFile(flags['from-netlist']);
    let snapshot = null;
    let pcbGeom = null;
    let provenanceCheck = null;
    if (flags['snapshot-dir']) {
      snapshot = loadProjectSnapshot(flags['snapshot-dir'], { ...snapshotOpts, sheet: effectiveSheet });
      pcbGeom = extractPcbPadsFromSnapshot(snapshot);
      provenanceCheck = verifyOfflinePairManifest(abs, snapshot, flags.manifest || null);
    }
    return {
      source: `netlist-file:${abs}`,
      project: abs,
      snapshot,
      pcbGeom,
      provenanceCheck,
      normalized: normalizeNetlist(data),
      raw: data
    };
  }

  if (!flags.project) {
    throw new CliBridgeError('MISSING_PROJECT', '请通过 --project <工程目录或.eprj3文件> 或 --from-netlist <网表JSON> 指定输入');
  }

  const snapshot = loadProjectSnapshot(flags.project, { ...snapshotOpts, sheet: effectiveSheet });
  const pcbGeom = extractPcbPadsFromSnapshot(snapshot);
  const sheetUuids = (snapshot.sheets || []).map((s) => s.uuid);
  const requireExplicitSheets = sheetUuids.length > 0 || Boolean(snapshot.schematic || flags.board || effectiveSheet);
  const exported = exportProjectNetlist(flags.project, {
    cli: flags.cli,
    sheet: effectiveSheet,
    sheetUuids: sheetUuids.length > 0 ? sheetUuids : null,
    requireExplicitSheets,
    keepSession: Boolean(flags['keep-session'])
  });
  verifyPostExportSnapshotUnchanged(flags.project, snapshot);
  return {
    source: `lceda-pro:${exported.bin}`,
    project: exported.projectEntry,
    snapshot,
    pcbGeom,
    provenanceCheck: { verified: true, state: 'PASS' },
    pages: exported.pages,
    focusedPage: exported.focusedPage,
    normalized: normalizeNetlist(exported.rawNetlist),
    raw: exported.rawNetlist
  };
}

function parseSignalMapFlag(raw) {
  if (!raw || raw === true) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    return JSON.parse(s);
  }
  const maybeFile = path.resolve(s);
  if (fs.existsSync(maybeFile)) {
    return JSON.parse(fs.readFileSync(maybeFile, 'utf8').replace(/^\uFEFF/, ''));
  }
  const map = {};
  for (const pair of s.split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) {
      map[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  }
  return Object.keys(map).length > 0 ? map : null;
}

function emitCheckPayload(payload, flags) {
  const targets = payload.highlightTargets || collectFailedTargets(payload.results, payload.mcuRef || null);
  if (!payload.ok && (targets.schRefs.length > 0 || targets.pcbPads.length > 0)) {
    payload.highlightTargets = targets;
  }
  if (flags.highlight && !payload.ok && flags.project && targets.schRefs.length > 0) {
    payload.editorHighlight = highlightRefsInEditor(flags.project, targets.schRefs, { cli: flags.cli });
  }

  const format = flags.json ? 'json' : String(flags.format || 'text').toLowerCase();
  let rendered;
  if (format === 'json') {
    rendered = `${JSON.stringify(payload, null, 2)}\n`;
  } else if (format === 'markdown' || format === 'md') {
    rendered = formatCheckReportMarkdown(payload);
  } else if (format === 'html') {
    rendered = formatCheckReportHtml(payload);
  } else {
    rendered = formatCheckReportText(payload);
  }

  if (flags['out-report']) {
    const reportPath = path.resolve(flags['out-report']);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, rendered, 'utf8');
  }
  process.stdout.write(rendered);
  process.exit(payload.exitCode);
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);

  if (command === 'mcp') {
    startMcpServer();
    return;
  }

  if (command === 'ui') {
    startWebUi({ port: flags.port, cli: flags.cli, open: flags['no-open'] !== true });
    return;
  }

  if (command === 'help' || flags.help) {
    printHelp();
    process.exit(EXIT_PASS);
  }

  try {
    if (command === 'doctor') {
      const info = doctorCli(flags.cli, { autoBoot: Boolean(flags.boot) });
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ ok: true, exitCode: EXIT_PASS, value: info }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `CLI 路径: ${info.bin}\n桥接状态: ${info.connected ? '已连接' : '未连接'}\n桥接版本: ${info.bridgeVersion || '未知'}\n端点标识: ${info.endpoint || '未知'}\n`
        );
      }
      process.exit(EXIT_PASS);
    }

    if (command === 'snapshot') {
      if (!flags.project) {
        throw new CliBridgeError('MISSING_PROJECT', '请通过 --project <工程目录或.eprj3文件> 指定输入');
      }
      const snapshot = loadProjectSnapshot(flags.project, {
        board: flags.board || null,
        pcb: flags.pcb || null,
        sheet: flags.sheet || null
      });
      const pcbGeom = extractPcbPadsFromSnapshot(snapshot);
      const out = {
        ok: true,
        exitCode: EXIT_PASS,
        projectName: snapshot.projectName,
        projectEntry: snapshot.projectEntry,
        board: snapshot.board,
        schematic: snapshot.schematic,
        sheets: snapshot.sheets,
        pcb: snapshot.pcb,
        bindingProvenance: snapshot.bindingProvenance,
        padCount: pcbGeom.pads.length,
        componentCount: pcbGeom.components.size,
        missingFootprints: pcbGeom.missingFootprints,
        inputHashes: snapshot.inputHashes,
        pads: flags['with-pads'] ? pcbGeom.pads : undefined
      };
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      process.exit(EXIT_PASS);
    }

    if (command === 'dump-netlist') {
      const data = loadNetlistSource(flags, null, {
        board: flags.board || null,
        pcb: flags.pcb || null
      });
      const output = flags.raw ? data.raw : data.normalized;
      if (flags.out) {
        const outPath = path.resolve(flags.out);
        const text = `${JSON.stringify(output, null, 2)}\n`;
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, text, 'utf8');
        let manifestPath = null;
        if (!flags['from-netlist'] && data.snapshot) {
          manifestPath = `${outPath}.manifest.json`;
          const manifest = buildOfflineProvenanceManifest(text, data.snapshot);
          fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        }
        if (asJson) {
          process.stdout.write(
            `${JSON.stringify({ ok: true, exitCode: EXIT_PASS, out: outPath, manifest: manifestPath, project: data.project, stats: data.normalized.stats }, null, 2)}\n`
          );
        } else {
          process.stdout.write(
            `已导出网表到 ${outPath}（器件 ${data.normalized.stats.parts} 个，引脚 ${data.normalized.stats.pins} 个，网络 ${data.normalized.stats.nets} 条）${manifestPath ? `，配对清单: ${manifestPath}` : ''}\n`
          );
        }
      } else {
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      }
      process.exit(EXIT_PASS);
    }

    if (command === 'init') {
      const data = loadNetlistSource(flags, null, {
        board: flags.board || null,
        pcb: flags.pcb || null
      });
      const template = buildContractTemplateFromNetlist(data.normalized, {
        name: typeof flags.name === 'string' ? flags.name : undefined,
        sheet: typeof flags.sheet === 'string' ? flags.sheet : null,
        board: data.snapshot?.board?.title || null,
        pcb: data.snapshot?.pcb?.title || null
      });
      if (flags.out) {
        const outPath = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
        if (asJson) {
          process.stdout.write(
            `${JSON.stringify({ ok: true, exitCode: EXIT_PASS, out: outPath, rules: template.rules.length }, null, 2)}\n`
          );
        } else {
          process.stdout.write(`已生成初始契约模板到 ${outPath}（共 ${template.rules.length} 条规则）\n`);
        }
      } else {
        process.stdout.write(`${JSON.stringify(template, null, 2)}\n`);
      }
      process.exit(EXIT_PASS);
    }

    if (command === 'check') {
      if (!flags.contract) {
        throw new ContractValidationError('请通过 --contract <契约JSON/YAML路径> 指定硬件连接契约文件');
      }
      const { path: contractPath, contract } = loadContract(flags.contract);
      const snapshotOpts = {
        board: flags.board || contract.board || null,
        pcb: flags.pcb || contract.pcb || null
      };
      const data = loadNetlistSource(flags, contract.sheet || null, snapshotOpts);
      const result = evaluateContract(data.normalized, contract, {
        pcbGeom: data.pcbGeom,
        snapshot: data.snapshot,
        provenanceCheck: data.provenanceCheck || null
      });

      emitCheckPayload({
        ok: result.ok,
        status: result.status,
        exitCode: result.exitCode,
        project: data.project,
        pcb: data.snapshot?.pcb || null,
        bindingProvenance: data.snapshot?.bindingProvenance || null,
        inputHashes: data.snapshot?.inputHashes || null,
        source: data.source,
        contract: {
          path: contractPath,
          name: contract.name || null
        },
        summary: result.summary,
        netlistStats: result.netlistStats,
        highlightTargets: result.highlightTargets,
        results: result.results
      }, flags);
      return;
    }

    if (command === 'firmware-sync') {
      if (!flags.firmware) {
        throw new ContractValidationError('请通过 --firmware <pins.h|project.ioc> 指定固件引脚定义文件');
      }
      const fwInfo = parseFirmwarePins(flags.firmware);
      const data = loadNetlistSource(flags, null, {
        board: flags.board || null,
        pcb: flags.pcb || null
      });
      const mcuRef = typeof flags.mcu === 'string' ? flags.mcu : 'U1';
      const signalMap = parseSignalMapFlag(flags['signal-map']);
      const result = evaluateFirmwareSync(data.normalized, fwInfo, {
        mcuRef,
        mcuModel: typeof flags['mcu-model'] === 'string' ? flags['mcu-model'] : null,
        signalMap
      });

      emitCheckPayload({
        ok: result.ok,
        status: result.status,
        exitCode: result.exitCode,
        project: data.project,
        source: data.source,
        mcuRef: result.mcuRef,
        deviceModel: result.deviceModel,
        firmware: result.firmware,
        summary: result.summary,
        netlistStats: result.netlistStats,
        results: result.results
      }, flags);
      return;
    }

    if (command === 'pcb-sync') {
      let projectPath = null;
      let sourceDesc = null;
      let pcbInfo = null;
      let inputHashes = null;
      let schNorm;
      let pcbNorm;

      if (flags['from-sch-netlist'] && flags['from-pcb-netlist']) {
        const schFile = readJsonFile(flags['from-sch-netlist']);
        const pcbFile = readJsonFile(flags['from-pcb-netlist']);
        schNorm = normalizeNetlist(schFile.data);
        pcbNorm = normalizeNetlist(pcbFile.data);
        projectPath = schFile.abs;
        sourceDesc = `netlist-files:${schFile.abs} <-> ${pcbFile.abs}`;
      } else {
        if (!flags.project) {
          throw new CliBridgeError('MISSING_PROJECT', '请通过 --project <工程路径> 或同时指定 --from-sch-netlist 与 --from-pcb-netlist');
        }
        const snapshot = loadProjectSnapshot(flags.project, {
          board: flags.board || null,
          pcb: flags.pcb || null,
          sheet: flags.sheet || null
        });
        inputHashes = snapshot.inputHashes;
        const targetPcbId = snapshot.pcb ? snapshot.pcb.uuid : (flags.pcb || null);
        const sheetUuids = (snapshot.sheets || []).map((s) => s.uuid);
        const requireExplicitSheets = sheetUuids.length > 0 || Boolean(snapshot.schematic || flags.board || flags.sheet);
        const dual = exportProjectDualNetlists(flags.project, {
          cli: flags.cli,
          sheet: flags.sheet || null,
          sheetUuids: sheetUuids.length > 0 ? sheetUuids : null,
          requireExplicitSheets,
          pcb: targetPcbId,
          keepSession: Boolean(flags['keep-session'])
        });
        verifyPostExportSnapshotUnchanged(flags.project, snapshot);
        schNorm = normalizeNetlist(dual.schRawNetlist);
        pcbNorm = normalizeNetlist(dual.pcbRawNetlist);
        projectPath = dual.projectEntry;
        pcbInfo = dual.pcb;
        sourceDesc = `lceda-pro:${dual.bin}`;
      }

      const result = evaluateSchPcbSync(schNorm, pcbNorm);
      emitCheckPayload({
        ok: result.ok,
        status: result.status,
        exitCode: result.exitCode,
        project: projectPath,
        pcb: pcbInfo,
        inputHashes,
        source: sourceDesc,
        summary: result.summary,
        netlistStats: result.netlistStats,
        results: result.results
      }, flags);
      return;
    }

    throw new CliBridgeError('UNKNOWN_COMMAND', `未知命令 "${command}"，请运行 lceda-contract --help 查看用法`);
  } catch (err) {
    const code =
      err instanceof CliBridgeError || err instanceof ContractValidationError || err instanceof GateExecutionError
        ? err.code
        : 'UNEXPECTED_ERROR';
    const errorPayload = {
      ok: false,
      status: 'ERROR',
      exitCode: EXIT_ERROR,
      error: {
        code,
        message: err?.message || String(err),
        detail: err?.detail || null
      }
    };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(errorPayload, null, 2)}\n`);
    } else {
      process.stderr.write(formatErrorReportText(errorPayload));
    }
    process.exit(EXIT_ERROR);
  }
}

main();
