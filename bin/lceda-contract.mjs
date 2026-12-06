#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  CliBridgeError,
  doctorCli,
  exportProjectNetlist
} from '../src/cli-bridge.mjs';
import { normalizeNetlist } from '../src/netlist.mjs';
import {
  ContractValidationError,
  buildContractTemplateFromNetlist,
  loadContract
} from '../src/contract.mjs';
import { evaluateContract } from '../src/checker.mjs';
import {
  formatCheckReportMarkdown,
  formatCheckReportText,
  formatErrorReportText
} from '../src/reporter.mjs';

const EXIT_PASS = 0;
const EXIT_VIOLATION = 1;
const EXIT_ERROR = 2;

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
  lceda-contract dump-netlist --project <path> [--out <file>] [--sheet <name>] [--cli <path>] [--json]
  lceda-contract init (--project <path> | --from-netlist <file>) [--out <file>] [--name <title>] [--cli <path>] [--json]
  lceda-contract check (--project <path> | --from-netlist <file>) --contract <file> [--sheet <name>] [--cli <path>] [--keep-session] [--json | --format markdown] [--out-report <file>]

退出码约定:
  0  全部契约断言通过 / 命令执行成功
  1  网表导出成功，但存在契约违例
  2  参数错误、契约格式错误、CLI 不可用或网表导出/解析异常
`.trim();
  process.stdout.write(`${text}\n`);
}

function loadNetlistSource(flags, defaultSheet = null) {
  if (flags['from-netlist']) {
    const abs = path.resolve(flags['from-netlist']);
    if (!fs.existsSync(abs)) {
      throw new CliBridgeError('NETLIST_FILE_NOT_FOUND', `网表文件不存在: ${abs}`);
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      throw new CliBridgeError('NETLIST_PARSE_FAILED', `网表文件 JSON 解析失败: ${err.message}`);
    }
    return {
      source: `netlist-file:${abs}`,
      project: abs,
      normalized: normalizeNetlist(raw),
      raw
    };
  }

  if (!flags.project) {
    throw new CliBridgeError('MISSING_PROJECT', '请通过 --project <工程目录或.eprj3文件> 或 --from-netlist <网表JSON> 指定输入');
  }

  const exported = exportProjectNetlist(flags.project, {
    cli: flags.cli,
    sheet: flags.sheet || defaultSheet || null,
    keepSession: Boolean(flags['keep-session'])
  });
  return {
    source: `lceda-pro:${exported.bin}`,
    project: exported.projectEntry,
    pages: exported.pages,
    focusedPage: exported.focusedPage,
    normalized: normalizeNetlist(exported.rawNetlist),
    raw: exported.rawNetlist
  };
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const asJson = Boolean(flags.json);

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

    if (command === 'dump-netlist') {
      const data = loadNetlistSource(flags);
      const output = flags.raw ? data.raw : data.normalized;
      if (flags.out) {
        const outPath = path.resolve(flags.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
        if (asJson) {
          process.stdout.write(
            `${JSON.stringify({ ok: true, exitCode: EXIT_PASS, out: outPath, project: data.project, stats: data.normalized.stats }, null, 2)}\n`
          );
        } else {
          process.stdout.write(
            `已导出网表到 ${outPath}（器件 ${data.normalized.stats.parts} 个，引脚 ${data.normalized.stats.pins} 个，网络 ${data.normalized.stats.nets} 条）\n`
          );
        }
      } else {
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
      }
      process.exit(EXIT_PASS);
    }

    if (command === 'init') {
      const data = loadNetlistSource(flags);
      const template = buildContractTemplateFromNetlist(data.normalized, {
        name: typeof flags.name === 'string' ? flags.name : undefined,
        sheet: typeof flags.sheet === 'string' ? flags.sheet : null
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
        throw new ContractValidationError('请通过 --contract <契约JSON路径> 指定硬件连接契约文件');
      }
      const { path: contractPath, contract } = loadContract(flags.contract);
      const data = loadNetlistSource(flags, contract.sheet || null);
      const result = evaluateContract(data.normalized, contract);

      const payload = {
        ok: result.ok,
        status: result.status,
        exitCode: result.exitCode,
        project: data.project,
        source: data.source,
        contract: {
          path: contractPath,
          name: contract.name || null
        },
        summary: result.summary,
        netlistStats: result.netlistStats,
        results: result.results
      };

      const format = asJson ? 'json' : String(flags.format || 'text').toLowerCase();
      let rendered;
      if (format === 'json') {
        rendered = `${JSON.stringify(payload, null, 2)}\n`;
      } else if (format === 'markdown' || format === 'md') {
        rendered = formatCheckReportMarkdown(payload);
      } else {
        rendered = formatCheckReportText(payload);
      }
      if (flags['out-report']) {
        const reportPath = path.resolve(flags['out-report']);
        fs.mkdirSync(path.dirname(reportPath), { recursive: true });
        fs.writeFileSync(reportPath, rendered, 'utf8');
      }
      process.stdout.write(rendered);
      process.exit(result.exitCode);
    }

    throw new CliBridgeError('UNKNOWN_COMMAND', `未知命令 "${command}"，请运行 lceda-contract --help 查看用法`);
  } catch (err) {
    const code =
      err instanceof CliBridgeError || err instanceof ContractValidationError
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
