// Parser for native TA Instruments Q-series data files (.001, .002, ... as written by Advantage/Q-series software).
// Layout (reverse-engineered, verified against a TRIOS CSV export of the same run):
//   - UTF-16LE text header (BOM FF FE): "key value" lines, ending with a form-feed character (U+000C)
//   - one byte: number of signals (matches the header's "Nsig")
//   - data: consecutive records of Nsig little-endian float32 (Sig1..SigN in header order)
//       * a record whose first value is -2.0  = "end of cycle N" marker (N in the 2nd value) -> step boundary
//       * a record whose first value is -100.0 = end of data
//   - trailer: 20-byte method-log entries: [segment u8][type u8][3 x float32 params][u32 unix time]
(function (root) {
  'use strict';

  function detect(u8) {
    if (!u8 || u8.length < 64 || u8[0] !== 0xFF || u8[1] !== 0xFE) return false;
    // look for "Nsig" and a form feed (0C 00) in the first 64 KB of UTF-16
    var head = new TextDecoder('utf-16le').decode(u8.subarray(2, Math.min(u8.length, 65536)));
    return head.indexOf('\f') > 0 && /(^|\n)Nsig \d+/.test(head) && /(^|\n)Sig1 /.test(head);
  }

  var SEG_TYPES = { 0x02: 'Equilibrate', 0x03: 'Equilibrate', 0x04: 'Ramp', 0x05: 'Isothermal', 0x09: 'Sampling interval', 0x0b: 'Event state', 0x0d: 'End of method', 0x1c: 'Mark end of cycle' };

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtTime(unix) { var d = new Date(unix * 1000); return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate()) + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds()); }
  function r6(x) { return Math.round(x * 1e6) / 1e6; }

  function parse(u8) {
    var text = new TextDecoder('utf-16le').decode(u8.subarray(2));
    var ff = text.indexOf('\f');
    if (ff < 0) throw new Error('No end-of-header marker found');
    var header = text.slice(0, ff);
    var dataStart = 2 + (ff + 1) * 2; // byte offset after the form feed
    var meta = [], sigs = [], nsigHeader = 0, orgMethod = {}, sizeMg = null, warnings = [], notes = [];

    header.split(/\r\n|\n|\r/).forEach(function (line, idx) {
      if (!line.trim()) return;
      var sp = line.indexOf(' ');
      var key = sp < 0 ? line.trim() : line.slice(0, sp), val = sp < 0 ? '' : line.slice(sp + 1).trim();
      if (idx === 0 && sp < 0) { meta.push(['FileStatus', key]); return; }
      meta.push([key, val]);
      var m;
      if (key === 'Nsig') nsigHeader = parseInt(val, 10) || 0;
      else if ((m = /^Sig(\d+)$/.exec(key))) { var um = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(val); sigs[parseInt(m[1], 10) - 1] = { name: um ? um[1] : val, unit: um ? um[2] : '' }; }
      else if (key === 'OrgMethod') { var om = /^(\d+):\s*(.*)$/.exec(val); if (om) orgMethod[parseInt(om[1], 10)] = om[2]; }
      else if (key === 'Size') { var sm = /([-+]?\d*\.?\d+)\s*mg/i.exec(val); if (sm) sizeMg = parseFloat(sm[1]); }
    });

    var nsig = u8[dataStart];
    if (!nsig || nsig > 32 || (nsigHeader && nsig !== nsigHeader)) { warnings.push('Signal count byte (' + nsig + ') disagrees with header Nsig (' + nsigHeader + '); using header value.'); nsig = nsigHeader || nsig; }
    if (!nsig) throw new Error('Could not determine number of signals');
    dataStart += 1;
    for (var s = 0; s < nsig; s++) if (!sigs[s]) sigs[s] = { name: 'Signal ' + (s + 1), unit: '' };

    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var recBytes = 4 * nsig, pos = dataStart, end = u8.length;
    var cycles = [], cur = [], cycleNums = [], endedCleanly = false;
    while (pos + recBytes <= end) {
      var first = dv.getFloat32(pos, true);
      if (first === -2.0) { cycleNums.push(dv.getFloat32(pos + 4, true)); cycles.push(cur); cur = []; pos += recBytes; continue; }
      if (first === -100.0) { pos += recBytes; endedCleanly = true; break; }
      var row = new Array(nsig);
      for (var k = 0; k < nsig; k++) row[k] = dv.getFloat32(pos + 4 * k, true); // raw float32 values (exact as doubles)
      cur.push(row); pos += recBytes;
    }
    if (cur.length) { cycles.push(cur); cycleNums.push(cycles.length); }
    if (!endedCleanly) warnings.push('End-of-data marker not found: the file may be truncated or still open; all readable records were converted.');

    // Method log trailer
    var log = [];
    while (pos + 20 <= end) {
      var seg = u8[pos], typ = u8[pos + 1];
      var p1 = dv.getFloat32(pos + 2, true), p2 = dv.getFloat32(pos + 6, true), p3 = dv.getFloat32(pos + 10, true), ts = dv.getUint32(pos + 16, true);
      log.push([seg, orgMethod[seg] || (SEG_TYPES[typ] || ('Type 0x' + typ.toString(16))), r6(p1), r6(p2), r6(p3), ts > 1e8 ? fmtTime(ts) : '']);
      pos += 20;
    }

    // Which method segments belong to which cycle (split at "Mark end of cycle")
    var segsByCycle = [], acc = [], segNums = Object.keys(orgMethod).map(Number).sort(function (a, b) { return a - b; });
    segNums.forEach(function (n) { var d = orgMethod[n]; if (/mark end of cycle/i.test(d)) { segsByCycle.push(acc); acc = []; } else if (!/^(event state|sampling interval)/i.test(d)) acc.push(d); });
    if (acc.length) segsByCycle.push(acc);

    // Build steps
    var hfIdx = -1; sigs.forEach(function (sg, i) { if (hfIdx < 0 && /^heat flow/i.test(sg.name) && /mW/i.test(sg.unit)) hfIdx = i; });
    var headers = [], units = [];
    sigs.forEach(function (sg, i) {
      headers.push(sg.name); units.push(sg.unit);
      if (i === hfIdx && sizeMg) { headers.push(sg.name + ' (Normalized)'); units.push('W/g'); }
    });
    var steps = cycles.map(function (rows, ci) {
      // rawRows: unrounded (used for TRIOS-exact rounding); rows: rounded to 6 dp for display
      var rawRows = rows.map(function (r) {
        if (hfIdx < 0 || !sizeMg) return r;
        var o = r.slice(0, hfIdx + 1); o.push(r[hfIdx] / sizeMg); return o.concat(r.slice(hfIdx + 1));
      });
      var out = rawRows.map(function (r) { return r.map(r6); });
      var desc = segsByCycle[ci] ? segsByCycle[ci].join('; ') : '';
      return { name: 'Step ' + (ci + 1), headers: headers.slice(), units: units.slice(), rows: out, rawRows: rawRows, description: desc };
    }).filter(function (s) { return s.rows.length; });

    steps.forEach(function (s) { if (s.description) notes.push(s.name + ': ' + s.description); });
    var extraSheets = [];
    if (log.length) extraSheets.push({ name: 'Method log', aoa: [['Segment', 'Description', 'Param 1', 'Param 2', 'Param 3', 'Completed at']].concat(log) });

    return { format: 'TA Q-series binary', delimiter: null, meta: meta, steps: steps, notes: notes, warnings: warnings, binary: false, extraSheets: extraSheets, signals: sigs, sizeMg: sizeMg };
  }

  // ---------- TRIOS-export layout: reproduce exactly what TRIOS writes when exporting a .001 to text ----------
  // Round half-up on the shortest decimal representation (TRIOS behaviour), strip trailing zeros, no negative zero.
  function roundHalfUp(x, nd) {
    if (typeof x !== 'number' || !isFinite(x)) return x;
    var neg = x < 0, s = String(Math.abs(x));
    if (/e/i.test(s)) s = Math.abs(x).toFixed(20);
    var parts = s.split('.'), ip = parts[0], fp = parts[1] || '';
    while (fp.length <= nd) fp += '0';
    var keep = fp.slice(0, nd), next = fp.charAt(nd);
    var digits = (ip + keep).split('').map(Number);
    if (next >= '5') { var i = digits.length - 1; while (i >= 0) { if (digits[i] === 9) { digits[i] = 0; i--; } else { digits[i]++; break; } } if (i < 0) digits.unshift(1); }
    var str = digits.join(''); var intPart = str.slice(0, str.length - nd) || '0', frac = str.slice(str.length - nd);
    var out = nd ? intPart + '.' + frac : intPart;
    out = out.replace(/^0+(?=\d)/, '');
    if (out.indexOf('.') >= 0) out = out.replace(/0+$/, '').replace(/\.$/, '');
    var v = parseFloat(out);
    return (neg && v !== 0) ? -v : v;
  }
  function ddmmyyyy(s) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? m[3] + '/' + m[2] + '/' + m[1] : s; }

  // Metadata rows exactly as TRIOS's text export lists them for a Q-series file.
  function triosMeta(parsed, fileName) {
    var base = String(fileName || '').replace(/\.[^.]+$/, '');
    var m = {}; parsed.meta.forEach(function (kv) { if (!(kv[0] in m)) m[kv[0]] = kv[1]; });
    var rows = [['Filename', base], ['Instrument name', ''], ['Operator', m.Operator || ''], ['rundate', ''], ['Sample name', m.Sample || '']];
    var lastKey = null;
    parsed.meta.forEach(function (kv) {
      var k = kv[0], v = kv[1];
      if (v === '' || v == null) return; // TRIOS drops empty fields (Text, MacroFile, Notes...)
      if (k === 'VERSION' && /^\d+(\.\d+)?$/.test(v)) v = String(parseFloat(v));
      if (k === 'Date') v = ddmmyyyy(v);
      if (k === lastKey) rows.push([v, '']); else rows.push([k, v]);
      lastKey = k;
    });
    return rows;
  }

  // Data columns as TRIOS exports them: Time, Temperature, then the primary signal (normalized heat flow for DSC).
  function triosSteps(parsed) {
    var h = parsed.steps.length ? parsed.steps[0].headers : [], u = parsed.steps.length ? parsed.steps[0].units : [];
    var iT = h.indexOf('Time'), iTemp = h.indexOf('Temperature');
    var iHF = -1; h.forEach(function (x, i) { if (iHF < 0 && /\(Normalized\)$/.test(x)) iHF = i; });
    if (iHF < 0) h.forEach(function (x, i) { if (iHF < 0 && /^heat flow$/i.test(x)) iHF = i; });
    if (iT < 0 || iTemp < 0 || iHF < 0) return null; // unknown instrument: caller falls back to the full layout
    var cols = [iT, iTemp, iHF], nd = [2, 2, 3];
    return parsed.steps.map(function (s) {
      return { name: s.name, headers: cols.map(function (i) { return h[i]; }), units: cols.map(function (i) { return u[i]; }),
        rows: (s.rawRows || s.rows).map(function (r) { return cols.map(function (i, k) { return roundHalfUp(r[i], nd[k]); }); }) };
    });
  }

  function triosLayout(parsed, fileName) {
    var steps = triosSteps(parsed); if (!steps) return null;
    return { format: parsed.format + ' → TRIOS export layout', meta: triosMeta(parsed, fileName), steps: steps, notes: [], warnings: parsed.warnings.slice(), binary: false, extraSheets: [], trios: true };
  }

  // Byte-compatible with TRIOS "Export > Text file (CSV)" for a Q-series file.
  function triosCsv(layout) {
    var out = [];
    layout.meta.forEach(function (kv) { out.push(kv[0] + ',' + kv[1] + ','); });
    layout.steps.forEach(function (s, si) {
      if (si > 0) out.push(',,');
      out.push('[step],,'); out.push(s.name + ',,'); out.push(s.headers.join(',')); out.push(s.units.join(','));
      s.rows.forEach(function (r) { out.push(r.map(function (v) { return v === null || v === undefined ? '' : String(v); }).join(',')); });
    });
    return out.join('\r\n') + '\r\n';
  }

  var api = { detect: detect, parse: parse, triosLayout: triosLayout, triosCsv: triosCsv, roundHalfUp: roundHalfUp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TA001 = api;
})(typeof self !== 'undefined' ? self : this);
