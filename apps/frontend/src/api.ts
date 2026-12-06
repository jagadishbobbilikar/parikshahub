export interface Payment {
  id: string;
  status: string;
  amountPaisa: number;
  currency: string;
  paidAt: string | null;
  gatewayStatus?: string;
}

export interface Application {
  id: string;
  applicationNumber: string;
  status: string;
  submittedAt: string;
  districtPreference1: string;
  districtPreference2: string;
  districtPreference3: string;
  requiresGroundFloor: boolean;
  requiresScribe: boolean;
  feeWaiverEligible: boolean;
  payment: Payment | null;
  allocation: {
    status: string;
    preferenceRank: number | null;
    failureReason: string | null;
    seat: {
      seatNumber: number;
      groundFloorCompatible: boolean;
      scribeAvailable: boolean;
      centreSession: {
        centre: { name: string; district: { name: string } };
        session: { dayNumber: number; shiftNumber: number };
      };
    } | null;
  } | null;
}

export interface Card {
  status: string;
  version: number | null;
  generatedAt: string | null;
  downloadAvailable: boolean;
}

export interface ResultRevision {
  id: string;
  revision: number;
  rawMarks: string;
  normalizedMarks: string;
  wrongAnswerCount: number;
  blankAnswerCount: number;
  reason: string;
  createdAt: string;
  answerSheet: { logicalSheetId: string };
  answerKeyVersion: { versionNumber: number };
  normalizationVersion: { versionNumber: number };
}

export interface Progress {
  id: string;
  status: string;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  createdAt: string;
}

export interface ScoringRun extends Progress {
  answerKeyVersionId: string;
  normalizationVersionId: string;
  reason: string;
  skippedSheets: number;
  queuedJobs?: number;
  processingJobs?: number;
  publishedAt: string | null;
}

export interface Operations {
  applications: number;
  allocated: number;
  unallocated: number;
  capacity: number;
  admitRuns: Progress[];
}

export interface Session {
  id: string;
  dayNumber: number;
  shiftNumber: number;
  _count: { answerSheets: number };
  answerKeyVersions: { id: string; versionNumber: number; revisionReason: string }[];
  normalizationStatistics: { normalizationVersion: { id: string; versionNumber: number; reason: string } }[];
  scoringRuns: ScoringRun[];
}

export interface Batch {
  submissionId: string;
  expectedSheetCount: number;
  uploadedSheetCount: number;
  missingSheetIds: string[];
  uploadCompletedAt: string | null;
  queuedScoringJobCount: number;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data?: unknown) {
    super(message);
  }
}

export async function api<T>(path: string, options: { token?: string; body?: object; signal?: AbortSignal } = {}): Promise<T> {
  const headers = new Headers({ accept: "application/json" });
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.body) headers.set("content-type", "application/json");
  const response = await fetch(path, {
    method: options.body ? "POST" : "GET", headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: options.signal ?? AbortSignal.timeout(30_000),
    cache: "no-store",
  });
  const result = await response.json().catch(() => null) as { data?: T; message?: string } | null;
  if (!response.ok || result?.data === undefined) {
    throw new ApiError(result?.message ?? `Request failed (HTTP ${response.status}).`, response.status, result?.data);
  }
  return result.data;
}

export async function saveAdmitCard(applicationId: string, token: string, label: string) {
  const response = await fetch(`/api/applications/${encodeURIComponent(applicationId)}/admit-card/download`, {
    headers: { authorization: `Bearer ${token}` },
    cache: "no-store", signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/pdf")) {
    const issue = await response.json().catch(() => null) as { message?: string } | null;
    throw new ApiError(issue?.message ?? "The admit card is unavailable. Refresh its status and try again.", response.status);
  }
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `${label}-admit-card.pdf`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
