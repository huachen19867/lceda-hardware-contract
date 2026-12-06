function sortRefKey(ref) {
  const match = /^([A-Za-z_]+)(\d+)(.*)$/.exec(String(ref || ''));
  if (!match) return [String(ref || ''), Number.MAX_SAFE_INTEGER, String(ref || '')];
  return [match[1], Number(match[2]), match[3] || ''];
}

function compareRefs(a, b) {
  const ka = sortRefKey(a);
  const kb = sortRefKey(b);
  if (ka[0] !== kb[0]) return ka[0] < kb[0] ? -1 : 1;
  if (ka[1] !== kb[1]) return ka[1] - kb[1];
  return ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0;
}

function comparePins(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return String(a).localeCompare(String(b));
}

/**
 * Normalize either a raw JLCEDA netlist JSON (from sch/pcb_ManufactureData.getNetlistFile)
 * or an already-normalized netlist JSON into a uniform indexed structure with pin names.
 */
export function normalizeNetlist(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('网表数据为空或不是有效的 JSON 对象');
  }

  const byRef = new Map();

  if (Array.isArray(raw.parts)) {
    for (const part of raw.parts) {
      const ref = String(part?.ref || '').trim();
      if (!ref) continue;
      let entry = byRef.get(ref);
      if (!entry) {
        entry = {
          ref,
          name: part.name || null,
          device: part.device || null,
          footprint: part.footprint || null,
          pins: {},
          pinNames: {}
        };
        byRef.set(ref, entry);
      }
      for (const [pinNum, netName] of Object.entries(part.pins || {})) {
        entry.pins[String(pinNum)] = netName ? String(netName) : '';
      }
      for (const [pinNum, pinName] of Object.entries(part.pinNames || {})) {
        if (pinName) entry.pinNames[String(pinNum)] = String(pinName);
      }
    }
  } else if (raw.components && typeof raw.components === 'object') {
    const components = Array.isArray(raw.components)
      ? raw.components
      : Object.values(raw.components);

    for (const comp of components) {
      if (!comp || typeof comp !== 'object') continue;
      const props = comp.props || {};
      const ref = String(props.Designator || comp.designator || comp.ref || '').trim();
      if (!ref) continue;

      let entry = byRef.get(ref);
      if (!entry) {
        entry = {
          ref,
          name: props.Name || comp.name || null,
          device: props.DeviceName || comp.device || null,
          footprint: props.FootprintName || comp.footprint || null,
          pins: {},
          pinNames: {}
        };
        byRef.set(ref, entry);
      } else {
        if (!entry.name && (props.Name || comp.name)) entry.name = props.Name || comp.name;
        if (!entry.device && (props.DeviceName || comp.device)) entry.device = props.DeviceName || comp.device;
        if (!entry.footprint && (props.FootprintName || comp.footprint)) entry.footprint = props.FootprintName || comp.footprint;
      }

      const pinMap = comp.pinInfoMap || comp.pins || {};
      if (Array.isArray(pinMap)) {
        for (const pin of pinMap) {
          if (!pin) continue;
          const num = String(pin.number ?? pin.pin ?? pin.name ?? '').trim();
          if (!num) continue;
          entry.pins[num] = pin.net ? String(pin.net) : '';
          if (pin.name) entry.pinNames[num] = String(pin.name);
        }
      } else if (pinMap && typeof pinMap === 'object') {
        for (const [pinNum, pinVal] of Object.entries(pinMap)) {
          const key = String(pinNum);
          const netName = typeof pinVal === 'string' ? pinVal : (pinVal && pinVal.net ? String(pinVal.net) : '');
          entry.pins[key] = netName;
          if (pinVal && typeof pinVal === 'object' && pinVal.name) {
            entry.pinNames[key] = String(pinVal.name);
          }
        }
      }
    }
  } else {
    throw new Error('网表缺少 components 或 parts 字段，无法识别为有效的 JLCEDA 网表 JSON');
  }

  const parts = [];
  const netsMap = new Map();

  for (const ref of [...byRef.keys()].sort(compareRefs)) {
    const entry = byRef.get(ref);
    const sortedPins = {};
    const sortedPinNames = {};
    for (const pinNum of Object.keys(entry.pins).sort(comparePins)) {
      const netName = entry.pins[pinNum] || '';
      sortedPins[pinNum] = netName;
      if (entry.pinNames[pinNum]) {
        sortedPinNames[pinNum] = entry.pinNames[pinNum];
      }
      if (netName) {
        if (!netsMap.has(netName)) netsMap.set(netName, []);
        netsMap.get(netName).push(`${ref}.${pinNum}`);
      }
    }
    parts.push({
      ref: entry.ref,
      name: entry.name,
      device: entry.device,
      footprint: entry.footprint,
      pins: sortedPins,
      pinNames: sortedPinNames
    });
  }

  const nets = {};
  for (const netName of [...netsMap.keys()].sort()) {
    nets[netName] = [...new Set(netsMap.get(netName))].sort();
  }

  return {
    version: raw.version || null,
    projectId: raw.projectId || null,
    parts,
    nets,
    stats: {
      parts: parts.length,
      pins: parts.reduce((sum, p) => sum + Object.keys(p.pins).length, 0),
      nets: Object.keys(nets).length
    }
  };
}

/**
 * Parse endpoint specs:
 *   - By pin number: "U1.21" or { ref: "U1", pin: "21" }
 *   - By pin name:   "U1:IO21_SDA" or "U1:PB6" or { ref: "U1", pinName: "IO21_SDA" }
 */
export function parseEndpoint(spec) {
  if (typeof spec === 'string') {
    const trimmed = spec.trim();
    const colon = trimmed.indexOf(':');
    if (colon > 0 && colon < trimmed.length - 1) {
      return {
        raw: trimmed,
        ref: trimmed.slice(0, colon).trim(),
        pin: null,
        pinName: trimmed.slice(colon + 1).trim(),
        byName: true
      };
    }
    const dot = trimmed.indexOf('.');
    if (dot <= 0 || dot === trimmed.length - 1) {
      throw new Error(`非法端点格式 "${spec}"，应为 "<位号>.<引脚号>"（如 "U1.21"）或 "<位号>:<引脚名>"（如 "U1:IO21_SDA"）`);
    }
    return {
      raw: trimmed,
      ref: trimmed.slice(0, dot).trim(),
      pin: trimmed.slice(dot + 1).trim(),
      pinName: null,
      byName: false
    };
  }
  if (spec && typeof spec === 'object' && spec.ref) {
    const ref = String(spec.ref).trim();
    if (spec.pinName) {
      const pinName = String(spec.pinName).trim();
      return { raw: `${ref}:${pinName}`, ref, pin: null, pinName, byName: true };
    }
    if (spec.pin !== undefined && spec.pin !== null) {
      const pin = String(spec.pin).trim();
      return { raw: `${ref}.${pin}`, ref, pin, pinName: null, byName: false };
    }
  }
  throw new Error(`无法解析端点定义: ${JSON.stringify(spec)}`);
}

function matchPinName(actualName, queryName) {
  const a = String(actualName || '').trim().toUpperCase();
  const q = String(queryName || '').trim().toUpperCase();
  if (!a || !q) return false;
  if (a === q) return true;
  // Token match: e.g. "IO21" matches "IO21_SDA" or "GPIO21/SDA", "PB6" matches "PB6/I2C1_SCL"
  const tokens = a.split(/[^A-Z0-9]+/).filter(Boolean);
  if (tokens.includes(q)) return true;
  // Normalize GPIO21 <-> IO21
  const altQ = q.startsWith('GPIO') ? q.slice(2) : (q.startsWith('IO') ? `GPIO${q.slice(2)}` : null);
  if (altQ && (a === altQ || tokens.includes(altQ))) return true;
  return false;
}

/**
 * Build fast lookup map from normalized netlist (supports both U1.3 and U1:IO21_SDA).
 */
export function indexNetlist(normalized) {
  const partByRef = new Map();
  for (const part of normalized.parts || []) {
    partByRef.set(part.ref, part);
  }
  return {
    normalized,
    partByRef,
    lookupEndpoint(spec) {
      const ep = parseEndpoint(spec);
      const part = partByRef.get(ep.ref) || null;
      if (!part) {
        return {
          endpoint: ep.raw,
          ref: ep.ref,
          pin: ep.pin || ep.pinName,
          pinName: ep.pinName || null,
          partExists: false,
          pinExists: false,
          partName: null,
          net: null
        };
      }
      if (ep.byName) {
        const pinNames = part.pinNames || {};
        const matchedEntry = Object.entries(pinNames).find(([, name]) => matchPinName(name, ep.pinName));
        if (!matchedEntry) {
          return {
            endpoint: ep.raw,
            ref: ep.ref,
            pin: ep.pinName,
            pinName: ep.pinName,
            partExists: true,
            pinExists: false,
            partName: part.name || part.device || null,
            net: null
          };
        }
        const [resolvedPinNum, resolvedPinName] = matchedEntry;
        const net = part.pins[resolvedPinNum] || null;
        return {
          endpoint: `${ep.ref}.${resolvedPinNum}(${resolvedPinName})`,
          ref: ep.ref,
          pin: resolvedPinNum,
          pinName: resolvedPinName,
          partExists: true,
          pinExists: true,
          partName: part.name || part.device || null,
          net
        };
      }

      const hasPin = Object.prototype.hasOwnProperty.call(part.pins, ep.pin);
      const net = hasPin ? (part.pins[ep.pin] || null) : null;
      const pinName = (part.pinNames && part.pinNames[ep.pin]) || null;
      return {
        endpoint: ep.raw,
        ref: ep.ref,
        pin: ep.pin,
        pinName,
        partExists: true,
        pinExists: hasPin,
        partName: part.name || part.device || null,
        net
      };
    }
  };
}
