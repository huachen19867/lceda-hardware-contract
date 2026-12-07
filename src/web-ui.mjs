import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doctorCli, highlightRefsInEditor } from './cli-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const CLI_ENTRY = path.join(ROOT_DIR, 'bin', 'lceda-contract.mjs');

function buildPresets() {
  const ra6e2Dir = path.resolve(ROOT_DIR, '..', '.references', 'easyeda-viewer', 'samples', 'RA6E2-eprj3');
  const h610Dir = path.resolve(ROOT_DIR, '..', '.references', 'easyeda-viewer', 'samples', 'H610-eprj3');
  const presets = [
    {
      id: 'case5-bridge',
      title: '0Ω 跳线隐蔽短路 + 画布高亮',
      badge: '推荐首试 · 预期拦截',
      badgeType: 'fail',
      mode: 'check',
      project: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'case5-zero-ohm-bridge'),
      contract: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'contract-advanced.yaml'),
      highlight: true,
      desc: '穿透 0Ω 跳线抓出 R99 隐蔽短接，并自动在嘉立创画布中选中缩放聚焦。'
    },
    {
      id: 'case6-far',
      title: 'PCB 去耦电容移远 15.96mm',
      badge: '物理坐标 · 预期拦截',
      badgeType: 'fail',
      mode: 'check',
      project: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'case6-decoupling-far'),
      contract: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'contract-advanced.yaml'),
      highlight: false,
      desc: '直读底层 .epcb2 焊盘坐标与归网证据，拦截超出 5mm 上限的去耦电容 C1。'
    },
    {
      id: 'case4-fw',
      title: '软硬对账抓出 ESP32-S3 非法 GPIO22',
      badge: '专治 AI 幻觉 · 预期拦截',
      badgeType: 'fail',
      mode: 'firmware-sync',
      project: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'case4-illegal-gpio22'),
      firmware: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'firmware', 'board_pins_s3_gpio22.h'),
      mcu: 'U1',
      highlight: true,
      desc: '固件与原理图同时错写成 GPIO22，芯片手册模型依然坚决拦截。'
    },
    {
      id: 'baseline-ok',
      title: '基准板全量体检 (8/8 通过)',
      badge: '正常正例 · 预期通过',
      badgeType: 'pass',
      mode: 'check',
      project: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'baseline'),
      contract: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'contract-advanced.yaml'),
      highlight: false,
      desc: '正常 ESP32-S3 + BME280 基准板，连接、拓扑、耐压与去耦距离 8/8 全绿。'
    },
    {
      id: 'pcb-sync',
      title: '原理图 ↔ PCB 图板贯通校验',
      badge: '图板同步 · 预期通过',
      badgeType: 'pass',
      mode: 'pcb-sync',
      project: path.join(ROOT_DIR, 'examples', 'esp32-i2c-demo', 'baseline'),
      highlight: false,
      desc: '单次会话双导出原理图与 PCB 网表，逐位号逐焊盘核对一致性。'
    }
  ];

  if (fs.existsSync(ra6e2Dir)) {
    presets.unshift({
      id: 'ra6e2',
      title: '瑞萨 RA6E2 多板真实开发板 (7/7)',
      badge: '真实进阶板 · 预期通过',
      badgeType: 'pass',
      mode: 'check',
      project: ra6e2Dir,
      contract: path.join(ROOT_DIR, 'examples', 'real-boards', 'ra6e2-subsystem.yaml'),
      highlight: false,
      desc: '35 器件多板真实开发板，精确锁定 Schematic1 + PCB1，45° 旋转芯片去耦全绿。'
    });
  }
  if (fs.existsSync(h610Dir)) {
    presets.unshift({
      id: 'h610',
      title: '1060 器件 H610 工业主板 (6/6)',
      badge: '千器件主板 · 预期通过',
      badgeType: 'pass',
      mode: 'check',
      project: h610Dir,
      contract: path.join(ROOT_DIR, 'examples', 'real-boards', 'h610-subsystem.yaml'),
      highlight: false,
      desc: '真实台式机主板（1060 器件 / 6529 焊盘），全量解析 0 冲突。'
    });
  }
  return presets;
}

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function runCliAsync(args, timeoutMs = 45000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: ROOT_DIR,
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch {}
      resolve({
        exitCode: 2,
        stdout,
        stderr: `${stderr}\n执行超时（>${Math.round(timeoutMs / 1000)}秒）：若您已手动打开普通模式嘉立创窗口，请先关闭或直接使用嘉立创原生扩展菜单「硬件体检」。`,
        parsed: {
          ok: false,
          status: 'ERROR',
          exitCode: 2,
          error: {
            code: 'EXECUTION_TIMEOUT',
            message: '调用嘉立创 CLI 超时（可能与当前已手动打开的窗口冲突），建议直接使用嘉立创原生插件菜单「硬件体检」写入底部日志！'
          }
        }
      });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        // Non-JSON fallback
      }
      resolve({ exitCode: code, stdout, stderr, parsed });
    });
  });
}

function pickPathNative(kind = 'folder') {
  if (process.platform !== 'win32') return null;
  const psScript =
    kind === 'folder'
      ? `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = '选择嘉立创 EDA .eprj3 工程目录'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }`
      : `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.OpenFileDialog; $f.Filter = '契约或固件文件 (*.yaml;*.yml;*.json;*.h;*.hpp;*.ioc;*.eprj3)|*.yaml;*.yml;*.json;*.h;*.hpp;*.ioc;*.eprj3|所有文件 (*.*)|*.*'; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.FileName }`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
    encoding: 'utf8',
    timeout: 120000
  });
  const picked = (res.stdout || '').trim();
  return picked || null;
}

function computeProjectWatchDigest(projectPath) {
  if (!projectPath) return null;
  const abs = path.resolve(projectPath);
  if (!fs.existsSync(abs)) return null;
  const dir = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
  const hash = crypto.createHash('sha256');
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (/\.(esch2|epcb2|eprj3)$/i.test(ent.name)) {
        const st = fs.statSync(full);
        hash.update(`${path.relative(dir, full)}:${st.size}:${Math.floor(st.mtimeMs)}\n`);
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

const INDEX_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>嘉立创电路体检助手 (lceda-contract)</title>
<style>
  :root {
    --bg: #0b1020; --panel: #111827; --panel2: #172033; --border: #263248;
    --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8;
    --pass: #22c55e; --fail: #ef4444; --unk: #f59e0b;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif; background: var(--bg); color: var(--text); }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
    padding: 18px 28px; background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .brand h1 { margin: 0; font-size: 22px; color: #fff; }
  .brand p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
  .doctor-pill {
    display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px;
    border-radius: 999px; background: var(--panel2); border: 1px solid var(--border); font-size: 13px; cursor: pointer;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--unk); }
  .dot.ok { background: var(--pass); }
  .dot.bad { background: var(--fail); }

  .wrap { max-width: 1060px; margin: 26px auto; padding: 0 20px 60px; display: flex; flex-direction: column; gap: 22px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 22px; }
  .section-title { margin: 0 0 6px; font-size: 18px; color: #fff; }
  .section-sub { margin: 0 0 16px; font-size: 13px; color: var(--muted); }

  .demo-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px; }
  @media (max-width: 820px) { .demo-grid { grid-template-columns: 1fr; } }
  .demo-btn {
    text-align: left; padding: 16px; border-radius: 12px; background: var(--panel2);
    border: 1px solid var(--border); color: var(--text); cursor: pointer;
    transition: border-color 0.15s, transform 0.12s, background 0.15s;
    display: flex; flex-direction: column; gap: 8px;
  }
  .demo-btn:hover { border-color: var(--accent); background: #1c2840; transform: translateY(-2px); }
  .demo-btn:disabled { opacity: 0.55; cursor: wait; }
  .demo-tag { display: inline-block; width: fit-content; font-size: 12px; padding: 2px 10px; border-radius: 999px; font-weight: 700; }
  .demo-tag.red { background: rgba(239,68,68,0.2); color: #fca5a5; }
  .demo-tag.green { background: rgba(34,197,94,0.2); color: #86efac; }
  .demo-name { font-size: 16px; font-weight: 800; color: #fff; }
  .demo-desc { font-size: 13px; color: var(--muted); line-height: 1.55; }
  .demo-cta { margin-top: auto; padding-top: 6px; font-size: 13px; font-weight: 700; color: var(--accent); }

  .my-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  input[type="text"] {
    flex: 1; min-width: 240px; padding: 11px 14px; border-radius: 10px; border: 1px solid var(--border);
    background: #0d1117; color: #fff; font-size: 14px;
  }
  button.btn {
    padding: 11px 18px; border-radius: 10px; border: 1px solid var(--border);
    background: var(--panel2); color: #fff; font-size: 14px; font-weight: 700; cursor: pointer;
  }
  button.btn:hover { border-color: var(--accent); }
  button.btn.primary { background: #0284c7; border-color: #38bdf8; }
  button.btn.primary:hover { background: #0369a1; }
  button.btn.primary:disabled { opacity: 0.5; cursor: wait; }
  button.btn.danger { background: #dc2626; border-color: #f87171; }

  .opt-bar { display: flex; gap: 18px; align-items: center; flex-wrap: wrap; margin-top: 12px; font-size: 13px; color: var(--muted); }
  .opt-bar label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; color: var(--text); }

  .verdict {
    padding: 20px 22px; border-radius: 12px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap;
    margin-bottom: 16px; border: 1px solid var(--border);
  }
  .verdict.PASS { background: rgba(34,197,94,0.14); border-color: var(--pass); }
  .verdict.VIOLATION { background: rgba(239,68,68,0.15); border-color: var(--fail); }
  .verdict.UNKNOWN, .verdict.ERROR { background: rgba(245,158,11,0.15); border-color: var(--unk); }
  .verdict-title { font-size: 22px; font-weight: 800; color: #fff; }
  .verdict-sub { font-size: 14px; color: #cbd5e1; margin-top: 6px; }

  .issue {
    padding: 16px 18px; border-radius: 12px; background: var(--panel2); border-left: 5px solid var(--fail);
    margin-bottom: 12px;
  }
  .issue.UNKNOWN { border-left-color: var(--unk); }
  .issue.PASS { border-left-color: var(--pass); }
  .issue-title { font-size: 16px; font-weight: 800; color: #fff; margin-bottom: 6px; }
  .issue-body { font-size: 14px; color: #e2e8f0; line-height: 1.6; }
  .issue-fix {
    margin-top: 10px; padding: 10px 12px; border-radius: 8px;
    background: rgba(56,189,248,0.1); border: 1px solid rgba(56,189,248,0.25);
    font-size: 13px; color: #bae6fd;
  }
  .loading { text-align: center; padding: 36px 16px; color: var(--accent); font-size: 15px; line-height: 1.8; }
  details { margin-top: 12px; }
  summary { cursor: pointer; color: var(--muted); font-size: 13px; padding: 6px 0; }
  pre { background: #0d1117; padding: 12px; border-radius: 8px; overflow: auto; max-height: 280px; font-size: 12px; color: #94a3b8; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <h1>嘉立创电路体检助手</h1>
    <p>给电路图加一层“防烧板自动体检”：点一下按钮，自动揪出短路、电容太远、芯片脚位写错</p>
  </div>
  <div class="doctor-pill" onclick="checkDoctor()" title="点击重新检测嘉立创 EDA 连接状态">
    <span class="dot" id="doctorDot"></span>
    <span id="doctorText">正在连接嘉立创 EDA...</span>
  </div>
</header>

<div class="wrap">
  <section class="card">
    <h2 class="section-title">第一步：直接点下面任意一个案例，3 秒看懂它能干嘛</h2>
    <p class="section-sub">点下去会自动调用您电脑里的嘉立创 EDA 跑一遍真实检查，不用自己选任何文件。</p>
    <div class="demo-grid" id="demoGrid"></div>
  </section>

  <section class="card" id="resultCard" style="display:none;">
    <h2 class="section-title">体检结果</h2>
    <div id="resultArea"></div>
  </section>

  <section class="card">
    <h2 class="section-title">第二步：体检我自己画的嘉立创工程</h2>
    <p class="section-sub">选一下您的工程文件夹，点“立即体检”就行，工具会自动提取检查项（不用手写规则）。</p>
    <div class="my-row">
      <input type="text" id="projectInput" placeholder="点右侧“选工程文件夹”，选中包含 .eprj3 的文件夹" />
      <button class="btn" onclick="pick('folder', 'projectInput')">选工程文件夹</button>
      <button class="btn primary" id="myRunBtn" onclick="runMyProject()">立即体检我的工程</button>
    </div>
    <div class="opt-bar">
      <label><input type="checkbox" id="highlightCheck" checked /> 查出问题时，自动在嘉立创画布上放大指给我看</label>
      <label><input type="checkbox" id="watchCheck" onchange="toggleWatch()" /> 开启自动监听（在嘉立创按 Ctrl+S 保存后自动重查）</label>
      <span id="watchHint" style="color:var(--accent);"></span>
    </div>

    <details>
      <summary>进阶选项（可选：指定自定义规则文件、固件对账或图板一致性核对）</summary>
      <div style="margin-top:12px;display:flex;flex-direction:column;gap:10px;">
        <div class="my-row">
          <input type="text" id="contractInput" placeholder="自定义规则文件 (.yaml / .json，留空则自动从工程提取)" />
          <button class="btn" onclick="pick('file', 'contractInput')">选规则文件</button>
        </div>
        <div class="my-row">
          <input type="text" id="firmwareInput" placeholder="嵌入式固件头文件 (.h / .ioc，用于代码与电路对账)" />
          <button class="btn" onclick="pick('file', 'firmwareInput')">选固件文件</button>
          <input type="text" id="mcuInput" value="U1" style="max-width:90px;" placeholder="芯片位号" />
          <button class="btn" onclick="runAdvanced('firmware-sync')">运行软硬对账</button>
          <button class="btn" onclick="runAdvanced('pcb-sync')">运行原理图/PCB核对</button>
        </div>
      </div>
    </details>
  </section>
</div>

<script>
let presets = [];
let lastProject = '';
let lastContract = '';
let lastMode = 'check';
let lastFirmware = '';
let lastHighlightRefs = [];
let watchTimer = null;
let lastWatchDigest = null;
let isRunningTask = false;

async function checkDoctor() {
  const dot = document.getElementById('doctorDot');
  const txt = document.getElementById('doctorText');
  dot.className = 'dot';
  txt.textContent = '检测中...';
  try {
    const r = await fetch('/api/doctor').then((x) => x.json());
    if (r.ok && r.value && r.value.connected) {
      dot.className = 'dot ok';
      txt.textContent = '已连上嘉立创 EDA';
    } else if (r.ok) {
      dot.className = 'dot ok';
      txt.textContent = '嘉立创 EDA 已就绪（点按钮自动调用）';
    } else {
      dot.className = 'dot bad';
      txt.textContent = '未找到嘉立创 EDA 专业版';
    }
  } catch {
    dot.className = 'dot bad';
    txt.textContent = '连接检测失败';
  }
}

async function loadDemos() {
  presets = await fetch('/api/presets').then((x) => x.json());
  const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
  const featured = [
    byId['case5-bridge'] && {
      preset: byId['case5-bridge'],
      tag: '最直观 · 揪出隐蔽短路',
      tagClass: 'red',
      name: '1. 查出偷偷短路的 0Ω 电阻',
      desc: '图里多了一颗 0Ω 跳线 R99 把两条信号短接了。点一下立刻查出来，并在嘉立创里自动高亮放大给你看。'
    },
    byId['case6-far'] && {
      preset: byId['case6-far'],
      tag: '查布局 · 量真实毫米数',
      tagClass: 'red',
      name: '2. 查出放得太远的滤波电容',
      desc: '连线全对，但电容 C1 被拖远到了 15.96 毫米（安全上限 5 毫米）。普通检查查不出，这里一秒拦停。'
    },
    (byId['h610'] || byId['baseline-ok']) && {
      preset: byId['h610'] || byId['baseline-ok'],
      tag: '真实大板 · 全量体检',
      tagClass: 'green',
      name: byId['h610'] ? '3. 体检 1060 器件真实电脑主板' : '3. 体检正常基准电路板',
      desc: byId['h610'] ? '直接拿一套完整的 H610 台式机主板（6529 个焊盘）做体检，看看复杂真板子全绿通过是什么效果。' : '对正常电路板跑一遍全量体检，8 项指标全部绿灯通过。'
    }
  ].filter(Boolean);

  const grid = document.getElementById('demoGrid');
  grid.innerHTML = '';
  for (const item of featured) {
    const btn = document.createElement('button');
    btn.className = 'demo-btn';
    btn.innerHTML =
      '<span class="demo-tag ' + item.tagClass + '">' + esc(item.tag) + '</span>' +
      '<div class="demo-name">' + esc(item.name) + '</div>' +
      '<div class="demo-desc">' + esc(item.desc) + '</div>' +
      '<div class="demo-cta">点我立即运行体验 &rarr;</div>';
    btn.onclick = () => runPresetNow(item.preset);
    grid.appendChild(btn);
  }
}

async function runPresetNow(p) {
  document.getElementById('projectInput').value = p.project || '';
  document.getElementById('contractInput').value = p.contract || '';
  if (p.firmware) document.getElementById('firmwareInput').value = p.firmware;
  await executeCheck({
    mode: p.mode,
    project: p.project,
    contract: p.contract,
    firmware: p.firmware,
    mcu: p.mcu || 'U1',
    highlight: document.getElementById('highlightCheck').checked && Boolean(p.highlight)
  }, p.title);
}

async function runMyProject() {
  const project = document.getElementById('projectInput').value.trim();
  if (!project) return alert('请先点“选工程文件夹”选中您的嘉立创工程！');
  let contract = document.getElementById('contractInput').value.trim();
  if (!contract) {
    showLoading('正在为您的工程自动提取检查规则（第一次大约需要 5 秒）...');
    const initR = await fetch('/api/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project })
    }).then((x) => x.json());
    if (!initR.parsed || !initR.parsed.ok) {
      renderHumanResult(initR, '自动提取规则');
      return;
    }
    contract = initR.parsed.out;
    document.getElementById('contractInput').value = contract;
  }
  await executeCheck({
    mode: 'check',
    project,
    contract,
    highlight: document.getElementById('highlightCheck').checked
  }, '我的工程体检');
}

async function runAdvanced(mode) {
  const project = document.getElementById('projectInput').value.trim();
  if (!project) return alert('请先选择工程文件夹！');
  const firmware = document.getElementById('firmwareInput').value.trim();
  if (mode === 'firmware-sync' && !firmware) return alert('请先选择固件头文件 (.h 或 .ioc)！');
  await executeCheck({
    mode,
    project,
    firmware,
    mcu: document.getElementById('mcuInput').value.trim() || 'U1',
    highlight: document.getElementById('highlightCheck').checked
  }, mode === 'firmware-sync' ? '软硬对账' : '图板核对');
}

function showLoading(msg) {
  const card = document.getElementById('resultCard');
  card.style.display = 'block';
  document.getElementById('resultArea').innerHTML = '<div class="loading">' + esc(msg) + '</div>';
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function executeCheck(payload, label) {
  if (isRunningTask) return;
  isRunningTask = true;
  lastMode = payload.mode;
  lastProject = payload.project;
  lastContract = payload.contract || '';
  lastFirmware = payload.firmware || '';
  document.querySelectorAll('.demo-btn, #myRunBtn').forEach((b) => { b.disabled = true; });
  showLoading('正在调用您电脑里的嘉立创 EDA 执行【' + label + '】，大概需要 3~8 秒，请稍等...');
  try {
    const r = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then((x) => x.json());
    renderHumanResult(r, label);
  } catch (e) {
    document.getElementById('resultArea').innerHTML = '<div class="verdict ERROR"><div class="verdict-title">运行出错了：' + esc(e.message) + '</div></div>';
  } finally {
    isRunningTask = false;
    document.querySelectorAll('.demo-btn, #myRunBtn').forEach((b) => { b.disabled = false; });
  }
}

async function pick(kind, targetId) {
  const r = await fetch('/api/pick-path?kind=' + encodeURIComponent(kind)).then((x) => x.json());
  if (r.path) document.getElementById(targetId).value = r.path;
}

async function toggleWatch() {
  const on = document.getElementById('watchCheck').checked;
  const hint = document.getElementById('watchHint');
  if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
  lastWatchDigest = null;
  if (!on) { hint.textContent = ''; return; }
  const project = document.getElementById('projectInput').value.trim();
  if (!project) {
    document.getElementById('watchCheck').checked = false;
    return alert('请先点上面任一案例运行一次，或先选中您自己的工程文件夹！');
  }
  const initRes = await fetch('/api/watch-digest?project=' + encodeURIComponent(project)).then((x) => x.json());
  lastWatchDigest = initRes.digest || null;
  hint.textContent = '已开启：在嘉立创改完图按 Ctrl+S 保存，这里会自动重查';
  watchTimer = setInterval(async () => {
    const targetProj = lastProject || document.getElementById('projectInput').value.trim();
    if (isRunningTask || !targetProj) return;
    try {
      const r = await fetch('/api/watch-digest?project=' + encodeURIComponent(targetProj)).then((x) => x.json());
      if (r.digest && lastWatchDigest && r.digest !== lastWatchDigest) {
        lastWatchDigest = r.digest;
        hint.textContent = '检测到您刚保存了图纸，正在自动重新体检...';
        if (!lastContract && lastMode === 'check') {
          await runMyProject();
        } else {
          await executeCheck({
            mode: lastMode,
            project: targetProj,
            contract: lastContract,
            firmware: lastFirmware,
            mcu: document.getElementById('mcuInput').value.trim() || 'U1',
            highlight: document.getElementById('highlightCheck').checked
          }, '保存后自动复查');
        }
        hint.textContent = '已于 ' + new Date().toLocaleTimeString() + ' 自动复查完，继续监听中';
      }
    } catch {}
  }, 1500);
}

async function triggerHighlight() {
  if (!lastProject || !lastHighlightRefs.length) return;
  const r = await fetch('/api/highlight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: lastProject, refs: lastHighlightRefs })
  }).then((x) => x.json());
  if (r.ok) {
    alert('已经在嘉立创 EDA 里帮您选中并放大定位了：' + lastHighlightRefs.join('、') + '，切过去就能看到！');
  } else {
    alert('高亮失败：' + (r.error || '请确认嘉立创 EDA 窗口处于打开状态'));
  }
}

function humanTitle(rule) {
  if (rule.type === 'must_not_reach' || rule.type === 'isolated') return '发现隐蔽短路风险';
  if (rule.type === 'decoupling_distance') return '滤波电容放得太远了';
  if (rule.type === 'voltage_domain') return '发现电压不匹配 / 可能烧芯片';
  if (rule.type === 'firmware-device-model' || rule.type === 'firmware-sync') return '代码引脚和电路对不上';
  if (rule.type === 'pcb-sync') return '原理图和 PCB 焊盘不一致';
  if (rule.type === 'connected') return '关键连线接错或断开了';
  return rule.description || rule.id;
}

function renderHumanResult(resp, label) {
  const card = document.getElementById('resultCard');
  card.style.display = 'block';
  const area = document.getElementById('resultArea');
  const p = resp.parsed;
  if (!p) {
    area.innerHTML = '<div class="verdict ERROR"><div class="verdict-title">运行没成功，请检查嘉立创 EDA 是否已打开</div></div><pre>' + esc(resp.stderr || resp.stdout) + '</pre>';
    return;
  }

  const st = p.status || (p.ok ? 'PASS' : 'ERROR');
  lastHighlightRefs = (p.highlightTargets && p.highlightTargets.schRefs) || [];
  const items = Array.isArray(p.results) ? p.results : [];
  const badItems = items.filter((x) => x.state !== 'PASS');
  const passItems = items.filter((x) => x.state === 'PASS');

  let title = '体检全部通过，可以放心往下走！';
  let sub = '一共查了 ' + items.length + ' 项关键电路指标，全部正常，没有发现短路、烧板或布局超限。';
  if (st === 'VIOLATION') {
    title = '拦住了！发现 ' + badItems.length + ' 个必须先修的硬件问题';
    sub = '其余 ' + passItems.length + ' 项正常；请看下面标红的问题和修改建议。';
  } else if (st === 'UNKNOWN') {
    title = '暂时不能放行：有 ' + badItems.length + ' 项缺少关键数据';
    sub = '工具宁可拦下来让你确认，也绝不糊弄给绿灯。';
  } else if (st === 'ERROR') {
    title = '检查未能完成：输入或配置有误';
    sub = (p.error && p.error.message) || '请检查工程路径是否正确。';
  }

  let html = '<div class="verdict ' + esc(st) + '"><div><div class="verdict-title">' + esc(title) + '</div><div class="verdict-sub">' + esc(sub) + '</div></div>';
  if (lastHighlightRefs.length > 0) {
    html += '<button class="btn danger" onclick="triggerHighlight()">在嘉立创里指给我看 (' + esc(lastHighlightRefs.join('、')) + ')</button>';
  }
  html += '</div>';

  for (const r of badItems) {
    html += '<div class="issue ' + esc(r.state) + '">' +
      '<div class="issue-title">' + esc(humanTitle(r)) + ' <span style="font-size:12px;color:var(--muted);font-weight:400;">(' + esc(r.id) + ')</span></div>' +
      '<div class="issue-body">' + esc(r.reason || '') + '</div>' +
      (r.fixHint ? '<div class="issue-fix"><strong>怎么修：</strong>' + esc(r.fixHint) + '</div>' : '') +
      '</div>';
  }

  if (passItems.length > 0) {
    html += '<details><summary>其余 ' + passItems.length + ' 项检查全部通过（点此展开明细）</summary>';
    for (const r of passItems) {
      html += '<div class="issue PASS" style="padding:10px 14px;margin-top:8px;">' +
        '<div style="font-weight:700;font-size:14px;">[通过] ' + esc(r.description || r.id) + '</div>' +
        '<div style="font-size:13px;color:var(--muted);margin-top:4px;">' + esc(r.reason || '') + '</div>' +
        '</div>';
    }
    html += '</details>';
  }

  html += '<details><summary>技术细节（原始 JSON 证据）</summary><pre>' + esc(JSON.stringify(p, null, 2)) + '</pre></details>';
  area.innerHTML = html;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

checkDoctor();
loadDemos();
</script>
</body>
</html>`;

export function startWebUi(opts = {}) {
  const preferredPort = Number(opts.port || 18480);
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJson = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };

    try {
      if (req.method === 'GET' && urlObj.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(INDEX_HTML);
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/presets') {
        sendJson(buildPresets());
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/doctor') {
        try {
          const info = doctorCli(opts.cli, { autoBoot: false });
          sendJson({ ok: true, value: info });
        } catch (err) {
          sendJson({ ok: false, error: err.message });
        }
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/pick-path') {
        const kind = urlObj.searchParams.get('kind') || 'folder';
        sendJson({ path: pickPathNative(kind) });
        return;
      }
      if (req.method === 'GET' && urlObj.pathname === '/api/watch-digest') {
        const proj = urlObj.searchParams.get('project') || '';
        sendJson({ digest: computeProjectWatchDigest(proj) });
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/init') {
        const body = await readBodyJson(req);
        const outFile = path.join(ROOT_DIR, 'demo', 'generated-contract.json');
        const out = await runCliAsync(['init', '--project', body.project, '--out', outFile, '--json']);
        sendJson(out);
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/highlight') {
        const body = await readBodyJson(req);
        const hl = highlightRefsInEditor(body.project, body.refs || [], { cli: opts.cli });
        sendJson({ ok: true, result: hl });
        return;
      }
      if (req.method === 'POST' && urlObj.pathname === '/api/run') {
        const body = await readBodyJson(req);
        const args = [];
        if (body.mode === 'firmware-sync') {
          args.push('firmware-sync', '--project', body.project, '--firmware', body.firmware, '--mcu', body.mcu || 'U1');
          if (body.highlight) args.push('--highlight');
        } else if (body.mode === 'pcb-sync') {
          args.push('pcb-sync', '--project', body.project);
        } else {
          args.push('check', '--project', body.project, '--contract', body.contract);
          if (body.highlight) args.push('--highlight');
        }
        args.push('--json');
        const out = await runCliAsync(args);
        sendJson(out);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      sendJson({ ok: false, error: err.message }, 500);
    }
  });

  const onListening = () => {
    const addr = server.address();
    const url = `http://127.0.0.1:${addr.port}`;
    process.stdout.write(`嘉立创 EDA 硬件契约检查台已启动: ${url}\n关闭此窗口即可退出服务。\n`);
    if (opts.open !== false && process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  };

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      server.listen(0, '127.0.0.1', onListening);
    } else {
      throw err;
    }
  });
  server.listen(preferredPort, '127.0.0.1', onListening);
  return server;
}
