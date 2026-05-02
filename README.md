# DR DICOM labeler

Web app for grading diabetic retinopathy on DICOM instances stored in [Orthanc](https://www.orthanc-server.com/). Labels are saved locally with Orthanc instance IDs and DICOM UIDs so you can join exports to files for training.

## Run

1. Start Orthanc (default REST `http://127.0.0.1:8042`).
2. From this directory:

```bash
npm install
npm run dev
```

3. Open **http://127.0.0.1:5173** (Vite proxies `/api` to the Node server on port **3847**).

## Configuration

Environment variables for the API process (`npm run dev` runs both Vite and the server; export these in the shell before `npm run dev`, or use a process manager):

| Variable | Default | Purpose |
|----------|---------|---------|
| `ORTHANC_URL` | `http://127.0.0.1:8042` | Orthanc REST base URL |
| `ORTHANC_USER` | empty | HTTP Basic user if Orthanc is secured |
| `ORTHANC_PASSWORD` | empty | HTTP Basic password |
| `PORT` | `3847` | API server port |
| `DATA_DIR` | `./data` | Where `labels.json` and `exports/` are written |
| `JSON_CACHE_TTL_MS` | `30000` | TTL for Orthanc JSON response cache |
| `PREVIEW_CACHE_TTL_MS` | `300000` | TTL for decoded preview image cache |
| `MAX_PREVIEW_CACHE_ITEMS` | `220` | Max in-memory preview images cached |
| `SERIES_PREWARM_DEFAULT_LIMIT` | `4` | How many instances to prewarm on series open |
| `SERIES_PREWARM_MAX_LIMIT` | `8` | Hard cap for prewarm limit |
| `ENABLE_STARTUP_PREWARM` | `true` | Enables startup background warmup |
| `STARTUP_PREWARM_STUDIES` | `4` | Number of latest studies to warm on app open |
| `MODEL_OUTPUT_ATTACHMENT` | `modelOutput` | Orthanc study attachment name (UserContentType key) |
| `LABELS_WITH_MODEL_FILENAME` | `labels_with_model.json` | Output file for **Compare to model** |
| `DEFAULT_MODEL_NAME` | empty | If set, prefer this model key inside the attachment JSON (e.g. `dr_promil`) |

## Keyboard

| Key | Action |
|-----|--------|
| `0`–`5` | Set DR grade |
| `j` / `k` or arrows | Previous / next instance in the strip |
| `[` / `]` | Previous / next frame (multi-frame instances) |
| `u` or `Ctrl+Z` | Undo last label change |
| `x` | Clear label for current instance |
| `r` | Refresh preview image |

## Label storage and export

- **Runtime state:** `data/labels.json` (merged updates; safe to back up).
- **Export:** **Export CSV / JSON** downloads a manifest plus writes timestamped copies under `data/exports/`.

CSV columns include `orthanc_instance_id`, `label`, `label_name`, UIDs, and Orthanc study/series IDs for joining to your pipeline.

## Production

```bash
npm run build
ORTHANC_URL=http://127.0.0.1:8042 PORT=3847 npm start
```

Then open **http://127.0.0.1:3847** (API serves the built UI from `dist/`).

## Jetson AGX Orin profile

For Jetson deployment, the UI rendering is browser GPU-accelerated automatically (WebGL/compositor). Orthanc preview decode is CPU-side, so practical speed gains come from cache/prefetch tuning.

Recommended API env:

```bash
JSON_CACHE_TTL_MS=45000
PREVIEW_CACHE_TTL_MS=600000
MAX_PREVIEW_CACHE_ITEMS=500
SERIES_PREWARM_DEFAULT_LIMIT=3
SERIES_PREWARM_MAX_LIMIT=6
ENABLE_STARTUP_PREWARM=true
STARTUP_PREWARM_STUDIES=3
```

If the system feels overloaded, reduce prewarm first (`SERIES_PREWARM_DEFAULT_LIMIT=2`, `STARTUP_PREWARM_STUDIES=2`) before reducing cache.

## Class IDs

| ID | Meaning |
|----|---------|
| 0 | No diabetic retinopathy |
| 1 | Mild |
| 2 | Moderate |
| 3 | Severe |
| 4 | Proliferative |
| 5 | Non gradeable |

Previews use Orthanc’s decoded PNG preview (`/instances/{id}/preview`). If an instance has no preview, check transfer syntax and Orthanc logs.

## Large study lists (e.g. 100+ studies)

The UI loads all study IDs immediately, then fetches study metadata in small batches (6 at a time) so Orthanc stays responsive. Up to **2000** studies are listed; larger archives show a toast. While metadata is still loading, the sidebar shows **Loading study details…**.

## Compare human labels to ML model (Orthanc `modelOutput`)

If studies store a JSON attachment (e.g. `modelOutput`) with per–SOP Instance UID predictions, use **Compare to model** in the header. The server:

1. Reads `data/labels.json` (unchanged).
2. For each labeled instance, loads `GET /studies/{studyId}/attachments/{name}/data` from Orthanc (base64 JSON as in your Python script).
3. Matches predictions using `sopInstanceUID` saved on each label row.
4. Writes **`data/labels_with_model.json`** with a `model` block per instance and a `summary` (accuracy = matched / compared when both human and model grades are known).

Optional: set `DEFAULT_MODEL_NAME=dr_promil` if multiple models exist in the attachment.

**Details, 404 troubleshooting, and output schema:** see [README-MODEL-OUTPUT.md](./README-MODEL-OUTPUT.md).
