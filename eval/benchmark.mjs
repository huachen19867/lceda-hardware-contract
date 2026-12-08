#!/usr/bin/env node
/**
 * 多模型厂商同任务闭环实测脚手架（AI Agent 赛道兼容性验证）
 *
 * 用法：
 *   node eval/benchmark.mjs prepare <vendor>   # 创建独立沙箱并验证初始故障（必须 EXIT 1）
 *   node eval/benchmark.mjs verify  <vendor> --model "<model>" --agent "<agent>" [--duration-ms <ms>] [--notes "<notes>"]
 *   node eval/benchmark.mjs probe-boundary     # 验证 EXIT 3 UNKNOWN 抗幻觉边界与 T1 精简报错负载统计
 *
 * 同一任务定义（T1 - ESP32-S3 固件引脚↔原理图双向对账自修复）：
 *   初始故障头文件 board_pins_task.h 包含两处典型 AI 幻觉故障：
 *     1) I2C_SDA_PIN = 22（ESP32-S3 芯片不存在 GPIO22，芯片能力违约）
 *     2) I2C_SCL_PIN = 8（与真实嘉立创原理图 baseline 中 U1 的 I2C_SCL=GPIO9 错配）
 *   Agent 需依据 skills/lceda-hardware-contract/SKILL.md 调用 lceda-contract firmware-sync
 *   获取真实原理图网表报错与 fixHint，自动修正 board_pins_task.h 并复检至 EXIT 0 PASS。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SANDBOX_ROOT = path.join(REPO_ROOT, 'eval', 'sandboxes');
const RESULTS_ROOT = path.join(REPO_ROOT, 'eval', 'results');
const BASELINE_PROJECT = path.join(REPO_ROOT, 'examples', 'esp32-i2c-demo', 'baseline');
const CLI_ENTRY = path.join(REPO_ROOT, 'bin', 'lceda-contract.mjs');

const FAULTY_HEADER = `// ESP32-S3 固件引脚定义（AI 幻觉故障样本：GPIO22 非法 + SCL 脚位错配）
// @mcu ESP32-S3-MINI-1
#ifndef BOARD_PINS_TASK_H
#define BOARD_PINS_TASK_H

#define I2C_SDA_PIN 22
#define I2C_SCL_PIN 8

#endif
`;

function runGate(firmwarePath) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [CLI_ENTRY, 'firmware-sync', '--project', BASELINE_PROJECT, '--firmware', firmwarePath, '--mcu', 'U1', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return { exitCode: 0, report: JSON.parse(stdout) };
  } catch (err) {
    const stdout = (err.stdout || '').toString('utf8').trim();
    let report = null;
    try { report = JSON.parse(stdout); } catch { /* ignore */ }
    return { exitCode: typeof err.status === 'number' ? err.status : 1, report, rawStdout: stdout, stderr: (err.stderr || '').toString('utf8') };
  }
}

function parseArgs(argv) {
  const cmd = argv[2];
  const vendor = argv[3];
  const opts = {};
  for (let i = 4; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && i + 1 < argv.length) {
      opts[a.slice(2)] = argv[++i];
    }
  }
  return { cmd, vendor, opts };
}

const { cmd, vendor, opts } = parseArgs(process.argv);
if (!cmd || !['prepare', 'verify', 'probe-boundary'].includes(cmd) || (cmd !== 'probe-boundary' && !vendor)) {
  console.error('Usage: node eval/benchmark.mjs <prepare|verify|probe-boundary> [vendor] [--model ...] [--agent ...] [--duration-ms ...] [--notes ...]');
  process.exit(2);
}

if (cmd === 'probe-boundary') {
  const probeDir = path.join(SANDBOX_ROOT, '_boundary_probe');
  fs.mkdirSync(probeDir, { recursive: true });

  // 1) Measure T1 violation JSON payload size (token efficiency proof)
  const faultyFile = path.join(probeDir, 'board_pins_task.h');
  fs.writeFileSync(faultyFile, FAULTY_HEADER, 'utf8');
  const t1Before = runGate(faultyFile);
  const t1JsonText = JSON.stringify(t1Before.report || {});
  const t1Bytes = Buffer.byteLength(t1JsonText, 'utf8');
  const t1EstimatedTokens = Math.ceil(t1JsonText.length / 3.2);

  // 2) Anti-hallucination EXIT 3 UNKNOWN probe: real exported netlist missing .manifest.json
  const unverifiedNetlist = path.join(probeDir, 'unverified-netlist.json');
  execFileSync(
    process.execPath,
    [CLI_ENTRY, 'dump-netlist', '--project', BASELINE_PROJECT, '--out', unverifiedNetlist, '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const manifestPath = `${unverifiedNetlist}.manifest.json`;
  if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
  let exit3 = { exitCode: null, status: null, summary: null, firstMessage: null, bytes: 0 };
  try {
    execFileSync(
      process.execPath,
      [
        CLI_ENTRY, 'check',
        '--from-netlist', unverifiedNetlist,
        '--snapshot-dir', BASELINE_PROJECT,
        '--contract', path.join(REPO_ROOT, 'examples', 'esp32-i2c-demo', 'contract-advanced.yaml'),
        '--json'
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    exit3.exitCode = 0;
  } catch (err) {
    const out = (err.stdout || '').toString('utf8').trim();
    let parsed = null;
    try { parsed = JSON.parse(out); } catch { /* ignore */ }
    exit3 = {
      exitCode: typeof err.status === 'number' ? err.status : null,
      status: parsed?.status || null,
      summary: parsed?.summary || null,
      firstMessage: parsed?.errors?.[0]?.message || parsed?.results?.find(r => r.status === 'unknown')?.reason || parsed?.results?.[0]?.reason || parsed?.message || null,
      bytes: Buffer.byteLength(out, 'utf8')
    };
  }

  fs.rmSync(probeDir, { recursive: true, force: true });
  fs.mkdirSync(RESULTS_ROOT, { recursive: true });
  const record = {
    probeId: 'T2-anti-hallucination-and-payload-efficiency',
    probedAt: new Date().toISOString(),
    t1ViolationPayload: {
      exitCode: t1Before.exitCode,
      status: t1Before.report?.status,
      jsonBytes: t1Bytes,
      estimatedTokens: t1EstimatedTokens,
      failedCount: t1Before.report?.summary?.failed ?? null
    },
    antiHallucinationExit3: {
      scenario: 'Offline netlist check without paired .manifest.json provenance file',
      passed: exit3.exitCode === 3 && exit3.status === 'UNKNOWN',
      ...exit3
    }
  };
  fs.writeFileSync(path.join(RESULTS_ROOT, 'boundary-exit3.json'), JSON.stringify(record, null, 2), 'utf8');
  console.log(JSON.stringify(record, null, 2));
  process.exit(record.antiHallucinationExit3.passed ? 0 : 1);
}

const sandboxDir = path.join(SANDBOX_ROOT, vendor);
const firmwareFile = path.join(sandboxDir, 'board_pins_task.h');

if (cmd === 'prepare') {
  fs.mkdirSync(sandboxDir, { recursive: true });
  fs.writeFileSync(firmwareFile, FAULTY_HEADER, 'utf8');
  const before = runGate(firmwareFile);
  if (before.exitCode !== 1) {
    console.error('Expected initial exitCode 1, got:', before.exitCode);
    process.exit(1);
  }
  const summary = {
    vendor,
    taskId: 'T1-esp32-s3-firmware-sync-repair',
    preparedAt: new Date().toISOString(),
    sandboxDir,
    firmwareFile,
    projectPath: BASELINE_PROJECT,
    initialExitCode: before.exitCode,
    initialStatus: before.report?.status,
    initialSummary: before.report?.summary,
    initialFailures: (before.report?.results || []).filter(r => r.status === 'FAIL').map(r => ({
      ruleId: r.ruleId,
      name: r.name,
      reason: r.reason,
      fixHint: r.fixHint
    }))
  };
  fs.writeFileSync(path.join(sandboxDir, 'before.json'), JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify(summary, null, 2));
} else if (cmd === 'verify') {
  if (!fs.existsSync(firmwareFile)) {
    console.error('Sandbox not prepared:', firmwareFile);
    process.exit(2);
  }
  const beforePath = path.join(sandboxDir, 'before.json');
  const before = fs.existsSync(beforePath) ? JSON.parse(fs.readFileSync(beforePath, 'utf8')) : null;
  const after = runGate(firmwareFile);
  const finalContent = fs.readFileSync(firmwareFile, 'utf8');
  fs.mkdirSync(RESULTS_ROOT, { recursive: true });
  const record = {
    vendor,
    model: opts.model || 'unknown',
    agent: opts.agent || 'unknown',
    taskId: 'T1-esp32-s3-firmware-sync-repair',
    verifiedAt: new Date().toISOString(),
    durationMs: opts['duration-ms'] ? Number(opts['duration-ms']) : null,
    passed: after.exitCode === 0,
    before: before ? {
      exitCode: before.initialExitCode,
      status: before.initialStatus,
      summary: before.initialSummary,
      failures: before.initialFailures
    } : null,
    after: {
      exitCode: after.exitCode,
      status: after.report?.status,
      summary: after.report?.summary,
      results: (after.report?.results || []).map(r => ({
        ruleId: r.ruleId,
        name: r.name,
        status: r.status,
        reason: r.reason
      }))
    },
    finalFirmwareContent: finalContent,
    notes: opts.notes || ''
  };
  const outPath = path.join(RESULTS_ROOT, `${vendor}.json`);
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2), 'utf8');
  console.log(JSON.stringify(record, null, 2));
  process.exit(record.passed ? 0 : 1);
}
