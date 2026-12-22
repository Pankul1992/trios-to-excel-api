'use strict';
// TRIOS -> Excel conversion API
// POST /convert         multipart (field "file") or raw text body  -> .xlsx download   (?format=csv -> TRIOS-format CSV for .001 input)
// POST /convert/json    same input                                   -> parsed JSON (metadata + steps)
// POST /convert/batch   multipart (field "files", many)              -> .zip of .xlsx files
// GET  /health
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const XLSX = require('xlsx');
const archiver = require('archiver');
const path = require('path');
const C = require('./convert.js');

const PORT = process.env.PORT || 8080;
const MAX_MB = parseInt(process.env.MAX_UPLOAD_MB || '100', 10);
const API_KEY = process.env.API_KEY || ''; // optional: if set, clients must send X-API-Key

const app = express();
app.disable('x-powered-by');
app.use(cors());
app.use(express.raw({ type: ['text/*', 'application/octet-stream', 'application/csv'], limit: MAX_MB + 'mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_MB * 1024 * 1024, files: 50 } });

app.use((req, res, next) => {
  if (!API_KEY || req.path === '/health' || req.path === '/') return next();
  const k = req.get('x-api-key') || (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (k !== API_KEY) return res.status(401).json({ error: 'Invalid or missing API key' });
  next();
});

function options(req) {
  const q = Object.assign({}, req.query, req.body && !Buffer.isBuffer(req.body) ? req.body : {});
  const unitsMode = ['row', 'inline', 'none'].includes(q.unitsMode) ? q.unitsMode : 'row';
  const combined = /^(1|true|yes)$/i.test(String(q.combined || ''));
  const layout = q.layout === 'full' ? 'full' : 'trios';   // Q-series .001 files: TRIOS export layout (default) or all signals
  const sheets = q.sheets === 'multi' ? 'multi' : 'single'; // TRIOS layout: one sheet like the CSV (default) or one per step
  return { unitsMode, combined, layout, sheets };
}

function inputBytes(req) {
  if (req.file) return { bytes: new Uint8Array(req.file.buffer), name: req.file.originalname || 'export.txt' };
  if (Buffer.isBuffer(req.body) && req.body.length) return { bytes: new Uint8Array(req.body), name: req.get('x-filename') || 'export.txt' };
  return null;
}

function outName(name) { return path.basename(name).replace(/\.[^.]+$/, '') + '.xlsx'; }
function toXlsxBuffer(wb) { return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer', compression: true }); }

app.get('/', (req, res) => res.json({ service: 'trios-to-excel', endpoints: ['POST /convert', 'POST /convert/json', 'POST /convert/batch', 'GET /health'], docs: 'See README.md' }));
app.get('/health', (req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.post('/convert', upload.single('file'), (req, res) => {
  const inp = inputBytes(req);
  if (!inp) return res.status(400).json({ error: 'No file. Send multipart form-data with field "file", or the raw text as the request body.' });
  const o = options(req);
  const r = C.convertBytes(inp.bytes, Object.assign({ sourceName: inp.name }, o));
  if (!r.parsed.steps.length && /^(1|true|yes)$/i.test(String(req.query.strict || ''))) {
    return res.status(422).json({ error: 'No data tables found in file', encoding: r.encoding, metadataFields: r.parsed.meta.length });
  }
  if (String(req.query.format || '').toLowerCase() === 'csv') {
    const csv = C.toTriosCsv(r.parsed);
    if (!csv) return res.status(400).json({ error: 'CSV output is only available for Q-series .001 input in the TRIOS layout' });
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${outName(inp.name).replace(/\.xlsx$/, '.csv')}"` });
    return res.send(csv);
  }
  const buf = toXlsxBuffer(r.workbook);
  const name = outName(inp.name);
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'X-Steps': String(r.parsed.steps.length),
    'X-Rows': String(r.parsed.steps.reduce((a, s) => a + s.rows.length, 0)),
    'X-Encoding': r.encoding,
  });
  res.send(buf);
});

app.post('/convert/json', upload.single('file'), (req, res) => {
  const inp = inputBytes(req);
  if (!inp) return res.status(400).json({ error: 'No file. Send multipart form-data with field "file", or the raw text as the request body.' });
  const dec = C.decodeBytes(inp.bytes);
  const parsed = require('./parser.js').parse(dec.text);
  const maxRows = Math.max(0, parseInt(req.query.maxRows || '0', 10)) || 0;
  res.json({
    file: inp.name, encoding: dec.encoding, delimiter: parsed.delimiter === '\t' ? 'tab' : parsed.delimiter,
    metadata: Object.fromEntries(parsed.meta.filter(kv => kv[0]).map(kv => [kv[0], kv[1]])),
    steps: parsed.steps.map(s => ({ name: s.name, columns: s.headers, units: s.units, rowCount: s.rows.length, rows: maxRows ? s.rows.slice(0, maxRows) : s.rows })),
    notes: parsed.notes,
  });
});

app.post('/convert/batch', upload.array('files', 50), (req, res) => {
  if (!req.files || !req.files.length) return res.status(400).json({ error: 'No files. Send multipart form-data with one or more "files" fields.' });
  const o = options(req);
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="converted.zip"' });
  const zip = archiver('zip', { zlib: { level: 6 } });
  zip.on('error', err => { console.error(err); if (!res.headersSent) res.status(500).json({ error: err.message }); else res.end(); });
  zip.pipe(res);
  const used = new Set(); const summary = [];
  for (const f of req.files) {
    try {
      const r = C.convertBytes(new Uint8Array(f.buffer), Object.assign({ sourceName: f.originalname }, o));
      let name = outName(f.originalname), k = 2; while (used.has(name)) name = outName(f.originalname).replace(/\.xlsx$/, ` (${k++}).xlsx`); used.add(name);
      zip.append(toXlsxBuffer(r.workbook), { name });
      summary.push({ file: f.originalname, output: name, steps: r.parsed.steps.length, rows: r.parsed.steps.reduce((a, s) => a + s.rows.length, 0), encoding: r.encoding });
    } catch (e) { summary.push({ file: f.originalname, error: e.message }); }
  }
  zip.append(JSON.stringify(summary, null, 2), { name: 'summary.json' });
  zip.finalize();
});

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `File too large (limit ${MAX_MB} MB)` });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: `Body too large (limit ${MAX_MB} MB)` });
  console.error(err);
  res.status(500).json({ error: err && err.message || 'Internal error' });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`TRIOS -> Excel API listening on http://0.0.0.0:${PORT}  (POST /convert)`));
}
module.exports = app;
