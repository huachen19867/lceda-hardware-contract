/**
 * Dimensional parsers for resistor values (Ohms), capacitor values (Farads),
 * and component population state (POPULATED | DNP | UNKNOWN).
 * Never silently defaults unparseable strings to 0!
 */

const SI_MULT = {
  P: 1e-12,
  N: 1e-9,
  U: 1e-6,
  'µ': 1e-6,
  'μ': 1e-6,
  M: 1e-3, // for capacitance mF; resistance handled separately for M = megaohm
  K: 1e3,
  R: 1,
  'Ω': 1
};

/**
 * Parse resistor strings like:
 *   "0", "0R", "0Ω", "0.0R" -> 0
 *   "22R", "22Ω", "22" -> 22
 *   "4k7", "4.7k", "4.7kΩ" -> 4700
 *   "1M", "1M5", "10M" -> 1e6, 1.5e6, 1e7
 *   "100mR", "10mΩ" -> 0.1, 0.01
 * Returns number in Ohms, or null if unparseable.
 */
export function parseResistanceOhms(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  let s = String(raw ?? '').trim();
  if (!s) return null;
  s = s.replace(/\s+/g, '').replace(/OHMS?$/i, '').replace(/Ω/g, '');
  if (!s) return null;

  // Shorthand notation like 4k7, 2R2, 1M5, 0R0
  const shorthand = /^(\d+)([RrKkMm])(\d+)$/.exec(s);
  if (shorthand) {
    const intPart = shorthand[1];
    const unit = shorthand[2];
    const fracPart = shorthand[3];
    const val = Number(`${intPart}.${fracPart}`);
    if (!Number.isFinite(val)) return null;
    if (unit === 'r' || unit === 'R') return val;
    if (unit === 'k' || unit === 'K') return val * 1e3;
    if (unit === 'M') return val * 1e6;
    if (unit === 'm') return val * 1e-3;
  }

  // Standard number + optional suffix (0R, 22R, 10k, 4.7K, 1M, 100mR)
  const std = /^(\d+(?:\.\d+)?)(mR|m|[RrKkM])?$/.exec(s);
  if (std) {
    const num = Number(std[1]);
    if (!Number.isFinite(num) || num < 0) return null;
    const suf = std[2] || '';
    if (!suf || suf === 'R' || suf === 'r') return num;
    if (suf === 'k' || suf === 'K') return num * 1e3;
    if (suf === 'M') return num * 1e6;
    if (suf === 'm' || suf === 'mR') return num * 1e-3;
  }

  return null;
}

/**
 * Parse capacitor strings like:
 *   "100nF", "100n", "0.1uF", "0.1µF", "10uF", "22pF", "4n7"
 * Returns number in Farads, or null if unparseable.
 */
export function parseCapacitanceFarads(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  let s = String(raw ?? '').trim();
  if (!s) return null;
  s = s.replace(/\s+/g, '').replace(/F$/i, '');
  if (!s) return null;

  const shorthand = /^(\d+)([pnuµμm])(\d+)$/i.exec(s);
  if (shorthand) {
    const val = Number(`${shorthand[1]}.${shorthand[3]}`);
    const u = shorthand[2] === 'M' ? 'M' : shorthand[2].toUpperCase();
    const mult = SI_MULT[u] || (shorthand[2] === 'm' ? 1e-3 : null);
    return Number.isFinite(val) && mult ? val * mult : null;
  }

  const std = /^(\d+(?:\.\d+)?)(p|n|u|µ|μ|m)$/i.exec(s);
  if (std) {
    const val = Number(std[1]);
    const rawUnit = std[2];
    let mult = null;
    if (rawUnit === 'm') mult = 1e-3;
    else if (rawUnit === 'M') mult = 1e-3;
    else if (rawUnit === 'u' || rawUnit === 'U' || rawUnit === 'µ' || rawUnit === 'μ' || rawUnit === 'Μ') mult = 1e-6;
    else mult = SI_MULT[rawUnit.toUpperCase()] || null;
    return Number.isFinite(val) && mult ? val * mult : null;
  }

  return null;
}

/**
 * Determine population state from component attributes / value / name.
 * Returns 'DNP' | 'POPULATED' | 'UNKNOWN'.
 */
export function parsePopulation(props = {}) {
  const structuredVotes = new Set();

  if (props.DNP !== undefined && props.DNP !== null) {
    const dnpFlag = String(props.DNP).trim().toLowerCase();
    if (dnpFlag) {
      if (/^(1|true|yes|y|dnp)$/.test(dnpFlag)) {
        structuredVotes.add('DNP');
      } else if (/^(0|false|no|n)$/.test(dnpFlag)) {
        structuredVotes.add('POPULATED');
      } else {
        structuredVotes.add('UNKNOWN');
      }
    }
  }

  for (const key of ['Population', 'Populate', 'Mounted', 'Add into BOM', 'BOM']) {
    if (props[key] === undefined || props[key] === null) continue;
    const v = String(props[key]).trim().toLowerCase();
    if (!v) continue;
    if (/^(no|false|0|dnp|nc|unmounted|not\s*mounted|do\s*not\s*populate)$/i.test(v)) {
      structuredVotes.add('DNP');
    } else if (/^(yes|true|1|populated|mounted|in\s*bom)$/i.test(v)) {
      structuredVotes.add('POPULATED');
    } else if (/^(tbd|pending|option|variant|\?|unknown)$/i.test(v)) {
      structuredVotes.add('UNKNOWN');
    } else {
      structuredVotes.add('UNKNOWN');
    }
  }

  if (structuredVotes.has('UNKNOWN') || (structuredVotes.has('DNP') && structuredVotes.has('POPULATED'))) {
    return 'UNKNOWN';
  }

  const textVotes = new Set();
  for (const key of ['Value', 'Name', 'Comment']) {
    const raw = props[key];
    if (!raw) continue;
    const s = String(raw).trim();
    if (!s) continue;
    // Strip explicit negated-DNP phrases before checking for positive DNP markers (e.g. "DNP: No", "not DNP", "DNP=false")
    const hasNegatedDnp =
      /\bDNP\s*[:=]\s*(no|false|0)\b/i.test(s) ||
      /\b(not|non|no)[\s-]+DNP\b/i.test(s);
    const cleaned = s
      .replace(/\bDNP\s*[:=]\s*(no|false|0)\b/gi, ' ')
      .replace(/\b(not|non|no)[\s-]+DNP\b/gi, ' ');

    if (/\b(TBD|OPT|VARIANT|UNKNOWN)\b/i.test(cleaned)) {
      textVotes.add('UNKNOWN');
    } else if (/\b(DNP|NM|NC\/DNP|DO\s*NOT\s*POPULATE)\b/i.test(cleaned) || /\(DNP\)/i.test(cleaned)) {
      textVotes.add('DNP');
    } else if (hasNegatedDnp) {
      textVotes.add('POPULATED');
    }
  }

  if (textVotes.has('UNKNOWN')) return 'UNKNOWN';
  if (structuredVotes.has('POPULATED') && textVotes.has('DNP')) {
    return 'UNKNOWN';
  }
  if (structuredVotes.has('DNP') && textVotes.has('POPULATED')) {
    return 'UNKNOWN';
  }
  if (structuredVotes.has('DNP') || textVotes.has('DNP')) {
    return 'DNP';
  }
  return 'POPULATED';
}
