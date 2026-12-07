function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNetlistStatsSummary(stats) {
  if (!stats) return null;
  if (stats.schematic && stats.pcb) {
    return `原理图(器件 ${stats.schematic.parts} / 引脚 ${stats.schematic.pins} / 网络 ${stats.schematic.nets}) ↔ PCB(器件 ${stats.pcb.parts} / 焊盘 ${stats.pcb.pins} / 网络 ${stats.pcb.nets})`;
  }
  return `器件 ${stats.parts} 个 | 引脚 ${stats.pins} 个 | 网络 ${stats.nets} 条`;
}

function formatLocatorText(item) {
  if (item.type === 'connected' && Array.isArray(item.actual?.endpoints)) {
    return item.actual.endpoints
      .map((e) => `${e.endpoint} -> ${e.partExists ? (e.pinExists ? (e.net || '<未连接>') : (e.ambiguous ? `<歧义:${e.candidates.join(',')}>` : '<引脚不存在>')) : '<器件不存在>'}`)
      .join(' | ');
  }
  if (item.type === 'isolated') {
    const aLines = (item.actual?.groupA || []).map((e) => `${e.endpoint}=${e.net || '<未连接>'}`).join(', ');
    const bLines = (item.actual?.groupB || []).map((e) => `${e.endpoint}=${e.net || '<未连接>'}`).join(', ');
    return `groupA[${aLines}] vs groupB[${bLines}]`;
  }
  if (item.type === 'must_reach_via' || item.type === 'must_not_reach') {
    if (Array.isArray(item.actual?.bypassWitness)) {
      return `旁路见证: ${item.actual.bypassWitness.join(' -> ')}`;
    }
    if (Array.isArray(item.actual?.witness)) {
      return `拓扑路径: ${item.actual.witness.join(' -> ')}`;
    }
  }
  if (item.type === 'decoupling_distance' && Array.isArray(item.actual?.checks)) {
    return item.actual.checks
      .map((c) => c.icPadId
        ? `${c.icPadId}(${c.icCoordMm?.join(',') || ''}mm,${c.icFace}) ↔ ${c.capPadId || '?'}(${c.capCoordMm?.join(',') || ''}mm) = ${c.actualMm ?? '?'}mm (阈值 ${c.maxDistanceMm}mm)`
        : `${c.icPin}: ${c.reason}`)
      .join(' | ');
  }
  if (item.type === 'voltage_domain' && Array.isArray(item.actual?.endpoints)) {
    return item.actual.endpoints
      .filter((e) => e.state !== 'PASS')
      .map((e) => `${e.endpoint}: ${e.detail}`)
      .join(' | ');
  }
  if ((item.type === 'firmware-sync' || item.type === 'firmware-isolation' || item.type === 'firmware-device-model') && item.actual) {
    if (item.actual.sharedNet) {
      return `冲突网络=${item.actual.sharedNet} (${(item.actual.signals || []).join(', ')})`;
    }
    return `固件 ${item.firmware?.rawSymbol || ''} (${item.firmware?.gpio || ''}) | 原理图 ${item.actual.endpoint || ''} -> ${item.actual.net || '<未连接>'}`;
  }
  if (item.type === 'pcb-sync' && Array.isArray(item.actual?.mismatches)) {
    return item.actual.mismatches
      .map((m) => `${item.ref}.${m.pin}: SCH=${m.schNet} vs PCB=${m.pcbNet}`)
      .join(' | ');
  }
  return '';
}

function stateBadge(item) {
  const st = item.state || (item.passed ? 'PASS' : 'FAIL');
  if (st === 'PASS') return 'PASS';
  if (st === 'UNKNOWN') return 'UNKNOWN';
  return 'FAIL';
}

export function formatCheckReportText(payload) {
  const lines = [];
  lines.push('============================================================');
  lines.push(`嘉立创 EDA 硬件契约回归检查报告  [${payload.status}]`);
  lines.push('============================================================');
  if (payload.contract?.name) {
    lines.push(`契约名称: ${payload.contract.name}`);
  }
  if (payload.firmware?.file) {
    lines.push(`固件定义: ${payload.firmware.file} (${payload.firmware.format}, MCU=${payload.mcuRef || 'U1'}${payload.deviceModel ? `, 模型=${payload.deviceModel}` : ''})`);
  }
  if (payload.project) {
    lines.push(`工程路径: ${payload.project}`);
  }
  if (payload.pcb?.name || payload.pcb?.title) {
    lines.push(`目标 PCB: ${payload.pcb.name || payload.pcb.title} (${payload.pcb.uuid || ''})`);
  }
  if (payload.source) {
    lines.push(`网表来源: ${payload.source}`);
  }
  const statsLine = formatNetlistStatsSummary(payload.netlistStats);
  if (statsLine) {
    lines.push(`网表规模: ${statsLine}`);
  }
  const unkCount = payload.summary.unknown ?? 0;
  lines.push(
    `检查汇总: 共 ${payload.summary.total} 条 | 通过 ${payload.summary.passed} 条 | 失败 ${payload.summary.failed} 条 | 未知 ${unkCount} 条 | 退出码 ${payload.exitCode}`
  );
  lines.push('------------------------------------------------------------');

  for (const item of payload.results) {
    const tag = `[${stateBadge(item)}]`;
    lines.push(`${tag} ${item.id} (${item.type}) ${item.description || ''}`.trim());
    lines.push(`       结论: ${item.reason}`);
    if (stateBadge(item) !== 'PASS') {
      const loc = formatLocatorText(item);
      if (loc) lines.push(`       定位: ${loc}`);
      if (item.fixHint) lines.push(`       建议: ${item.fixHint}`);
    }
  }
  lines.push('============================================================');
  return `${lines.join('\n')}\n`;
}

export function formatCheckReportMarkdown(payload) {
  const lines = [];
  lines.push(`# 嘉立创 EDA 硬件契约回归检查报告 (${payload.status})`);
  lines.push('');
  if (payload.contract?.name) lines.push(`- **契约名称**：${payload.contract.name}`);
  if (payload.firmware?.file) lines.push(`- **固件定义**：\`${payload.firmware.file}\` (${payload.firmware.format}, MCU=${payload.mcuRef || 'U1'})`);
  if (payload.project) lines.push(`- **工程路径**：\`${payload.project}\``);
  if (payload.pcb?.name || payload.pcb?.title) lines.push(`- **目标 PCB**：${payload.pcb.name || payload.pcb.title}`);
  const statsLine = formatNetlistStatsSummary(payload.netlistStats);
  if (statsLine) lines.push(`- **网表规模**：${statsLine}`);
  lines.push(
    `- **检查汇总**：共 ${payload.summary.total} 条，通过 ${payload.summary.passed} 条，失败 ${payload.summary.failed} 条，未知 ${payload.summary.unknown ?? 0} 条，退出码 \`${payload.exitCode}\``
  );
  lines.push('');
  lines.push('| 状态 | 规则 ID | 类型 | 结论与定位 |');
  lines.push('| --- | --- | --- | --- |');
  for (const item of payload.results) {
    const badge = stateBadge(item);
    const loc = badge !== 'PASS' ? formatLocatorText(item) : '';
    const detail = badge === 'PASS'
      ? item.reason
      : `${item.reason}${loc ? `；定位：${loc}` : ''}${item.fixHint ? `；建议：${item.fixHint}` : ''}`;
    lines.push(`| ${badge} | \`${item.id}\` | \`${item.type}\` | ${detail.replace(/\|/g, '\\|')} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function formatCheckReportHtml(payload) {
  const statusClass = payload.status === 'PASS' ? 'pass' : (payload.status === 'UNKNOWN' ? 'unk' : 'fail');
  const titleText = payload.contract?.name || (payload.firmware?.file ? `固件-原理图对账 (${payload.mcuRef || 'U1'})` : '原理图-PCB 网表贯通校验');
  const statsLine = formatNetlistStatsSummary(payload.netlistStats) || '-';

  const rowsHtml = (payload.results || []).map((item) => {
    const badge = stateBadge(item);
    const state = badge === 'PASS' ? 'pass' : (badge === 'UNKNOWN' ? 'unk' : 'fail');
    const loc = badge !== 'PASS' ? formatLocatorText(item) : '';
    const fix = badge !== 'PASS' && item.fixHint ? item.fixHint : '';
    return `
      <tr class="rule-row" data-state="${state}">
        <td><span class="badge ${state}">${badge}</span></td>
        <td><code>${escapeHtml(item.id)}</code></td>
        <td><span class="type-pill">${escapeHtml(item.type)}</span></td>
        <td>
          <div class="desc">${escapeHtml(item.description || '')}</div>
          <div class="reason">${escapeHtml(item.reason || '')}</div>
          ${loc ? `<div class="loc"><strong>定位：</strong><code>${escapeHtml(loc)}</code></div>` : ''}
          ${fix ? `<div class="fix"><strong>建议：</strong>${escapeHtml(fix)}</div>` : ''}
        </td>
      </tr>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>嘉立创 EDA 硬件契约回归报告 - ${escapeHtml(payload.status)}</title>
<style>
  :root {
    --bg: #0d1117; --panel: #161b22; --panel2: #1f2630; --border: #30363d;
    --text: #e6edf3; --muted: #8b949e; --accent: #58a6ff;
    --pass: #3fb950; --fail: #f85149; --unk: #d29922;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background: var(--bg); color: var(--text); padding: 28px; line-height: 1.55; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  .header { display: flex; justify-content: space-between; align-items: center; gap: 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 22px 26px; margin-bottom: 18px; }
  .title { font-size: 22px; font-weight: 700; margin: 0 0 6px 0; }
  .sub { font-size: 13px; color: var(--muted); word-break: break-all; }
  .status-pill { padding: 8px 18px; border-radius: 999px; font-weight: 700; font-size: 14px; letter-spacing: 0.5px; white-space: nowrap; }
  .status-pill.pass { background: rgba(63,185,80,0.16); color: var(--pass); border: 1px solid var(--pass); }
  .status-pill.fail { background: rgba(248,81,73,0.16); color: var(--fail); border: 1px solid var(--fail); }
  .status-pill.unk { background: rgba(210,153,34,0.16); color: var(--unk); border: 1px solid var(--unk); }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; margin-bottom: 18px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px; }
  .card .k { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .card .v { font-size: 24px; font-weight: 700; }
  .card .v.pass { color: var(--pass); }
  .card .v.fail { color: var(--fail); }
  .card .v.unk { color: var(--unk); }
  .toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 12px; }
  .filters { display: flex; gap: 8px; }
  .btn { background: var(--panel); color: var(--text); border: 1px solid var(--border); padding: 7px 14px; border-radius: 8px; cursor: pointer; font-size: 13px; }
  .btn.active { border-color: var(--accent); color: var(--accent); background: rgba(88,166,255,0.12); }
  .meta { font-size: 12px; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 13px 16px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { background: var(--panel2); font-size: 13px; color: var(--muted); font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 6px; font-size: 12px; font-weight: 700; }
  .badge.pass { background: rgba(63,185,80,0.18); color: var(--pass); }
  .badge.fail { background: rgba(248,81,73,0.18); color: var(--fail); }
  .badge.unk { background: rgba(210,153,34,0.18); color: var(--unk); }
  .type-pill { font-size: 12px; color: var(--accent); background: rgba(88,166,255,0.12); padding: 2px 8px; border-radius: 6px; white-space: nowrap; }
  code { font-family: Consolas, Menlo, monospace; font-size: 12.5px; color: #c9d1d9; }
  .desc { font-weight: 600; margin-bottom: 4px; }
  .reason { font-size: 13.5px; color: #d0d7de; }
  .loc { margin-top: 6px; font-size: 12.5px; color: var(--unk); }
  .fix { margin-top: 4px; font-size: 12.5px; color: var(--accent); }
  .hidden { display: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="header">
    <div>
      <div class="title">${escapeHtml(titleText)}</div>
      <div class="sub">工程：${escapeHtml(payload.project || '-')} &nbsp;|&nbsp; 网表规模：${escapeHtml(statsLine)}</div>
    </div>
    <div class="status-pill ${statusClass}">${escapeHtml(payload.status)} · EXIT ${escapeHtml(payload.exitCode)}</div>
  </div>
  <div class="cards">
    <div class="card"><div class="k">总检查项</div><div class="v">${escapeHtml(payload.summary.total)}</div></div>
    <div class="card"><div class="k">通过</div><div class="v pass">${escapeHtml(payload.summary.passed)}</div></div>
    <div class="card"><div class="k">失败</div><div class="v fail">${escapeHtml(payload.summary.failed)}</div></div>
    <div class="card"><div class="k">未知</div><div class="v unk">${escapeHtml(payload.summary.unknown ?? 0)}</div></div>
    <div class="card"><div class="k">退出码</div><div class="v">${escapeHtml(payload.exitCode)}</div></div>
  </div>
  <div class="toolbar">
    <div class="filters">
      <button class="btn active" data-filter="all">全部 (${escapeHtml(payload.summary.total)})</button>
      <button class="btn" data-filter="fail">仅失败 (${escapeHtml(payload.summary.failed)})</button>
      <button class="btn" data-filter="unk">仅未知 (${escapeHtml(payload.summary.unknown ?? 0)})</button>
      <button class="btn" data-filter="pass">仅通过 (${escapeHtml(payload.summary.passed)})</button>
    </div>
    <div class="meta">由 lceda-contract 生成 · #嘉立创EDA AI生态热身赛</div>
  </div>
  <table>
    <thead>
      <tr><th style="width:94px">状态</th><th style="width:200px">规则 ID</th><th style="width:140px">类型</th><th>结论、定位与修复建议</th></tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
</div>
<script>
  document.querySelectorAll('.btn[data-filter]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.btn[data-filter]').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      var filter = btn.getAttribute('data-filter');
      document.querySelectorAll('tr.rule-row').forEach(function (row) {
        var state = row.getAttribute('data-state');
        row.classList.toggle('hidden', filter !== 'all' && state !== filter);
      });
    });
  });
</script>
</body>
</html>
`;
}

export function formatErrorReportText(errorPayload) {
  const lines = [];
  lines.push('============================================================');
  lines.push(`嘉立创 EDA 硬件契约回归检查异常  [ERROR]`);
  lines.push('============================================================');
  lines.push(`错误码  : ${errorPayload.error.code}`);
  lines.push(`错误信息: ${errorPayload.error.message}`);
  lines.push(`退出码  : ${errorPayload.exitCode}`);
  lines.push('============================================================');
  return `${lines.join('\n')}\n`;
}
