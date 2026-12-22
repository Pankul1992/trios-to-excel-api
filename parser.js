// TRIOS text-export parser. Works in browser and Node (no dependencies).
// Input: decoded text. Output: { meta: [[key, value],...], steps: [{name, headers, units, rows}] , notes: [] }
(function (root) {
  'use strict';

  function detectDelimiter(lines) {
    var counts = { '\t': 0, ',': 0, ';': 0 };
    var n = 0;
    for (var i = 0; i < lines.length && n < 200; i++) {
      var l = lines[i];
      if (!l.trim()) continue;
      n++;
      counts['\t'] += (l.match(/\t/g) || []).length;
      counts[','] += (l.match(/,/g) || []).length;
      counts[';'] += (l.match(/;/g) || []).length;
    }
    if (counts['\t'] >= counts[','] && counts['\t'] >= counts[';']) return '\t';
    if (counts[';'] > counts[',']) return ';';
    return ',';
  }

  function splitLine(line, d) {
    if (d === '\t') return line.split('\t');
    // simple CSV with quotes
    var out = [], cur = '', q = false;
    for (var i = 0; i < line.length; i++) {
      var c = line[i];
      if (q) {
        if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === d) { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  }

  // Parse a numeric cell; tolerate decimal commas when delimiter is not a comma,
  // thousands separators, and unicode minus.
  function toNumber(s, d) {
    if (s == null) return null;
    var t = String(s).trim().replace(/\u2212/g, '-');
    if (t === '') return null;
    if (d !== ',' && /^-?\d{1,3}(\.\d{3})*,\d+$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
    else if (d !== ',' && /^-?\d+,\d+$/.test(t)) t = t.replace(',', '.');
    else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
    if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return null;
    var v = parseFloat(t);
    return isNaN(v) ? null : v;
  }

  function trimCells(cells) {
    var end = cells.length;
    while (end > 0 && String(cells[end - 1]).trim() === '') end--;
    return cells.slice(0, end).map(function (c) { return String(c).trim(); });
  }

  function numericFraction(cells, d) {
    var nonEmpty = cells.filter(function (c) { return c !== ''; });
    if (!nonEmpty.length) return 0;
    var num = nonEmpty.filter(function (c) { return toNumber(c, d) !== null; }).length;
    return num / nonEmpty.length;
  }

  function isDataRow(cells, d) {
    return cells.length >= 1 && numericFraction(cells, d) >= 0.6 && cells.filter(function (c) { return c !== ''; }).length >= 1;
  }

  function isStepMarker(line) {
    var t = line.trim().toLowerCase();
    return t === '[step]' || /^\[step\b/.test(t) || t === '[procedure step]';
  }

  function isSectionMarker(line) {
    return /^\[[^\]]+\]\s*$/.test(line.trim());
  }

  // Excel cells hold at most 32767 characters; also drop control characters that only appear in binary data.
  var MAX_CELL = 32000;
  function sanitizeCell(s) {
    s = String(s).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
    return s.length > MAX_CELL ? s.slice(0, MAX_CELL) + '…[truncated]' : s;
  }
  // Rough test for a binary blob: many control / NUL bytes in a sample.
  function looksBinary(text) {
    var sample = text.slice(0, 20000), ctrl = 0;
    for (var i = 0; i < sample.length; i++) { var c = sample.charCodeAt(i); if (c === 0 || (c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 0xFFFD) ctrl++; }
    return sample.length > 0 && ctrl / sample.length > 0.05;
  }

  function parse(text) {
    text = text.replace(/^\uFEFF/, '');
    var binary = looksBinary(text);
    var lines = text.split(/\r\n|\r|\n/);
    var d = detectDelimiter(lines);
    var meta = [], steps = [], notes = [];
    var i = 0, n = lines.length;

    function readStep(startIdx, forcedName) {
      // startIdx points at first line after the marker (or at a presumed header line)
      var j = startIdx;
      var name = forcedName || null;
      var headers = null, units = null, rows = [];
      // find header: first non-empty, non-numeric line with >=1 cell
      while (j < n) {
        var raw = lines[j];
        if (!raw.trim()) { j++; continue; }
        if (isStepMarker(raw)) break;
        var cells = trimCells(splitLine(raw, d));
        if (isDataRow(cells, d)) {
          if (!headers) { headers = cells.map(function (_, k) { return 'Column ' + (k + 1); }); }
          break;
        }
        if (!name && cells.length <= 2 && !headers && cells[0] && !/^(step time|time|temperature)$/i.test(cells[0])) {
          // step title line, e.g. "Flow sweep - 1" or "Step name<TAB>Flow sweep"
          name = cells.length === 2 && cells[1] ? cells[1] : cells[0];
          j++; continue;
        }
        if (!headers) { headers = cells; j++; continue; }
        if (!units) {
          units = cells; j++;
          continue;
        }
        // another text line before data: treat as part of header area, skip
        j++;
      }
      // data rows
      while (j < n) {
        var raw2 = lines[j];
        if (!raw2.trim()) { j++; continue; }
        if (isStepMarker(raw2) || isSectionMarker(raw2)) break;
        var c2 = trimCells(splitLine(raw2, d));
        if (!isDataRow(c2, d)) {
          // a new text block without a marker -> new step begins here
          if (rows.length) break;
          j++; continue;
        }
        rows.push(c2.map(function (v) { var x = toNumber(v, d); return x === null ? (v === '' ? null : v) : x; }));
        j++;
      }
      if (headers && units && units.length && numericFraction(units, d) > 0.5) {
        // what we took as units was actually data
        rows.unshift(units.map(function (v) { var x = toNumber(v, d); return x === null ? (v === '' ? null : v) : x; }));
        units = null;
      }
      return { next: j, step: { name: name || ('Step ' + (steps.length + 1)), headers: headers || [], units: units, rows: rows } };
    }

    // Pass 1: metadata until first [step] marker or first data block
    var sawMarker = lines.some(isStepMarker);
    while (i < n) {
      var line = lines[i];
      if (!line.trim()) { i++; continue; }
      if (isStepMarker(line)) {
        var r = readStep(i + 1);
        if (r.step.rows.length || r.step.headers.length) steps.push(r.step);
        i = r.next;
        continue;
      }
      var cells = trimCells(splitLine(line, d));
      if (!sawMarker && steps.length === 0) {
        // Detect a header row followed (within 2 lines) by numeric data
        // header row, optional units row, then numeric data
        var k = i + 1, lookahead = 0, hit = false;
        while (k < n && lookahead < 2 && cells.length >= 2 && !isDataRow(cells, d)) {
          if (!lines[k].trim()) { k++; continue; }
          var cc = trimCells(splitLine(lines[k], d));
          if (isDataRow(cc, d) && cc.length >= 2) { hit = true; break; }
          if (cc.length !== cells.length) break; // not a units row for this header
          lookahead++; k++;
        }
        if (hit) {
          var r2 = readStep(i);
          steps.push(r2.step);
          i = r2.next;
          continue;
        }
      }
      if (steps.length && !sawMarker) {
        // after first block in marker-less file: either new block or trailing text
        var r3 = readStep(i);
        if (r3.step.rows.length) steps.push(r3.step); else notes.push(line.trim());
        i = Math.max(r3.next, i + 1);
        continue;
      }
      if (isSectionMarker(line)) { meta.push([sanitizeCell(line.trim()), '']); i++; continue; }
      if (cells.length >= 2) meta.push([sanitizeCell(cells[0]), sanitizeCell(cells.slice(1).join(d === '\t' ? ' ' : d))]);
      else if (cells.length === 1) meta.push([sanitizeCell(cells[0]), '']);
      i++;
    }

    // Normalise header/units length to widest row
    steps.forEach(function (s) {
      var w = s.headers.length;
      s.rows.forEach(function (r) { if (r.length > w) w = r.length; });
      while (s.headers.length < w) s.headers.push('Column ' + (s.headers.length + 1));
      if (s.units) while (s.units.length < w) s.units.push('');
    });

    // sanitize headers/units/string cells too
    steps.forEach(function (s) {
      s.headers = s.headers.map(sanitizeCell); if (s.units) s.units = s.units.map(sanitizeCell);
      s.rows.forEach(function (r) { for (var k = 0; k < r.length; k++) if (typeof r[k] === 'string') r[k] = sanitizeCell(r[k]); });
    });
    var warnings = [];
    if (binary) warnings.push('This file contains binary data, not plain text. It looks like a native TA Instruments data file (e.g. Q-series .001/.002 or TRIOS .tri). Export it as a text file from TRIOS or Universal Analysis (File > Export) and convert that instead.');
    return { delimiter: d, meta: meta, steps: steps, notes: notes.map(sanitizeCell), warnings: warnings, binary: binary };
  }

  var api = { parse: parse, toNumber: toNumber };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.TriosParser = api;
})(typeof self !== 'undefined' ? self : this);
