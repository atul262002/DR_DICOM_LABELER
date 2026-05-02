import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteLabel,
  getArbitrationQueue,
  getArbitrationThirdDoctorModelAccuracy,
  getHealth,
  getLabels,
  getSeries,
  getSimplifiedTags,
  getStudies,
  getStudy,
  prewarmSeries,
  prewarmStartup,
  postExport,
  postEnrichLabelsWithModel,
  previewUrl,
  putLabels,
  type ArbitrationQueueItem,
  type ThirdDoctorModelAccuracy,
  type Health,
  type LabelRecord,
  type LabelsDoc,
  type SimplifiedTags,
} from "./api";
import { DR_CLASSES, classById, type DRGrade } from "./constants";

type StudySummary = {
  id: string;
  patientId: string;
  patientName: string;
  studyDate: string;
  description: string;
};

type UndoEntry = { instanceId: string; before: LabelRecord | undefined };

type WorkspaceMode = "labeling" | "arbitration";

function tagString(tags: Record<string, unknown> | undefined, key: string): string {
  if (!tags) return "";
  const v = tags[key];
  if (v == null) return "";
  if (typeof v === "object" && v !== null && "Value" in (v as object)) {
    const val = (v as { Value?: unknown }).Value;
    if (Array.isArray(val)) return String(val[0] ?? "");
    return String(val ?? "");
  }
  return String(v);
}

function extractStudySummary(id: string, study: Record<string, unknown>): StudySummary {
  const pm = study.PatientMainDicomTags as Record<string, unknown> | undefined;
  const main = study.MainDicomTags as Record<string, unknown> | undefined;
  return {
    id,
    patientId: tagString(pm, "PatientID"),
    patientName: tagString(pm, "PatientName"),
    studyDate: tagString(main, "StudyDate"),
    description: tagString(main, "StudyDescription"),
  };
}

function downloadText(filename: string, content: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** After a decision, move remaining instances from the same study to the bottom so the next case surfaces. */
function deprioritizeArbitrationStudy(items: ArbitrationQueueItem[], studyId: string): ArbitrationQueueItem[] {
  if (!studyId || items.length === 0) return items;
  const other = items.filter((i) => i.studyId !== studyId);
  const sameStudy = items.filter((i) => i.studyId === studyId);
  if (other.length === 0 || sameStudy.length === 0) return items;
  return [...other, ...sameStudy];
}

function hasThirdDoctorReview(
  rec: LabelRecord | undefined
): rec is LabelRecord & { groundTruthSource: string } {
  return rec?.groundTruthSource === "third_doctor_arbitration";
}

/** Pending (no 2nd-doctor save yet) first; reviewed items sink in the strip. */
function sortArbitrationPendingFirst(
  items: ArbitrationQueueItem[],
  labelMap: Record<string, LabelRecord> | undefined
): ArbitrationQueueItem[] {
  if (!labelMap || items.length === 0) return items;
  const pending: ArbitrationQueueItem[] = [];
  const done: ArbitrationQueueItem[] = [];
  for (const it of items) {
    if (hasThirdDoctorReview(labelMap[it.instanceId])) done.push(it);
    else pending.push(it);
  }
  return [...pending, ...done];
}

function indexOfNextArbitrationPending(
  ordered: ArbitrationQueueItem[],
  labelMap: Record<string, LabelRecord> | undefined
): number {
  if (!ordered.length) return 0;
  const idx = ordered.findIndex((it) => !hasThirdDoctorReview(labelMap?.[it.instanceId]));
  return idx >= 0 ? idx : 0;
}

/** ~100–500 studies: batched Orthanc fetches, stable sort (dated first, newest first). */
const MAX_STUDIES_SHOWN = 2000;
const STUDY_HYDRATE_CONCURRENCY = 6;

function mergeAndSortStudies(prev: StudySummary[], summaries: StudySummary[]): StudySummary[] {
  const byId = new Map(prev.map((s) => [s.id, { ...s }]));
  for (const s of summaries) {
    byId.set(s.id, s);
  }
  return [...byId.values()].sort((a, b) => {
    const da = a.studyDate?.trim() ?? "";
    const db = b.studyDate?.trim() ?? "";
    if (da && db) return db.localeCompare(da);
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.id.localeCompare(b.id);
  });
}

export default function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [studies, setStudies] = useState<StudySummary[]>([]);
  const [studiesLoading, setStudiesLoading] = useState(false);
  const [studiesDetailLoading, setStudiesDetailLoading] = useState(false);
  const studyHydrateGenRef = useRef(0);
  const [studyQuery, setStudyQuery] = useState("");
  const [selectedStudyId, setSelectedStudyId] = useState<string | null>(null);
  const [seriesIds, setSeriesIds] = useState<string[]>([]);
  const [selectedSeriesId, setSelectedSeriesId] = useState<string | null>(null);
  const [instanceIds, setInstanceIds] = useState<string[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [studyLoading, setStudyLoading] = useState(false);
  const [seriesLoading, setSeriesLoading] = useState(false);
  const [viewerImageLoading, setViewerImageLoading] = useState(false);
  const [labelsDoc, setLabelsDoc] = useState<LabelsDoc | null>(null);
  const [tagsCache, setTagsCache] = useState<Record<string, SimplifiedTags>>({});
  const [frame0, setFrame0] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [showPatientSidebar, setShowPatientSidebar] = useState(true);
  const [autoAdvance, setAutoAdvance] = useState(true);
  const [unlabeledOnly, setUnlabeledOnly] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [enrichModelRunning, setEnrichModelRunning] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("labeling");
  const [arbitrationItems, setArbitrationItems] = useState<ArbitrationQueueItem[]>([]);
  const [arbitrationLoading, setArbitrationLoading] = useState(false);
  const [arbitrationIndex, setArbitrationIndex] = useState(0);
  const [thirdDoctorVsModel, setThirdDoctorVsModel] = useState<ThirdDoctorModelAccuracy | null>(null);
  const undoStack = useRef<UndoEntry[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const interactionRef = useRef<{
    mode: "pan" | "zoom" | null;
    startX: number;
    startY: number;
    startScrollLeft: number;
    startScrollTop: number;
    startZoom: number;
  }>({
    mode: null,
    startX: 0,
    startY: 0,
    startScrollLeft: 0,
    startScrollTop: 0,
    startZoom: 1,
  });
  const [isInteracting, setIsInteracting] = useState<false | "pan" | "zoom">(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3200);
  }, []);

  const refreshThirdDoctorVsModel = useCallback(async () => {
    try {
      setThirdDoctorVsModel(await getArbitrationThirdDoctorModelAccuracy());
    } catch {
      setThirdDoctorVsModel(null);
    }
  }, []);

  useEffect(() => {
    if (workspaceMode !== "arbitration") {
      setThirdDoctorVsModel(null);
      return;
    }
    void refreshThirdDoctorVsModel();
  }, [workspaceMode, labelsDoc?.updatedAt, refreshThirdDoctorVsModel]);

  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await getHealth());
    } catch (e) {
      setHealth({ ok: false, error: String(e) });
    }
  }, []);

  const refreshLabels = useCallback(async () => {
    try {
      setLabelsDoc(await getLabels());
    } catch (e) {
      showToast(`Labels load failed: ${e}`);
    }
  }, [showToast]);

  useEffect(() => {
    void refreshHealth();
    void refreshLabels();
    // Kick off backend warmup on first app load.
    void prewarmStartup();
    const t = setInterval(() => void refreshHealth(), 30000);
    return () => clearInterval(t);
  }, [refreshHealth, refreshLabels]);

  const loadStudies = useCallback(async () => {
    const gen = ++studyHydrateGenRef.current;
    setStudiesLoading(true);
    setStudiesDetailLoading(false);
    setLoadError(null);
    try {
      const ids = await getStudies();
      const capped = ids.length > MAX_STUDIES_SHOWN ? ids.slice(0, MAX_STUDIES_SHOWN) : ids;
      if (ids.length > MAX_STUDIES_SHOWN) {
        showToast(`Showing first ${MAX_STUDIES_SHOWN} of ${ids.length} studies.`);
      }
      const placeholders = capped.map((id) => ({
        id,
        patientId: "",
        patientName: "",
        studyDate: "",
        description: "",
      }));
      setStudies(placeholders);
      setStudiesLoading(false);
      setStudiesDetailLoading(true);

      for (let i = 0; i < capped.length; i += STUDY_HYDRATE_CONCURRENCY) {
        if (studyHydrateGenRef.current !== gen) return;
        const batch = capped.slice(i, i + STUDY_HYDRATE_CONCURRENCY);
        const summaries = await Promise.all(
          batch.map(async (id) => {
            try {
              const s = await getStudy(id);
              return extractStudySummary(id, s);
            } catch {
              return { id, patientId: "", patientName: "", studyDate: "", description: "" };
            }
          })
        );
        if (studyHydrateGenRef.current !== gen) return;
        setStudies((prev) => mergeAndSortStudies(prev, summaries));
      }
    } catch (e) {
      setLoadError(String(e));
    } finally {
      if (studyHydrateGenRef.current === gen) {
        setStudiesLoading(false);
        setStudiesDetailLoading(false);
      }
    }
  }, [showToast]);

  useEffect(() => {
    void loadStudies();
  }, [loadStudies]);

  const selectStudy = useCallback(
    async (studyId: string) => {
      setStudyLoading(true);
      setSelectedStudyId(studyId);
      setSelectedSeriesId(null);
      setInstanceIds([]);
      setSelectedIndex(0);
      try {
        const s = await getStudy(studyId);
        const series = (s.Series as string[] | undefined) ?? [];
        setSeriesIds(series);
        if (series.length === 1) {
          setSelectedSeriesId(series[0]);
        }
      } catch (e) {
        showToast(`Study load failed: ${e}`);
      } finally {
        setStudyLoading(false);
      }
    },
    [showToast]
  );

  const selectSeries = useCallback(
    async (seriesId: string) => {
      setSeriesLoading(true);
      setSelectedSeriesId(seriesId);
      setSelectedIndex(0);
      // Keep prewarm light to avoid blocking Orthanc decode queue.
      void prewarmSeries(seriesId, 4);
      try {
        const ser = await getSeries(seriesId);
        const inst = (ser.Instances as string[] | undefined) ?? [];
        const sorted = [...inst].sort();
        setInstanceIds(sorted);
        if (sorted[0]) {
          const img = new Image();
          img.src = previewUrl(sorted[0]);
          img.decoding = "async";
        }
      } catch (e) {
        showToast(`Series load failed: ${e}`);
      } finally {
        setSeriesLoading(false);
      }
    },
    [showToast]
  );

  useEffect(() => {
    if (!selectedSeriesId) return;
    void selectSeries(selectedSeriesId);
  }, [selectedSeriesId, selectSeries]);

  const filteredStudies = useMemo(() => {
    const q = studyQuery.trim().toLowerCase();
    if (!q) return studies;
    return studies.filter(
      (s) =>
        s.patientId.toLowerCase().includes(q) ||
        s.patientName.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
    );
  }, [studies, studyQuery]);

  const completedStudyIds = useMemo(() => {
    if (!labelsDoc) return new Set<string>();
    const counts = new Map<string, number>();
    for (const rec of Object.values(labelsDoc.labels)) {
      if (rec?.label == null) continue;
      if (!rec.studyId) continue;
      counts.set(rec.studyId, (counts.get(rec.studyId) ?? 0) + 1);
    }
    const done = new Set<string>();
    for (const [studyId, count] of counts.entries()) {
      if (count >= 2) done.add(studyId);
    }
    return done;
  }, [labelsDoc]);

  const sortedStudiesForDisplay = useMemo(() => {
    const active = filteredStudies.filter((s) => !completedStudyIds.has(s.id));
    const completed = filteredStudies.filter((s) => completedStudyIds.has(s.id));
    return [...active, ...completed];
  }, [filteredStudies, completedStudyIds]);

  const visibleInstances = useMemo(() => {
    if (!labelsDoc || !unlabeledOnly) return instanceIds;
    return instanceIds.filter((id) => labelsDoc.labels[id]?.label === undefined || labelsDoc.labels[id]?.label === null);
  }, [instanceIds, labelsDoc, unlabeledOnly]);

  const effectiveIds = unlabeledOnly ? visibleInstances : instanceIds;

  const arbitrationQueueOrdered = useMemo(
    () => sortArbitrationPendingFirst(arbitrationItems, labelsDoc?.labels),
    [arbitrationItems, labelsDoc?.labels]
  );

  const arbitrationInstanceIds = useMemo(
    () => arbitrationQueueOrdered.map((i) => i.instanceId),
    [arbitrationQueueOrdered]
  );

  const stripIds =
    workspaceMode === "arbitration" ? arbitrationInstanceIds : effectiveIds;
  const stripIndex = workspaceMode === "arbitration" ? arbitrationIndex : selectedIndex;

  useEffect(() => {
    if (effectiveIds.length === 0) {
      if (selectedIndex !== 0) setSelectedIndex(0);
      return;
    }
    if (selectedIndex >= effectiveIds.length) {
      setSelectedIndex(effectiveIds.length - 1);
    }
  }, [effectiveIds.length, selectedIndex]);

  useEffect(() => {
    if (workspaceMode !== "arbitration") return;
    if (arbitrationItems.length === 0) {
      if (arbitrationIndex !== 0) setArbitrationIndex(0);
      return;
    }
    if (arbitrationIndex >= arbitrationItems.length) {
      setArbitrationIndex(arbitrationItems.length - 1);
    }
  }, [workspaceMode, arbitrationItems.length, arbitrationIndex]);

  const currentInstanceId = stripIds[stripIndex] ?? null;

  useEffect(() => {
    if (currentInstanceId) {
      setViewerImageLoading(true);
    }
  }, [currentInstanceId, frame0]);

  useEffect(() => {
    if (!currentInstanceId) return;
    let cancelled = false;
    void (async () => {
      try {
        const t = await getSimplifiedTags(currentInstanceId);
        if (!cancelled) {
          setTagsCache((c) => ({ ...c, [currentInstanceId]: t }));
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentInstanceId]);

  const currentTags = currentInstanceId ? tagsCache[currentInstanceId] : undefined;
  const numberOfFrames = Math.max(
    1,
    parseInt(String(currentTags?.NumberOfFrames ?? "1"), 10) || 1
  );

  useEffect(() => {
    setFrame0(0);
  }, [currentInstanceId]);

  useEffect(() => {
    if (!currentInstanceId || stripIds.length === 0) return;
    const idx = stripIds.indexOf(currentInstanceId);
    const nearIds = [stripIds[idx + 1], stripIds[idx + 2]].filter(Boolean) as string[];
    for (const id of nearIds) {
      const img = new Image();
      img.src = previewUrl(id);
      img.decoding = "async";
    }
  }, [currentInstanceId, stripIds]);

  useEffect(() => {
    if (!currentInstanceId || numberOfFrames <= 1) return;
    const nextFrame = frame0 + 1;
    const prevFrame = frame0 - 1;
    if (nextFrame < numberOfFrames) {
      const img = new Image();
      img.src = previewUrl(currentInstanceId, nextFrame);
      img.decoding = "async";
    }
    if (prevFrame >= 0) {
      const img = new Image();
      img.src = previewUrl(currentInstanceId, prevFrame);
      img.decoding = "async";
    }
  }, [currentInstanceId, frame0, numberOfFrames]);

  useEffect(() => {
    setZoom(1);
  }, [currentInstanceId]);

  useEffect(() => {
    const onMove = (ev: MouseEvent) => {
      const interaction = interactionRef.current;
      const container = viewerRef.current;
      if (!container || !interaction.mode) return;

      if (interaction.mode === "pan") {
        const dx = ev.clientX - interaction.startX;
        const dy = ev.clientY - interaction.startY;
        container.scrollLeft = interaction.startScrollLeft - dx;
        container.scrollTop = interaction.startScrollTop - dy;
      } else if (interaction.mode === "zoom") {
        const dy = ev.clientY - interaction.startY;
        const next = Math.max(0.4, Math.min(3, interaction.startZoom - dy * 0.01));
        setZoom(next);
      }
    };

    const onUp = () => {
      interactionRef.current.mode = null;
      setIsInteracting(false);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const scrollIntoSelected = useCallback(() => {
    const el = listRef.current?.querySelector(`[data-inst-idx="${stripIndex}"]`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [stripIndex]);

  const persistPatch = useCallback(async (patch: Record<string, LabelRecord | null>) => {
    const next = await putLabels(patch);
    setLabelsDoc(next);
    return next;
  }, []);

  const loadArbitrationQueue = useCallback(
    async (notify = false) => {
      setArbitrationLoading(true);
      try {
        const r = await getArbitrationQueue();
        setArbitrationItems(r.items);
        const ordered = sortArbitrationPendingFirst(r.items, labelsDoc?.labels);
        setArbitrationIndex(indexOfNextArbitrationPending(ordered, labelsDoc?.labels));
        if (notify) showToast(r.count ? `Queue: ${r.count} instance(s)` : "No disagreements");
      } catch (e) {
        showToast(`Arbitration queue failed: ${e}`);
      } finally {
        setArbitrationLoading(false);
        void refreshThirdDoctorVsModel();
      }
    },
    [labelsDoc?.labels, refreshThirdDoctorVsModel, showToast]
  );

  const applyArbitrationLabel = useCallback(
    async (grade: DRGrade) => {
      // Must use the same ordering as the thumbnail strip (pending-first), not raw arbitrationItems.
      const queueOrdered = sortArbitrationPendingFirst(arbitrationItems, labelsDoc?.labels);
      if (arbitrationIndex < 0 || arbitrationIndex >= queueOrdered.length) return;
      const item = queueOrdered[arbitrationIndex];
      const instanceId = item?.instanceId;
      if (!instanceId || !item.studyId) return;
      const before = labelsDoc?.labels[instanceId];
      undoStack.current.push({ instanceId, before });

      const tags = tagsCache[instanceId] ?? (await getSimplifiedTags(instanceId).catch(() => ({})));
      if (Object.keys(tags).length) setTagsCache((c) => ({ ...c, [instanceId]: tags }));

      const rec: LabelRecord = {
        ...before,
        instanceId,
        label: grade,
        studyId: item.studyId,
        seriesId: item.seriesId || before?.seriesId || "",
        patientId: String(tags.PatientID ?? before?.patientId ?? item.patientId ?? ""),
        studyInstanceUID: String(tags.StudyInstanceUID ?? before?.studyInstanceUID ?? item.studyInstanceUID ?? ""),
        seriesInstanceUID: String(tags.SeriesInstanceUID ?? before?.seriesInstanceUID ?? item.seriesInstanceUID ?? ""),
        sopInstanceUID: String(tags.SOPInstanceUID ?? before?.sopInstanceUID ?? item.sopInstanceUID ?? ""),
        groundTruthSource: "third_doctor_arbitration",
        arbitration: {
          doctorLabelBeforeArbitration: item.doctorLabel,
          modelGradeAtDisagreement: item.modelGrade,
          modelRawLabelAtDisagreement: item.modelRawLabel,
          modelName: item.modelName,
          resolvedAt: new Date().toISOString(),
        },
      };
      const doc = await persistPatch({ [instanceId]: rec });

      let nextItems: ArbitrationQueueItem[];
      try {
        const r = await getArbitrationQueue();
        nextItems = r.items;
      } catch {
        nextItems = arbitrationItems.filter((x) => x.instanceId !== instanceId);
      }
      const merged = deprioritizeArbitrationStudy(nextItems, item.studyId);
      setArbitrationItems(merged);
      const ordered = sortArbitrationPendingFirst(merged, doc.labels);
      if (autoAdvance) {
        setArbitrationIndex(indexOfNextArbitrationPending(ordered, doc.labels));
      } else {
        setArbitrationIndex((idx) => Math.min(idx, Math.max(0, ordered.length - 1)));
      }
      requestAnimationFrame(scrollIntoSelected);
    },
    [
      arbitrationIndex,
      arbitrationItems,
      autoAdvance,
      labelsDoc?.labels,
      persistPatch,
      scrollIntoSelected,
      tagsCache,
    ]
  );

  const applyLabel = useCallback(
    async (grade: DRGrade) => {
      if (!currentInstanceId || !selectedStudyId || !selectedSeriesId) return;
      const before = labelsDoc?.labels[currentInstanceId];
      undoStack.current.push({ instanceId: currentInstanceId, before });

      const tags = tagsCache[currentInstanceId] ?? (await getSimplifiedTags(currentInstanceId).catch(() => ({})));
      if (currentInstanceId && Object.keys(tags).length) {
        setTagsCache((c) => ({ ...c, [currentInstanceId]: tags }));
      }

      const rec: LabelRecord = {
        instanceId: currentInstanceId,
        label: grade,
        studyId: selectedStudyId,
        seriesId: selectedSeriesId,
        patientId: String(tags.PatientID ?? ""),
        studyInstanceUID: String(tags.StudyInstanceUID ?? ""),
        seriesInstanceUID: String(tags.SeriesInstanceUID ?? ""),
        sopInstanceUID: String(tags.SOPInstanceUID ?? ""),
      };
      await persistPatch({ [currentInstanceId]: rec });

      if (autoAdvance && effectiveIds.length > 0) {
        const pos = effectiveIds.indexOf(currentInstanceId);
        if (pos >= 0 && pos < effectiveIds.length - 1) {
          setSelectedIndex(pos + 1);
          requestAnimationFrame(scrollIntoSelected);
        }
      }
    },
    [
      autoAdvance,
      currentInstanceId,
      effectiveIds,
      labelsDoc?.labels,
      persistPatch,
      scrollIntoSelected,
      selectedSeriesId,
      selectedStudyId,
      tagsCache,
    ]
  );

  const clearLabel = useCallback(async () => {
    if (workspaceMode === "arbitration") {
      showToast("In arbitration, pick grade 0–5 as final ground truth (no clear).");
      return;
    }
    if (!currentInstanceId) return;
    const before = labelsDoc?.labels[currentInstanceId];
    undoStack.current.push({ instanceId: currentInstanceId, before });
    await persistPatch({ [currentInstanceId]: null });
  }, [currentInstanceId, labelsDoc?.labels, persistPatch, showToast, workspaceMode]);

  const undo = useCallback(async () => {
    const e = undoStack.current.pop();
    if (!e) {
      showToast("Nothing to undo");
      return;
    }
    if (e.before) {
      await persistPatch({ [e.instanceId]: e.before });
    } else {
      await persistPatch({ [e.instanceId]: null });
    }
    if (workspaceMode === "arbitration") {
      const idx = arbitrationInstanceIds.indexOf(e.instanceId);
      if (idx >= 0) setArbitrationIndex(idx);
    } else {
      const idx = effectiveIds.indexOf(e.instanceId);
      if (idx >= 0) setSelectedIndex(idx);
    }
  }, [arbitrationInstanceIds, effectiveIds, persistPatch, showToast, workspaceMode]);

  const goDelta = useCallback(
    (d: number) => {
      if (workspaceMode === "arbitration") {
        if (arbitrationInstanceIds.length === 0) return;
        setArbitrationIndex((i) => {
          const ni = Math.min(arbitrationInstanceIds.length - 1, Math.max(0, i + d));
          requestAnimationFrame(scrollIntoSelected);
          return ni;
        });
        return;
      }
      if (effectiveIds.length === 0) return;
      setSelectedIndex((i) => {
        const ni = Math.min(effectiveIds.length - 1, Math.max(0, i + d));
        requestAnimationFrame(scrollIntoSelected);
        return ni;
      });
    },
    [arbitrationInstanceIds.length, effectiveIds.length, scrollIntoSelected, workspaceMode]
  );

  const goFrame = useCallback((d: number) => {
    setFrame0((f) => Math.min(numberOfFrames - 1, Math.max(0, f + d)));
  }, [numberOfFrames]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement) return;
      const k = ev.key;
      if (k >= "0" && k <= "5") {
        ev.preventDefault();
        if (workspaceMode === "arbitration") void applyArbitrationLabel(Number(k) as DRGrade);
        else void applyLabel(Number(k) as DRGrade);
        return;
      }
      if (k === "n" || k === "N" || k === "ArrowRight" || k === "j") {
        ev.preventDefault();
        goDelta(1);
        return;
      }
      if (k === "p" || k === "P" || k === "ArrowLeft" || k === "k") {
        ev.preventDefault();
        goDelta(-1);
        return;
      }
      if (k === "ArrowDown") {
        ev.preventDefault();
        goDelta(1);
        return;
      }
      if (k === "ArrowUp") {
        ev.preventDefault();
        goDelta(-1);
        return;
      }
      if (k === "[") {
        ev.preventDefault();
        goFrame(-1);
        return;
      }
      if (k === "]") {
        ev.preventDefault();
        goFrame(1);
        return;
      }
      if (k === "u" || k === "U" || (ev.ctrlKey && k === "z")) {
        ev.preventDefault();
        void undo();
        return;
      }
      if (k === "x" || k === "X") {
        ev.preventDefault();
        void clearLabel();
        return;
      }
      if (k === "r" || k === "R") {
        ev.preventDefault();
        setRefreshNonce((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applyArbitrationLabel, applyLabel, clearLabel, goDelta, goFrame, undo, workspaceMode]);

  const labeledCount = useMemo(() => {
    if (!labelsDoc) return 0;
    return instanceIds.filter((id) => labelsDoc.labels[id]?.label != null).length;
  }, [instanceIds, labelsDoc]);

  const exportManifest = useCallback(async () => {
    try {
      const r = await postExport();
      downloadText("dr_training_manifest.json", JSON.stringify(r.manifest, null, 2), "application/json");
      downloadText("dr_training_manifest.csv", r.csv, "text/csv");
      showToast(`Exported ${r.rowCount} labeled instances (JSON + CSV).`);
    } catch (e) {
      showToast(`Export failed: ${e}`);
    }
  }, [showToast]);

  const enrichWithModelOutput = useCallback(async () => {
    setEnrichModelRunning(true);
    try {
      const r = await postEnrichLabelsWithModel({});
      const acc =
        r.summary.accuracy != null ? `${(r.summary.accuracy * 100).toFixed(1)}%` : "n/a";
      showToast(
        `Model compare: ${r.summary.matched}/${r.summary.compared} match (${acc}). Saved labels_with_model.json`
      );
    } catch (e) {
      showToast(`Model enrich failed: ${e}`);
    } finally {
      setEnrichModelRunning(false);
    }
  }, [showToast]);

  const currentRec =
    currentInstanceId && labelsDoc ? labelsDoc.labels[currentInstanceId] : undefined;
  const currentLabel = currentRec?.label;
  const arbitrationThirdDone =
    workspaceMode === "arbitration" && hasThirdDoctorReview(currentRec);

  const arbitrationPendingCount = useMemo(() => {
    if (!labelsDoc?.labels) return arbitrationItems.length;
    return arbitrationItems.filter((it) => !hasThirdDoctorReview(labelsDoc.labels[it.instanceId])).length;
  }, [arbitrationItems, labelsDoc?.labels]);

  return (
    <div className="flex h-screen min-h-0 flex-col overflow-hidden">
      <header className="flex shrink-0 items-center justify-between border-b border-slate-800 bg-surface-raised px-4 py-1.5">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-base font-semibold tracking-tight text-white">DR fundus labeler</h1>
          <div className="flex rounded-lg border border-slate-700 p-0.5 text-[11px] font-medium">
            <button
              type="button"
              onClick={() => setWorkspaceMode("labeling")}
              className={`rounded-md px-2.5 py-1 transition ${
                workspaceMode === "labeling"
                  ? "bg-slate-600 text-white"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Labeling
            </button>
            <button
              type="button"
              onClick={() => {
                setWorkspaceMode("arbitration");
                setShowPatientSidebar(false);
                void loadArbitrationQueue(false);
              }}
              className={`rounded-md px-2.5 py-1 transition ${
                workspaceMode === "arbitration"
                  ? "bg-amber-900/70 text-amber-50"
                  : "text-slate-400 hover:text-slate-200"
              }`}
              title="Blind review queue (built from doctor vs model disagreements; prior grades hidden)"
            >
              2nd doctor
              {arbitrationItems.length > 0 ? (
                <span className="ml-1 rounded bg-black/30 px-1 font-mono tabular-nums">
                  {arbitrationItems.length}
                </span>
              ) : null}
            </button>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div
            className={`h-2 w-2 rounded-full ${health?.orthancReachable ? "bg-emerald-500" : "bg-rose-500"}`}
            title={health?.orthancReachable ? "Orthanc reachable" : "Orthanc unreachable"}
          />
          <span className="hidden text-xs text-slate-400 sm:inline">{health?.orthancUrl ?? "—"}</span>
          <button
            type="button"
            onClick={() => void refreshHealth()}
            className="rounded-lg border border-slate-700 bg-surface-overlay px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            Ping
          </button>
          <button
            type="button"
            onClick={() => void exportManifest()}
            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400"
          >
            Export CSV / JSON
          </button>
          <button
            type="button"
            disabled={enrichModelRunning}
            onClick={() => void enrichWithModelOutput()}
            className="rounded-lg border border-slate-600 bg-surface-overlay px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-800 disabled:opacity-50"
            title="Reads Orthanc modelOutput attachment; writes data/labels_with_model.json (does not change labels.json)"
          >
            {enrichModelRunning ? "Model compare…" : "Compare to model"}
          </button>
        </div>
      </header>

      {loadError && (
        <div className="shrink-0 border-b border-rose-900/50 bg-rose-950/40 px-4 py-2 text-sm text-rose-200">
          Failed to load studies: {loadError}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {showPatientSidebar && workspaceMode === "labeling" && (
          <aside className="flex w-56 shrink-0 flex-col border-r border-slate-800 bg-surface-raised">
          <div className="border-b border-slate-800 p-3">
            <input
              type="search"
              placeholder="Search patient, study…"
              value={studyQuery}
              onChange={(e) => setStudyQuery(e.target.value)}
              className="w-full rounded-lg border border-slate-700 bg-surface px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent"
            />
            <button
              type="button"
              disabled={studiesLoading}
              onClick={() => void loadStudies()}
              className="mt-2 w-full rounded-lg border border-slate-700 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-50"
            >
              {studiesLoading ? "Refreshing…" : "Refresh study list"}
            </button>
            {studiesDetailLoading && !studiesLoading && (
              <p className="mt-2 text-center text-[10px] text-slate-500">Loading study details…</p>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2 pr-1">
            {sortedStudiesForDisplay.map((s) => {
              const selected = selectedStudyId === s.id;
              const isCompleted = completedStudyIds.has(s.id);
              return (
                <div
                  key={s.id}
                  className={`mb-2 w-full rounded-lg border text-left text-xs transition ${
                    selected
                      ? "border-accent/60 bg-accent/10 text-white"
                      : isCompleted
                        ? "border-emerald-700/60 bg-emerald-950/25 text-emerald-100 hover:bg-emerald-950/35"
                      : "border-transparent bg-transparent text-slate-300 hover:bg-surface-overlay"
                  }`}
                >
                  <button type="button" onClick={() => void selectStudy(s.id)} className="w-full px-2 py-2 text-left">
                    <div className="font-mono text-[10px] text-slate-500">{s.id.slice(0, 8)}…</div>
                    <div className="truncate font-medium">{s.patientName || "Unknown name"}</div>
                    <div className="truncate text-slate-500">
                      ID: {s.patientId || "—"} · {s.studyDate || "—"}
                      {isCompleted ? " · Completed" : ""}
                    </div>
                  </button>

                  {selected && (
                    <div className="border-t border-slate-700/60 p-1">
                      {studyLoading && <p className="px-2 py-1 text-[11px] text-sky-300">Loading study…</p>}
                      {seriesIds.map((sid) => (
                        <button
                          key={sid}
                          type="button"
                          onClick={() => setSelectedSeriesId(sid)}
                          className={`mb-1 w-full rounded border px-2 py-1.5 text-left font-mono text-[11px] ${
                            selectedSeriesId === sid
                              ? "border-accent/60 bg-accent/20 text-accent"
                              : "border-transparent text-slate-300 hover:bg-surface-overlay"
                          }`}
                        >
                          {sid.slice(0, 14)}…
                        </button>
                      ))}
                      {!seriesIds.length && <p className="px-2 py-1 text-[11px] text-slate-500">No series on this study.</p>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          </aside>
        )}

        <main className="flex min-w-0 min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center justify-between gap-4 border-b border-slate-800 bg-surface-raised px-4 py-2">
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400">
              {workspaceMode === "labeling" ? (
                <>
                  <button
                    type="button"
                    onClick={() => setShowPatientSidebar((v) => !v)}
                    className="rounded border border-slate-700 px-2 py-1 text-[11px] hover:bg-slate-800"
                  >
                    {showPatientSidebar ? "Hide patients" : "Show patients"}
                  </button>
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={autoAdvance}
                      onChange={(e) => setAutoAdvance(e.target.checked)}
                      className="rounded border-slate-600"
                    />
                    Auto-advance after label
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={unlabeledOnly}
                      onChange={(e) => {
                        setUnlabeledOnly(e.target.checked);
                        setSelectedIndex(0);
                      }}
                      className="rounded border-slate-600"
                    />
                    Unlabeled only
                  </label>
                  <span>
                    Progress:{" "}
                    <strong className="text-slate-200">
                      {labeledCount}/{instanceIds.length}
                    </strong>{" "}
                    in series
                  </span>
                </>
              ) : (
                <div className="flex min-w-0 w-full flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-4">
                    <button
                      type="button"
                      disabled={arbitrationLoading}
                      onClick={() => void loadArbitrationQueue(true)}
                      className="rounded border border-slate-700 px-2 py-1 text-[11px] hover:bg-slate-800 disabled:opacity-50"
                    >
                      {arbitrationLoading ? "Refreshing…" : "Refresh queue"}
                    </button>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={autoAdvance}
                        onChange={(e) => setAutoAdvance(e.target.checked)}
                        className="rounded border-slate-600"
                      />
                      Auto-advance after label
                    </label>
                    <span>
                      <strong className="text-emerald-300">{arbitrationPendingCount}</strong>
                      <span className="text-slate-500"> pending · </span>
                      Queue{" "}
                      <strong className="text-amber-100">
                        {arbitrationItems.length ? arbitrationIndex + 1 : 0}/{arbitrationItems.length}
                      </strong>{" "}
                      <span className="text-slate-500">(reviewed → bottom)</span>
                    </span>
                  </div>
                  {thirdDoctorVsModel != null && (
                    <p className="max-w-4xl text-[11px] leading-snug text-slate-400">
                      {thirdDoctorVsModel.thirdDoctorFinalizedCount === 0 ? (
                        <>
                          <span className="text-slate-500">
                            Model vs 2nd-doctor accuracy: save at least one arbitration (grades{" "}
                            <kbd className="rounded bg-slate-800 px-1 font-mono">0–5</kbd>) to compare model output to
                            final ground truth.
                          </span>
                        </>
                      ) : (
                        <>
                          Model vs <strong className="text-emerald-300">2nd-doctor ground truth</strong>
                          {thirdDoctorVsModel.comparedToModel > 0 ? (
                            <>
                              :{" "}
                              <strong className="tabular-nums text-slate-100">
                                {((thirdDoctorVsModel.accuracy ?? 0) * 100).toFixed(1)}%
                              </strong>
                              <span className="text-slate-500">
                                {" "}
                                ({thirdDoctorVsModel.matchedModel}/{thirdDoctorVsModel.comparedToModel} images where
                                model grade matches final rating · {thirdDoctorVsModel.thirdDoctorFinalizedCount}{" "}
                                finalized by 2nd doctor)
                              </span>
                            </>
                          ) : (
                            <span className="text-slate-500">
                              : no Orthanc model prediction for finalized cases yet (check{" "}
                              <span className="font-mono">modelOutput</span> on studies).
                            </span>
                          )}
                          {thirdDoctorVsModel.skippedMissingAttachment +
                            thirdDoctorVsModel.skippedNoPrediction +
                            thirdDoctorVsModel.skippedBadGrade >
                            0 && (
                            <span
                              className="text-slate-600"
                              title={`Skipped for compare: missing attachment ${thirdDoctorVsModel.skippedMissingAttachment}, no prediction ${thirdDoctorVsModel.skippedNoPrediction}, invalid grade ${thirdDoctorVsModel.skippedBadGrade}`}
                            >
                              {" "}
                              Some finals skipped in denominator — hover for counts.
                            </span>
                          )}
                        </>
                      )}
                    </p>
                  )}
                </div>
              )}
            </div>
            <div className="hidden text-[11px] text-slate-500 xl:block">
              <kbd>0–5</kbd> label · <kbd>j</kbd>/<kbd>k</kbd> or arrows · <kbd>[</kbd>/<kbd>]</kbd> frame ·{" "}
              <kbd>u</kbd> undo · <kbd>x</kbd> clear
            </div>
          </div>

          <div className="flex min-h-0 flex-1">
            <div ref={listRef} className="w-44 shrink-0 overflow-y-auto border-r border-slate-800 bg-surface p-2">
              {workspaceMode === "arbitration" && !arbitrationLoading && stripIds.length === 0 && (
                <p className="mb-2 px-1 text-[11px] leading-snug text-slate-500">
                  No disagreements. Label instances and attach <span className="font-mono">modelOutput</span> on
                  studies, then refresh.
                </p>
              )}
              {stripIds.map((iid, idx) => {
                const rec = labelsDoc?.labels[iid];
                const lab = rec?.label;
                const active = idx === stripIndex;
                const thirdDone = workspaceMode === "arbitration" && hasThirdDoctorReview(rec);
                return (
                  <button
                    key={iid}
                    type="button"
                    data-inst-idx={idx}
                    onClick={() => {
                      if (workspaceMode === "arbitration") setArbitrationIndex(idx);
                      else setSelectedIndex(idx);
                    }}
                    className={`relative mb-2 w-full overflow-hidden rounded-lg border text-left ${
                      active
                        ? workspaceMode === "arbitration"
                          ? "border-amber-500 ring-2 ring-amber-500/80"
                          : "border-accent ring-1 ring-accent"
                        : thirdDone
                          ? "border-emerald-600 ring-1 ring-emerald-500/55"
                          : "border-slate-800 hover:border-slate-600"
                    }`}
                  >
                    <img
                      src={previewUrl(iid)}
                      alt=""
                      className="aspect-square w-full bg-black object-contain"
                      loading="lazy"
                    />
                    {thirdDone && lab != null && (
                      <span
                        className="absolute bottom-1 right-1 rounded bg-emerald-950/95 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-100 shadow"
                        title="2nd doctor review saved"
                      >
                        ✓ {lab}
                      </span>
                    )}
                    {lab != null && workspaceMode !== "arbitration" && (
                      <span className="absolute right-1 top-1 rounded bg-black/70 px-1 font-mono text-[10px] text-white">
                        {lab}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
              {!currentInstanceId && (
                <div className="flex flex-1 items-center justify-center text-slate-500">
                  {workspaceMode === "arbitration"
                    ? arbitrationLoading
                      ? "Loading arbitration queue…"
                      : "No instances in queue."
                    : seriesLoading
                      ? "Loading series…"
                      : "Select a study and series to begin."}
                </div>
              )}
              {currentInstanceId && (
                <>
                  <div
                    ref={viewerRef}
                    onContextMenu={(e) => e.preventDefault()}
                    onMouseDown={(e) => {
                      const container = viewerRef.current;
                      if (!container) return;
                      if (e.button === 0) {
                        interactionRef.current = {
                          mode: "pan",
                          startX: e.clientX,
                          startY: e.clientY,
                          startScrollLeft: container.scrollLeft,
                          startScrollTop: container.scrollTop,
                          startZoom: zoom,
                        };
                        setIsInteracting("pan");
                      } else if (e.button === 2) {
                        interactionRef.current = {
                          mode: "zoom",
                          startX: e.clientX,
                          startY: e.clientY,
                          startScrollLeft: container.scrollLeft,
                          startScrollTop: container.scrollTop,
                          startZoom: zoom,
                        };
                        setIsInteracting("zoom");
                      }
                    }}
                    className={`relative flex h-[58vh] min-h-[320px] flex-1 overflow-auto rounded-xl border border-slate-800 bg-black ${
                      isInteracting === "pan"
                        ? "cursor-grabbing"
                        : isInteracting === "zoom"
                          ? "cursor-ns-resize"
                          : "cursor-grab"
                    }`}
                  >
                    <div className="flex min-h-full min-w-full items-center justify-center p-4">
                      <img
                        key={`${currentInstanceId}-${frame0}-${refreshNonce}`}
                        src={`${previewUrl(currentInstanceId, numberOfFrames > 1 ? frame0 : undefined)}?n=${refreshNonce}`}
                        alt="Preview"
                        onLoad={() => setViewerImageLoading(false)}
                        onError={() => setViewerImageLoading(false)}
                        draggable={false}
                        className="h-auto w-auto max-w-none object-contain"
                        style={{
                          height: `${Math.max(30, Math.round(54 * zoom))}vh`,
                          width: `${Math.max(30, Math.round(70 * zoom))}vw`,
                        }}
                      />
                    </div>
                    {viewerImageLoading && (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35 text-sm text-slate-200">
                        Loading image…
                      </div>
                    )}
                    {workspaceMode !== "arbitration" && currentLabel != null && (
                      <div className="absolute left-4 top-4 rounded-lg border border-accent/40 bg-surface/90 px-3 py-2 backdrop-blur">
                        <div className="text-[10px] uppercase text-slate-500">Current label (ground truth)</div>
                        <div className="text-lg font-semibold text-accent">
                          {currentLabel} — {classById(currentLabel)?.name}
                        </div>
                      </div>
                    )}
                    {arbitrationThirdDone && currentLabel != null && (
                      <div className="absolute left-4 top-4 rounded-lg border border-emerald-500/45 bg-surface/90 px-3 py-2 backdrop-blur">
                        <div className="text-[10px] uppercase text-emerald-400/90">2nd doctor · saved</div>
                        <div className="text-lg font-semibold text-emerald-300">
                          {currentLabel} — {classById(currentLabel)?.name}
                        </div>
                      </div>
                    )}
                  </div>

                  {numberOfFrames > 1 && (
                    <div className="flex items-center gap-3 text-xs text-slate-400">
                      <span>Frame {frame0 + 1} / {numberOfFrames}</span>
                      <input
                        type="range"
                        min={0}
                        max={numberOfFrames - 1}
                        value={frame0}
                        onChange={(e) => setFrame0(Number(e.target.value))}
                        className="flex-1 accent-sky-500"
                      />
                    </div>
                  )}

                  <div className="flex items-center gap-3 text-xs text-slate-400">
                    <span>Zoom {Math.round(zoom * 100)}%</span>
                    <input
                      type="range"
                      min={0.4}
                      max={2.5}
                      step={0.05}
                      value={zoom}
                      onChange={(e) => setZoom(Number(e.target.value))}
                      className="flex-1 accent-sky-500"
                    />
                    <button
                      type="button"
                      onClick={() => setZoom(1)}
                      className="rounded border border-slate-700 px-2 py-1 text-[11px] hover:bg-slate-800"
                    >
                      Reset
                    </button>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6 lg:grid-cols-9">
                    {DR_CLASSES.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() =>
                          void (workspaceMode === "arbitration"
                            ? applyArbitrationLabel(c.id)
                            : applyLabel(c.id))
                        }
                        className={`rounded-lg border px-2 py-1.5 text-left text-[11px] transition hover:brightness-110 ${
                          (workspaceMode !== "arbitration" && currentLabel === c.id) ||
                          (workspaceMode === "arbitration" && arbitrationThirdDone && currentLabel === c.id)
                            ? workspaceMode === "arbitration"
                              ? "border-emerald-500 bg-emerald-950/50 text-white"
                              : "border-accent bg-accent/20 text-white"
                            : "border-slate-700 bg-surface-raised text-slate-200"
                        }`}
                      >
                        <div className="font-mono text-sm font-bold text-accent">{c.id}</div>
                        <div className="leading-snug">{c.name}</div>
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => void undo()}
                      className="rounded-lg border border-slate-700 px-2 py-1.5 text-left text-[11px] text-slate-200 transition hover:bg-slate-800"
                    >
                      <div className="font-mono text-sm font-bold text-slate-300">U</div>
                      <div className="leading-snug">Undo</div>
                    </button>
                    <button
                      type="button"
                      disabled={workspaceMode === "arbitration"}
                      onClick={() => void clearLabel()}
                      className="rounded-lg border border-slate-700 px-2 py-1.5 text-left text-[11px] text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <div className="font-mono text-sm font-bold text-slate-300">X</div>
                      <div className="leading-snug">Clear</div>
                    </button>
                    <button
                      type="button"
                      disabled={workspaceMode === "arbitration"}
                      onClick={() => void deleteLabel(currentInstanceId).then((d) => setLabelsDoc(d))}
                      className="rounded-lg border border-rose-900/50 px-2 py-1.5 text-left text-[11px] text-rose-300 transition hover:bg-rose-950/40 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <div className="font-mono text-sm font-bold text-rose-300">DEL</div>
                      <div className="leading-snug">Remove</div>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </main>
      </div>

      {toast && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-slate-700 bg-surface-overlay px-4 py-2 text-sm text-white shadow-xl">
          {toast}
        </div>
      )}
    </div>
  );
}

