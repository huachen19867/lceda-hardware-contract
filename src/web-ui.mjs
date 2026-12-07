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

function runCliAsync(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: ROOT_DIR,
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => {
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
<title>嘉立创 EDA 硬件契约检查台 (lceda-contract)</title>
<style>
  :root {
    --bg: #0b1020; --panel: #111827; --panel2: #172033; --border: #263248;
    --text: #e6edf3; --muted: #94a3b8; --accent: #38bdf8;
    --pass: #22c55e; --fail: #ef4444; --unk: #f59e0b; --err: #a855f7;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Microsoft YaHei", "Segoe UI", system-ui, sans-serif; background: var(--bg); color: var(--text); }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 16px;
    padding: 16px 28px; background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .brand h1 { margin: 0; font-size: 20px; color: #fff; }
  .brand small { color: var(--muted); font-size: 13px; }
  .doctor-pill {
    display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px;
    border-radius: 999px; background: var(--panel2); border: 1px solid var(--border); font-size: 13px; cursor: pointer;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--unk); }
  .dot.ok { background: var(--pass); }
  .dot.bad { background: var(--fail); }

  main { max-width: 1320px; margin: 22px auto; padding: 0 22px 40px; display: grid; grid-template-columns: 420px 1fr; gap: 20px; }
  @media (max-width: 980px) { main { grid-template-columns: 1fr; } }

  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
  .card h2 { margin: 0 0 12px; font-size: 16px; color: var(--accent); display: flex; align-items: center; justify-content: space-between; }

  .preset-list { display: flex; flex-direction: column; gap: 10px; }
  .preset {
    padding: 12px; border-radius: 10px; background: var(--panel2); border: 1px solid var(--border);
    cursor: pointer; transition: border-color 0.15s, transform 0.1s;
  }
  .preset:hover { border-color: var(--accent); transform: translateY(-1px); }
  .preset.active { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
  .preset-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
  .preset-title { font-weight: 700; font-size: 14px; color: #fff; }
  .preset-desc { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 700; white-space: nowrap; }
  .badge.pass { background: rgba(34,197,94,0.18); color: #4ade80; }
  .badge.fail { background: rgba(239,68,68,0.18); color: #f87171; }

  .tabs { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
  .tab {
    padding: 8px 14px; border-radius: 8px; background: var(--panel2); border: 1px solid var(--border);
    color: var(--muted); font-size: 13px; font-weight: 700; cursor: pointer;
  }
  .tab.active { background: rgba(56,189,248,0.16); border-color: var(--accent); color: #fff; }

  .field { margin-bottom: 12px; }
  .field label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 5px; }
  .input-row { display: flex; gap: 8px; }
  input[type="text"] {
    flex: 1; padding: 9px 12px; border-radius: 8px; border: 1px solid var(--border);
    background: #0d1117; color: #fff; font-size: 13px;
  }
  button {
    padding: 9px 14px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--panel2); color: #fff; font-size: 13px; font-weight: 700; cursor: pointer;
  }
  button:hover { border-color: var(--accent); }
  button.primary { background: #0284c7; border-color: #38bdf8; font-size: 15px; padding: 11px 22px; }
  button.primary:hover { background: #0369a1; }
  button.primary:disabled { opacity: 0.5; cursor: wait; }
  button.warn { background: #b91c1c; border-color: #f87171; }

  .actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 14px; }
  .checkbox { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--text); cursor: pointer; }

  .status-banner {
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    padding: 16px 18px; border-radius: 10px; margin-bottom: 16px; border: 1px solid var(--border);
  }
  .status-banner.PASS { background: rgba(34,197,94,0.14); border-color: var(--pass); }
  .status-banner.VIOLATION { background: rgba(239,68,68,0.14); border-color: var(--fail); }
  .status-banner.UNKNOWN { background: rgba(245,158,11,0.14); border-color: var(--unk); }
  .status-banner.ERROR { background: rgba(168,85,247,0.14); border-color: var(--err); }
  .status-big { font-size: 20px; font-weight: 800; }

  .rule-item {
    padding: 12px 14px; border-radius: 10px; background: var(--panel2); border-left: 4px solid var(--border);
    margin-bottom: 10px;
  }
  .rule-item.PASS { border-left-color: var(--pass); }
  .rule-item.FAIL { border-left-color: var(--fail); }
  .rule-item.UNKNOWN { border-left-color: var(--unk); }
  .rule-head { display: flex; justify-content: space-between; gap: 10px; font-weight: 700; font-size: 14px; margin-bottom: 4px; }
  .rule-reason { font-size: 13px; color: #e2e8f0; line-height: 1.5; }
  .rule-hint { font-size: 12px; color: #93c5fd; margin-top: 5px; }

  .empty { text-align: center; padding: 50px 20px; color: var(--muted); font-size: 14px; line-height: 1.8; }
  details { margin-top: 14px; }
  pre { background: #0d1117; padding: 12px; border-radius: 8px; overflow: auto; max-height: 320px; font-size: 12px; color: #cbd5e1; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <h1>嘉立创 EDA 硬件契约检查台 (lceda-contract)</h1>
    <small>#嘉立创EDA AI生态热身赛 · 零命令行图形控制台 · 零第三方依赖</small>
  </div>
  <div class="doctor-pill" id="doctorPill" onclick="checkDoctor()" title="点击重新检测嘉立创 EDA 专业版连接状态">
    <span class="dot" id="doctorDot"></span>
    <span id="doctorText">正在检测嘉立创 EDA 连接...</span>
  </div>
</header>

<main>
  <section class="card">
    <h2>一键预设体验场景 <small style="color:var(--muted);font-weight:400;">点一下直接填入</small></h2>
    <div class="preset-list" id="presetList"></div>
  </section>

  <section style="display:flex;flex-direction:column;gap:20px;">
    <div class="card">
      <h2>检查任务配置</h2>
      <div class="tabs">
        <div class="tab active" data-mode="check" onclick="setMode('check')">契约回归检查 (check)</div>
        <div class="tab" data-mode="firmware-sync" onclick="setMode('firmware-sync')">固件-原理图对账 (firmware-sync)</div>
        <div class="tab" data-mode="pcb-sync" onclick="setMode('pcb-sync')">图板贯通校验 (pcb-sync)</div>
      </div>

      <div class="field">
        <label>嘉立创 EDA 工程目录（或 .eprj3 文件）</label>
        <div class="input-row">
          <input type="text" id="projectInput" placeholder="点击右侧“选择目录”或点左侧预设场景" />
          <button onclick="pick('folder', 'projectInput')">选择目录</button>
        </div>
      </div>

      <div class="field" id="contractField">
        <label>硬件契约文件（JSON / YAML）</label>
        <div class="input-row">
          <input type="text" id="contractInput" placeholder="选择 .yaml / .json 契约文件，或点下方一键生成" />
          <button onclick="pick('file', 'contractInput')">选择文件</button>
          <button onclick="runInit()" title="直接从上方基准工程自动抽出初始契约模板">一键生成契约</button>
        </div>
      </div>

      <div class="field" id="firmwareField" style="display:none;">
        <label>嵌入式固件引脚文件（.h / .hpp / .ioc）</label>
        <div class="input-row">
          <input type="text" id="firmwareInput" placeholder="选择 board_pins.h 或 STM32CubeMX .ioc" />
          <button onclick="pick('file', 'firmwareInput')">选择文件</button>
          <input type="text" id="mcuInput" value="U1" style="max-width:90px;" placeholder="MCU位号" />
        </div>
      </div>

      <div class="actions">
        <button class="primary" id="runBtn" onclick="runTask()">开始体检</button>
        <label class="checkbox" id="hlWrap">
          <input type="checkbox" id="highlightCheck" checked />
          违例时在嘉立创画布高亮放大
        </label>
        <label class="checkbox" title="开启后，在嘉立创里按 Ctrl+S 保存工程，检查台会自动重新体检！">
          <input type="checkbox" id="watchCheck" onchange="toggleWatch()" />
          实时监听保存 (Ctrl+S 自动体检)
        </label>
        <span id="watchHint" style="font-size:12px;color:var(--accent);"></span>
      </div>
    </div>

    <div class="card" id="resultCard">
      <h2>检查结果与定位报告</h2>
      <div id="resultArea" class="empty">
        点左侧任意一个预设场景（推荐先点第一个“0Ω 跳线隐蔽短路 + 画布高亮”），然后点“开始体检”即可！<br/>
        也可以用“选择目录”选中您自己的嘉立创 .eprj3 工程，点“一键生成契约”再开始体检。
      </div>
    </div>
  </section>
</main>

<script>
let currentMode = 'check';
let presets = [];
let lastProject = '';
let lastHighlightRefs = [];
let watchTimer = null;
let lastWatchDigest = null;
let isRunningTask = false;

async function toggleWatch() {
  const on = document.getElementById('watchCheck').checked;
  const hint = document.getElementById('watchHint');
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  lastWatchDigest = null;
  if (!on) {
    hint.textContent = '';
    return;
  }
  const project = document.getElementById('projectInput').value.trim();
  if (!project) {
    document.getElementById('watchCheck').checked = false;
    return alert('请先选择工程目录再开启实时监听！');
  }
  const initRes = await fetch('/api/watch-digest?project=' + encodeURIComponent(project)).then((x) => x.json());
  lastWatchDigest = initRes.digest || null;
  hint.textContent = '监听中：在嘉立创按 Ctrl+S 保存即可自动触发体检';
  watchTimer = setInterval(async () => {
    if (isRunningTask) return;
    const curProj = document.getElementById('projectInput').value.trim();
    if (!curProj) return;
    try {
      const r = await fetch('/api/watch-digest?project=' + encodeURIComponent(curProj)).then((x) => x.json());
      if (r.digest && lastWatchDigest && r.digest !== lastWatchDigest) {
        lastWatchDigest = r.digest;
        hint.textContent = '检测到保存！正在自动重新体检...';
        await runTask();
        hint.textContent = '已自动更新 (' + new Date().toLocaleTimeString() + ') · 继续监听保存中';
      } else if (r.digest && !lastWatchDigest) {
        lastWatchDigest = r.digest;
      }
    } catch {}
  }, 1500);
}

function setMode(mode) {
  currentMode = mode;
  document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el.dataset.mode === mode));
  document.getElementById('contractField').style.display = mode === 'check' ? 'block' : 'none';
  document.getElementById('firmwareField').style.display = mode === 'firmware-sync' ? 'block' : 'none';
  document.getElementById('hlWrap').style.display = mode === 'pcb-sync' ? 'none' : 'inline-flex';
}

async function checkDoctor() {
  const dot = document.getElementById('doctorDot');
  const txt = document.getElementById('doctorText');
  dot.className = 'dot';
  txt.textContent = '检测中...';
  try {
    const r = await fetch('/api/doctor').then((x) => x.json());
    if (r.ok && r.value && r.value.connected) {
      dot.className = 'dot ok';
      txt.textContent = '嘉立创 EDA 已连接 (桥接 ' + (r.value.bridgeVersion || '就绪') + ')';
    } else if (r.ok) {
      dot.className = 'dot';
      txt.textContent = '已找到 CLI（请保持嘉立创 EDA 打开，运行时会自动连接）';
    } else {
      dot.className = 'dot bad';
      txt.textContent = '未检测到 lceda-pro CLI';
    }
  } catch (e) {
    dot.className = 'dot bad';
    txt.textContent = '检测失败: ' + e.message;
  }
}

async function loadPresets() {
  presets = await fetch('/api/presets').then((x) => x.json());
  const box = document.getElementById('presetList');
  box.innerHTML = '';
  presets.forEach((p, idx) => {
    const div = document.createElement('div');
    div.className = 'preset';
    div.dataset.id = p.id;
    div.innerHTML =
      '<div class="preset-top"><span class="preset-title">' + esc(p.title) + '</span>' +
      '<span class="badge ' + p.badgeType + '">' + esc(p.badge) + '</span></div>' +
      '<div class="preset-desc">' + esc(p.desc) + '</div>';
    div.onclick = () => selectPreset(p);
    box.appendChild(div);
    if (idx === 0) selectPreset(p);
  });
}

function selectPreset(p) {
  document.querySelectorAll('.preset').forEach((el) => el.classList.toggle('active', el.dataset.id === p.id));
  setMode(p.mode);
  document.getElementById('projectInput').value = p.project || '';
  if (p.contract) document.getElementById('contractInput').value = p.contract;
  if (p.firmware) document.getElementById('firmwareInput').value = p.firmware;
  if (p.mcu) document.getElementById('mcuInput').value = p.mcu;
  document.getElementById('highlightCheck').checked = Boolean(p.highlight);
}

async function pick(kind, targetId) {
  const r = await fetch('/api/pick-path?kind=' + encodeURIComponent(kind)).then((x) => x.json());
  if (r.path) document.getElementById(targetId).value = r.path;
}

async function runInit() {
  const project = document.getElementById('projectInput').value.trim();
  if (!project) return alert('请先选择或填写嘉立创 EDA 工程目录！');
  const btn = document.getElementById('runBtn');
  btn.disabled = true;
  document.getElementById('resultArea').innerHTML = '<div class="empty">正在调用嘉立创 EDA 导出真实网表并生成契约模板，请稍候几秒...</div>';
  try {
    const r = await fetch('/api/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project })
    }).then((x) => x.json());
    if (r.parsed && r.parsed.ok) {
      document.getElementById('contractInput').value = r.parsed.out;
      document.getElementById('resultArea').innerHTML =
        '<div class="status-banner PASS"><div class="status-big">已自动生成初始契约模板（共 ' + r.parsed.rules + ' 条规则）</div></div>' +
        '<div class="rule-item PASS"><div class="rule-reason">保存路径：' + esc(r.parsed.out) + '<br/>现在直接点击上方“开始体检”即可验证！</div></div>';
    } else {
      renderResult(r);
    }
  } finally {
    btn.disabled = false;
  }
}

async function runTask() {
  const project = document.getElementById('projectInput').value.trim();
  const contract = document.getElementById('contractInput').value.trim();
  const firmware = document.getElementById('firmwareInput').value.trim();
  const mcu = document.getElementById('mcuInput').value.trim() || 'U1';
  const highlight = document.getElementById('highlightCheck').checked;
  if (!project) return alert('请先选择嘉立创 EDA 工程目录或点左侧预设场景！');

  const btn = document.getElementById('runBtn');
  isRunningTask = true;
  btn.disabled = true;
  btn.textContent = '正在调用嘉立创 EDA 体检中...';
  document.getElementById('resultArea').innerHTML = '<div class="empty">正在通过嘉立创 EDA 专业版导出真实网表并核验物理快照，请稍候几秒...</div>';

  try {
    const r = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: currentMode, project, contract, firmware, mcu, highlight })
    }).then((x) => x.json());
    lastProject = project;
    renderResult(r);
  } catch (e) {
    document.getElementById('resultArea').innerHTML = '<div class="status-banner ERROR"><div class="status-big">请求异常：' + esc(e.message) + '</div></div>';
  } finally {
    isRunningTask = false;
    btn.disabled = false;
    btn.textContent = '开始体检';
  }
}

async function triggerHighlight() {
  if (!lastProject || !lastHighlightRefs.length) return;
  const r = await fetch('/api/highlight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: lastProject, refs: lastHighlightRefs })
  }).then((x) => x.json());
  if (r.ok) {
    alert('已在嘉立创 EDA 画布中选中并缩放定位：' + lastHighlightRefs.join(', ') + '（请切到嘉立创窗口查看！）');
  } else {
    alert('高亮失败：' + (r.error || '未知错误'));
  }
}

function renderResult(resp) {
  const area = document.getElementById('resultArea');
  const p = resp.parsed;
  if (!p) {
    area.innerHTML = '<div class="status-banner ERROR"><div class="status-big">执行异常 (退出码 ' + resp.exitCode + ')</div></div><pre>' + esc(resp.stderr || resp.stdout) + '</pre>';
    return;
  }

  const st = p.status || (p.ok ? 'PASS' : 'ERROR');
  const labelMap = {
    PASS: 'PASS · 全部通过 (退出码 0)',
    VIOLATION: 'VIOLATION · 发现违例已拦截 (退出码 1)',
    ERROR: 'ERROR · 输入或配置异常 (退出码 2)',
    UNKNOWN: 'UNKNOWN · 关键证据不足拒签 (退出码 3)'
  };
  lastHighlightRefs = (p.highlightTargets && p.highlightTargets.schRefs) || [];

  let html = '<div class="status-banner ' + esc(st) + '"><div><div class="status-big">' + esc(labelMap[st] || st) + '</div>';
  if (p.summary) {
    html += '<div style="font-size:13px;color:var(--muted);margin-top:4px;">共 ' + p.summary.total + ' 条规则 | 通过 ' + p.summary.passed + ' | 失败 ' + p.summary.failed + ' | 未知 ' + (p.summary.unknown || 0) + '</div>';
  }
  if (p.netlistStats) {
    html += '<div style="font-size:12px;color:var(--muted);margin-top:2px;">网表规模：器件 ' + p.netlistStats.parts + ' 个 · 引脚 ' + p.netlistStats.pins + ' 个 · 网络 ' + p.netlistStats.nets + ' 条</div>';
  }
  html += '</div>';
  if (lastHighlightRefs.length > 0) {
    html += '<button class="warn" onclick="triggerHighlight()">在嘉立创画布高亮定位 (' + esc(lastHighlightRefs.join(', ')) + ')</button>';
  }
  html += '</div>';

  if (p.error) {
    html += '<div class="rule-item FAIL"><div class="rule-head"><span>' + esc(p.error.code) + '</span><span>ERROR</span></div><div class="rule-reason">' + esc(p.error.message) + '</div></div>';
  }

  const items = Array.isArray(p.results) ? p.results : [];
  // Sort FAIL & UNKNOWN to the top so user sees problems immediately
  const sorted = [...items].sort((a, b) => {
    const rank = (x) => (x.state === 'FAIL' ? 0 : x.state === 'UNKNOWN' ? 1 : 2);
    return rank(a) - rank(b);
  });
  for (const r of sorted) {
    html += '<div class="rule-item ' + esc(r.state) + '">' +
      '<div class="rule-head"><span>[' + esc(r.state) + '] ' + esc(r.id) + ' (' + esc(r.type) + ')</span></div>' +
      '<div class="rule-reason">' + esc(r.reason || '') + '</div>' +
      (r.fixHint ? '<div class="rule-hint">修复建议：' + esc(r.fixHint) + '</div>' : '') +
      '</div>';
  }

  html += '<details><summary style="cursor:pointer;color:var(--muted);font-size:13px;">查看完整结构化 JSON 证据</summary><pre>' + esc(JSON.stringify(p, null, 2)) + '</pre></details>';
  area.innerHTML = html;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

checkDoctor();
loadPresets();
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
