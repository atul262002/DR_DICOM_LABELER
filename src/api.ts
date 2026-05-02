const API = "/api";

export type Health = {
  ok: boolean;
  orthancUrl?: string;
  orthancReachable?: boolean;
  system?: Record<string, unknown>;
  error?: string;
};

export type LabelArbitrationMeta = {
  doctorLabelBeforeArbitration?: number;
  modelGradeAtDisagreement?: number;
  modelRawLabelAtDisagreement?: string | number | null;
  modelName?: string;
  resolvedAt?: string;
};

export type LabelRecord = {
  instanceId: string;
  label?: number | null;
  studyId?: string;
  seriesId?: string;
  patientId?: string;
  studyInstanceUID?: string;
  seriesInstanceUID?: string;
  sopInstanceUID?: string;
  updatedAt?: string;
  /** e.g. "third_doctor_arbitration" when label was set by 2nd-doctor arbitration (stored key; UI says 2nd doctor) */
  groundTruthSource?: string;
  arbitration?: LabelArbitrationMeta;
};

export type LabelsDoc = {
  schemaVersion: number;
  task: string;
  classes: { id: number; name: string; short?: string }[];
  labels: Record<string, LabelRecord>;
  updatedAt: string | null;
};

export async function getHealth(): Promise<Health> {
  const r = await fetch(`${API}/health`);
  return r.json();
}

export async function getStudies(): Promise<string[]> {
  const r = await fetch(`${API}/studies`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function getStudy(id: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${API}/studies/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function getSeries(id: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${API}/series/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function prewarmSeries(id: string, limit = 8): Promise<void> {
  await fetch(`${API}/prewarm/series/${encodeURIComponent(id)}?limit=${limit}`, {
    method: "POST",
  });
}

export async function prewarmStartup(): Promise<void> {
  await fetch(`${API}/prewarm/startup`, { method: "POST" });
}

export async function getInstance(id: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${API}/instances/${encodeURIComponent(id)}`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export type SimplifiedTags = Record<string, string | number | undefined>;

export async function getSimplifiedTags(instanceId: string): Promise<SimplifiedTags> {
  const r = await fetch(`${API}/instances/${encodeURIComponent(instanceId)}/simplified-tags`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export function previewUrl(instanceId: string, frame?: number) {
  if (frame != null && frame > 0) {
    return `${API}/instances/${encodeURIComponent(instanceId)}/frames/${frame}/preview`;
  }
  return `${API}/instances/${encodeURIComponent(instanceId)}/preview`;
}

export async function getLabels(): Promise<LabelsDoc> {
  const r = await fetch(`${API}/labels`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function putLabels(patch: Record<string, LabelRecord | null>): Promise<LabelsDoc> {
  const r = await fetch(`${API}/labels`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function deleteLabel(instanceId: string): Promise<LabelsDoc> {
  const r = await fetch(`${API}/labels/${encodeURIComponent(instanceId)}`, { method: "DELETE" });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export type ExportResult = {
  ok: boolean;
  rowCount: number;
  manifest: unknown;
  csv: string;
  jsonPath: string;
  csvPath: string;
};

export async function postExport(): Promise<ExportResult> {
  const r = await fetch(`${API}/export`, { method: "POST" });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export type EnrichWithModelResult = {
  ok: boolean;
  outputPath: string;
  summary: {
    labeledInstances: number;
    compared: number;
    matched: number;
    accuracy: number | null;
    mismatchesCount: number;
    studiesWithMissingAttachment: string[];
    instancesMissingPrediction: number;
  };
  mismatchesSample: unknown[];
};

export async function postEnrichLabelsWithModel(body?: {
  modelName?: string;
  attachmentName?: string;
}): Promise<EnrichWithModelResult> {
  const r = await fetch(`${API}/labels/enrich-with-model`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export type ArbitrationQueueItem = {
  instanceId: string;
  studyId: string;
  seriesId: string;
  patientId: string;
  studyInstanceUID: string;
  seriesInstanceUID: string;
  sopInstanceUID: string;
  doctorLabel: number;
  modelGrade: number;
  modelRawLabel: string | number | null;
  modelName: string;
};

export type ArbitrationQueueResponse = {
  count: number;
  items: ArbitrationQueueItem[];
};

export async function getArbitrationQueue(): Promise<ArbitrationQueueResponse> {
  const r = await fetch(`${API}/arbitration/queue`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export type ThirdDoctorModelAccuracy = {
  thirdDoctorFinalizedCount: number;
  comparedToModel: number;
  matchedModel: number;
  accuracy: number | null;
  skippedMissingAttachment: number;
  skippedNoPrediction: number;
  skippedBadGrade: number;
};

export async function getArbitrationThirdDoctorModelAccuracy(): Promise<ThirdDoctorModelAccuracy> {
  const r = await fetch(`${API}/arbitration/third-doctor-model-accuracy`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
