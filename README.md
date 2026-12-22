# TRIOS → Excel API

Converts TA Instruments data — **native Q-series data files** (`.001`, `.002`… from DSC Q100/Q2000, TGA Q500 etc.) and
**TRIOS text exports** (`.txt` / `.csv`; tab, comma or semicolon delimited; UTF-8 / UTF-16 / Windows-1252) — into `.xlsx` workbooks: a *File info* sheet with all metadata, then one
sheet per `[step]` with headers, optional units row, numbers stored as real numbers, frozen header and autofilter.

> Native `.tri` files are encrypted and cannot be converted by anything outside TRIOS.
> Export first: **File → Export → Text file** (or *Multiple files* for a batch).

## Run locally (Node 18+)

```bash
npm install
npm start            # → http://localhost:8080
npm test             # smoke tests against every endpoint
```

Docker:

```bash
docker build -t trios-api .
docker run -p 8080:8080 trios-api
```

## Deploy for free on Render (no credit card)

1. Put this folder in a GitHub repository (public or private).
2. Sign in at https://render.com → **New +** → **Blueprint** → select the repo. `render.yaml` sets everything up.
   (Or **New + → Web Service**, choose the repo, Runtime **Docker**, Instance type **Free**.)
3. After the first build (~2 min) you get a URL like `https://trios-to-excel-api.onrender.com`.

Free-tier notes: the service sleeps after 15 min idle and takes ~1 min to wake on the next request, and the
free instance has 512 MB RAM (fine for exports up to tens of MB). For an always-on service, upgrade the instance.

Optional: set the env var `API_KEY` on Render (or uncomment it in `render.yaml`) and every request must then
carry `X-API-Key: <key>` (or `Authorization: Bearer <key>`).

## Endpoints

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/health` | – | `{"ok":true}` |
| POST | `/convert` | multipart field **file**, or raw text body | `.xlsx` download |
| POST | `/convert/json` | same as above | JSON: metadata, steps, columns, units, rows |
| POST | `/convert/batch` | multipart, repeated field **files** (≤50) | `.zip` of `.xlsx` files + `summary.json` |

Query parameters (for `/convert` and `/convert/batch`):

| Param | Values | Default | Meaning |
|---|---|---|---|
| `unitsMode` | `row` · `inline` · `none` | `row` | units as a 2nd header row, folded into header text (`Viscosity (Pa.s)`), or dropped |
| `combined` | `1` / `0` | `0` | add an **All steps** sheet with every step stacked and a `Step` column |
| `strict` | `1` / `0` | `0` | `/convert` only: return **422** instead of a metadata-only workbook when no data tables are found |
| `layout` | `trios` · `full` | `trios` | Q-series `.001` input: TRIOS export layout (Time, Temperature, normalized heat flow, TRIOS rounding) or all signals at full precision + Method log |
| `sheets` | `single` · `multi` | `single` | TRIOS layout: one sheet laid out like the TRIOS CSV, or one sheet per step + File info |
| `format` | `xlsx` · `csv` | `xlsx` | `/convert` only: `csv` returns the TRIOS-format text export (byte-identical to TRIOS's own) for `.001` input |

`/convert/json` accepts `maxRows=N` to truncate the rows per step (useful for previews).

Response headers on `/convert`: `X-Steps`, `X-Rows`, `X-Encoding`, and `Content-Disposition` with `<input name>.xlsx`.

## Examples

```bash
BASE=http://localhost:8080        # or https://<your-service>.onrender.com

# Convert one file
curl -F "file=@samples/sample_rheology.txt" "$BASE/convert?unitsMode=inline&combined=1" -o result.xlsx

# Raw body (e.g. from a script that already has the text)
curl -H "Content-Type: text/plain" -H "X-Filename: run42.txt" --data-binary @samples/sample_dsc.txt "$BASE/convert" -o run42.xlsx

# Inspect what the parser found, first 5 rows per step
curl -F "file=@samples/sample_tga.csv" "$BASE/convert/json?maxRows=5"

# Batch
curl -F "files=@a.txt" -F "files=@b.txt" -F "files=@c.csv" "$BASE/convert/batch" -o converted.zip

# With an API key
curl -H "X-API-Key: $API_KEY" -F "file=@a.txt" "$BASE/convert" -o a.xlsx
```

Python:

```python
import requests
r = requests.post("http://localhost:8080/convert", files={"file": open("run42.txt", "rb")}, params={"unitsMode": "inline"})
r.raise_for_status()
open("run42.xlsx", "wb").write(r.content)
print(r.headers["X-Steps"], "steps,", r.headers["X-Rows"], "rows")
```

JavaScript (browser or Node 18+):

```js
const fd = new FormData(); fd.append("file", fileInput.files[0]);
const res = await fetch("http://localhost:8080/convert?combined=1", { method: "POST", body: fd });
const blob = await res.blob();   // save or open
```

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | listen port |
| `MAX_UPLOAD_MB` | `100` | per-file / body size limit |
| `API_KEY` | *(unset)* | if set, required on every request except `/health` |

## Files

- `server.js` – Express API
- `parser.js` – TRIOS text-export parser (also used by the offline HTML tool)
- `convert.js` – encoding detection + workbook builder
- `test.js` – endpoint smoke tests (`npm test`)
- `samples/` – synthetic TRIOS-style exports for testing
- `Dockerfile`, `render.yaml` – deployment
