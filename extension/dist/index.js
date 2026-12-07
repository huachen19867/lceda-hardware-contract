"use strict";
var edaEsbuildExportName = (() => {
  function logInfo(msg) {
    try { eda.sys_Log.add('[硬件体检] ' + msg, (typeof ESYS_LogType !== 'undefined' && ESYS_LogType.INFO) || 'info'); } catch (e) {}
  }
  function logWarn(msg) {
    try { eda.sys_Log.add('[硬件体检] ' + msg, (typeof ESYS_LogType !== 'undefined' && ESYS_LogType.WARNING) || 'warn'); } catch (e) {}
  }
  function logError(msg) {
    try { eda.sys_Log.add('[硬件体检] ' + msg, (typeof ESYS_LogType !== 'undefined' && ESYS_LogType.ERROR) || 'error'); } catch (e) {}
  }
  function showDialog(title, content) {
    try {
      if (eda.sys_MessageBox && typeof eda.sys_MessageBox.showInformationMessage === 'function') {
        eda.sys_MessageBox.showInformationMessage(content, title);
      } else if (eda.sys_Dialog && typeof eda.sys_Dialog.showInformationMessage === 'function') {
        eda.sys_Dialog.showInformationMessage(content, title);
      }
    } catch (e) {}
  }
  function toast(msg, type) {
    try {
      if (eda.sys_Message && typeof eda.sys_Message.showToastMessage === 'function') {
        eda.sys_Message.showToastMessage(msg, type || 'info', 5);
      }
    } catch (e) {}
  }

  function parseOhms(raw) {
    if (!raw) return null;
    const s = String(raw).trim().replace(/Ω|OHM|OHMS/gi, '').trim();
    if (/^0+(?:\.0+)?[Rr]?$/.test(s)) return 0;
    const m = /^(\d+(?:\.\d+)?)\s*([kKmMgG])?([rR])?$/.exec(s);
    if (m) {
      const v = Number(m[1]);
      const u = (m[2] || '').toUpperCase();
      const mult = u === 'K' ? 1e3 : u === 'M' ? 1e6 : u === 'G' ? 1e9 : 1;
      return Number.isFinite(v) ? v * mult : null;
    }
    const rNotation = /^(\d+)[rR](\d+)$/.exec(s);
    if (rNotation) return Number(rNotation[1] + '.' + rNotation[2]);
    const kNotation = /^(\d+)[kK](\d+)$/.exec(s);
    if (kNotation) return Number(kNotation[1] + '.' + kNotation[2]) * 1e3;
    return null;
  }

  function parsePop(props) {
    const p = props || {};
    const sVotes = new Set();
    if (p.DNP !== undefined && p.DNP !== null && String(p.DNP).trim() !== '') {
      const v = String(p.DNP).trim().toLowerCase();
      if (/^(1|true|yes|y|dnp)$/.test(v)) sVotes.add('DNP');
      else if (/^(0|false|no|n)$/.test(v)) sVotes.add('POPULATED');
      else sVotes.add('UNKNOWN');
    }
    for (const k of ['Population', 'Populate', 'Mounted', 'Add into BOM', 'BOM']) {
      if (p[k] === undefined || p[k] === null || String(p[k]).trim() === '') continue;
      const v = String(p[k]).trim().toLowerCase();
      if (/^(no|false|0|dnp|nc|unmounted|not\s*mounted)$/.test(v)) sVotes.add('DNP');
      else if (/^(yes|true|1|populated|mounted)$/.test(v)) sVotes.add('POPULATED');
      else sVotes.add('UNKNOWN');
    }
    if (sVotes.has('UNKNOWN') || (sVotes.has('DNP') && sVotes.has('POPULATED'))) return 'UNKNOWN';

    const tVotes = new Set();
    for (const k of ['Value', 'Name', 'Comment']) {
      if (!p[k]) continue;
      const s = String(p[k]).trim();
      const hasNeg = /\bDNP\s*[:=]\s*(no|false|0)\b/i.test(s) || /\b(not|non|no)[\s-]+DNP\b/i.test(s);
      const cleaned = s.replace(/\bDNP\s*[:=]\s*(no|false|0)\b/gi, ' ').replace(/\b(not|non|no)[\s-]+DNP\b/gi, ' ');
      if (/\b(TBD|OPT|VARIANT|UNKNOWN)\b/i.test(cleaned)) tVotes.add('UNKNOWN');
      else if (/\b(DNP|NM|DO\s*NOT\s*POPULATE)\b/i.test(cleaned) || /\(DNP\)/i.test(cleaned)) tVotes.add('DNP');
      else if (hasNeg) tVotes.add('POPULATED');
    }
    if (tVotes.has('UNKNOWN')) return 'UNKNOWN';
    if (sVotes.has('POPULATED') && tVotes.has('DNP')) return 'UNKNOWN';
    if (sVotes.has('DNP') && tVotes.has('POPULATED')) return 'UNKNOWN';
    if (sVotes.has('DNP') || tVotes.has('DNP')) return 'DNP';
    return 'POPULATED';
  }

  function normalizeRawNetlist(raw) {
    const byRef = new Map();
    const comps = raw && raw.components ? (Array.isArray(raw.components) ? raw.components : Object.values(raw.components)) : [];
    for (const comp of comps) {
      if (!comp || typeof comp !== 'object') continue;
      const props = comp.props || {};
      const ref = String(props.Designator || comp.designator || comp.ref || '').trim();
      if (!ref) continue;
      if (!byRef.has(ref)) {
        byRef.set(ref, {
          ref,
          name: props.Name || comp.name || '',
          value: props.Value || props.Name || comp.value || '',
          device: props.DeviceName || comp.device || '',
          mfgPart: props['Manufacturer Part'] || '',
          pop: parsePop(props),
          pins: {},
          pinNames: {},
          conflicts: []
        });
      }
      const entry = byRef.get(ref);
      const pinMap = comp.pinInfoMap || comp.pins || {};
      const list = Array.isArray(pinMap) ? pinMap : Object.entries(pinMap).map(([k, v]) => (typeof v === 'object' ? { number: k, ...v } : { number: k, net: v }));
      for (const pin of list) {
        const num = String(pin.number ?? pin.pin ?? '').trim();
        if (!num) continue;
        const net = String(pin.net || '').trim();
        if (entry.pins[num] && net && entry.pins[num] !== net) {
          entry.conflicts.push({ ref, pin: num, nets: [entry.pins[num], net] });
        } else if (net || !(num in entry.pins)) {
          entry.pins[num] = net;
        }
        if (pin.name) entry.pinNames[num] = String(pin.name);
      }
    }
    return [...byRef.values()];
  }

  async function readFileText(file) {
    if (!file) return null;
    if (typeof file === 'string') return file;
    if (typeof file.text === 'function') return await file.text();
    if (typeof file.arrayBuffer === 'function') {
      const ab = await file.arrayBuffer();
      return new TextDecoder('utf-8').decode(new Uint8Array(ab));
    }
    return String(file);
  }

  async function highlightOnSchematic(refs) {
    if (!refs || refs.length === 0) return 0;
    try {
      const wanted = new Set(refs.map((r) => String(r).trim().toUpperCase()));
      const comps = (await eda.sch_PrimitiveComponent.getAll()) || [];
      const ids = [];
      for (const c of comps) {
        const desig = String((c.getState_Designator && c.getState_Designator()) || c.designator || '').trim().toUpperCase();
        if (wanted.has(desig)) {
          const pid = (c.getState_PrimitiveId && c.getState_PrimitiveId()) || c.primitiveId;
          if (pid) ids.push(pid);
        }
      }
      if (ids.length > 0) {
        await eda.sch_SelectControl.doSelectPrimitives(ids);
        await eda.dmt_EditorControl.zoomToSelectedPrimitives();
      }
      return ids.length;
    } catch (e) {
      return 0;
    }
  }

  async function runQuickAudit() {
    toast('正在扫描当前原理图网表，请稍候...', 'info');
    logInfo('========== 开始执行硬件契约快速体检 ==========');
    const findings = [];
    try {
      const file = await eda.sch_ManufactureData.getNetlistFile('netlist', 'JLCEDA');
      const text = await readFileText(file);
      if (!text) {
        logError('未能导出当前原理图网表，请确认已打开原理图页。');
        toast('未检测到已打开的原理图页', 'error');
        return;
      }
      const raw = JSON.parse(text);
      const parts = normalizeRawNetlist(raw);
      if (parts.length === 0) {
        logError('当前原理图网表中没有任何有效器件，拒绝放行。');
        toast('当前原理图没有有效器件', 'error');
        return;
      }

      let errors = 0;
      let warns = 0;
      const badRefs = new Set();

      // 1. Multi-unit pin conflicts
      for (const p of parts) {
        for (const c of p.conflicts) {
          errors += 1;
          badRefs.add(p.ref);
          logError(`【引脚冲突】多单元器件 ${c.ref}.${c.pin} 合并到不同网络 (${c.nets.join(' vs ')})`);
        }
      }

      // 2. Hidden 0R bridge detection between distinct signal nets (e.g. SDA <-> SCL, TX <-> RX)
      const adj = new Map();
      const addAdj = (net, edge) => {
        if (!adj.has(net)) adj.set(net, []);
        adj.get(net).push(edge);
      };
      for (const p of parts) {
        if (!/^(?:R|PR|YR)\d+/i.test(p.ref)) continue;
        const pinNets = Object.values(p.pins).filter(Boolean);
        if (pinNets.length !== 2 || pinNets[0] === pinNets[1]) continue;
        const ohms = parseOhms(p.value || p.name);
        if (p.pop === 'DNP') continue;
        if (p.pop === 'UNKNOWN') {
          warns += 1;
          badRefs.add(p.ref);
          logWarn(`【装配冲突/未知】电阻 ${p.ref} (${p.value || p.name}) 跨接 ${pinNets[0]} <-> ${pinNets[1]}，其 BOM/名称装配状态存在冲突或未知，请核实！`);
          continue;
        }
        if (ohms !== null && ohms <= 1.0) {
          addAdj(pinNets[0], { ref: p.ref, ohms, to: pinNets[1] });
          addAdj(pinNets[1], { ref: p.ref, ohms, to: pinNets[0] });
          const pairStr = `${pinNets[0]} <-> ${pinNets[1]}`;
          const isBusShort =
            (/SDA/i.test(pinNets[0]) && /SCL/i.test(pinNets[1])) ||
            (/SCL/i.test(pinNets[0]) && /SDA/i.test(pinNets[1])) ||
            (/TX/i.test(pinNets[0]) && /RX/i.test(pinNets[1])) ||
            (/RX/i.test(pinNets[0]) && /TX/i.test(pinNets[1])) ||
            (/^(3V3|3\.3V|5V|VBUS|1V8|VCC|VDD)$/i.test(pinNets[0]) && /^GND$/i.test(pinNets[1])) ||
            (/^GND$/i.test(pinNets[0]) && /^(3V3|3\.3V|5V|VBUS|1V8|VCC|VDD)$/i.test(pinNets[1]));
          if (isBusShort) {
            errors += 1;
            badRefs.add(p.ref);
            logError(`【隐蔽 0Ω 短路】发现低阻电阻 ${p.ref} (${ohms}Ω) 将 ${pairStr} 短接！请移除 ${p.ref} 或同时标记 DNP 与 Add into BOM=no。`);
          }
        }
      }

      // 3. Chip datasheet GPIO legality & voltage domain checks
      for (const p of parts) {
        const modelStr = `${p.mfgPart} ${p.value} ${p.device} ${p.name}`.toUpperCase();
        // ESP32-S3 illegal GPIO22~25
        if (/ESP32-S3/.test(modelStr)) {
          for (const [pinNum, pinName] of Object.entries(p.pinNames)) {
            const m = /(?:GPIO|IO)(22|23|24|25)(?:$|[^0-9])/i.exec(pinName);
            if (m) {
              errors += 1;
              badRefs.add(p.ref);
              logError(`【芯片非法引脚】${p.ref} (ESP32-S3) 引脚 ${pinNum} 标注为 ${pinName}，但 ESP32-S3 数据手册不存在 GPIO${m[1]}！`);
            }
          }
        }
        // W25Q128JW (1.8V Flash) on 3.3V / 5V rail (including +3V3_DUAL, +5V_USB, etc.)
        if (/W25Q128JW|25Q128JW/.test(modelStr)) {
          for (const [pinNum, net] of Object.entries(p.pins)) {
            if (/^(?:\+)?(?:3V3|3\.3V|3P3V|VCC_?3V3|VDD_?3V3|5V|VCC_?5V|VBUS)(?:_[A-Z0-9]+)?$/i.test(net)) {
              errors += 1;
              badRefs.add(p.ref);
              logError(`【过压烧板风险】${p.ref} (${p.mfgPart || p.value}) 为 1.8V 芯片（绝对上限 2.5V），但引脚 ${pinNum} 接到了高压轨 ${net}！`);
            }
          }
        }
        // BME280 on 5V rail
        if (/BME280/.test(modelStr)) {
          for (const [pinNum, net] of Object.entries(p.pins)) {
            if (/^(?:\+)?(?:5V|VBUS|VCC_?5V)(?:_[A-Z0-9]+)?$/i.test(net)) {
              errors += 1;
              badRefs.add(p.ref);
              logError(`【过压烧板风险】${p.ref} (BME280 上限 3.6V) 引脚 ${pinNum} 接入了 5V 电源轨 ${net}！`);
            }
          }
        }
      }

      // 4. Direct I2C SDA/SCL same-net short on any part
      for (const p of parts) {
        let sdaNet = null;
        let sclNet = null;
        for (const [pinNum, pinName] of Object.entries(p.pinNames)) {
          if (/SDA/i.test(pinName)) sdaNet = p.pins[pinNum];
          if (/SCL/i.test(pinName)) sclNet = p.pins[pinNum];
        }
        if (sdaNet && sclNet && sdaNet === sclNet) {
          errors += 1;
          badRefs.add(p.ref);
          logError(`【信号短接】器件 ${p.ref} 的 SDA 与 SCL 引脚被接到了同一网络 "${sdaNet}"！`);
        }
      }

      logInfo(`体检完成：共扫描 ${parts.length} 个器件 | 错误 ${errors} 项 | 警告 ${warns} 项`);
      if (errors > 0 || warns > 0) {
        const hlCount = await highlightOnSchematic([...badRefs]);
        if (hlCount > 0) {
          logInfo(`已在画布中自动选中并放大定位问题器件：${[...badRefs].join('、')}`);
        }
        toast(`体检拦截：发现 ${errors} 处错误、${warns} 处警告（详见底部日志）`, errors > 0 ? 'error' : 'warn');
        showDialog(
          '硬件契约体检结果：发现问题已拦截',
          `共扫描 ${parts.length} 个器件，发现 ${errors} 处错误、${warns} 处警告。\n涉及器件：${[...badRefs].join('、') || '无'}\n\n详细诊断与修复建议已写入底部「日志」面板，并已在画布中高亮选中问题器件。`
        );
      } else {
        logInfo('全部基础契约、0Ω 防短接、芯片引脚与耐压检查通过（PASS）！');
        toast(`体检通过：${parts.length} 个器件全部正常`, 'success');
        showDialog(
          '硬件契约体检结果：全部通过 (PASS)',
          `共扫描 ${parts.length} 个器件，未发现 0Ω 隐蔽短路、ESP32-S3 非法引脚、过压烧板风险或引脚冲突。\n\n详细记录已写入底部「日志」面板。`
        );
      }
    } catch (err) {
      logError('体检运行异常：' + (err && err.message ? err.message : String(err)));
      toast('体检异常，请查看底部日志', 'error');
    }
  }

  async function runPcbSyncAudit() {
    toast('正在核对原理图与 PCB 网表一致性，请稍候...', 'info');
    logInfo('========== 开始核对原理图 ↔ PCB 图板一致性 ==========');
    try {
      const schFile = await eda.sch_ManufactureData.getNetlistFile('netlist', 'JLCEDA');
      const pcbFile = await eda.pcb_ManufactureData.getNetlistFile('pcb-netlist', 'JLCEDA');
      const schText = await readFileText(schFile);
      const pcbText = await readFileText(pcbFile);
      if (!schText || !pcbText) {
        logError('未能同时读取原理图与 PCB 网表，请确认工程中存在已打开的原理图和 PCB。');
        toast('请先打开原理图和 PCB 文档', 'error');
        return;
      }
      const schParts = normalizeRawNetlist(JSON.parse(schText));
      const pcbParts = normalizeRawNetlist(JSON.parse(pcbText));
      const schMap = new Map(schParts.map((p) => [p.ref, p]));
      const pcbMap = new Map(pcbParts.map((p) => [p.ref, p]));
      const allRefs = [...new Set([...schMap.keys(), ...pcbMap.keys()])].sort();

      let diffs = 0;
      for (const ref of allRefs) {
        const sp = schMap.get(ref);
        const pp = pcbMap.get(ref);
        if (sp && !pp) {
          diffs += 1;
          logError(`【PCB 缺封装】原理图有 ${ref}，但 PCB 中缺失该封装（请执行“更新/转换原理图到 PCB”）。`);
          continue;
        }
        if (!sp && pp) {
          diffs += 1;
          logError(`【PCB 孤立器件】PCB 中存在多余封装 ${ref}，但原理图已无此器件。`);
          continue;
        }
        const allPins = [...new Set([...Object.keys(sp.pins), ...Object.keys(pp.pins)])];
        for (const pin of allPins) {
          const hasS = Object.prototype.hasOwnProperty.call(sp.pins, pin);
          const hasP = Object.prototype.hasOwnProperty.call(pp.pins, pin);
          const sNet = hasS ? sp.pins[pin] : '';
          const pNet = hasP ? pp.pins[pin] : '';
          if (hasS !== hasP || sNet !== pNet) {
            diffs += 1;
            logError(`【焊盘网络不一致】${ref}.${pin}：原理图=${hasS ? (sNet || '<悬空>') : '<缺失>'} vs PCB=${hasP ? (pNet || '<悬空>') : '<缺焊盘>'}`);
          }
        }
      }

      if (diffs === 0) {
        logInfo(`图板贯通校验通过：原理图与 PCB 共 ${allRefs.length} 个器件、全部焊盘网络 100% 一致！`);
        toast(`图板校验通过：${allRefs.length} 个器件 100% 一致`, 'success');
        showDialog('图板一致性核对：全部通过 (PASS)', `原理图与 PCB 共 ${allRefs.length} 个器件、全部焊盘网络 100% 一致！`);
      } else {
        logError(`图板贯通校验拦截：共发现 ${diffs} 处差异，请同步原理图到 PCB！`);
        toast(`发现 ${diffs} 处图板不一致（详见底部「日志」面板）`, 'error');
        showDialog('图板一致性核对：发现差异', `共发现 ${diffs} 处原理图与 PCB 差异，详细位号与焊盘已写入底部「日志」面板。`);
      }
    } catch (err) {
      logError('图板校验异常：' + (err && err.message ? err.message : String(err)));
      toast('图板校验异常，请查看底部日志', 'error');
    }
  }

  function clearAuditLog() {
    try { eda.sys_Log.clear(); } catch (e) {}
  }

  function activate() {
    logInfo('硬件契约体检插件 (lceda-contract v1.0.0) 已就绪，请点击顶部菜单「硬件体检」一键体检！');
  }

  return { activate, runQuickAudit, runPcbSyncAudit, clearAuditLog };
})();
