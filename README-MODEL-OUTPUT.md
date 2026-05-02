# Model output vs human labels (`labels_with_model.json`)

This document explains **what the “Compare to model” feature does**, how to read **`data/labels_with_model.json`**, and why you sometimes see **`attachment_fetch_failed` / HTTP 404**.

## What the application does

1. **`data/labels.json`** (unchanged)  
   Holds your manual DR grades per Orthanc **instance** (`label` 0–5), plus `studyId`, `seriesId`, `sopInstanceUID`, etc.

2. **“Compare to model”** (header button)  
   Calls `POST /api/labels/enrich-with-model` on the labeler API. The server:
   - Reads `labels.json`.
   - For each **Orthanc study ID** (`studyId` on each row), requests the study attachment from Orthanc:
     - Default: `GET /studies/{studyId}/attachments/modelOutput/data`
   - The body is **base64-encoded JSON** (same idea as your Python script: `base64.b64decode` then `json.loads`).
   - For each labeled instance, it looks up the **per-image** prediction using **`sopInstanceUID`** inside that JSON (series UID → model name → predictions map).
   - Maps model strings / numeric keys to grades **0–5** to match your labeler scale.
   - Writes a **new file** (default): **`data/labels_with_model.json`**.  
     **`labels.json` is never modified.**

3. **Accuracy in `summary`**  
   - **`compared`**: instances where both a human `label` and a **`normalizedGrade`** from the model exist.  
   - **`matched`**: those where human grade equals model grade.  
   - **`accuracy`**: `matched / compared` (or `null` if `compared` is 0).

## Why you see `attachment_fetch_failed` with status 404 (example lines 65–70)

Example from `labels_with_model.json`:

```json
"model": {
  "error": "attachment_fetch_failed",
  "status": 404,
  "detail": "... \"Uri\" : \"/studies/01aae957-.../attachments/modelOutput/data\" ...",
  "matchesHuman": null
}
```

**Meaning:** Orthanc answered **404 Not Found** for that URL. So for study `01aae957-2f683a6b-9364bf62-c2f44be8-4dc85eb4` there is **no stored attachment** named `modelOutput`.

Important distinction:

- In `orthanc.json`, **`UserContentType`** entries (e.g. `"modelOutput": [1026, "application/json"]`) only declare that Orthanc **may** store JSON under that user content type key when something **uploads** it. They do **not** create the attachment by themselves.
- Your ML pipeline (or another tool) must **attach** the model JSON to each study. If that step was never run for a study—or used a **different** attachment name—you get **404** for `modelOutput`.

In your file, **`summary.studiesWithMissingAttachment`** lists every study ID where this happened (e.g. four studies). Rows tied to those studies will show the same `attachment_fetch_failed` block until the attachment exists on Orthanc.

### How to confirm on Orthanc

- List attachments for a study (Orthanc REST / UI): check whether `modelOutput` (or another key you use) is present.
- If the model writes **`existingModelOutput`** instead of **`modelOutput`**, configure the labeler API with  
  `MODEL_OUTPUT_ATTACHMENT=existingModelOutput`  
  or call the API with body `{ "attachmentName": "existingModelOutput" }` (if you expose that from the UI later).

### Fix on the data / pipeline side

1. Run the process that **uploads** model JSON to each study as the attachment name you expect (`modelOutput` by default).
2. Or change **`MODEL_OUTPUT_ATTACHMENT`** / attachment name in the enrich request to match what is actually stored.

## Output file layout (`labels_with_model.json`)

| Field | Purpose |
|--------|--------|
| `source` | Provenance: merged from `labels.json` + Orthanc attachment |
| `attachmentName` | Which attachment key was requested (default `modelOutput`) |
| `preferredModelName` | If set, which model block inside the JSON is preferred (e.g. `dr_promil`) |
| `summary` | Counts, accuracy, studies missing attachment, etc. |
| `labels` | Same keys as `labels.json`, plus a **`model`** object per row |
| `mismatches` | Human vs model disagreements (where both grades were available) |

### `model` object when things work

Includes fields such as: `modelName`, `rawLabel`, `normalizedGrade`, `overallResultLabel`, `overallResultKey`, `matchesHuman`.

### `model` object when things fail

- **`attachment_fetch_failed`**: Orthanc returned an error (often **404** = no attachment).
- **`no_prediction_for_sop`**: Attachment loaded, but no entry for that **`sopInstanceUID`**.
- **`no_study_or_sop`**: Label row missing `studyId` or `sopInstanceUID`.

## Configuration (environment)

| Variable | Default | Purpose |
|----------|---------|--------|
| `MODEL_OUTPUT_ATTACHMENT` | `modelOutput` | Orthanc study attachment name |
| `LABELS_WITH_MODEL_FILENAME` | `labels_with_model.json` | Output path under `DATA_DIR` |
| `DEFAULT_MODEL_NAME` | (empty) | Prefer this model key inside the JSON (e.g. `dr_promil`) |

These can be set in `docker/.env.jetson` (or your process manager) for the **Node labeler API** process.

## API (for scripts)

```http
POST /api/labels/enrich-with-model
Content-Type: application/json

{
  "attachmentName": "modelOutput",
  "modelName": "dr_promil"
}
```

Both fields are optional; defaults come from environment.

Response includes `summary` and a sample of `mismatches`; the full enriched document is written to disk at `outputPath`.

## Relation to your Python script

Your script resolves **Study Instance UID** via `/tools/lookup`, then uses the Orthanc **internal study ID** to fetch the attachment.  
The labeler already stores that **internal study ID** in each label as **`studyId`**, so the enrich step does not need `/tools/lookup` for normal rows.

If you ever have labels **without** `studyId`, fix that in the labeling app or re-export labels after a version that always persists `studyId`.
