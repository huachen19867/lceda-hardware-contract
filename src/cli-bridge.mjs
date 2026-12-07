import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MIN_CLIENT_VERSION = '4.1.70';

const WIN_CANDIDATES = [
  'D:\\AI\\tools\\lceda-pro\\lceda-pro.exe',
  'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
  'C:\\Program Files\\LCEDA-Pro\\lceda-pro.exe',
  'C:\\Program Files\\EasyEDA Pro\\easyeda-pro.exe',
  'C:\\Program Files\\easyeda-pro\\easyeda-pro.exe'
];

export class CliBridgeError extends Error {
  constructor(code, message, detail = null) {
    super(message);
    this.name = 'CliBridgeError';
    this.code = code;
    this.detail = detail;
  }
}

function scratchDir() {
  const dir = path.join(os.tmpdir(), 'lceda-hardware-contract');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parseJsonEnvelope(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // CLI output may include non-JSON diagnostic lines before or after the envelope.
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

export function findCli(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  for (const key of ['LCEDA_PRO_CLI', 'EASYEDA_PRO_CLI']) {
    if (process.env[key]) candidates.push(process.env[key]);
  }
  candidates.push(...WIN_CANDIDATES);
  candidates.push('lceda-pro', 'easyeda-pro');

  for (const candidate of candidates) {
    if (path.isAbsolute(candidate)) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
    const probe = spawnSync(candidate, ['--help'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true
    });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

export function runCli(bin, args, opts = {}) {
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: opts.timeout || 120000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    cwd: scratchDir()
  });
  if (res.error) {
    throw new CliBridgeError('CLI_SPAWN_FAILED', `无法启动 CLI (${bin}): ${res.error.message}`, {
      stderr: res.stderr || ''
    });
  }
  const envelope = parseJsonEnvelope(res.stdout);
  if (!envelope) {
    throw new CliBridgeError('CLI_INVALID_OUTPUT', 'CLI 未返回有效的 JSON 响应包', {
      status: res.status,
      stdout: String(res.stdout || '').slice(0, 600),
      stderr: String(res.stderr || '').slice(0, 600)
    });
  }
  return envelope;
}

export function doctorCli(explicitPath, opts = {}) {
  const bin = findCli(explicitPath);
  if (!bin) {
    throw new CliBridgeError(
      'CLI_NOT_FOUND',
      '未找到 lceda-pro / easyeda-pro 可执行文件，请安装嘉立创 EDA 专业版 V4.1.70+ 或通过 --cli / LCEDA_PRO_CLI 指定路径。'
    );
  }
  if (opts.autoBoot) {
    ensureBridgeRunning(bin, opts.bootTimeoutMs || 30000);
  }
  const res = runCli(bin, ['doctor'], { timeout: 20000 });
  if (!res.ok) {
    throw new CliBridgeError('CLI_DOCTOR_FAILED', `doctor 执行失败: ${JSON.stringify(res.error)}`);
  }
  const value = res.value || {};
  const bridgeVersion = value.bridgeVersion || null;
  return {
    bin,
    endpoint: value.endpoint || null,
    connected: Boolean(value.connected),
    bridgeVersion,
    version: bridgeVersion ? String(bridgeVersion).split(/[.+-]/).slice(0, 3).join('.') : null,
    versionMatch: value.versionMatch ?? null
  };
}

export function ensureBridgeRunning(bin, timeoutMs = 45000) {
  const isUp = () => {
    try {
      const res = runCli(bin, ['doctor'], { timeout: 15000 });
      return Boolean(res.ok && res.value && res.value.connected);
    } catch {
      return false;
    }
  };
  if (isUp()) return true;

  try {
    const child = spawn(bin, ['--owner'], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
      cwd: scratchDir()
    });
    child.unref();
  } catch (err) {
    throw new CliBridgeError('CLI_BOOT_FAILED', `启动后台桥接服务失败: ${err.message}`);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    sleep(1000);
    if (isUp()) return true;
  }
  throw new CliBridgeError(
    'CLI_NOT_CONNECTED',
    '嘉立创 EDA 专业版后台桥接未能在超时时间内就绪，请确认客户端版本为 V4.1.70+ 并重试。'
  );
}

export function resolveProjectEntry(projectPath) {
  const abs = path.resolve(projectPath);
  if (!fs.existsSync(abs)) {
    throw new CliBridgeError('PROJECT_NOT_FOUND', `工程路径不存在: ${abs}`);
  }
  if (fs.statSync(abs).isDirectory()) {
    const entries = fs.readdirSync(abs);
    const hit = entries.find((name) => /\.(eprj3|eprj2|eprj)$/i.test(name));
    if (!hit) {
      throw new CliBridgeError(
        'PROJECT_INDEX_NOT_FOUND',
        `目录中未找到 .eprj3 / .eprj2 工程入口文件: ${abs}`
      );
    }
    return path.join(abs, hit);
  }
  return abs;
}

export function openProjectSession(bin, projectPath, opts = {}) {
  const entry = resolveProjectEntry(projectPath);
  ensureBridgeRunning(bin, opts.bootTimeoutMs || 45000);

  const args = ['open', '--path', entry, '--headless', String(opts.headless !== false)];
  let lastRes = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    lastRes = runCli(bin, args, { timeout: opts.timeout || 120000 });
    if (lastRes.ok && lastRes.value && lastRes.value.sessionId) {
      sleep(1000);
      return {
        sessionId: String(lastRes.value.sessionId),
        projectEntry: entry
      };
    }
    ensureBridgeRunning(bin, 15000);
    sleep(1200);
  }
  throw new CliBridgeError(
    'SESSION_OPEN_FAILED',
    `打开工程失败 (${entry}): ${JSON.stringify(lastRes?.error || lastRes).slice(0, 500)}`
  );
}

export function closeProjectSession(bin, sessionId) {
  if (!sessionId) return;
  try {
    runCli(bin, ['session', 'close', '--session', String(sessionId), '--destroy', 'true'], {
      timeout: 30000
    });
  } catch {
    // Best-effort cleanup so original errors are preserved.
  }
}

export function invokeInSession(bin, sessionId, code, opts = {}) {
  const scriptFile = path.join(scratchDir(), `invoke-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(scriptFile, `'use strict';\n${code}\n`, 'utf8');
  const args = [
    'invoke',
    '--session',
    String(sessionId),
    '--code-file',
    scriptFile,
    '--timeout',
    String(opts.timeout || 120000)
  ];
  if (opts.args !== undefined) {
    args.push('--args', JSON.stringify(opts.args));
  }
  try {
    const res = runCli(bin, args, { timeout: (opts.timeout || 120000) + 30000 });
    if (!res.ok) {
      throw new CliBridgeError(
        'CLI_INVOKE_FAILED',
        `编辑器 API 调用失败: ${JSON.stringify(res.error || res).slice(0, 600)}`
      );
    }
    return res.value;
  } finally {
    try {
      fs.unlinkSync(scriptFile);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

const EXPORT_NETLIST_SNIPPET = `
async function waitReady() {
  try { await eda.dmt_Project.waitForReady(); } catch (e) {}
}
await waitReady();
let pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
for (let i = 0; i < 40 && (!Array.isArray(pages) || pages.length === 0); i += 1) {
  await new Promise((r) => setTimeout(r, 750));
  pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
}
if (!Array.isArray(pages) || pages.length === 0) {
  throw new Error('工程中未找到原理图页，无法导出网表');
}
const targetSheetUuids = Array.isArray(__CLI__ && __CLI__.args && __CLI__.args.sheetUuids)
  ? __CLI__.args.sheetUuids
  : null;
const targetPageName = (__CLI__ && __CLI__.args && __CLI__.args.sheet) || null;
const requireExplicitSheets = Boolean(__CLI__ && __CLI__.args && __CLI__.args.requireExplicitSheets);

let targetPages = [];
if (targetSheetUuids && targetSheetUuids.length > 0) {
  const byUuid = new Map(pages.map((p) => [p.uuid, p]));
  const missing = [];
  for (const id of targetSheetUuids) {
    if (byUuid.has(id)) targetPages.push(byUuid.get(id));
    else missing.push(id);
  }
  if (missing.length > 0) {
    throw new Error('目标原理图页 UUID 未全部命中 (缺失: ' + missing.join(', ') + '; 可用页面: ' + pages.map((p) => p.name + '(' + p.uuid + ')').join(', ') + ')');
  }
} else if (targetPageName) {
  const matches = pages.filter((p) => p.name === targetPageName || p.uuid === targetPageName);
  if (matches.length === 0) {
    throw new Error('未找到指定原理图页: ' + targetPageName + ' (可用页面: ' + pages.map((p) => p.name + '(' + p.uuid + ')').join(', ') + ')');
  }
  if (matches.length > 1) {
    throw new Error('存在多个同名原理图页 "' + targetPageName + '"，请通过 --board 或原理图页 UUID 精确指定: ' + matches.map((p) => p.name + '(' + p.uuid + ')').join(', '));
  }
  targetPages = matches;
} else if (requireExplicitSheets) {
  throw new Error('已启用严格选板模式但未解析到任何目标原理图页 UUID，拒绝回退导出工程全部页面');
} else {
  targetPages = pages;
}

for (const p of targetPages) {
  await eda.dmt_EditorControl.openDocument(p.uuid);
  await new Promise((r) => setTimeout(r, 400));
}
const focusPage = targetPages[targetPages.length - 1];
await eda.dmt_EditorControl.openDocument(focusPage.uuid);
await new Promise((r) => setTimeout(r, 800));
let file = null;
let lastErr = null;
for (let i = 0; i < 6 && !file; i += 1) {
  try {
    file = await eda.sch_ManufactureData.getNetlistFile('netlist', 'JLCEDA');
  } catch (e) {
    lastErr = e;
  }
  if (!file) await new Promise((r) => setTimeout(r, 800));
}
if (!file) {
  throw new Error('导出 JLCEDA 网表失败: ' + (lastErr ? String(lastErr.message || lastErr) : '返回为空'));
}
const text = await file.text();
return {
  fileName: file.name || 'netlist.json',
  size: file.size || text.length,
  pages: pages.map((p) => ({ name: p.name, uuid: p.uuid })),
  focusedPage: { name: focusPage.name, uuid: focusPage.uuid },
  text
};
`;

const EXPORT_PCB_NETLIST_SNIPPET = `
async function waitReady() {
  try { await eda.dmt_Project.waitForReady(); } catch (e) {}
}
await waitReady();
let pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
for (let i = 0; i < 30 && (!Array.isArray(pcbs) || pcbs.length === 0); i += 1) {
  await new Promise((r) => setTimeout(r, 600));
  pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
}
if (!Array.isArray(pcbs) || pcbs.length === 0) {
  throw new Error('工程中未找到 PCB 文档，无法导出 PCB 网表');
}
const requestedPcb = (__CLI__ && __CLI__.args && __CLI__.args.pcb) || null;
let targetPcb = null;
if (requestedPcb) {
  const hits = pcbs.filter((p) => p.uuid === requestedPcb || p.name === requestedPcb);
  if (hits.length === 0) {
    throw new Error('未找到指定 PCB: ' + requestedPcb + ' (可用 PCB: ' + pcbs.map((p) => p.name).join(', ') + ')');
  }
  if (hits.length > 1) {
    throw new Error('存在多个同名 PCB "' + requestedPcb + '"，请传 UUID');
  }
  targetPcb = hits[0];
} else if (pcbs.length === 1) {
  targetPcb = pcbs[0];
} else {
  throw new Error('工程包含多个 PCB (' + pcbs.map((p) => p.name).join(', ') + ')，拒绝盲取第一个，请显式指定 --pcb');
}
await eda.dmt_EditorControl.openDocument(targetPcb.uuid);
await new Promise((r) => setTimeout(r, 1000));
let file = null;
let lastErr = null;
for (let i = 0; i < 6 && !file; i += 1) {
  try {
    file = await eda.pcb_ManufactureData.getNetlistFile('pcb-netlist', 'JLCEDA');
  } catch (e) {
    lastErr = e;
  }
  if (!file) await new Promise((r) => setTimeout(r, 800));
}
if (!file) {
  throw new Error('导出 PCB JLCEDA 网表失败: ' + (lastErr ? String(lastErr.message || lastErr) : '返回为空'));
}
const text = await file.text();
return {
  pcb: { name: targetPcb.name, uuid: targetPcb.uuid },
  fileName: file.name || 'pcb-netlist.json',
  size: file.size || text.length,
  text
};
`;

const HIGHLIGHT_REFS_SNIPPET = `
async function waitReady() {
  try { await eda.dmt_Project.waitForReady(); } catch (e) {}
}
await waitReady();
const targetRefs = new Set(((__CLI__ && __CLI__.args && __CLI__.args.refs) || []).map((r) => String(r).trim()));
if (targetRefs.size === 0) return { highlighted: [], skipped: true };
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (!Array.isArray(pages) || pages.length === 0) return { highlighted: [], reason: 'no schematic pages' };
const matchedIds = [];
const matchedRefs = [];
for (const p of pages) {
  await eda.dmt_EditorControl.openDocument(p.uuid);
  await new Promise((r) => setTimeout(r, 600));
  const comps = await eda.sch_PrimitiveComponent.getAll(undefined, true);
  const pageIds = [];
  for (const c of comps || []) {
    const des = c && c.getState_Designator ? String(c.getState_Designator()).trim() : '';
    const pid = c && c.getState_PrimitiveId ? c.getState_PrimitiveId() : null;
    if (des && pid && targetRefs.has(des)) {
      pageIds.push(pid);
      matchedIds.push(pid);
      matchedRefs.push(des);
    }
  }
  if (pageIds.length > 0) {
    try { await eda.sch_SelectControl.clearSelected(); } catch (e) {}
    await eda.sch_SelectControl.doSelectPrimitives(pageIds);
    try { await eda.dmt_EditorControl.zoomToSelectedPrimitives(); } catch (e) {}
    break;
  }
}
return { highlighted: [...new Set(matchedRefs)], primitiveIds: matchedIds };
`;

export function exportProjectDualNetlists(projectPath, opts = {}) {
  const bin = findCli(opts.cli);
  if (!bin) {
    throw new CliBridgeError(
      'CLI_NOT_FOUND',
      '未找到 lceda-pro / easyeda-pro 可执行文件，请安装嘉立创 EDA 专业版 V4.1.70+ 或设置 LCEDA_PRO_CLI。'
    );
  }
  const { sessionId, projectEntry } = openProjectSession(bin, projectPath, {
    headless: opts.headless !== false,
    timeout: opts.timeout || 120000
  });
  try {
    const schExp = invokeInSession(bin, sessionId, EXPORT_NETLIST_SNIPPET, {
      timeout: opts.timeout || 180000,
      args: {
        sheet: opts.sheet || null,
        sheetUuids: Array.isArray(opts.sheetUuids) ? opts.sheetUuids : null,
        requireExplicitSheets: Boolean(opts.requireExplicitSheets)
      }
    });
    const pcbExp = invokeInSession(bin, sessionId, EXPORT_PCB_NETLIST_SNIPPET, {
      timeout: opts.timeout || 180000,
      args: { pcb: opts.pcb || null }
    });
    let schRaw;
    let pcbRaw;
    try {
      schRaw = JSON.parse(schExp.text);
      pcbRaw = JSON.parse(pcbExp.text);
    } catch (err) {
      throw new CliBridgeError('NETLIST_PARSE_FAILED', `导出的原理图或 PCB 网表不是合法 JSON: ${err.message}`);
    }
    return {
      bin,
      projectEntry,
      pages: schExp.pages || [],
      pcb: pcbExp.pcb || null,
      schRawNetlist: schRaw,
      pcbRawNetlist: pcbRaw
    };
  } finally {
    if (!opts.keepSession) {
      closeProjectSession(bin, sessionId);
    }
  }
}

export function highlightRefsInEditor(projectPath, refs, opts = {}) {
  const bin = findCli(opts.cli);
  if (!bin) {
    throw new CliBridgeError('CLI_NOT_FOUND', '未找到 lceda-pro 可执行文件，无法在编辑器中高亮定位');
  }
  const { sessionId } = openProjectSession(bin, projectPath, {
    headless: false,
    timeout: opts.timeout || 120000
  });
  return invokeInSession(bin, sessionId, HIGHLIGHT_REFS_SNIPPET, {
    timeout: 60000,
    args: { refs }
  });
}

export function exportProjectNetlist(projectPath, opts = {}) {
  const bin = findCli(opts.cli);
  if (!bin) {
    throw new CliBridgeError(
      'CLI_NOT_FOUND',
      '未找到 lceda-pro / easyeda-pro 可执行文件，请安装嘉立创 EDA 专业版 V4.1.70+ 或设置 LCEDA_PRO_CLI。'
    );
  }
  const { sessionId, projectEntry } = openProjectSession(bin, projectPath, {
    headless: opts.headless !== false,
    timeout: opts.timeout || 120000
  });
  try {
    const exported = invokeInSession(bin, sessionId, EXPORT_NETLIST_SNIPPET, {
      timeout: opts.timeout || 180000,
      args: {
        sheet: opts.sheet || null,
        sheetUuids: Array.isArray(opts.sheetUuids) ? opts.sheetUuids : null,
        requireExplicitSheets: Boolean(opts.requireExplicitSheets)
      }
    });
    let rawJson;
    try {
      rawJson = JSON.parse(exported.text);
    } catch (err) {
      throw new CliBridgeError(
        'NETLIST_PARSE_FAILED',
        `导出的网表不是合法 JSON: ${err.message}`,
        { preview: String(exported.text || '').slice(0, 300) }
      );
    }
    return {
      bin,
      projectEntry,
      pages: exported.pages || [],
      focusedPage: exported.focusedPage || null,
      rawNetlist: rawJson
    };
  } finally {
    if (!opts.keepSession) {
      closeProjectSession(bin, sessionId);
    }
  }
}
