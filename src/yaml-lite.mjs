/**
 * Zero-dependency deterministic YAML subset parser for hardware contracts.
 * Supports:
 *   - Comments (# outside quotes)
 *   - Nested maps (indentation-based, spaces only)
 *   - Block sequences (- item, - key: val with nested properties)
 *   - Inline flow arrays [a, b, c] and flow objects { k: v }
 *   - Quoted strings ('...' and "..."), numbers, booleans, null/~
 * Rejects unsupported YAML features (anchors/aliases &,*, tabs, multi-line |/>) loudly.
 */

export class YamlParseError extends Error {
  constructor(message, lineNo = null) {
    super(lineNo ? `YAML 第 ${lineNo} 行错误: ${message}` : `YAML 解析错误: ${message}`);
    this.name = 'YamlParseError';
    this.lineNo = lineNo;
  }
}

function stripComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  if (inSingle || inDouble) {
    throw new YamlParseError('存在未闭合的引号字符串');
  }
  return line;
}

function findTopLevelColon(text) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ':' && bracketDepth === 0 && braceDepth === 0) {
      if (i + 1 === text.length || /\s/.test(text[i + 1])) {
        return i;
      }
    }
  }
  return -1;
}

function splitFlowItems(inner, lineNo) {
  const items = [];
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      buf += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          buf += "'";
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      buf += ch;
    } else if (ch === "'") {
      inSingle = true;
      buf += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      buf += ch;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) throw new YamlParseError('行内容器括号不匹配', lineNo);
      buf += ch;
    } else if (ch === ',' && depth === 0) {
      items.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (depth !== 0) throw new YamlParseError('行内容器缺少闭合括号', lineNo);
  if (buf.trim() !== '') items.push(buf.trim());
  return items;
}

function parseScalar(raw, lineNo) {
  const s = raw.trim();
  if (s === '' || s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
  if (s === 'true' || s === 'True' || s === 'TRUE') return true;
  if (s === 'false' || s === 'False' || s === 'FALSE') return false;

  if (s.startsWith('&') || s.startsWith('*') || s.startsWith('!')) {
    throw new YamlParseError(`不支持的 YAML 语法特征 "${s}"`, lineNo);
  }
  if (s === '|' || s === '>' || s === '|-' || s === '>-') {
    throw new YamlParseError(`不支持的多行块标量 "${s}"`, lineNo);
  }

  if (s.startsWith('"')) {
    if (!s.endsWith('"')) throw new YamlParseError('双引号字符串未闭合', lineNo);
    try {
      return JSON.parse(s);
    } catch (err) {
      throw new YamlParseError(`双引号字符串转义无效: ${err.message}`, lineNo);
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'")) throw new YamlParseError('单引号字符串未闭合', lineNo);
    return s.slice(1, -1).replace(/''/g, "'");
  }

  if (s.startsWith('[')) {
    if (!s.endsWith(']')) throw new YamlParseError('行内数组缺少 ]', lineNo);
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner, lineNo).map((item) => parseScalar(item, lineNo));
  }

  if (s.startsWith('{')) {
    if (!s.endsWith('}')) throw new YamlParseError('行内对象缺少 }', lineNo);
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const part of splitFlowItems(inner, lineNo)) {
      const colon = findTopLevelColon(part);
      if (colon <= 0) throw new YamlParseError(`行内对象缺少冒号: ${part}`, lineNo);
      const k = String(parseScalar(part.slice(0, colon), lineNo));
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        throw new YamlParseError(`行内对象存在重复键 "${k}"`, lineNo);
      }
      const v = parseScalar(part.slice(colon + 1), lineNo);
      obj[k] = v;
    }
    return obj;
  }

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) return num;
  }

  return s;
}

export function parseYaml(text) {
  const rawLines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const tokens = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const line = rawLines[i];
    if (/^[ ]*\t/.test(line)) {
      throw new YamlParseError('YAML 缩进禁止使用 Tab（含空格混用 Tab），请纯用空格', lineNo);
    }
    let clean;
    try {
      clean = stripComment(line);
    } catch (err) {
      throw new YamlParseError(err.message, lineNo);
    }
    if (!clean.trim()) continue;
    const trimmed = clean.trim();
    if (trimmed === '---' || trimmed === '...') continue;
    const indent = clean.length - clean.trimStart().length;
    tokens.push({ indent, text: trimmed, lineNo });
  }

  if (tokens.length === 0) {
    throw new YamlParseError('YAML 内容为空');
  }

  let idx = 0;

  function parseBlock(expectedIndent) {
    const first = tokens[idx];
    if (first.text === '-' || first.text.startsWith('- ')) {
      return parseSequence(expectedIndent);
    }
    if (findTopLevelColon(first.text) !== -1) {
      return parseMapping(expectedIndent);
    }
    idx += 1;
    return parseScalar(first.text, first.lineNo);
  }

  function parseSequence(seqIndent) {
    const arr = [];
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.indent < seqIndent) break;
      if (tok.indent > seqIndent) {
        throw new YamlParseError(`序列项缩进不一致 (预期 ${seqIndent}, 实际 ${tok.indent})`, tok.lineNo);
      }
      if (!(tok.text === '-' || tok.text.startsWith('- '))) break;

      const rest = tok.text === '-' ? '' : tok.text.slice(2).trim();
      const itemLine = tok.lineNo;
      idx += 1;

      if (!rest) {
        if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          arr.push(parseBlock(tokens[idx].indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colon = findTopLevelColon(rest);
      if (colon !== -1) {
        const key = String(parseScalar(rest.slice(0, colon), itemLine));
        const valStr = rest.slice(colon + 1).trim();
        const obj = {};
        if (valStr !== '') {
          obj[key] = parseScalar(valStr, itemLine);
        } else if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          obj[key] = parseBlock(tokens[idx].indent);
        } else {
          obj[key] = null;
        }
        // Read remaining keys belonging to this sequence object
        if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          const innerIndent = tokens[idx].indent;
          const extra = parseMapping(innerIndent);
          for (const ek of Object.keys(extra)) {
            if (Object.prototype.hasOwnProperty.call(obj, ek)) {
              throw new YamlParseError(`序列对象中存在重复键 "${ek}"`, itemLine);
            }
            obj[ek] = extra[ek];
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(rest, itemLine));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent) {
    const obj = {};
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.indent < mapIndent) break;
      if (tok.indent > mapIndent) {
        throw new YamlParseError(`映射键缩进不一致 (预期 ${mapIndent}, 实际 ${tok.indent})`, tok.lineNo);
      }
      if (tok.text === '-' || tok.text.startsWith('- ')) break;

      const colon = findTopLevelColon(tok.text);
      if (colon <= 0) {
        throw new YamlParseError(`无法识别的映射行 "${tok.text}"`, tok.lineNo);
      }
      const key = String(parseScalar(tok.text.slice(0, colon), tok.lineNo));
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new YamlParseError(`映射中存在重复键 "${key}"`, tok.lineNo);
      }
      const valStr = tok.text.slice(colon + 1).trim();
      const lineNo = tok.lineNo;
      idx += 1;

      if (valStr !== '') {
        obj[key] = parseScalar(valStr, lineNo);
      } else if (idx < tokens.length && tokens[idx].indent > mapIndent) {
        obj[key] = parseBlock(tokens[idx].indent);
      } else if (idx < tokens.length && tokens[idx].indent === mapIndent && (tokens[idx].text === '-' || tokens[idx].text.startsWith('- '))) {
        obj[key] = parseSequence(mapIndent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  const root = parseBlock(tokens[0].indent);
  if (idx < tokens.length) {
    throw new YamlParseError(`存在未解析的尾部内容 "${tokens[idx].text}"`, tokens[idx].lineNo);
  }
  return root;
}
