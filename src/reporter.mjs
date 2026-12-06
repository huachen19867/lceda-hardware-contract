export function formatCheckReportText(payload) {
  const lines = [];
  lines.push('============================================================');
  lines.push(`嘉立创 EDA 硬件契约回归检查报告  [${payload.status}]`);
  lines.push('============================================================');
  if (payload.contract?.name) {
    lines.push(`契约名称: ${payload.contract.name}`);
  }
  if (payload.project) {
    lines.push(`工程路径: ${payload.project}`);
  }
  if (payload.source) {
    lines.push(`网表来源: ${payload.source}`);
  }
  if (payload.netlistStats) {
    lines.push(
      `网表规模: 器件 ${payload.netlistStats.parts} 个 | 引脚 ${payload.netlistStats.pins} 个 | 网络 ${payload.netlistStats.nets} 条`
    );
  }
  lines.push(
    `检查汇总: 共 ${payload.summary.total} 条 | 通过 ${payload.summary.passed} 条 | 失败 ${payload.summary.failed} 条 | 退出码 ${payload.exitCode}`
  );
  lines.push('------------------------------------------------------------');

  for (const item of payload.results) {
    const tag = item.passed ? '[PASS]' : '[FAIL]';
    lines.push(`${tag} ${item.id} (${item.type}) ${item.description || ''}`.trim());
    lines.push(`       结论: ${item.reason}`);
    if (!item.passed) {
      if (item.type === 'connected' && Array.isArray(item.actual?.endpoints)) {
        const epLines = item.actual.endpoints
          .map((e) => `${e.endpoint} -> ${e.partExists ? (e.pinExists ? (e.net || '<未连接>') : '<引脚不存在>') : '<器件不存在>'}`)
          .join(' | ');
        lines.push(`       定位: ${epLines}`);
      } else if (item.type === 'isolated') {
        const aLines = (item.actual?.groupA || []).map((e) => `${e.endpoint}=${e.net || '<未连接>'}`).join(', ');
        const bLines = (item.actual?.groupB || []).map((e) => `${e.endpoint}=${e.net || '<未连接>'}`).join(', ');
        lines.push(`       定位: groupA[${aLines}] vs groupB[${bLines}]`);
      }
      if (item.fixHint) {
        lines.push(`       建议: ${item.fixHint}`);
      }
    }
  }
  lines.push('============================================================');
  return `${lines.join('\n')}\n`;
}

export function formatCheckReportMarkdown(payload) {
  const lines = [];
  lines.push(`# 嘉立创 EDA 硬件契约回归检查报告 (${payload.status})`);
  lines.push('');
  lines.push(`- **契约名称**：${payload.contract?.name || '未命名契约'}`);
  if (payload.project) lines.push(`- **工程路径**：\`${payload.project}\``);
  if (payload.netlistStats) {
    lines.push(
      `- **网表规模**：器件 ${payload.netlistStats.parts} 个 / 引脚 ${payload.netlistStats.pins} 个 / 网络 ${payload.netlistStats.nets} 条`
    );
  }
  lines.push(
    `- **检查汇总**：共 ${payload.summary.total} 条，通过 ${payload.summary.passed} 条，失败 ${payload.summary.failed} 条，退出码 \`${payload.exitCode}\``
  );
  lines.push('');
  lines.push('| 状态 | 规则 ID | 类型 | 结论与定位 |');
  lines.push('| --- | --- | --- | --- |');
  for (const item of payload.results) {
    const badge = item.passed ? 'PASS' : 'FAIL';
    const detail = item.passed
      ? item.reason
      : `${item.reason}${item.fixHint ? `；建议：${item.fixHint}` : ''}`;
    lines.push(`| ${badge} | \`${item.id}\` | \`${item.type}\` | ${detail.replace(/\|/g, '\\|')} |`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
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
