import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GateExecutionError } from './gate.mjs';

function stripBomBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3);
  }
  return buf;
}

function decodeTextSafe(buf) {
  const clean = stripBomBuffer(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(clean);
  } catch {
    try {
      return new TextDecoder('gbk').decode(clean);
    } catch {
      return new TextDecoder('utf-8').decode(clean);
    }
  }
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walkFiles(rootDir, baseDir = rootDir, out = []) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const ent of entries) {
    if (ent.name === '.git' || ent.name === '.tmp' || ent.name === 'node_modules') continue;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, baseDir, out);
    } else if (ent.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      out.push({ full, rel });
    }
  }
  return out;
}

/**
 * Canonicalize outer record ID so JSON-encoded arrays (like '["PAD_NET","c1","1","e1"]')
 * never collide with plain comma-joined strings.
 */
export function canonicalizeRecordId(rawId) {
  if (Array.isArray(rawId)) {
    return { tuple: rawId, key: JSON.stringify(rawId) };
  }
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return { tuple: parsed, key: JSON.stringify(parsed) };
        }
      } catch {
        // Keep raw string if not valid JSON array.
      }
    }
    return { tuple: null, key: JSON.stringify(trimmed) };
  }
  return { tuple: null, key: JSON.stringify(rawId ?? '') };
}

/**
 * Parse a single V3/V4 record line:
 *   {"type":"T","ticket":N,"id":...}||{body}|
 * Distinguishes:
 *   - payloadKind: 'deleted' (`||""|` explicit deletion)
 *   - payloadKind: 'empty'   (`|||` no-payload live marker)
 *   - payloadKind: 'json'    (valid JSON object/value)
 *   - payloadKind: 'corrupt' (unparseable outer or inner JSON)
 */
export function parseRecordLine(rawLine, lineNo, fileRel) {
  const line = String(rawLine || '').trim();
  if (!line) return null;
  const sep = line.indexOf('||');
  if (sep < 0) {
    return { corrupt: true, file: fileRel, lineNo, reason: '缺少 || 分隔符', raw: line.slice(0, 120) };
  }
  let head;
  try {
    head = JSON.parse(line.slice(0, sep));
  } catch (err) {
    return { corrupt: true, file: fileRel, lineNo, reason: `外层头 JSON 无效: ${err.message}`, raw: line.slice(0, 120) };
  }
  if (!head || typeof head !== 'object' || !head.type) {
    return { corrupt: true, file: fileRel, lineNo, reason: '外层头缺少 type 字段', raw: line.slice(0, 120) };
  }

  let tail = line.slice(sep + 2);
  if (tail.endsWith('|')) tail = tail.slice(0, -1);
  const trimmedTail = tail.trim();

  let payloadKind;
  let data = {};
  if (trimmedTail === '') {
    payloadKind = 'empty';
    data = {};
  } else if (trimmedTail === '""') {
    payloadKind = 'deleted';
    data = null;
  } else {
    try {
      const parsed = JSON.parse(trimmedTail);
      if (parsed === '') {
        payloadKind = 'deleted';
        data = null;
      } else {
        payloadKind = 'json';
        data = parsed;
      }
    } catch (err) {
      return {
        corrupt: true,
        file: fileRel,
        lineNo,
        type: String(head.type),
        reason: `内层载荷 JSON 无效: ${err.message}`,
        raw: line.slice(0, 120)
      };
    }
  }

  const { tuple, key } = canonicalizeRecordId(head.id);
  let ticketNum = 0;
  if (head.ticket !== undefined && head.ticket !== null) {
    if (typeof head.ticket === 'number' && Number.isFinite(head.ticket)) {
      ticketNum = head.ticket;
    } else if (typeof head.ticket === 'string' && head.ticket.trim() !== '' && Number.isFinite(Number(head.ticket))) {
      ticketNum = Number(head.ticket);
    } else {
      return {
        corrupt: true,
        file: fileRel,
        lineNo,
        type: String(head.type),
        reason: `record header ticket 非有效有限数值: ${JSON.stringify(head.ticket)}`
      };
    }
  }

  return {
    corrupt: false,
    type: String(head.type),
    ticket: ticketNum,
    rawId: head.id,
    idTuple: tuple,
    canonicalId: key,
    payloadKind,
    rawPayload: trimmedTail,
    data,
    file: fileRel,
    lineNo
  };
}

/**
 * Parse a log-document file (.esch2 / .epcb2 / .epan2 / .elib2) into segments
 * and apply per-segment eventual-consistency merging:
 *   - Higher ticket wins
 *   - Tie on ticket -> lexicographically smaller DOCHEAD.client wins
 *   - Tie on both ticket & client with different payload -> recorded in `conflicts[]`
 *   - Winning `deleted` (`||""|`) removes the record from live records
 */
export function parseAndMergeLogFile(text, fileRel = '<memory>') {
  const lines = String(text || '').split(/\r?\n/);
  const rawSegmentsByUuid = new Map();
  const rawSegments = [];
  const corruptLines = [];
  let cur = null;

  function ensureSegment(uuid, docType, client, editVersion, lineNo) {
    let seg = rawSegmentsByUuid.get(uuid);
    if (!seg) {
      seg = {
        uuid,
        docType,
        client,
        editVersion,
        file: fileRel,
        startLine: lineNo,
        records: []
      };
      rawSegmentsByUuid.set(uuid, seg);
      rawSegments.push(seg);
    } else {
      if (docType && !seg.docType) seg.docType = docType;
      if (client && (!seg.client || client < seg.client)) seg.client = client;
      if (editVersion && !seg.editVersion) seg.editVersion = editVersion;
    }
    return seg;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw || !raw.trim()) continue;
    const rec = parseRecordLine(raw, i + 1, fileRel);
    if (!rec) continue;
    if (rec.corrupt) {
      corruptLines.push(rec);
      continue;
    }

    if (rec.type === 'DOCHEAD') {
      const docData = rec.data && typeof rec.data === 'object' ? rec.data : {};
      const uuid = String(docData.uuid ?? `doc_${rawSegments.length}`);
      const docType = String(docData.docType ?? '');
      const client = String(docData.client ?? '');
      const seg = ensureSegment(uuid, docType, client, docData.editVersion || null, rec.lineNo);
      cur = { seg, docClient: client };
      continue;
    }

    if (!cur) {
      const uuid = `implicit_${rawSegments.length}`;
      const seg = ensureSegment(uuid, '', '', null, rec.lineNo);
      cur = { seg, docClient: '' };
    }

    cur.seg.records.push({ ...rec, docClient: cur.docClient });
  }

  const segments = [];
  const conflicts = [];

  for (const seg of rawSegments) {
    const merged = mergeSegmentRecords(seg.records, seg.uuid, seg.docType, fileRel);
    conflicts.push(...merged.conflicts);
    segments.push({
      uuid: seg.uuid,
      docType: seg.docType,
      client: seg.client,
      editVersion: seg.editVersion,
      file: seg.file,
      deleted: merged.deleted,
      canvas: merged.canvas,
      meta: merged.meta,
      liveRecords: merged.liveRecords,
      allRecords: seg.records
    });
  }

  return { segments, corruptLines, conflicts };
}

function mergeSegmentRecords(records, docUuid, docType, fileRel) {
  // Strictly order-independent & associative eventual-consistency merge:
  //   1. Group by (type, canonicalId)
  //   2. Group by (ticket, docClient); ANY distinct payload within the same (ticket, docClient)
  //      emits ONE canonical conflict regardless of delivery order!
  //   3. Winner is max(ticket), then min(docClient), then min(payloadKind + rawPayload).
  const byKey = new Map();
  for (const rec of records) {
    const key = `${rec.type}\u0000${rec.canonicalId}`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(rec);
  }

  const winners = new Map();
  const conflicts = [];

  for (const [key, group] of byKey.entries()) {
    const byTc = new Map();
    for (const rec of group) {
      const client = rec.docClient || '';
      const tcKey = `${rec.ticket}\u0000${client}`;
      if (!byTc.has(tcKey)) byTc.set(tcKey, []);
      byTc.get(tcKey).push(rec);
    }

    let winRec = null;
    let winTicket = -Infinity;
    let winClient = '';

    for (const tcRecords of byTc.values()) {
      const sample = tcRecords[0];
      const c = sample.docClient || '';
      const distinctPayloads = new Map();
      for (const r of tcRecords) {
        const pKey = `${r.payloadKind}\u0000${r.rawPayload}`;
        if (!distinctPayloads.has(pKey)) distinctPayloads.set(pKey, r);
      }
      if (distinctPayloads.size > 1) {
        const sortedLines = tcRecords.map((r) => `${r.file}:${r.lineNo}`).sort();
        conflicts.push({
          docUuid,
          docType,
          type: sample.type,
          canonicalId: sample.canonicalId,
          ticket: sample.ticket,
          client: c,
          lines: sortedLines,
          firstLine: tcRecords.map((r) => r.lineNo).sort((a, b) => a - b)[0],
          secondLine: tcRecords.map((r) => r.lineNo).sort((a, b) => a - b)[1],
          file: fileRel
        });
      }
      // Deterministic representative payload within this (ticket, client)
      const canonicalPKey = [...distinctPayloads.keys()].sort()[0];
      const rep = distinctPayloads.get(canonicalPKey);

      if (
        winRec === null ||
        sample.ticket > winTicket ||
        (sample.ticket === winTicket && c < winClient)
      ) {
        winRec = rep;
        winTicket = sample.ticket;
        winClient = c;
      }
    }

    if (winRec) winners.set(key, winRec);
  }

  conflicts.sort((a, b) => {
    const sa = `${a.docUuid}\u0000${a.type}\u0000${a.canonicalId}\u0000${a.ticket}\u0000${a.client}`;
    const sb = `${b.docUuid}\u0000${b.type}\u0000${b.canonicalId}\u0000${b.ticket}\u0000${b.client}`;
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });

  let deleted = false;
  const liveRecords = [];
  let canvas = null;
  let meta = null;

  for (const key of [...winners.keys()].sort()) {
    const win = winners.get(key);
    if (win.type === 'DELETE_DOC' && win.payloadKind === 'json' && win.data && win.data.isDelete === true) {
      deleted = true;
      continue;
    }
    if (win.payloadKind === 'deleted') {
      continue;
    }
    liveRecords.push(win);
    if (win.type === 'CANVAS' && win.data && typeof win.data === 'object') {
      canvas = win.data;
    } else if (win.type === 'META' && win.data && typeof win.data === 'object') {
      meta = { ...(meta || {}), ...win.data };
    }
  }

  return { deleted, liveRecords, canvas, meta, conflicts };
}

function sortSheets(sheets) {
  return [...sheets].sort((a, b) => {
    const za = Number(a.zIndex ?? 0);
    const zb = Number(b.zIndex ?? 0);
    if (za !== zb) return za - zb;
    return String(a.uuid).localeCompare(String(b.uuid));
  });
}

/**
 * Resolve target PCB, board, schematic & sheets strictly; refuses silent pcbs[0] or last-sheet fallback when ambiguous!
 */
export function selectTargetBoardAndPcb(indexProfile, opts = {}) {
  const boards = Object.values(indexProfile?.boards || {});
  const pcbs = Object.values(indexProfile?.pcbs || {});
  const schematics = Object.values(indexProfile?.schematics || {});
  const sheets = Object.values(indexProfile?.sheets || {});

  let selectedPcb = null;
  if (opts.pcb) {
    const q = String(opts.pcb).trim();
    const matches = pcbs.filter((p) => p.uuid === q || p.title === q);
    if (matches.length === 0) {
      throw new GateExecutionError(
        'TARGET_PCB_NOT_FOUND',
        `未找到指定 PCB "${q}"（工程内可用 PCB: ${pcbs.map((p) => `${p.title}(${p.uuid})`).join(', ')}）`
      );
    }
    if (matches.length > 1) {
      throw new GateExecutionError(
        'AMBIGUOUS_PCB_TARGET',
        `存在多个同名 PCB "${q}"，请通过 UUID 精确指定: ${matches.map((p) => p.uuid).join(', ')}`
      );
    }
    selectedPcb = matches[0];
  }

  let selectedBoard = null;
  if (opts.board) {
    const qb = String(opts.board).trim();
    const bMatches = boards.filter((b) => b.uuid === qb || b.title === qb);
    if (bMatches.length === 0) {
      throw new GateExecutionError(
        'TARGET_BOARD_NOT_FOUND',
        `未找到指定 Board "${qb}"（可用 Board: ${boards.map((b) => `${b.title}(${b.uuid})`).join(', ')}）`
      );
    }
    if (bMatches.length > 1) {
      throw new GateExecutionError(
        'AMBIGUOUS_BOARD_TARGET',
        `存在多个同名 Board "${qb}"，请通过 UUID 精确指定: ${bMatches.map((b) => b.uuid).join(', ')}`
      );
    }
    selectedBoard = bMatches[0];
    if (!selectedPcb && pcbs.length > 0) {
      const boardPcbs = pcbs.filter((p) => p.board === selectedBoard.uuid);
      if (boardPcbs.length === 1) {
        selectedPcb = boardPcbs[0];
      } else if (boardPcbs.length > 1) {
        throw new GateExecutionError(
          'AMBIGUOUS_PCB_SELECTION',
          `Board "${selectedBoard.title}" 下存在 ${boardPcbs.length} 个 PCB，请显式指定 --pcb`
        );
      } else if (pcbs.length === 1) {
        selectedPcb = pcbs[0];
      } else {
        throw new GateExecutionError(
          'AMBIGUOUS_PCB_SELECTION',
          `工程包含 ${pcbs.length} 个 PCB，且 Board "${selectedBoard.title}" 未唯一绑定 PCB，请通过 --pcb 或契约 pcb 字段指定（可选: ${pcbs.map((p) => p.title).join(', ')}）`
        );
      }
    }
  }

  if (!selectedPcb && pcbs.length > 0) {
    if (pcbs.length === 1) {
      selectedPcb = pcbs[0];
    } else {
      throw new GateExecutionError(
        'AMBIGUOUS_PCB_SELECTION',
        `工程包含多个 PCB（${pcbs.map((p) => p.title).join(', ')}），拒绝盲取第一个！请通过 --pcb <名称|UUID> 或契约 pcb 字段显式指定。`
      );
    }
  }

  if (!selectedBoard && selectedPcb && selectedPcb.board) {
    selectedBoard = boards.find((b) => b.uuid === selectedPcb.board) || null;
  }

  let selectedSchematic = null;
  let selectedSheets = [];

  if (opts.sheet) {
    const qs = String(opts.sheet).trim();
    const scopedSchUuids = selectedBoard
      ? new Set(schematics.filter((sc) => sc.board === selectedBoard.uuid).map((sc) => sc.uuid))
      : null;
    const candidateSheets = scopedSchUuids && scopedSchUuids.size > 0
      ? sheets.filter((s) => scopedSchUuids.has(s.schematic_uuid))
      : sheets;
    const sMatches = candidateSheets.filter((s) => s.uuid === qs || s.title === qs);
    if (sMatches.length === 0) {
      throw new GateExecutionError(
        'TARGET_SHEET_NOT_FOUND',
        `未找到指定原理图页 "${qs}"（可用页: ${candidateSheets.map((s) => `${s.title}(${s.uuid})`).join(', ')}）`
      );
    }
    if (sMatches.length > 1) {
      throw new GateExecutionError(
        'AMBIGUOUS_SHEET_SELECTION',
        `存在多个同名原理图页 "${qs}"，请通过 --board 或原理图页 UUID 精确指定: ${sMatches.map((s) => `${s.title}(${s.uuid})`).join(', ')}`
      );
    }
    const matched = sMatches[0];
    selectedSchematic = schematics.find((sc) => sc.uuid === matched.schematic_uuid) || null;
    if (!selectedBoard && selectedSchematic && selectedSchematic.board) {
      selectedBoard = boards.find((b) => b.uuid === selectedSchematic.board) || null;
    }
    selectedSheets = [matched];
  } else if (selectedBoard) {
    const boardSchs = schematics.filter((sc) => sc.board === selectedBoard.uuid);
    if (boardSchs.length === 1) {
      selectedSchematic = boardSchs[0];
      selectedSheets = sortSheets(sheets.filter((s) => s.schematic_uuid === selectedSchematic.uuid));
    } else if (boardSchs.length > 1) {
      throw new GateExecutionError(
        'AMBIGUOUS_SCHEMATIC_SELECTION',
        `Board "${selectedBoard.title}" 下存在 ${boardSchs.length} 个原理图（${boardSchs.map((s) => s.name).join(', ')}），请通过 --sheet 指定`
      );
    } else if (schematics.length === 1) {
      selectedSchematic = schematics[0];
      selectedSheets = sortSheets(sheets.filter((s) => s.schematic_uuid === selectedSchematic.uuid));
    } else if (schematics.length > 1) {
      throw new GateExecutionError(
        'AMBIGUOUS_SCHEMATIC_SELECTION',
        `工程包含多个原理图（${schematics.map((s) => s.name).join(', ')}），且 Board "${selectedBoard.title}" 未绑定原理图，请通过 --sheet 显式指定`
      );
    }
  } else if (schematics.length === 1) {
    selectedSchematic = schematics[0];
    selectedSheets = sortSheets(sheets.filter((s) => s.schematic_uuid === selectedSchematic.uuid));
  } else if (schematics.length > 1) {
    throw new GateExecutionError(
      'AMBIGUOUS_SCHEMATIC_SELECTION',
      `工程包含多个原理图（${schematics.map((s) => s.name).join(', ')}），拒绝盲选！请通过 --board 或 --sheet 显式指定。`
    );
  }

  if (selectedBoard && selectedPcb && selectedPcb.board && selectedPcb.board !== selectedBoard.uuid) {
    throw new GateExecutionError(
      'BOARD_PCB_MISMATCH',
      `显式指定的 Board "${selectedBoard.title}(${selectedBoard.uuid})" 与 PCB "${selectedPcb.title}(${selectedPcb.uuid}, 归属Board=${selectedPcb.board})" 明确矛盾，拒绝跨板配对！`
    );
  }
  if (selectedBoard && selectedSchematic && selectedSchematic.board && selectedSchematic.board !== selectedBoard.uuid) {
    throw new GateExecutionError(
      'BOARD_SCHEMATIC_MISMATCH',
      `显式指定的 Board "${selectedBoard.title}(${selectedBoard.uuid})" 与原理图 "${selectedSchematic.name}(归属Board=${selectedSchematic.board})" 明确矛盾！`
    );
  }
  if ((selectedSchematic || opts.board || opts.sheet) && schematics.length > 0 && selectedSheets.length === 0) {
    throw new GateExecutionError(
      'TARGET_SHEETS_EMPTY',
      `目标原理图或板卡 "${opts.sheet || opts.board || (selectedSchematic && selectedSchematic.name) || 'unknown'}" 未解析到任何原理图页，拒绝静默回退全工程导出！`
    );
  }

  let bindingProvenance = 'single_document';
  if (selectedPcb && selectedBoard) {
    bindingProvenance = selectedPcb.board === selectedBoard.uuid ? 'metadata' : 'explicit_unlinked';
  } else if (selectedPcb && !selectedPcb.board && (opts.board || opts.pcb)) {
    bindingProvenance = 'explicit_unlinked';
  }

  return {
    board: selectedBoard,
    pcb: selectedPcb,
    schematic: selectedSchematic,
    sheets: selectedSheets,
    schematics,
    bindingProvenance,
    ambiguous: false
  };
}

export function verifyPostExportSnapshotUnchanged(projectDirOrEntry, preSnapshot) {
  const abs = path.resolve(projectDirOrEntry);
  const projectDir = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
  const allFiles = walkFiles(projectDir);
  const preDocEntries = Object.entries(preSnapshot?.inputHashes || {})
    .filter(([rel]) => /\.(esch2|epcb2|epan2|elib2)$/i.test(rel))
    .sort((a, b) => a[0].localeCompare(b[0]));

  const curDocs = allFiles
    .filter((f) => /\.(esch2|epcb2|epan2|elib2)$/i.test(f.rel))
    .sort((a, b) => a.rel.localeCompare(b.rel));

  if (curDocs.length !== preDocEntries.length) {
    throw new GateExecutionError(
      'SNAPSHOT_MUTATED_DURING_EXPORT',
      '采集期间工程设计文件集合发生变化，拒绝拼合跨版本状态'
    );
  }
  for (let i = 0; i < curDocs.length; i += 1) {
    const [preRel, preHash] = preDocEntries[i];
    if (curDocs[i].rel !== preRel || sha256Buffer(fs.readFileSync(curDocs[i].full)) !== preHash) {
      throw new GateExecutionError(
        'SNAPSHOT_MUTATED_DURING_EXPORT',
        `采集期间工程文件 ${curDocs[i].rel} 内容发生变化，拒绝拼合跨版本状态`
      );
    }
  }

  // Also verify .eprj3 profile structure hasn't changed (ignoring harmless CRLF/timestamp touches by client on cold open)
  const eprj3File = fs.statSync(abs).isFile() && abs.toLowerCase().endsWith('.eprj3')
    ? { full: abs }
    : allFiles.find((f) => f.rel.toLowerCase().endsWith('.eprj3'));
  if (!eprj3File) {
    throw new GateExecutionError('SNAPSHOT_MUTATED_DURING_EXPORT', '采集期间工程 .eprj3 索引文件丢失');
  }
  let postProfileDigest = null;
  try {
    const idx = JSON.parse(decodeTextSafe(fs.readFileSync(eprj3File.full)));
    postProfileDigest = sha256Buffer(Buffer.from(JSON.stringify(idx.profile || {}), 'utf8'));
  } catch (err) {
    throw new GateExecutionError('SNAPSHOT_MUTATED_DURING_EXPORT', `采集期间工程索引损坏: ${err.message}`);
  }
  if (preSnapshot?.profileDigest && postProfileDigest !== preSnapshot.profileDigest) {
    throw new GateExecutionError(
      'SNAPSHOT_MUTATED_DURING_EXPORT',
      '采集期间工程板/原理图/PCB 索引映射关系发生变化，拒绝拼合跨版本状态'
    );
  }
}

/**
 * Load a verifiable .eprj3 directory snapshot:
 *   - Reads <name>.eprj3 index & hashes all design files
 *   - Parses & eventually-consistency merges every .esch2 / .epcb2 file
 *   - Selects board / PCB deterministically without blind fallback
 */
export function loadProjectSnapshot(projectDirOrEntry, opts = {}) {
  const abs = path.resolve(projectDirOrEntry);
  if (!fs.existsSync(abs)) {
    throw new GateExecutionError('PROJECT_NOT_FOUND', `工程路径不存在: ${abs}`);
  }
  const projectDir = fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
  const allFiles = walkFiles(projectDir);
  const eprj3File = fs.statSync(abs).isFile() && abs.toLowerCase().endsWith('.eprj3')
    ? { full: abs, rel: path.relative(projectDir, abs).replace(/\\/g, '/') }
    : allFiles.find((f) => f.rel.toLowerCase().endsWith('.eprj3'));

  if (!eprj3File) {
    throw new GateExecutionError('PROJECT_INDEX_NOT_FOUND', `目录中未找到 .eprj3 索引文件: ${projectDir}`);
  }

  const indexBuf = fs.readFileSync(eprj3File.full);
  let indexJson;
  try {
    indexJson = JSON.parse(decodeTextSafe(indexBuf));
  } catch (err) {
    throw new GateExecutionError('PROJECT_INDEX_INVALID', `索引文件解析失败 (${eprj3File.full}): ${err.message}`);
  }

  const profile = indexJson.profile || {};
  const selection = selectTargetBoardAndPcb(profile, opts);

  const inputHashes = { [eprj3File.rel]: sha256Buffer(indexBuf) };
  const rawSegmentsByUuid = new Map();
  const corruptLines = [];
  const docFiles = allFiles.filter((f) => /\.(esch2|epcb2|epan2|elib2)$/i.test(f.rel)).sort((a, b) => a.rel.localeCompare(b.rel));

  for (const df of docFiles) {
    const buf = fs.readFileSync(df.full);
    inputHashes[df.rel] = sha256Buffer(buf);
    const parsed = parseAndMergeLogFile(decodeTextSafe(buf), df.rel);
    corruptLines.push(...parsed.corruptLines);
    for (const seg of parsed.segments) {
      const existing = rawSegmentsByUuid.get(seg.uuid);
      if (!existing) {
        rawSegmentsByUuid.set(seg.uuid, {
          uuid: seg.uuid,
          docType: seg.docType,
          client: seg.client,
          editVersion: seg.editVersion,
          files: [seg.file],
          allRecords: [...(seg.allRecords || [])]
        });
      } else {
        if (!existing.docType && seg.docType) existing.docType = seg.docType;
        if (!existing.client || (seg.client && seg.client < existing.client)) existing.client = seg.client;
        if (!existing.editVersion && seg.editVersion) existing.editVersion = seg.editVersion;
        if (!existing.files.includes(seg.file)) existing.files.push(seg.file);
        existing.allRecords.push(...(seg.allRecords || []));
      }
    }
  }

  const segmentsByUuid = new Map();
  const conflicts = [];
  for (const [uuid, rawSeg] of rawSegmentsByUuid.entries()) {
    const fileLabel = rawSeg.files.sort().join(',');
    const merged = mergeSegmentRecords(rawSeg.allRecords, uuid, rawSeg.docType, fileLabel);
    conflicts.push(...merged.conflicts);
    if (!merged.deleted) {
      segmentsByUuid.set(uuid, {
        uuid,
        docType: rawSeg.docType,
        client: rawSeg.client,
        editVersion: rawSeg.editVersion,
        file: fileLabel,
        deleted: false,
        canvas: merged.canvas,
        meta: merged.meta,
        liveRecords: merged.liveRecords,
        allRecords: rawSeg.allRecords
      });
    }
  }

  if (corruptLines.length > 0 && !opts.allowCorrupt) {
    const first = corruptLines[0];
    throw new GateExecutionError(
      'SNAPSHOT_CORRUPT_RECORD',
      `工程快照发现损坏记录 (${first.file}:${first.lineNo}): ${first.reason}`,
      { count: corruptLines.length, sample: corruptLines.slice(0, 5) }
    );
  }
  if (conflicts.length > 0 && !opts.allowConflicts) {
    const first = conflicts[0];
    throw new GateExecutionError(
      'SNAPSHOT_EVENTUAL_CONFLICT',
      `工程快照存在同票同 client 冲突 (${first.file} 行 ${first.firstLine} vs ${first.secondLine}, type=${first.type})`,
      { count: conflicts.length, sample: conflicts.slice(0, 5) }
    );
  }

  const pcbSeg = selection.pcb ? segmentsByUuid.get(selection.pcb.uuid) || null : null;

  return {
    projectDir,
    projectName: indexJson.name || path.basename(projectDir),
    projectEntry: eprj3File.full,
    board: selection.board,
    pcb: selection.pcb,
    schematic: selection.schematic,
    sheets: selection.sheets,
    bindingProvenance: selection.bindingProvenance,
    profileDigest: sha256Buffer(Buffer.from(JSON.stringify(profile), 'utf8')),
    pcbSegment: pcbSeg,
    profile,
    segmentsByUuid,
    inputHashes,
    corruptLines,
    conflicts
  };
}

function extractSnapshotDocHashes(snapshot) {
  return Object.fromEntries(
    Object.entries((snapshot && snapshot.inputHashes) || {})
      .filter(([k]) => /\.(esch2|epcb2|epan2|elib2)$/i.test(k))
      .sort((a, b) => a[0].localeCompare(b[0]))
  );
}

export function buildOfflineProvenanceManifest(netlistText, snapshot) {
  return {
    schemaVersion: '1.0',
    projectName: snapshot.projectName || null,
    boardUuid: snapshot.board?.uuid || null,
    schematicUuid: snapshot.schematic?.uuid || null,
    sheetUuids: (snapshot.sheets || []).map((s) => s.uuid),
    pcbUuid: snapshot.pcb?.uuid || null,
    netlistSha256: sha256Buffer(Buffer.from(String(netlistText || ''), 'utf8')),
    snapshotProfileDigest: snapshot.profileDigest || null,
    snapshotDocHashes: extractSnapshotDocHashes(snapshot)
  };
}

export function verifyOfflinePairManifest(netlistAbsPath, snapshot, explicitManifestPath = null) {
  const candidate = explicitManifestPath ? path.resolve(explicitManifestPath) : `${netlistAbsPath}.manifest.json`;
  if (!fs.existsSync(candidate)) {
    if (explicitManifestPath) {
      throw new GateExecutionError(
        'OFFLINE_MANIFEST_NOT_FOUND',
        `显式指定的离线配对清单一式文件不存在: ${candidate}`
      );
    }
    return {
      verified: false,
      state: 'UNKNOWN',
      reason: `离线模式未提供网表-快照来源配对清单 (${path.basename(candidate)})，无法密码学证明 --from-netlist 与 --snapshot-dir 来自同一工程导出快照`
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(candidate, 'utf8'));
  } catch (err) {
    throw new GateExecutionError(
      'OFFLINE_MANIFEST_INVALID',
      `离线配对清单 JSON 解析失败 (${candidate}): ${err.message}`
    );
  }

  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== '1.0') {
    throw new GateExecutionError(
      'OFFLINE_MANIFEST_INVALID',
      `离线配对清单 schemaVersion 无效 (${candidate})`
    );
  }

  const actualNetlistSha = sha256Buffer(fs.readFileSync(netlistAbsPath));
  if (manifest.netlistSha256 !== actualNetlistSha) {
    throw new GateExecutionError(
      'OFFLINE_MANIFEST_MISMATCH',
      `离线网表 SHA-256 与配对清单不一致 (expected=${manifest.netlistSha256}, actual=${actualNetlistSha})`,
      { manifestPath: candidate }
    );
  }
  if (manifest.snapshotProfileDigest !== (snapshot.profileDigest || null)) {
    throw new GateExecutionError(
      'OFFLINE_MANIFEST_MISMATCH',
      `离线快照 profileDigest 与配对清单不一致 (expected=${manifest.snapshotProfileDigest}, actual=${snapshot.profileDigest})`,
      { manifestPath: candidate }
    );
  }
  const actualBoardUuid = snapshot.board?.uuid || null;
  const actualSchUuid = snapshot.schematic?.uuid || null;
  const actualPcbUuid = snapshot.pcb?.uuid || null;
  const actualSheetUuids = (snapshot.sheets || []).map((s) => s.uuid);
  if (
    manifest.boardUuid !== actualBoardUuid ||
    manifest.schematicUuid !== actualSchUuid ||
    manifest.pcbUuid !== actualPcbUuid ||
    JSON.stringify(manifest.sheetUuids || []) !== JSON.stringify(actualSheetUuids)
  ) {
    throw new GateExecutionError(
      'OFFLINE_MANIFEST_MISMATCH',
      `离线配对清单板卡/原理图/PCB/Sheet UUID 与快照不匹配 (manifest pcb=${manifest.pcbUuid}, snapshot pcb=${actualPcbUuid})`,
      { manifestPath: candidate }
    );
  }

  const actualDocHashes = extractSnapshotDocHashes(snapshot);
  const manifestDocHashes =
    manifest.snapshotDocHashes && typeof manifest.snapshotDocHashes === 'object' && !Array.isArray(manifest.snapshotDocHashes)
      ? Object.fromEntries(
          Object.entries(manifest.snapshotDocHashes).sort((a, b) => a[0].localeCompare(b[0]))
        )
      : null;
  if (!manifestDocHashes || JSON.stringify(manifestDocHashes) !== JSON.stringify(actualDocHashes)) {
    throw new GateExecutionError(
      'OFFLINE_MANIFEST_MISMATCH',
      `离线配对清单文档哈希表 (.esch2/.epcb2 等) 与当前 --snapshot-dir 不匹配`,
      { manifestPath: candidate }
    );
  }

  return {
    verified: true,
    state: 'PASS',
    manifestPath: candidate
  };
}
