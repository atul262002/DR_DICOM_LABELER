/**
 * Proxies Orthanc, persists labels to disk, exports training manifests.
 * Configure with ORTHANC_URL, ORTHANC_USER, ORTHANC_PASSWORD, PORT, DATA_DIR.
 */
import cors from "cors";
import express from "express";
import fs from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const LABELS_PATH = path.join(DATA_DIR, "labels.json");
const LABELS_WITH_MODEL_PATH = path.join(DATA_DIR, process.env.LABELS_WITH_MODEL_FILENAME || "labels_with_model.json");
const MODEL_OUTPUT_ATTACHMENT = process.env.MODEL_OUTPUT_ATTACHMENT || "modelOutput";
const EXPORTS_DIR = path.join(DATA_DIR, "exports");

const ORTHANC_URL = (process.env.ORTHANC_URL || "http://10.194.179.255:8042").replace(/\/$/, "");
const ORTHANC_USER = process.env.ORTHANC_USER || "";
const ORTHANC_PASSWORD = process.env.ORTHANC_PASSWORD || "";
const JSON_CACHE_TTL_MS = Number(process.env.JSON_CACHE_TTL_MS || 30_000);
const PREVIEW_CACHE_TTL_MS = Number(process.env.PREVIEW_CACHE_TTL_MS || 5 * 60_000);
const MAX_PREVIEW_CACHE_ITEMS = Number(process.env.MAX_PREVIEW_CACHE_ITEMS || 220);
const ENABLE_STARTUP_PREWARM = String(process.env.ENABLE_STARTUP_PREWARM || "true") !== "false";
const STARTUP_PREWARM_STUDIES = Number(process.env.STARTUP_PREWARM_STUDIES || 4);
const SERIES_PREWARM_DEFAULT_LIMIT = Number(process.env.SERIES_PREWARM_DEFAULT_LIMIT || 4);
const SERIES_PREWARM_MAX_LIMIT = Number(process.env.SERIES_PREWARM_MAX_LIMIT || 8);

const DR_CLASSES = [
  { id: 0, name: "No_Diabetic_Retinopathy", short: "No DR" },
  { id: 1, name: "Mild_Diabetic_Retinopathy", short: "Mild" },
  { id: 2, name: "Moderate_Diabetic_Retinopathy", short: "Moderate" },
  { id: 3, name: "Severe_Diabetic_Retinopathy", short: "Severe" },
  { id: 4, name: "Proliferative_Diabetic_Retinopathy", short: "PDR" },
  { id: 5, name: "Non_Gradeable", short: "NG" },
];

function orthancAuthHeader() {
  if (!ORTHANC_USER) return {};
  const token = Buffer.from(`${ORTHANC_USER}:${ORTHANC_PASSWORD}`).toString("base64");
  return { Authorization: `Basic ${token}` };
}

const jsonCache = new Map();
const previewCache = new Map();
const jsonInFlight = new Map();
const previewInFlight = new Map();

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(map, key, value, ttlMs, maxItems = Infinity) {
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
  if (map.size > maxItems) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
}

async function orthancFetch(urlPath, opts = {}) {
  const url = `${ORTHANC_URL}${urlPath.startsWith("/") ? urlPath : `/${urlPath}`}`;
  const res = await fetch(url, {
    ...opts,
    headers: {
      ...orthancAuthHeader(),
      ...opts.headers,
    },
  });
  return res;
}

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(EXPORTS_DIR, { recursive: true });
}

async function readLabels() {
  await ensureDataDir();
  try {
    const raw = await fs.readFile(LABELS_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return {
      schemaVersion: 1,
      task: "diabetic_retinopathy_grade",
      classes: DR_CLASSES,
      labels: {},
      updatedAt: null,
    };
  }
}

async function writeLabels(doc) {
  await ensureDataDir();
  doc.updatedAt = new Date().toISOString();
  await fs.writeFile(LABELS_PATH, JSON.stringify(doc, null, 2), "utf8");
}

/** Map model text / numeric key to DR grade 0–5 (same scale as labeler). */
function normalizeDrGrade(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    const n = Math.round(val);
    if (n >= 0 && n <= 5) return n;
  }
  const s = String(val).toLowerCase();
  if (/\bno\s*(dr|diabetic)|non[- ]?dr\b|^0\b/.test(s)) return 0;
  if (/\bmild\b/.test(s)) return 1;
  if (/\bmoderate\b/.test(s)) return 2;
  if (/\bsevere\b/.test(s) && !/\bproliferative\b/.test(s)) return 3;
  if (/\bproliferative\b|\bpdr\b/.test(s)) return 4;
  if (/\bnon[- ]?gradeable|ungradable|ungradeable\b/.test(s)) return 5;
  const m = s.match(/\b([0-5])\b/);
  if (m) return Number(m[1]);
  return null;
}

async function fetchStudyModelAttachment(studyOrthancId, attachmentName) {
  const urlPath = `/studies/${encodeURIComponent(studyOrthancId)}/attachments/${encodeURIComponent(attachmentName)}/data`;
  const r = await orthancFetch(urlPath);
  if (!r.ok) {
    const t = await r.text();
    return { ok: false, status: r.status, detail: t || r.statusText };
  }
  const raw = Buffer.from(await r.arrayBuffer()).toString("utf8").trim();
  let jsonText;
  try {
    jsonText = Buffer.from(raw, "base64").toString("utf8");
  } catch {
    return { ok: false, error: "base64_decode_failed" };
  }
  try {
    return { ok: true, data: JSON.parse(jsonText) };
  } catch (e) {
    return { ok: false, error: "json_parse_failed", detail: String(e.message || e) };
  }
}

/**
 * Find per-image prediction in Orthanc modelOutput JSON (series UID -> model -> predictions).
 */
function findModelPredictionForInstance(attachmentRoot, sopInstanceUID, seriesInstanceUID, preferredModelName) {
  if (!attachmentRoot || typeof attachmentRoot !== "object" || !sopInstanceUID) return null;
  const seriesOrder = [];
  if (seriesInstanceUID && Object.prototype.hasOwnProperty.call(attachmentRoot, seriesInstanceUID)) {
    seriesOrder.push(seriesInstanceUID);
  }
  for (const k of Object.keys(attachmentRoot)) {
    if (!seriesOrder.includes(k)) seriesOrder.push(k);
  }
  for (const seriesUid of seriesOrder) {
    const models = attachmentRoot[seriesUid];
    if (!models || typeof models !== "object") continue;
    const entries = Object.entries(models);
    const sorted = preferredModelName
      ? [...entries].sort(([a]) => (a === preferredModelName ? -1 : 1))
      : entries;
    for (const [modelName, predictions] of sorted) {
      if (preferredModelName && modelName !== preferredModelName) continue;
      if (!predictions || typeof predictions !== "object") continue;
      const per = predictions[sopInstanceUID];
      if (per !== undefined && per !== null) {
        return {
          seriesInstanceUID: seriesUid,
          modelName,
          rawLabel: per,
          overallResultLabel: predictions.overall_result_label,
          overallResultKey: predictions.overall_result_key,
        };
      }
    }
  }
  return null;
}

/**
 * Instances where doctor label (labels.json) disagrees with modelOutput (same rules as enrich).
 */
async function collectDoctorModelDisagreements(labels, attachmentName, preferredModelName) {
  const studyCache = new Map();
  const items = [];
  for (const [instanceId, rec] of Object.entries(labels)) {
    if (!rec || rec.label === undefined || rec.label === null) continue;
    const human = Number(rec.label);
    if (!Number.isFinite(human)) continue;
    const studyId = rec.studyId;
    const sop = rec.sopInstanceUID ? String(rec.sopInstanceUID) : "";
    const seriesUid = rec.seriesInstanceUID ? String(rec.seriesInstanceUID) : "";
    if (!studyId || !sop) continue;

    if (!studyCache.has(studyId)) {
      studyCache.set(studyId, await fetchStudyModelAttachment(studyId, attachmentName));
    }
    const attachMeta = studyCache.get(studyId);
    if (!attachMeta.ok) continue;

    const pred = findModelPredictionForInstance(attachMeta.data, sop, seriesUid, preferredModelName);
    if (!pred) continue;
    const modelGrade = normalizeDrGrade(pred.rawLabel);
    if (modelGrade === null) continue;
    if (modelGrade === human) continue;

    items.push({
      instanceId,
      studyId,
      seriesId: rec.seriesId ?? "",
      patientId: rec.patientId ?? "",
      studyInstanceUID: rec.studyInstanceUID ?? "",
      seriesInstanceUID: rec.seriesInstanceUID ?? "",
      sopInstanceUID: rec.sopInstanceUID ?? "",
      doctorLabel: human,
      modelGrade,
      modelRawLabel: pred.rawLabel,
      modelName: pred.modelName,
    });
  }
  items.sort((a, b) => a.studyId.localeCompare(b.studyId) || a.instanceId.localeCompare(b.instanceId));
  return items;
}

/**
 * For instances finalized by 2nd doctor (arbitration), compare Orthanc modelOutput to final label (ground truth).
 */
async function computeThirdDoctorVsModelAccuracy(labelsMap, attachmentName, preferredModelName) {
  const studyCache = new Map();
  let thirdDoctorFinalizedCount = 0;
  let comparedToModel = 0;
  let matchedModel = 0;
  let skippedMissingAttachment = 0;
  let skippedNoPrediction = 0;
  let skippedBadGrade = 0;

  for (const rec of Object.values(labelsMap)) {
    if (!rec || rec.groundTruthSource !== "third_doctor_arbitration") continue;
    thirdDoctorFinalizedCount++;

    const human = Number(rec.label);
    if (!Number.isFinite(human)) {
      skippedBadGrade++;
      continue;
    }
    const studyId = rec.studyId;
    const sop = rec.sopInstanceUID ? String(rec.sopInstanceUID) : "";
    const seriesUid = rec.seriesInstanceUID ? String(rec.seriesInstanceUID) : "";
    if (!studyId || !sop) {
      skippedNoPrediction++;
      continue;
    }

    if (!studyCache.has(studyId)) {
      studyCache.set(studyId, await fetchStudyModelAttachment(studyId, attachmentName));
    }
    const attachMeta = studyCache.get(studyId);
    if (!attachMeta.ok) {
      skippedMissingAttachment++;
      continue;
    }

    const pred = findModelPredictionForInstance(attachMeta.data, sop, seriesUid, preferredModelName);
    if (!pred) {
      skippedNoPrediction++;
      continue;
    }
    const modelGrade = normalizeDrGrade(pred.rawLabel);
    if (modelGrade === null) {
      skippedBadGrade++;
      continue;
    }

    comparedToModel++;
    if (modelGrade === human) matchedModel++;
  }

  return {
    thirdDoctorFinalizedCount,
    comparedToModel,
    matchedModel,
    accuracy: comparedToModel > 0 ? matchedModel / comparedToModel : null,
    skippedMissingAttachment,
    skippedNoPrediction,
    skippedBadGrade,
  };
}

const app = express();
app.use(cors());
app.use(express.json({ limit: "20mb" }));

const clientDist = path.join(ROOT, "dist");

/** Forward binary responses (preview, DICOM file, etc.) */
async function proxyBinary(req, res, orthancPath) {
  try {
    const cached = getCached(previewCache, orthancPath);
    if (cached) {
      res.setHeader("Content-Type", cached.contentType);
      res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=60");
      res.setHeader("X-Labeler-Cache", "HIT");
      return res.send(cached.buffer);
    }

    let inFlight = previewInFlight.get(orthancPath);
    if (!inFlight) {
      inFlight = (async () => {
        const r = await orthancFetch(orthancPath);
        if (!r.ok) {
          const text = await r.text();
          const err = new Error(text || r.statusText);
          err.statusCode = r.status;
          throw err;
        }
        const ct = r.headers.get("content-type") || "application/octet-stream";
        const buf = Buffer.from(await r.arrayBuffer());
        setCached(previewCache, orthancPath, { buffer: buf, contentType: ct }, PREVIEW_CACHE_TTL_MS, MAX_PREVIEW_CACHE_ITEMS);
        return { buf, ct };
      })();
      previewInFlight.set(orthancPath, inFlight);
    }
    const { buf, ct } = await inFlight;
    previewInFlight.delete(orthancPath);

    res.setHeader("Content-Type", ct);
    res.setHeader("Cache-Control", "public, max-age=300, stale-while-revalidate=60");
    res.setHeader("X-Labeler-Cache", "MISS");
    res.send(buf);
  } catch (e) {
    previewInFlight.delete(orthancPath);
    console.error(e);
    res.status(e.statusCode || 502).json({ error: "Orthanc unreachable", detail: String(e.message || e) });
  }
}

/** Forward JSON */
async function proxyJson(req, res, orthancPath) {
  try {
    const cached = getCached(jsonCache, orthancPath);
    if (cached) {
      res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=20");
      res.setHeader("X-Labeler-Cache", "HIT");
      return res.json(cached);
    }

    let inFlight = jsonInFlight.get(orthancPath);
    if (!inFlight) {
      inFlight = (async () => {
        const r = await orthancFetch(orthancPath);
        const text = await r.text();
        if (!r.ok) {
          const err = new Error(text || r.statusText);
          err.statusCode = r.status;
          throw err;
        }
        return text;
      })();
      jsonInFlight.set(orthancPath, inFlight);
    }

    const text = await inFlight;
    jsonInFlight.delete(orthancPath);
    try {
      const parsed = JSON.parse(text);
      setCached(jsonCache, orthancPath, parsed, JSON_CACHE_TTL_MS);
      res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=20");
      res.setHeader("X-Labeler-Cache", "MISS");
      res.json(parsed);
    } catch {
      res.type("text/plain").send(text);
    }
  } catch (e) {
    jsonInFlight.delete(orthancPath);
    console.error(e);
    res.status(e.statusCode || 502).json({ error: "Orthanc unreachable", detail: String(e.message || e) });
  }
}

app.get("/api/health", async (_req, res) => {
  try {
    const r = await orthancFetch("/system");
    const ok = r.ok;
    let system = null;
    if (ok) {
      try {
        system = await r.json();
      } catch {
        system = {};
      }
    }
    res.json({
      ok,
      orthancUrl: ORTHANC_URL,
      orthancReachable: ok,
      system,
    });
  } catch (e) {
    res.json({ ok: false, orthancReachable: false, error: String(e.message || e) });
  }
});

app.get("/api/schema/classes", (_req, res) => {
  res.json({ classes: DR_CLASSES });
});

app.get("/api/studies", (req, res) => proxyJson(req, res, "/studies"));
app.get("/api/studies/:id", (req, res) => proxyJson(req, res, `/studies/${encodeURIComponent(req.params.id)}`));
app.get("/api/series/:id", (req, res) => proxyJson(req, res, `/series/${encodeURIComponent(req.params.id)}`));
app.get("/api/instances/:id", (req, res) => proxyJson(req, res, `/instances/${encodeURIComponent(req.params.id)}`));
app.get("/api/instances/:id/simplified-tags", (req, res) =>
  proxyJson(req, res, `/instances/${encodeURIComponent(req.params.id)}/simplified-tags`)
);
app.get("/api/instances/:id/preview", (req, res) =>
  proxyBinary(req, res, `/instances/${encodeURIComponent(req.params.id)}/preview`)
);
app.get("/api/instances/:id/frames/:frame/preview", (req, res) =>
  proxyBinary(
    req,
    res,
    `/instances/${encodeURIComponent(req.params.id)}/frames/${encodeURIComponent(req.params.frame)}/preview`
  )
);

/**
 * Proactively warm study/series browsing:
 * - series metadata
 * - tags + preview for first N instances
 */
app.post("/api/prewarm/series/:id", async (req, res) => {
  const seriesId = encodeURIComponent(req.params.id);
  const limit = Math.max(1, Math.min(SERIES_PREWARM_MAX_LIMIT, Number(req.query.limit || SERIES_PREWARM_DEFAULT_LIMIT)));
  try {
    const seriesPath = `/series/${seriesId}`;
    let series = getCached(jsonCache, seriesPath);
    if (!series) {
      const sr = await orthancFetch(seriesPath);
      if (!sr.ok) {
        const text = await sr.text();
        return res.status(sr.status).type("text/plain").send(text || sr.statusText);
      }
      series = await sr.json();
      setCached(jsonCache, seriesPath, series, JSON_CACHE_TTL_MS);
    }
    const instances = Array.isArray(series?.Instances) ? series.Instances.slice(0, limit) : [];
    for (const instanceId of instances) {
      const iid = encodeURIComponent(instanceId);
      const tagsPath = `/instances/${iid}/simplified-tags`;
      const previewPath = `/instances/${iid}/preview`;
      if (!getCached(jsonCache, tagsPath)) {
        const tr = await orthancFetch(tagsPath);
        if (tr.ok) {
          const tags = await tr.json();
          setCached(jsonCache, tagsPath, tags, JSON_CACHE_TTL_MS);
        }
      }
      if (!getCached(previewCache, previewPath)) {
        const pr = await orthancFetch(previewPath);
        if (pr.ok) {
          const ct = pr.headers.get("content-type") || "application/octet-stream";
          const buf = Buffer.from(await pr.arrayBuffer());
          setCached(previewCache, previewPath, { buffer: buf, contentType: ct }, PREVIEW_CACHE_TTL_MS, MAX_PREVIEW_CACHE_ITEMS);
        }
      }
    }
    res.json({ ok: true, warmedInstances: instances.length, limit });
  } catch (e) {
    res.status(502).json({ error: "Prewarm failed", detail: String(e.message || e) });
  }
});

/**
 * Background warm-up for first app open:
 * - latest studies
 * - first series per study
 * - first N previews/tags per series
 */
app.post("/api/prewarm/startup", async (_req, res) => {
  res.status(202).json({ ok: true, started: true });
  if (!ENABLE_STARTUP_PREWARM) return;

  void (async () => {
    try {
      const studiesRes = await orthancFetch("/studies");
      if (!studiesRes.ok) return;
      const studies = await studiesRes.json();
      const latestStudyIds = Array.isArray(studies) ? studies.slice(-STARTUP_PREWARM_STUDIES).reverse() : [];

      for (const studyId of latestStudyIds) {
        const sid = encodeURIComponent(studyId);
        const studyPath = `/studies/${sid}`;
        let study = getCached(jsonCache, studyPath);
        if (!study) {
          const sr = await orthancFetch(studyPath);
          if (!sr.ok) continue;
          study = await sr.json();
          setCached(jsonCache, studyPath, study, JSON_CACHE_TTL_MS);
        }
        const firstSeriesId = Array.isArray(study?.Series) ? study.Series[0] : null;
        if (!firstSeriesId) continue;

        const seriesPath = `/series/${encodeURIComponent(firstSeriesId)}`;
        let series = getCached(jsonCache, seriesPath);
        if (!series) {
          const serRes = await orthancFetch(seriesPath);
          if (!serRes.ok) continue;
          series = await serRes.json();
          setCached(jsonCache, seriesPath, series, JSON_CACHE_TTL_MS);
        }
        const firstInstance = Array.isArray(series?.Instances) ? series.Instances[0] : null;
        if (!firstInstance) continue;
        const iid = encodeURIComponent(firstInstance);
        const tagsPath = `/instances/${iid}/simplified-tags`;
        const previewPath = `/instances/${iid}/preview`;
        if (!getCached(jsonCache, tagsPath)) {
          const tr = await orthancFetch(tagsPath);
          if (tr.ok) setCached(jsonCache, tagsPath, await tr.json(), JSON_CACHE_TTL_MS);
        }
        if (!getCached(previewCache, previewPath)) {
          const pr = await orthancFetch(previewPath);
          if (pr.ok) {
            const ct = pr.headers.get("content-type") || "application/octet-stream";
            const buf = Buffer.from(await pr.arrayBuffer());
            setCached(previewCache, previewPath, { buffer: buf, contentType: ct }, PREVIEW_CACHE_TTL_MS, MAX_PREVIEW_CACHE_ITEMS);
          }
        }
      }
    } catch {
      // best-effort warmup
    }
  })();
});

app.get("/api/labels", async (_req, res) => {
  const doc = await readLabels();
  res.json(doc);
});

/** Merge label updates: body = { [instanceId]: { label, studyId?, seriesId?, ... } } */
app.put("/api/labels", async (req, res) => {
  const doc = await readLabels();
  const patch = req.body;
  if (!patch || typeof patch !== "object") {
    return res.status(400).json({ error: "Expected JSON object of instanceId -> label record" });
  }
  for (const [instanceId, rec] of Object.entries(patch)) {
    if (rec == null) {
      delete doc.labels[instanceId];
      continue;
    }
    const prev = doc.labels[instanceId] || {};
    doc.labels[instanceId] = {
      ...prev,
      ...rec,
      instanceId,
      updatedAt: new Date().toISOString(),
    };
  }
  await writeLabels(doc);
  res.json(doc);
});

app.delete("/api/labels/:instanceId", async (req, res) => {
  const doc = await readLabels();
  delete doc.labels[req.params.instanceId];
  await writeLabels(doc);
  res.json(doc);
});

/**
 * List instances where doctor label (labels.json) disagrees with modelOutput on the study.
 */
app.get("/api/arbitration/queue", async (req, res) => {
  try {
    const doc = await readLabels();
    const labelMap = doc.labels && typeof doc.labels === "object" ? doc.labels : {};
    const attachmentName = process.env.MODEL_OUTPUT_ATTACHMENT || "modelOutput";
    const preferredModelName = process.env.DEFAULT_MODEL_NAME || "";
    const items = await collectDoctorModelDisagreements(labelMap, attachmentName, preferredModelName);
    res.json({ count: items.length, items });
  } catch (e) {
    console.error("arbitration queue error", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

/**
 * Accuracy of modelOutput vs final grade after 2nd-doctor arbitration (current labels for those instances).
 */
app.get("/api/arbitration/third-doctor-model-accuracy", async (req, res) => {
  try {
    const doc = await readLabels();
    const labelMap = doc.labels && typeof doc.labels === "object" ? doc.labels : {};
    const attachmentName = process.env.MODEL_OUTPUT_ATTACHMENT || "modelOutput";
    const preferredModelName = process.env.DEFAULT_MODEL_NAME || "";
    const stats = await computeThirdDoctorVsModelAccuracy(labelMap, attachmentName, preferredModelName);
    res.json(stats);
  } catch (e) {
    console.error("third-doctor model accuracy error", e);
    res.status(500).json({ error: String(e?.message || e) });
  }
});

/**
 * Copy labels.json + merge Orthanc study attachment modelOutput per instance.
 * Does not modify labels.json. Writes labels_with_model.json (or LABELS_WITH_MODEL_FILENAME).
 */
app.post("/api/labels/enrich-with-model", async (req, res) => {
  const preferredModelName =
    (req.body && typeof req.body.modelName === "string" && req.body.modelName.trim()) ||
    (process.env.DEFAULT_MODEL_NAME && String(process.env.DEFAULT_MODEL_NAME).trim()) ||
    null;
  const attachmentName =
    (req.body && typeof req.body.attachmentName === "string" && req.body.attachmentName.trim()) ||
    MODEL_OUTPUT_ATTACHMENT;

  const base = await readLabels();
  const labels = base.labels && typeof base.labels === "object" ? base.labels : {};
  const studyCache = new Map();

  const enrichedLabels = {};
  const mismatches = [];
  const missingAttachmentStudies = new Set();
  const missingPredictionInstances = [];

  let compared = 0;
  let matched = 0;

  for (const [instanceId, rec] of Object.entries(labels)) {
    if (!rec) continue;
    const human =
      rec.label !== undefined && rec.label !== null && String(rec.label) !== ""
        ? Number(rec.label)
        : null;
    const studyId = rec.studyId;
    const sop = rec.sopInstanceUID ? String(rec.sopInstanceUID) : "";
    const seriesUid = rec.seriesInstanceUID ? String(rec.seriesInstanceUID) : "";

    let attachment = null;
    let attachMeta = null;
    if (studyId) {
      if (!studyCache.has(studyId)) {
        const fetched = await fetchStudyModelAttachment(studyId, attachmentName);
        studyCache.set(studyId, fetched);
      }
      attachMeta = studyCache.get(studyId);
      if (attachMeta.ok) {
        attachment = attachMeta.data;
      } else {
        missingAttachmentStudies.add(studyId);
      }
    }

    const pred =
      attachment && sop
        ? findModelPredictionForInstance(attachment, sop, seriesUid, preferredModelName)
        : null;

    const modelGrade = pred != null ? normalizeDrGrade(pred.rawLabel) : null;
    const matchesHuman =
      modelGrade !== null && human !== null && Number.isFinite(human) ? modelGrade === human : null;

    if (modelGrade !== null && human !== null && Number.isFinite(human)) {
      compared += 1;
      if (matchesHuman) matched += 1;
      else {
        mismatches.push({
          instanceId,
          studyId: studyId ?? "",
          sopInstanceUID: sop,
          humanLabel: human,
          modelGrade,
          modelRaw: pred.rawLabel,
          modelName: pred.modelName,
        });
      }
    } else if (sop && studyId && attachMeta?.ok && pred == null) {
      missingPredictionInstances.push(instanceId);
    }

    enrichedLabels[instanceId] = {
      ...rec,
      model:
        pred != null
          ? {
              modelName: pred.modelName,
              seriesInstanceUID: pred.seriesInstanceUID,
              rawLabel: pred.rawLabel,
              normalizedGrade: modelGrade,
              overallResultLabel: pred.overallResultLabel ?? null,
              overallResultKey:
                pred.overallResultKey !== undefined && pred.overallResultKey !== null
                  ? normalizeDrGrade(pred.overallResultKey)
                  : null,
              matchesHuman,
            }
          : attachMeta && !attachMeta.ok
            ? {
                error: "attachment_fetch_failed",
                status: attachMeta.status,
                detail: attachMeta.detail || attachMeta.error || null,
                matchesHuman: null,
              }
            : {
                error: pred == null && attachMeta?.ok ? "no_prediction_for_sop" : "no_study_or_sop",
                matchesHuman: null,
              },
    };
  }

  const out = {
    schemaVersion: Number(base.schemaVersion) || 1,
    source: "labels.json + orthanc_model_attachment",
    attachmentName,
    preferredModelName,
    generatedAt: new Date().toISOString(),
    task: base.task,
    classes: base.classes || DR_CLASSES,
    summary: {
      labeledInstances: Object.keys(enrichedLabels).length,
      compared,
      matched,
      accuracy: compared > 0 ? matched / compared : null,
      mismatchesCount: mismatches.length,
      studiesWithMissingAttachment: [...missingAttachmentStudies],
      instancesMissingPrediction: missingPredictionInstances.length,
    },
    labels: enrichedLabels,
    mismatches,
  };

  await ensureDataDir();
  await fs.writeFile(LABELS_WITH_MODEL_PATH, JSON.stringify(out, null, 2), "utf8");

  res.json({
    ok: true,
    outputPath: LABELS_WITH_MODEL_PATH,
    summary: out.summary,
    mismatchesSample: mismatches.slice(0, 20),
  });
});

/** Build training manifest from current labels + Orthanc tags */
app.post("/api/export", async (_req, res) => {
  const doc = await readLabels();
  const rows = [];
  for (const [instanceId, rec] of Object.entries(doc.labels)) {
    if (rec.label === undefined || rec.label === null) continue;
    let tags = {};
    try {
      const r = await orthancFetch(`/instances/${encodeURIComponent(instanceId)}/simplified-tags`);
      if (r.ok) tags = await r.json();
    } catch {
      /* keep empty */
    }
    const labelNum = Number(rec.label);
    const cls = DR_CLASSES.find((c) => c.id === labelNum);
    rows.push({
      orthanc_instance_id: instanceId,
      label: labelNum,
      label_name: cls?.name ?? String(labelNum),
      patient_id: tags.PatientID ?? rec.patientId ?? "",
      study_instance_uid: tags.StudyInstanceUID ?? rec.studyInstanceUID ?? "",
      series_instance_uid: tags.SeriesInstanceUID ?? rec.seriesInstanceUID ?? "",
      sop_instance_uid: tags.SOPInstanceUID ?? rec.sopInstanceUID ?? "",
      study_orthanc_id: rec.studyId ?? "",
      series_orthanc_id: rec.seriesId ?? "",
      labeled_at: rec.updatedAt ?? "",
    });
  }

  await ensureDataDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `dr_export_${stamp}`;
  const jsonPath = path.join(EXPORTS_DIR, `${base}.json`);
  const csvPath = path.join(EXPORTS_DIR, `${base}.csv`);

  const manifest = {
    schemaVersion: 1,
    task: doc.task,
    classes: DR_CLASSES,
    rowCount: rows.length,
    exportedAt: new Date().toISOString(),
    rows,
  };
  await fs.writeFile(jsonPath, JSON.stringify(manifest, null, 2), "utf8");

  const headers = [
    "orthanc_instance_id",
    "label",
    "label_name",
    "patient_id",
    "study_instance_uid",
    "series_instance_uid",
    "sop_instance_uid",
    "study_orthanc_id",
    "series_orthanc_id",
    "labeled_at",
  ];
  const esc = (v) => {
    const s = String(v ?? "");
    if (/[,"\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const csv =
    headers.join(",") +
    "\n" +
    rows.map((r) => headers.map((h) => esc(r[h])).join(",")).join("\n") +
    "\n";
  await fs.writeFile(csvPath, csv, "utf8");

  res.json({
    ok: true,
    jsonPath,
    csvPath,
    rowCount: rows.length,
    manifest,
    csv,
  });
});

app.use((req, res, next) => {
  if (req.path.startsWith("/api")) {
    return res.status(404).json({ error: "API route not found" });
  }
  next();
});

app.use(express.static(clientDist));

app.use((req, res, next) => {
  if (req.method !== "GET" || req.path.startsWith("/api")) return next();
  const indexHtml = path.join(clientDist, "index.html");
  if (existsSync(indexHtml)) {
    res.sendFile(indexHtml);
  } else {
    next();
  }
});

const PORT = Number(process.env.PORT || 3847);
await ensureDataDir();
app.listen(PORT, () => {
  console.log(`Labeler API http://127.0.0.1:${PORT}`);
  console.log(`Orthanc: ${ORTHANC_URL}`);
  console.log(`Arbitration queue: GET /api/arbitration/queue`);
});
