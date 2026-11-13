import { collectDiagnostics, type DiagnosticsSnapshot } from "./diagnostics";
import { postFeedbackReport } from "./sync-api";

export type FeedbackKind = "feedback" | "error" | "hang" | "crash";

export interface SubmitFeedbackInput {
  kind: FeedbackKind;
  message: string;
  contact?: string;
  includeDiagnostics: boolean;
  diagnosticsSnapshot?: DiagnosticsSnapshot;
}

interface FeedbackPayload {
  kind: FeedbackKind;
  message: string;
  contact: string;
  platform: DiagnosticsSnapshot["platform"] | "unknown";
  app_version: string;
  route: string;
  diagnostics?: DiagnosticsSnapshot;
}

interface PendingFeedback {
  id: string;
  createdAt: number;
  payload: FeedbackPayload;
}

const PENDING_KEY = "mn-pending-feedback-reports";
const AUTO_SEND_KEY = "mn-feedback-auto-send-errors";
const INTEGRITY_REPORT_KEY = "shushugo:integrity-report";
const ERROR_SEEN_KEY = "mn-feedback-error-signatures";
const RETENTION_MS = 180 * 24 * 60 * 60_000;
export interface ReportCandidate {
  kind: Exclude<FeedbackKind, "feedback">;
  message: string;
  diagnostics: DiagnosticsSnapshot;
}

const candidateListeners = new Set<(candidate: ReportCandidate) => void>();
let pendingCandidate: ReportCandidate | null = null;
export const subscribeReportCandidates = (listener: (candidate: ReportCandidate) => void): (() => void) => {
  candidateListeners.add(listener);
  if (pendingCandidate) {
    listener(pendingCandidate);
    pendingCandidate = null;
  }
  return () => candidateListeners.delete(listener);
};

const readPending = (): PendingFeedback[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    const pending = parsed.filter((item) => item?.payload?.kind && typeof item.payload.message === "string"
      && Number.isFinite(item.createdAt) && now - item.createdAt <= RETENTION_MS) as PendingFeedback[];
    if (pending.length !== parsed.length) writePending(pending);
    return pending;
  } catch { return []; }
};

const writePending = (items: PendingFeedback[]): boolean => {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(items.slice(-20)));
    return true;
  } catch { return false; }
};

export const getAutoSendErrors = (): boolean => {
  try { return localStorage.getItem(AUTO_SEND_KEY) === "true"; } catch { return false; }
};

export const setAutoSendErrors = (enabled: boolean): void => {
  try { localStorage.setItem(AUTO_SEND_KEY, String(enabled)); } catch { /* keep the current session usable */ }
}

export const getIntegrityReportChoice = (): 'on' | 'off' | null => {
  try {
    const choice = localStorage.getItem(INTEGRITY_REPORT_KEY);
    return choice === 'on' || choice === 'off' ? choice : null;
  } catch { return null; }
};

export const setIntegrityReportChoice = (on: boolean): void => {
  try { localStorage.setItem(INTEGRITY_REPORT_KEY, on ? 'on' : 'off'); } catch { /* 存储不可写时仍可继续使用。 */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(INTEGRITY_REPORT_KEY));
};

/** At most one prompt per serious error class every 24 hours. */
export const claimErrorReport = (kind: FeedbackKind, message: string, route: string, now = Date.now()): boolean => {
  void message;
  void route;
  if (kind === "feedback" || kind === "crash") return false;
  try {
    const seen = JSON.parse(localStorage.getItem(ERROR_SEEN_KEY) ?? "{}") as Partial<Record<"error" | "hang", number>>;
    const lastAt = Number(seen[kind] ?? 0);
    if (lastAt > 0 && now - lastAt < 24 * 60 * 60_000) return false;
    localStorage.setItem(ERROR_SEEN_KEY, JSON.stringify({ ...seen, [kind]: now }));
    return true;
  } catch { return true; }
};

const makePayload = (input: SubmitFeedbackInput): FeedbackPayload => {
  const diagnostics = input.includeDiagnostics ? input.diagnosticsSnapshot ?? collectDiagnostics() : undefined;
  return {
    kind: input.kind,
    message: Array.from(input.message.trim()).slice(0, 2_000).join(""),
    contact: Array.from(input.contact?.trim() ?? "").slice(0, 100).join(""),
    platform: diagnostics?.platform ?? "unknown",
    app_version: diagnostics?.appVersion ?? "",
    route: diagnostics?.route ?? "",
    ...(diagnostics ? { diagnostics } : {})
  };
};

const remember = (payload: FeedbackPayload): boolean => writePending([
  ...readPending(),
  { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, createdAt: Date.now(), payload }
]);

export type FeedbackDelivery = "sent" | "queued";

/**
 * 先落本地再发：小程序里一次云请求（云函数 → Cloudflare）要 1–5 秒，2026-09-27 真机「点发送到成功五秒」。
 * 落进待发队列就算收下了，界面立刻说「收到啦」，后台发；发不出去留在队列里，下次启动 / 联网再补。
 * 只有本机连队列都存不下时才当场发送、等结果。
 */
export const submitFeedback = async (input: SubmitFeedbackInput): Promise<FeedbackDelivery> => {
  const payload = makePayload(input);
  if (remember(payload)) {
    void flushPendingFeedback();
    return "sent";
  }
  try {
    await postFeedbackReport(payload);
    return "sent";
  } catch {
    throw new Error("暂时无法发送，且本机没有足够空间保存这条意见。");
  }
};

/**
 * 每发完一条就按 id 从**当前**队列里删掉它、再读下一条。
 * ⚠️ 别改回「开头读一份快照、发完写回快照剩下的」：补发途中新提交的那条会被旧快照整个盖掉。
 */
let flushInFlight: Promise<void> | null = null;
export const flushPendingFeedback = (): Promise<void> => {
  if (flushInFlight) return flushInFlight;
  flushInFlight = (async () => {
    for (let sent = 0; sent < 20; sent += 1) {
      const [next] = readPending();
      if (!next) return;
      try {
        await postFeedbackReport(next.payload);
      } catch { return; }
      if (!writePending(readPending().filter((entry) => entry.id !== next.id))) return;
    }
  })().finally(() => { flushInFlight = null; });
  return flushInFlight;
};

export const emitReportCandidate = (candidate: ReportCandidate): void => {
  if (candidateListeners.size === 0) {
    pendingCandidate = candidate;
    return;
  }
  candidateListeners.forEach((listener) => listener(candidate));
};
