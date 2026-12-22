// Shared conversion logic: bytes -> text (encoding detection) and parsed -> SheetJS workbook.
// Works in browser (expects global XLSX and TriosParser) and Node (require).
(function (root) {
  'use strict';
  var XLSXlib = (typeof require === 'function' && typeof module !== 'undefined') ? require('xlsx') : root.XLSX;
  var Parser = (typeof require === 'function' && typeof module !== 'undefined') ? require('./parser.js') : root.TriosParser;
  var TA001 = (typeof require === 'function' && typeof module !== 'undefined') ? require('./ta001.js') : root.TA001;

  function decodeBytes(u8) {
    // BOM-based detection, then UTF-8 validity check, then Windows-1252 fallback.
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) return { text: new TextDecoder('utf-16le').decode(u8.subarray(2)), encoding: 'UTF-16 LE' };
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) return { text: new TextDecoder('utf-16be').decode(u8.subarray(2)), encoding: 'UTF-16 BE' };
    if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return { text: new TextDecoder('utf-8').decode(u8.subarray(3)), encoding: 'UTF-8 (BOM)' };
    // Heuristic: UTF-16 LE without BOM -> lots of 0x00 at odd positions
    if (u8.length >= 64) {
      var zerosOdd = 0, sample = Math.min(u8.length, 4000);
      for (var i = 1; i < sample; i += 2) if (u8[i] === 0) zerosOdd++;
      if (zerosOdd > sample / 4 * 0.8) return { text: new TextDecoder('utf-16le').decode(u8), encoding: 'UTF-16 LE (no BOM)' };
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(u8), encoding: 'UTF-8' };
    } catch (e) {
      return { text: new TextDecoder('windows-1252').decode(u8), encoding: 'Windows-1252' };
    }
  }

  var BAD = /[\\\/\?\*\[\]:]/g;
  function safeSheetName(name, used) {
    var base = String(name || 'Step').replace(BAD, ' ').replace(/\s+/g, ' ').trim() || 'Step';
    if (base.length > 31) base = base.slice(0, 31).trim();
    var cand = base, k = 2;
    while (used[cand.toLowerCase()]) {
      var suf = ' (' + k + ')';
      cand = base.slice(0, 31 - suf.length).trim() + suf;
      k++;
    }
    used[cand.toLowerCase()] = true;
    return cand;
  }

  function colWidths(aoa, max) {
    var w = [];
    aoa.slice(0, 500).forEach(function (r) {
      r.forEach(function (c, i) {
        var len = c == null ? 0 : String(typeof c === 'number' ? +c.toPrecision(6) : c).length;
        if (!w[i] || len > w[i]) w[i] = len;
      });
    });
    return w.map(function (x) { return { wch: Math.min(Math.max((x || 4) + 2, 8), max || 40) }; });
  }

  // One sheet laid out exactly like the TRIOS CSV opened in Excel: metadata, then [step] / Step N / header / units / data blocks.
  function buildSingleSheetWorkbook(parsed, opts) {
    var XL = XLSXlib, wb = XL.utils.book_new(), aoa = [];
    parsed.meta.forEach(function (kv) { aoa.push([kv[0], kv[1] === '' ? null : kv[1]]); });
    parsed.steps.forEach(function (s, si) {
      if (si > 0) aoa.push([]);
      aoa.push(['[step]']); aoa.push([s.name]); aoa.push(s.headers.slice());
      if (s.units && opts.unitsMode !== 'none') aoa.push(s.units.slice());
      s.rows.forEach(function (r) { aoa.push(r); });
    });
    if (parsed.warnings && parsed.warnings.length) { aoa.push([]); parsed.warnings.forEach(function (w) { aoa.push(['Warning', w]); }); }
    var ws = XL.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 30 }, { wch: 16 }, { wch: 24 }];
    var name = safeSheetName(String(opts.sourceName || 'Data').replace(/\.[^.]+$/, ''), {});
    XL.utils.book_append_sheet(wb, ws, name);
    return wb;
  }

  function buildWorkbook(parsed, opts) {
    opts = opts || {};
    if (parsed.trios && (opts.sheets || 'single') === 'single') return buildSingleSheetWorkbook(parsed, opts);
    var XL = XLSXlib;
    var wb = XL.utils.book_new();
    var used = {};
    var unitsMode = opts.unitsMode || 'row'; // 'row' | 'inline' | 'none'

    // Info sheet
    var info = [];
    if (parsed.trios) {
      parsed.meta.forEach(function (kv) { info.push([kv[0], kv[1]]); });
      if (parsed.warnings && parsed.warnings.length) { info.push(['', '']); parsed.warnings.forEach(function (t) { info.push(['Warning', t]); }); }
    } else {
      info.push(['Field', 'Value']);
      parsed.meta.forEach(function (kv) { info.push([kv[0], kv[1]]); });
      if (opts.sourceName) info.unshift(['Source file', opts.sourceName], ['Encoding', opts.encoding || ''], ['Converted', new Date().toISOString().replace('T', ' ').slice(0, 19)], ['', '']);
      info.push(['', ''], ['Steps found', parsed.steps.length]);
      parsed.steps.forEach(function (s, i) { info.push(['Step ' + (i + 1), s.name + '  (' + s.rows.length + ' rows x ' + s.headers.length + ' cols)']); });
      if (parsed.warnings && parsed.warnings.length) { info.push(['', '']); parsed.warnings.forEach(function (t) { info.push(['Warning', t]); }); }
      if (parsed.notes.length) { info.push(['', '']); parsed.notes.forEach(function (t) { info.push(['Note', t]); }); }
      if (parsed.format) info.splice(1, 0, ['Source format', parsed.format]);
    }
    var wsInfo = XL.utils.aoa_to_sheet(info);
    wsInfo['!cols'] = [{ wch: 26 }, { wch: 70 }];
    if (parsed.trios) wsInfo['!cols'] = [{ wch: 34 }, { wch: 90 }];
    XL.utils.book_append_sheet(wb, wsInfo, safeSheetName('File info', used));

    parsed.steps.forEach(function (s) {
      var aoa = [];
      var headers = s.headers.slice();
      if (unitsMode === 'inline' && s.units) headers = headers.map(function (h, i) { return s.units[i] ? h + ' (' + s.units[i] + ')' : h; });
      aoa.push(headers);
      if (unitsMode === 'row' && s.units) aoa.push(s.units.slice());
      s.rows.forEach(function (r) { aoa.push(r); });
      var ws = XL.utils.aoa_to_sheet(aoa);
      ws['!cols'] = colWidths(aoa, 28);
      ws['!freeze'] = { xSplit: 0, ySplit: (unitsMode === 'row' && s.units) ? 2 : 1 };
      var headerRows = (unitsMode === 'row' && s.units) ? 2 : 1;
      if (aoa.length > headerRows && headers.length) ws['!autofilter'] = { ref: XL.utils.encode_range({ s: { r: headerRows - 1, c: 0 }, e: { r: aoa.length - 1, c: headers.length - 1 } }) };
      XL.utils.book_append_sheet(wb, ws, safeSheetName(s.name, used));
    });

    (parsed.extraSheets || []).forEach(function (x) {
      var ws = XL.utils.aoa_to_sheet(x.aoa); ws['!cols'] = colWidths(x.aoa, 60); ws['!freeze'] = { xSplit: 0, ySplit: 1 };
      XL.utils.book_append_sheet(wb, ws, safeSheetName(x.name, used));
    });

    if (opts.combined && parsed.steps.length > 1) {
      // Long-format "All steps" sheet: Step | <union of columns>
      var cols = [], idx = {};
      parsed.steps.forEach(function (s) { s.headers.forEach(function (h, i) { var key = h + (unitsMode !== 'none' && s.units && s.units[i] ? ' (' + s.units[i] + ')' : ''); if (!(key in idx)) { idx[key] = cols.length; cols.push(key); } }); });
      var all = [['Step'].concat(cols)];
      parsed.steps.forEach(function (s) {
        var map = s.headers.map(function (h, i) { return idx[h + (unitsMode !== 'none' && s.units && s.units[i] ? ' (' + s.units[i] + ')' : '')]; });
        s.rows.forEach(function (r) { var row = [s.name]; for (var k = 0; k < cols.length; k++) row.push(null); r.forEach(function (v, i) { if (map[i] != null) row[map[i] + 1] = v; }); all.push(row); });
      });
      var wsAll = XL.utils.aoa_to_sheet(all);
      wsAll['!cols'] = colWidths(all, 28); wsAll['!freeze'] = { xSplit: 1, ySplit: 1 };
      XL.utils.book_append_sheet(wb, wsAll, safeSheetName('All steps', used));
    }
    return wb;
  }

  function convertBytes(u8, opts) {
    var parsed, encoding;
    if (TA001 && TA001.detect(u8)) {
      var raw = TA001.parse(u8); encoding = 'TA Q-series binary (UTF-16 header)';
      var layout = (opts && opts.layout) || 'trios';
      parsed = layout === 'trios' ? (TA001.triosLayout(raw, opts && opts.sourceName) || raw) : raw;
      parsed.raw = raw;
    }
    else { var dec = decodeBytes(u8); parsed = Parser.parse(dec.text); encoding = dec.encoding; }
    var o = Object.assign({}, opts, { encoding: encoding });
    var wb = buildWorkbook(parsed, o);
    return { parsed: parsed, workbook: wb, encoding: encoding };
  }

  function toTriosCsv(parsed) { return parsed && parsed.trios && TA001 ? TA001.triosCsv(parsed) : null; }
  var api = { decodeBytes: decodeBytes, buildWorkbook: buildWorkbook, convertBytes: convertBytes, safeSheetName: safeSheetName, toTriosCsv: toTriosCsv };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TriosConvert = api;
})(typeof self !== 'undefined' ? self : this);
