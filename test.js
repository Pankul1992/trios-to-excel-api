// Smoke tests: start the app on a random port and hit every endpoint. Run: npm test
const app = require('./server.js');
const fs = require('fs'); const path = require('path'); const assert = require('assert');
const XLSX = require('xlsx');
const S = p => path.join(__dirname, 'samples', p);

(async () => {
  const srv = app.listen(0); const base = `http://127.0.0.1:${srv.address().port}`;
  let n = 0; const ok = m => { n++; console.log('  ✓', m); };
  try {
    let r = await fetch(base + '/health'); assert.equal((await r.json()).ok, true); ok('GET /health');

    const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(S('sample_rheology.txt'))]), 'sample_rheology.txt');
    r = await fetch(base + '/convert?unitsMode=inline&combined=1', { method: 'POST', body: fd });
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-steps'), '3');
    let wb = XLSX.read(Buffer.from(await r.arrayBuffer()));
    assert.deepEqual(wb.SheetNames, ['File info', 'Conditioning - 1', 'Flow sweep - 1', 'Frequency sweep - 1', 'All steps']);
    assert.equal(XLSX.utils.sheet_to_json(wb.Sheets['Flow sweep - 1'], { header: 1 })[0][1], 'Shear rate (1/s)'); ok('POST /convert multipart (inline units, combined)');

    r = await fetch(base + '/convert', { method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-Filename': 'dsc.txt' }, body: fs.readFileSync(S('sample_dsc.txt')) });
    assert.equal(r.status, 200); assert.equal(r.headers.get('x-encoding'), 'UTF-16 LE'); assert.match(r.headers.get('content-disposition'), /dsc\.xlsx/);
    wb = XLSX.read(Buffer.from(await r.arrayBuffer())); assert.equal(wb.SheetNames.length, 3); ok('POST /convert raw body (UTF-16)');

    const fd2 = new FormData(); fd2.append('file', new Blob([fs.readFileSync(S('sample_tga.csv'))]), 'sample_tga.csv');
    r = await fetch(base + '/convert/json?maxRows=3', { method: 'POST', body: fd2 }); const j = await r.json();
    assert.equal(j.steps.length, 1); assert.equal(j.steps[0].rowCount, 200); assert.equal(j.steps[0].rows.length, 3); assert.equal(j.metadata['Sample name'], 'Carbon black, batch 7'); ok('POST /convert/json');

    const fd3 = new FormData(); for (const f of ['sample_rheology.txt', 'sample_dsc.txt', 'sample_tga.csv']) fd3.append('files', new Blob([fs.readFileSync(S(f))]), f);
    r = await fetch(base + '/convert/batch', { method: 'POST', body: fd3 }); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/zip');
    const zipBuf = Buffer.from(await r.arrayBuffer()); assert.equal(zipBuf.subarray(0, 2).toString(), 'PK'); assert.ok(zipBuf.length > 10000); ok('POST /convert/batch -> zip');

    const qPath = path.join(__dirname, 'samples', 'PEEK sample.001');
    if (!fs.existsSync(qPath)) { console.log('  - (Q-series .001 tests skipped: samples/PEEK sample.001 not present in this checkout)'); }
    else {
    const q = fs.readFileSync(qPath);
    const fdq = new FormData(); fdq.append('file', new Blob([q]), 'PEEK sample.001');
    r = await fetch(base + '/convert', { method: 'POST', body: fdq }); assert.equal(r.status, 200); assert.equal(r.headers.get('x-steps'), '4');
    wb = XLSX.read(Buffer.from(await r.arrayBuffer())); assert.equal(wb.SheetNames.length, 1); const a1 = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 }); assert.deepEqual(a1[64], ['[step]']); assert.deepEqual(a1[68], [0, 30.04, -0.016]); ok('POST /convert with Q-series .001 -> single sheet, TRIOS layout');
    const fdq2 = new FormData(); fdq2.append('file', new Blob([q]), 'PEEK 450G VPB4884 NONFRAC.001');
    r = await fetch(base + '/convert?format=csv', { method: 'POST', body: fdq2 }); assert.equal(r.status, 200);
    const csv = await r.text(); assert.strictEqual(csv, fs.readFileSync(path.join(__dirname, 'samples', 'PEEK sample - TRIOS export.csv'), 'utf8')); ok('?format=csv is byte-identical to the TRIOS export');
    const fdq3 = new FormData(); fdq3.append('file', new Blob([q]), 'x.001');
    r = await fetch(base + '/convert?layout=full', { method: 'POST', body: fdq3 }); wb = XLSX.read(Buffer.from(await r.arrayBuffer())); assert.deepEqual(wb.SheetNames, ['File info', 'Step 1', 'Step 2', 'Step 3', 'Step 4', 'Method log']); ok('layout=full gives all signals + method log');
    }
    r = await fetch(base + '/convert', { method: 'POST' }); assert.equal(r.status, 400); ok('400 on empty request');
    const fd4 = new FormData(); fd4.append('file', new Blob(['hello\nworld']), 'x.txt');
    r = await fetch(base + '/convert?strict=1', { method: 'POST', body: fd4 }); assert.equal(r.status, 422); ok('422 on non-TRIOS file with strict=1');
    console.log(`\n${n} passed`);
  } catch (e) { console.error('✗ FAILED:', e); process.exitCode = 1; } finally { srv.close(); }
})();
