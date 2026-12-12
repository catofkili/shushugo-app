import { Preferences } from "@capacitor/preferences";
import { Capacitor } from "@capacitor/core";
import { cloudFetch } from "./cloud-fetch";
import { getDatabase } from "./database";
import { clearEntitlements, getEntitlements, ProductId, saveEntitlements, type EntitlementState, type LaunchGiftAvailability } from "./entitlements";
import { flushPendingSave, getLocalDataRevision, saveDatabase } from "./storage";
import { notifyProgressUpdated } from "./progress-events";
import { ensureSeedData, ensureUserTables } from "./study-core";
import { perfTimeAsync } from "./perf-marks";
import { ensureSyncSchema, getDeviceId } from "./sync/schema";
import {
  compressSyncSnapshot,
  decompressSyncSnapshot,
  exportSyncSnapshot,
  SYNC_PROTOCOL_VERSION,
  SYNC_SNAPSHOT_FORMAT,
  type SyncSnapshotCompression
} from "./sync/snapshot";
export { exportSyncSnapshot, getSnapshotCapacity } from "./sync/snapshot";
import { PRIVACY_POLICY_VERSION, USER_AGREEMENT_VERSION } from "./legal-versions";
import { getCloudAccessToken, removeCloudAccessToken, setCloudAccessToken } from "./secure-token";
import type { DuelAnswer, DuelQuestion, DuelScore, DuelWinner, TeamDayStatus } from "./team-rules";

export interface CloudSession {
  configured: boolean;
  email?: string;
  token?: string;
  emailVerified?: boolean;
  emailVerificationRequired?: boolean;
  displayName?: string;
  authProviders?: Array<"email" | "apple" | "wechat">;
  isNewAccount?: boolean;
}

interface TokenResponse {
  access_token: string;
  email: string;
  emailVerified?: boolean;
  emailVerificationRequired?: boolean;
  displayName?: string;
  authProviders?: Array<"email" | "apple" | "wechat">;
  isNewAccount?: boolean;
  entitlements?: CloudEntitlements;
}

export interface CloudAuthConfig {
  appleEnabled: boolean;
  appleClientId?: string | null;
  wechatAppEnabled: boolean;
  turnstileEnabled: boolean;
  reviewLoginOpen?: boolean;
}

export interface CloudUserProfile {
  email: string;
  display_name?: string | null;
  bio?: string | null;
  target_level?: string | null;
  avatar?: string | null;
  profile_updated_at?: string | null;
  email_verified_at?: string | null;
  authProviders?: Array<"email" | "apple" | "wechat">;
}

interface PullResponse {
  db_data: string;
  last_modified: string;
  generation?: number;
}

interface CloudSnapshotPayload {
  bytes: Uint8Array;
  lastModified: string;
  generation?: number;
  format: string;
  compression: SyncSnapshotCompression;
}

interface PushResponse {
  timestamp: string;
  generation?: number;
}

interface SyncStatusResponse {
  available: boolean;
  last_modified: string | null;
  byte_length: number;
  generation?: number;
}

interface CloudSyncState {
  lastSyncedGeneration?: number;
  lastSyncedModified?: string;
  localDirty: boolean;
  conflictModified?: string;
}

export type CloudSyncStatus = "skipped" | "idle" | "uploaded" | "downloaded" | "merged" | "conflict" | "signed-out" | "error";

export interface CloudSyncEventDetail {
  status: CloudSyncStatus;
  automatic: boolean;
  message?: string;
}

export interface CloudWeeklyReportIndexItem {
  week_start: string;
  uploaded_at: string;
  byte_length: number;
}

export interface CloudTeamMember {
  title?: string | null;
  memberId: string;
  name: string;
  avatar: string;
  isMe: boolean;
  isOwner: boolean;
  studyCount: number;
  completed: boolean;
  cheersReceived: number;
  cheeredByMe: boolean;
  wordCount: number;
  activeMinutes: number;
  cells: TeamDayStatus[];
  daysPassed: number;
}

export interface CloudTeam {
  id: string;
  name: string;
  targetLevel: string;
  emoji: string;
  visibility: "public" | "invite";
  maxMembers: number;
  inviteCode: string;
  isOwner: boolean;
  memberCount: number;
  activeCount: number;
  totalStudyCount: number;
  streak: number;
  members: CloudTeamMember[];
  period: { start: string; end: string; dayNumber: number; broken: boolean; culprits: string[]; accruedAmount: number };
  leaveOpportunity: { studyDay: string; periodStart: string; used: boolean } | null;
}

export interface CloudTeamActivity {
  studyDay: string;
  studyCount: number;
  completed: boolean;
  wordCount: number;
  activeMinutes: number;
}

export interface CloudTeamRewards {
  periods: Array<{ team_id: string; period_start: string; amount: number }>;
  wins: Array<{ iso_week: string; duel_id: string }>;
}

export interface CloudDuel {
  id: string;
  creatorName: string;
  levels: string[];
  questionCount: number;
  questions: DuelQuestion[];
  creatorScore: DuelScore;
  opponentScore: DuelScore | null;
  winner: DuelWinner | null;
  decidedAt: string | null;
  createdAt: string;
  role: "creator" | "opponent" | "spectator";
  available: boolean;
  opponentLinked: boolean;
}

export interface CloudTeamPlazaItem {
  id: string;
  name: string;
  targetLevel: string;
  emoji: string;
  maxMembers: number;
  memberCount: number;
  activeCount: number;
  streak: number;
}

export type CloudSyncTrigger = "startup" | "login" | "foreground" | "online" | "poll" | "local-change";

interface CloudEntitlements {
  isPro: boolean;
  source: string;
  productId?: ProductId;
  expiresAt?: string;
  launchGift?: LaunchGiftAvailability;
  updatedAt: string;
}

const API_URL = (import.meta.env.VITE_SYNC_API_URL ?? "").replace(/\/+$/g, "");
const EMAIL_KEY = "mn_cloud_sync_email";
const EMAIL_VERIFIED_KEY = "mn_cloud_sync_email_verified";
const EMAIL_VERIFICATION_REQUIRED_KEY = "mn_cloud_sync_email_verification_required";
const DISPLAY_NAME_KEY = "mn_cloud_display_name";
const AUTH_PROVIDERS_KEY = "mn_cloud_auth_providers";
const SYNC_STATE_KEY_PREFIX = "mn_cloud_sync_state:";
const LOCAL_SYNC_OWNER_KEY = "mn_cloud_sync_owner_email";
export const CLOUD_SYNC_EVENT = "shushugo-cloud-sync";
export const LEVEL_PLAN_TRIAL_EXPIRES_KEY = "mn-level-plan-trial-expires-at";
export const LEVEL_PLAN_TRIAL_NOTICE_KEY = "mn-level-plan-trial-expiry-noticed";
export const CLOUD_SYNC_REQUEST_EVENT = "shushugo-cloud-sync-request";
export const CLOUD_AUTH_EVENT = "shushugo-cloud-auth";
// 当前同步传输的是整份 SQLite 快照。先等待用户停止连续操作，再上传；
// 同一前台会话最多每 5 分钟自动上传一次，避免每答一道题都发送整库。
const AUTO_SYNC_DEBOUNCE_MS = 30_000;
const AUTO_SYNC_MIN_UPLOAD_INTERVAL_MS = 5 * 60_000;
const AUTO_SYNC_MIN_CHECK_INTERVAL_MS = 60_000;
const AUTO_SYNC_POLL_MS = 5 * 60_000;
/**
 * 空转轮询的上限。
 *
 * 原来是固定 5 分钟一跳、而且页面藏起来也照跳 —— 一台开着不动的设备一天要打
 * 288 次 /api/sync/status，全部是「没变化」。请求数是这套同步唯一按次计费的东西
 * （R2 出口免费、快照哈希没变时服务端在写对象之前就返回了），所以空转的那些
 * 才是账单上真正的部分。
 *
 * 现在两条：页面不可见时不发请求（回到前台有 visibilitychange 立刻补一次，
 * 什么都不会漏），连续空转则 5 → 10 → 20 → 40 分钟退避。任何本地改动、
 * 回到前台、网络恢复都会把它打回 5 分钟，所以「另一台设备刚学完」这种情况
 * 该多快还是多快 —— 变慢的只有「App 开着但没人动」的那段。
 */
const AUTO_SYNC_POLL_MAX_MS = 40 * 60_000;

let autoSyncInFlight: Promise<CloudSyncEventDetail> | null = null;
let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
let autoSyncPollTimer: ReturnType<typeof setTimeout> | null = null;
/** 连续几次轮询什么都没发生。只由轮询自己累加，用来算退避倍数。 */
let idlePollStreak = 0;
let localChangePending = false;
let autoSyncLifecycleRegistered = false;
let syncLock: Promise<void> = Promise.resolve();
let lastCloudUploadAt = 0;
let lastAutoSyncCheckAt = 0;
let autoSyncBlockedUntil = 0;
// 本次启动有没有把云端并进过本机。云游标存在 Preferences，库文件却可能是从 prev 恢复的旧一代 / 被清过：
// 游标说「云端没变」不能证明本机库完整。所以每次启动后的第一次上传前先并一次云端，之后才信游标（省下每次上传多一次下载）。
let cloudMergedThisLaunch = false;

type CloudSyncLifecycleWindow = Window & {
  __shushugoCloudSyncCleanup?: () => void;
};

export class CloudRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly data: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "CloudRequestError";
  }
}

export const isCloudErrorCode = (error: unknown, code: string): boolean => (
  error instanceof CloudRequestError && error.data.code === code
);

export const getCloudApiUrl = () => API_URL;

const base64ToBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const data = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    data[index] = binary.charCodeAt(index);
  }
  return data;
};

const bytesToArrayBuffer = (data: Uint8Array): ArrayBuffer => (
  data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
);

const requireConfigured = () => {
  if (!API_URL && Capacitor.getPlatform() !== "wechat") {
    throw new Error("还没有配置云同步地址。请先设置 VITE_SYNC_API_URL。");
  }
};

/**
 * 合并云端快照之后补表结构。
 * ⚠️ 小程序上不许调 `ensureSeedData`：那是网页 / App 的内容迁移，要读出厂种子 JSON，而小程序包里那些模块是
 * `seed-guard` 替身，一碰就抛。更糟的是它第一步 `repairSyncedContentMarkers` 会把内容迁移标记全清空
 * （出厂库里没有 content_marker_repair 标记）。2026-09-27 查出：小程序每次从云端拉取，合并已经落进本机库，
 * 随后在这里抛错 → 这次同步被记成失败 → 下次再整套拉取合并一遍。小程序开库另有固定搭配迁移和云端语法种子检查
 * （taro-spike-2/src/platform/database-runtime.weapp.ts），合并后只做 ensureUserTables + ensureSyncSchema。
 */
const ensureStructureAfterMerge = async (): Promise<void> => {
  if (Capacitor.getPlatform() === "wechat") {
    ensureUserTables();
    ensureSyncSchema();
    return;
  }
  await ensureSeedData();
};

const cloudRequestUrl = (path: string) => Capacitor.getPlatform() === "wechat" ? path : `${API_URL}${path}`;

const requestJson = async <T>(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> => {
  requireConfigured();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await cloudFetch(cloudRequestUrl(path), {
      ...init,
      signal: init.signal ?? controller.signal,
      headers: {
        "content-type": "application/json",
        ...init.headers
      }
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new CloudRequestError(
        response.status,
        typeof data?.detail === "string" ? data.detail : `请求失败：${response.status}`,
        data as Record<string, unknown>
      );
    }
    return data as T;
  } finally {
    clearTimeout(timeout);
  }
};

/** Feedback is optional-auth: token lookup or validation must never block a report. */
export const postFeedbackReport = async (payload: object): Promise<void> => {
  let token: string | undefined;
  try { token = await getCloudAccessToken(); } catch { /* an anonymous report is still useful */ }
  await requestJson("/api/feedback", {
    method: "POST",
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
    body: JSON.stringify(payload)
  }, 30_000);
};

const requestCloudSnapshot = async (session: CloudSession): Promise<CloudSnapshotPayload> => {
  if (!session.token) throw new Error("请先登录云同步账号。");
  requireConfigured();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await cloudFetch(cloudRequestUrl("/api/sync/pull"), {
      method: "GET",
      headers: {
        authorization: `Bearer ${session.token}`,
        accept: "application/octet-stream"
      },
      signal: controller.signal
    });
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok) {
      const data = contentType.includes("application/json")
        ? await response.json().catch(() => ({})) as Record<string, unknown>
        : {};
      throw new CloudRequestError(
        response.status,
        typeof data.detail === "string" ? data.detail : `请求失败：${response.status}`,
        data
      );
    }

    // 兼容尚未升级的 Worker：旧接口返回 Base64 JSON；新接口直接返回压缩二进制。
    if (contentType.includes("application/json")) {
      const legacy = await response.json() as PullResponse;
      return {
        bytes: base64ToBytes(legacy.db_data),
        lastModified: legacy.last_modified,
        generation: legacy.generation,
        format: "legacy-full-sqlite",
        compression: "none"
      };
    }

    const compressionHeader = response.headers.get("x-sync-compression");
    const compression: SyncSnapshotCompression = compressionHeader === "gzip" ? "gzip" : "none";
    const compressed = new Uint8Array(await response.arrayBuffer());
    const lastModified = response.headers.get("x-sync-last-modified") ?? "";
    if (!lastModified) throw new Error("云端学习数据缺少版本时间，已保留本机数据。");
    const generationHeader = response.headers.get("x-sync-generation");
    const parsedGeneration = generationHeader === null ? NaN : Number(generationHeader);
    return {
      bytes: await perfTimeAsync("同步 · 解压云端快照", () => decompressSyncSnapshot(compressed, compression)),
      lastModified,
      generation: Number.isFinite(parsedGeneration) ? parsedGeneration : undefined,
      format: response.headers.get("x-sync-format") ?? "legacy-full-sqlite",
      compression
    };
  } finally {
    clearTimeout(timeout);
  }
};

const syncStateKey = (email: string) => `${SYNC_STATE_KEY_PREFIX}${encodeURIComponent(email)}`;

const getSyncState = async (email: string): Promise<CloudSyncState> => {
  const { value } = await Preferences.get({ key: syncStateKey(email) });
  if (!value) return { localDirty: false };
  try {
    const state = JSON.parse(value) as Partial<CloudSyncState>;
    return {
      lastSyncedGeneration: Number.isFinite(Number(state.lastSyncedGeneration))
        ? Number(state.lastSyncedGeneration)
        : undefined,
      lastSyncedModified: typeof state.lastSyncedModified === "string" ? state.lastSyncedModified : undefined,
      localDirty: state.localDirty === true,
      conflictModified: typeof state.conflictModified === "string" ? state.conflictModified : undefined
    };
  } catch {
    return { localDirty: false };
  }
};

const saveSyncState = async (email: string, state: CloudSyncState): Promise<void> => {
  await Preferences.set({ key: syncStateKey(email), value: JSON.stringify(state) });
};

const getLocalSyncOwner = async (): Promise<string | undefined> => {
  const { value } = await Preferences.get({ key: LOCAL_SYNC_OWNER_KEY });
  return value || undefined;
};

/** 当前本地学习库绑定的账号；周报页面用它避免账号切换后串看本地快照。 */
export const getLocalSyncOwnerEmail = async (): Promise<string | undefined> => getLocalSyncOwner();

const setLocalSyncOwner = async (email: string): Promise<void> => {
  await Preferences.set({ key: LOCAL_SYNC_OWNER_KEY, value: email });
};

const clearLocalSyncOwner = async (): Promise<void> => {
  await Preferences.remove({ key: LOCAL_SYNC_OWNER_KEY });
};

/**
 * 自动同步、手动上传、手动拉取共用同一把锁。
 * 否则设置页点击“拉取”恰好撞上后台轮询时,两个完整数据库操作会互相覆盖。
 */
const withSyncLock = async <T>(operation: () => Promise<T>): Promise<T> => {
  const previous = syncLock;
  let release!: () => void;
  syncLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
};

// 小程序首页可先用旧库。自动同步和手动拉/推都要等编号迁完才冲盘、取 revision、做快照。
// 不放进 withSyncLock：登录本身也用这把锁，首次设定时仍要能边下载边登录。
let beforeCloudSync: Promise<unknown> | undefined;
export function deferCloudSyncUntil(ready: Promise<unknown>) {
  beforeCloudSync = ready;
  const clear = () => { if (beforeCloudSync === ready) beforeCloudSync = undefined; };
  void ready.then(clear, clear);
}
const flushBeforeCloudSync = () => beforeCloudSync ? beforeCloudSync.then(flushPendingSave) : flushPendingSave();

let cloudSyncIssue = "";
export const getCloudSyncIssue = () => cloudSyncIssue;

const emitCloudSyncEvent = (detail: CloudSyncEventDetail): void => {
  // 常驻横幅只挂「要用户动手」的两种：登录过期、冲突。断网 / 服务端临时失败会自己重试，挂红条只是噪音。
  if (detail.status === "conflict" || detail.status === "signed-out") cloudSyncIssue = detail.message || "云备份未完成。";
  else if (["uploaded", "downloaded", "merged"].includes(detail.status)) cloudSyncIssue = "";
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<CloudSyncEventDetail>(CLOUD_SYNC_EVENT, { detail }));
  }
};

const markLocalSyncDirty = async (): Promise<void> => {
  const session = await getCloudSession();
  if (!session.email) return;
  const state = await getSyncState(session.email);
  if (!state.localDirty) {
    await saveSyncState(session.email, { ...state, localDirty: true });
  }
};

export function requestCloudAutoSync(reason: CloudSyncTrigger = "local-change"): void {
  if (reason === "local-change") {
    localChangePending = true;
    void markLocalSyncDirty().catch(() => undefined);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<{ reason: CloudSyncTrigger }>(CLOUD_SYNC_REQUEST_EVENT, { detail: { reason } }));
  }
}

const applyCloudEntitlements = (data?: CloudEntitlements): EntitlementState | undefined => {
  if (!data) return undefined;
  if (data.productId === "shushugo_pro_trial" && data.expiresAt && typeof localStorage !== "undefined") {
    if (localStorage.getItem(LEVEL_PLAN_TRIAL_EXPIRES_KEY) !== data.expiresAt) {
      localStorage.removeItem(LEVEL_PLAN_TRIAL_NOTICE_KEY);
    }
    localStorage.setItem(LEVEL_PLAN_TRIAL_EXPIRES_KEY, data.expiresAt);
  }
  return saveEntitlements({
    isPro: data.isPro,
    source: data.isPro && data.source === "trial" ? "trial" : data.isPro ? "cloud" : "free",
    productId: data.productId,
    expiresAt: data.expiresAt,
    ...(data.launchGift ? { launchGift: data.launchGift } : {})
  });
};

export async function getCloudSession(): Promise<CloudSession> {
  const [
    storedToken,
    { value: storedEmail },
    { value: emailVerified },
    { value: emailVerificationRequired },
    { value: displayName },
    { value: authProviders }
  ] = await Promise.all([
    getCloudAccessToken(),
    Preferences.get({ key: EMAIL_KEY }),
    Preferences.get({ key: EMAIL_VERIFIED_KEY }),
    Preferences.get({ key: EMAIL_VERIFICATION_REQUIRED_KEY }),
    Preferences.get({ key: DISPLAY_NAME_KEY }),
    Preferences.get({ key: AUTH_PROVIDERS_KEY })
  ]);
  let parsedProviders: Array<"email" | "apple" | "wechat"> | undefined;
  try {
    const parsed = authProviders ? JSON.parse(authProviders) : undefined;
    if (Array.isArray(parsed)) parsedProviders = parsed.filter((item) => item === "email" || item === "apple" || item === "wechat");
  } catch {
    parsedProviders = undefined;
  }
  return {
    configured: Boolean(API_URL),
    token: storedToken,
    email: storedEmail ?? undefined,
    emailVerified: emailVerified === "true",
    emailVerificationRequired: emailVerificationRequired === "true",
    displayName: displayName ?? undefined,
    authProviders: parsedProviders
  };
}

async function saveCloudSession(data: TokenResponse) {
  await setCloudAccessToken(data.access_token);
  await Preferences.set({ key: EMAIL_KEY, value: data.email });
  await Preferences.set({ key: EMAIL_VERIFIED_KEY, value: data.emailVerified ? "true" : "false" });
  await Preferences.set({
    key: EMAIL_VERIFICATION_REQUIRED_KEY,
    value: data.emailVerificationRequired ? "true" : "false"
  });
  if (data.displayName) await Preferences.set({ key: DISPLAY_NAME_KEY, value: data.displayName });
  else await Preferences.remove({ key: DISPLAY_NAME_KEY });
  await Preferences.set({ key: AUTH_PROVIDERS_KEY, value: JSON.stringify(data.authProviders ?? ["email"]) });
  applyCloudEntitlements(data.entitlements);
  emitCloudAuthEvent(await getCloudSession());
}

const emitCloudAuthEvent = (session: CloudSession): void => {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<CloudSession>(CLOUD_AUTH_EVENT, { detail: session }));
  }
};

export async function listCloudWeeklyReports(): Promise<CloudWeeklyReportIndexItem[]> {
  const session = await getCloudSession();
  if (!session.token) throw new Error("请先登录云同步账号。");
  const data = await requestJson<{ reports: CloudWeeklyReportIndexItem[] }>("/api/weekly-reports", {
    method: "GET",
    headers: { authorization: `Bearer ${session.token}` }
  });
  return data.reports ?? [];
}

export async function getCloudWeeklyReport(weekStart: string): Promise<unknown> {
  const session = await getCloudSession();
  if (!session.token) throw new Error("请先登录云同步账号。");
  return requestJson<unknown>(`/api/weekly-report?week_start=${encodeURIComponent(weekStart)}`, {
    method: "GET",
    headers: { authorization: `Bearer ${session.token}` }
  });
}

export async function putCloudWeeklyReport(weekStart: string, report: unknown): Promise<void> {
  const session = await getCloudSession();
  if (!session.token) throw new Error("请先登录云同步账号。");
  await requestJson("/api/weekly-report", {
    method: "PUT",
    headers: { authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ week_start: weekStart, report })
  });
}

export async function deleteCloudWeeklyReport(weekStart: string): Promise<void> {
  const session = await getCloudSession();
  if (!session.token) throw new Error("请先登录云同步账号。");
  await requestJson(`/api/weekly-report?week_start=${encodeURIComponent(weekStart)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${session.token}` }
  });
}

export async function getCloudAuthConfig(): Promise<CloudAuthConfig> {
  // 小程序没有 API_URL（请求走云函数转发），不能按它判断「没配云同步」，否则审核登录入口永远不出现。
  if (!API_URL && Capacitor.getPlatform() !== "wechat") return { appleEnabled: false, wechatAppEnabled: false, turnstileEnabled: false, reviewLoginOpen: false };
  return requestJson<CloudAuthConfig>("/api/auth/config", { method: "GET" });
}

export async function cloudRegister(
  email: string,
  password: string,
  displayName?: string,
  turnstileToken?: string
): Promise<CloudSession> {
  return withSyncLock(async () => {
    const data = await requestJson<TokenResponse>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        display_name: displayName,
        terms_version: USER_AGREEMENT_VERSION,
        privacy_version: PRIVACY_POLICY_VERSION,
        turnstile_token: turnstileToken
      })
    });
    await saveCloudSession(data);
    requestCloudAutoSync("login");
    return { ...(await getCloudSession()), isNewAccount: data.isNewAccount };
  });
}

export async function cloudLogin(email: string, password: string, turnstileToken?: string): Promise<CloudSession> {
  return withSyncLock(async () => {
    const data = await requestJson<TokenResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password, turnstile_token: turnstileToken })
    });
    await saveCloudSession(data);
    requestCloudAutoSync("login");
    return { ...(await getCloudSession()), isNewAccount: data.isNewAccount };
  });
}

export interface AppleLoginCredential {
  identityToken: string;
  nonce: string;
  email?: string;
  displayName?: string;
  consentAccepted?: boolean;
}

export interface WechatAppLoginCredential {
  code: string;
  displayName?: string;
  consentAccepted?: boolean;
}

export interface WechatMiniLoginCredential {
  code: string;
  createAccount?: boolean;
  displayName?: string;
  consentAccepted?: boolean;
}

export async function cloudWechatAppLogin(credential: WechatAppLoginCredential): Promise<CloudSession> {
  return withSyncLock(async () => {
    const data = await requestJson<TokenResponse>("/api/auth/wechat-app", {
      method: "POST",
      body: JSON.stringify({
        code: credential.code,
        display_name: credential.displayName,
        terms_version: credential.consentAccepted ? USER_AGREEMENT_VERSION : undefined,
        privacy_version: credential.consentAccepted ? PRIVACY_POLICY_VERSION : undefined
      })
    });
    await saveCloudSession(data);
    requestCloudAutoSync("login");
    return { ...(await getCloudSession()), isNewAccount: data.isNewAccount };
  });
}

/** 微信小程序使用自己的 wx.login code；App 的 /wechat-app OAuth 路径保持独立。 */
export async function cloudWechatMiniLogin(credential: WechatMiniLoginCredential): Promise<CloudSession> {
  return withSyncLock(async () => {
    const data = await requestJson<TokenResponse>("/api/auth/wechat", {
      method: "POST",
      body: JSON.stringify({
        code: credential.code,
        create_account: credential.createAccount === true,
        display_name: credential.displayName,
        terms_version: credential.consentAccepted ? USER_AGREEMENT_VERSION : undefined,
        privacy_version: credential.consentAccepted ? PRIVACY_POLICY_VERSION : undefined
      })
    });
    await saveCloudSession(data);
    requestCloudAutoSync("login");
    return { ...(await getCloudSession()), isNewAccount: data.isNewAccount };
  });
}

export function cloudReviewLogin(account: string, password: string): Promise<CloudSession> {
  return withSyncLock(() => requestJson<TokenResponse>("/api/auth/review-login", {
      method: "POST",
      body: JSON.stringify({ account, password })
    }).then((data) => saveCloudSession(data).then(() => {
      requestCloudAutoSync("login");
      return getCloudSession().then((session) => ({ ...session, isNewAccount: data.isNewAccount }));
    })));
}

/** 给已有邮箱账号发微信关联验证码；服务端对已注册和未注册邮箱返回同一结果。 */
export async function requestCloudWechatLinkCode(email: string): Promise<void> {
  await requestJson("/api/auth/request-wechat-link", {
    method: "POST",
    body: JSON.stringify({ email: email.trim() })
  });
}

/** 邮箱验证码 + 新的一次性 wx.login code 关联；完成后按同一同步会话保存并触发同步。 */
export async function linkCloudWechatMini(
  email: string,
  emailCode: string,
  code: string,
  consentAccepted: boolean
): Promise<CloudSession> {
  return withSyncLock(async () => {
    const data = await requestJson<TokenResponse & { linked?: boolean }>("/api/auth/link-wechat", {
      method: "POST",
      body: JSON.stringify({
        email: email.trim(),
        email_code: emailCode.trim(),
        code,
        terms_version: consentAccepted ? USER_AGREEMENT_VERSION : undefined,
        privacy_version: consentAccepted ? PRIVACY_POLICY_VERSION : undefined
      })
    });
    await saveCloudSession(data);
    requestCloudAutoSync("login");
    return { ...(await getCloudSession()), isNewAccount: data.isNewAccount };
  });
}

export async function linkCloudWechatApp(code: string): Promise<CloudSession> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录原账号。");
  const result = await requestJson<{ authProviders?: Array<"email" | "apple" | "wechat"> }>("/api/auth/link-wechat-app", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ code })
  });
  await Preferences.set({ key: AUTH_PROVIDERS_KEY, value: JSON.stringify(result.authProviders ?? ["wechat"]) });
  const session = await getCloudSession();
  emitCloudAuthEvent(session);
  return session;
}

export async function cloudAppleLogin(credential: AppleLoginCredential): Promise<CloudSession> {
  return withSyncLock(async () => {
    const data = await requestJson<TokenResponse>("/api/auth/apple", {
      method: "POST",
      body: JSON.stringify({
        identity_token: credential.identityToken,
        nonce: credential.nonce,
        email: credential.email,
        display_name: credential.displayName,
        terms_version: credential.consentAccepted ? USER_AGREEMENT_VERSION : undefined,
        privacy_version: credential.consentAccepted ? PRIVACY_POLICY_VERSION : undefined
      })
    });
    await saveCloudSession(data);
    requestCloudAutoSync("login");
    return { ...(await getCloudSession()), isNewAccount: data.isNewAccount };
  });
}

export async function linkCloudApple(credential: AppleLoginCredential): Promise<CloudSession> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先用邮箱密码登录。");
  const result = await requestJson<{ authProviders?: Array<"email" | "apple" | "wechat"> }>("/api/auth/link-apple", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ identity_token: credential.identityToken, nonce: credential.nonce })
  });
  await Preferences.set({ key: AUTH_PROVIDERS_KEY, value: JSON.stringify(result.authProviders ?? ["email", "apple"]) });
  const session = await getCloudSession();
  emitCloudAuthEvent(session);
  return session;
}

export async function cloudLogout(): Promise<CloudSession> {
  return withSyncLock(async () => {
    const { token } = await getCloudSession();
    if (token) {
      await requestJson("/api/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` }
      }).catch(() => undefined);
    }
    await removeCloudAccessToken();
    await Preferences.remove({ key: EMAIL_KEY });
    await Preferences.remove({ key: EMAIL_VERIFIED_KEY });
    await Preferences.remove({ key: EMAIL_VERIFICATION_REQUIRED_KEY });
    await Preferences.remove({ key: DISPLAY_NAME_KEY });
    await Preferences.remove({ key: AUTH_PROVIDERS_KEY });
    localChangePending = false;
    const session = await getCloudSession();
    emitCloudAuthEvent(session);
    return session;
  });
}

export async function deleteCloudAccount(
  password: string,
  appleCredential?: Pick<AppleLoginCredential, "identityToken" | "nonce">
): Promise<CloudSession> {
  return withSyncLock(async () => {
    const { token } = await getCloudSession();
    if (!token) throw new Error("请先登录云同步账号。");
    await requestJson("/api/auth/delete-account", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        password,
        apple_identity_token: appleCredential?.identityToken,
        apple_nonce: appleCredential?.nonce
      })
    });
    await removeCloudAccessToken();
    await Preferences.remove({ key: EMAIL_KEY });
    await Preferences.remove({ key: EMAIL_VERIFIED_KEY });
    await Preferences.remove({ key: DISPLAY_NAME_KEY });
    await Preferences.remove({ key: AUTH_PROVIDERS_KEY });
    // 云端权益随账号一起删除;本地缓存的 cloud 来源权益也要回退,
    // App Store 购买仍可通过"恢复购买"重新激活。
    if (getEntitlements().source === "cloud") {
      clearEntitlements();
    }
    await clearLocalSyncOwner();
    localChangePending = false;
    const session = await getCloudSession();
    emitCloudAuthEvent(session);
    return session;
  });
}

export async function changeCloudPassword(currentPassword: string, newPassword: string): Promise<string> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录账号。");
  await requestJson("/api/auth/change-password", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword })
  });
  return "账号密码已修改。";
}

export async function sendCloudVerificationEmail(): Promise<string> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录云同步账号。");
  await requestJson("/api/auth/send-verification-email", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` }
  });
  return "验证码已发送到你的邮箱。";
}

export async function verifyCloudEmail(code: string): Promise<CloudSession> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录云同步账号。");
  await requestJson("/api/auth/verify-email", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ code })
  });
  await Preferences.set({ key: EMAIL_VERIFIED_KEY, value: "true" });
  const session = await getCloudSession();
  emitCloudAuthEvent(session);
  return session;
}

export async function requestCloudPasswordReset(email: string, turnstileToken?: string): Promise<string> {
  await requestJson("/api/auth/request-password-reset", {
    method: "POST",
    body: JSON.stringify({ email, turnstile_token: turnstileToken })
  });
  return "如果该邮箱已注册，验证码会发送到邮箱。";
}

export async function getCloudUserProfile(): Promise<CloudUserProfile> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录账号。");
  return requestJson<CloudUserProfile>("/api/user/profile", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` }
  });
}

export async function updateCloudUserProfile(profile: {
  displayName: string;
  bio: string;
  targetLevel: string;
  avatar?: string | null;
}): Promise<CloudUserProfile> {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录账号。");
  const result = await requestJson<CloudUserProfile>("/api/user/profile", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({
      display_name: profile.displayName,
      bio: profile.bio,
      target_level: profile.targetLevel,
      avatar: profile.avatar
    })
  }, 30_000);
  if (result.display_name) await Preferences.set({ key: DISPLAY_NAME_KEY, value: result.display_name });
  emitCloudAuthEvent(await getCloudSession());
  return result;
}

export const teamRequest = async <T>(path: string, method: "GET" | "POST" | "PUT" = "GET", body?: unknown): Promise<T> => {
  const { token } = await getCloudSession();
  if (!token) throw new Error("请先登录账号。");
  return requestJson<T>(path, {
    method,
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
};

export const getCloudTeam = async (studyDay: string): Promise<CloudTeam | null> => (
  (await teamRequest<{ team: CloudTeam | null }>(`/api/teams/me?day=${encodeURIComponent(studyDay)}`)).team
);

export const getCloudTeamPlaza = async (studyDay: string): Promise<CloudTeamPlazaItem[]> => (
  (await teamRequest<{ teams: CloudTeamPlazaItem[] }>(`/api/teams/plaza?day=${encodeURIComponent(studyDay)}`)).teams
);

export const getCloudTeamOverview = async (input: CloudTeamActivity): Promise<{ team: CloudTeam | null; plaza: CloudTeamPlazaItem[] }> => (
  teamRequest("/api/teams/overview", "POST", input)
);

export const createCloudTeam = async (input: {
  name: string;
  targetLevel: string;
  emoji: string;
  visibility: "public" | "invite";
  displayName?: string;
}): Promise<CloudTeam> => (await teamRequest<{ team: CloudTeam }>("/api/teams", "POST", input)).team;

export const joinCloudTeam = async (input: {
  teamId?: string;
  inviteCode?: string;
  displayName?: string;
}): Promise<CloudTeam> => (await teamRequest<{ team: CloudTeam }>("/api/teams/join", "POST", input)).team;

export const updateCloudTeam = async (input: {
  name: string;
  targetLevel: string;
  emoji: string;
  visibility: "public" | "invite";
}): Promise<CloudTeam> => (await teamRequest<{ team: CloudTeam }>("/api/teams/me", "PUT", input)).team;

export const updateCloudTeamTitle = async (title: string): Promise<string | null> => (
  (await teamRequest<{ title: string | null }>("/api/teams/title", "PUT", { title })).title
);

export const reportCloudTeamActivity = async (input: CloudTeamActivity): Promise<CloudTeam> => (
  (await teamRequest<{ team: CloudTeam }>("/api/teams/activity", "POST", input)).team
);

export const takeCloudTeamLeave = async (studyDay: string): Promise<CloudTeam> => (
  (await teamRequest<{ team: CloudTeam }>("/api/teams/leaves", "POST", { studyDay })).team
);

export const getCloudTeamRewards = (): Promise<CloudTeamRewards> => teamRequest("/api/teams/rewards");

export const createCloudDuel = async (input: { levels: string[]; questionCount: number; questions: DuelQuestion[]; answers: DuelAnswer[] }): Promise<CloudDuel> => (
  (await teamRequest<{ duel: CloudDuel }>("/api/duels", "POST", input)).duel
);

const duelRequest = async (id: string, action?: "submit" | "claim", body?: unknown, opponentToken?: string): Promise<CloudDuel> => {
  const { token } = await getCloudSession();
  const result = await requestJson<{ duel: CloudDuel }>(`/api/duels/${encodeURIComponent(id)}${action ? `/${action}` : ""}`, {
    method: action ? "POST" : "GET",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(opponentToken ? { "x-duel-token": opponentToken } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return result.duel;
};

export const getCloudDuel = (id: string, token?: string): Promise<CloudDuel> => duelRequest(id, undefined, undefined, token);
export const submitCloudDuel = (id: string, answers: DuelAnswer[], token: string): Promise<CloudDuel> => duelRequest(id, "submit", { answers, token });
export const claimCloudDuel = (id: string, token: string): Promise<CloudDuel> => duelRequest(id, "claim", { token });
export const getMyCloudDuels = async (): Promise<CloudDuel[]> => (await teamRequest<{ duels: CloudDuel[] }>("/api/duels/me")).duels;

export const cheerCloudTeamMember = async (memberId: string, studyDay: string): Promise<CloudTeam> => (
  (await teamRequest<{ team: CloudTeam }>("/api/teams/cheers", "POST", { memberId, studyDay })).team
);

export const leaveCloudTeam = async (): Promise<void> => {
  await teamRequest("/api/teams/leave", "POST");
};

export const regenerateCloudTeamInvite = async (): Promise<string> => (
  (await teamRequest<{ inviteCode: string }>("/api/teams/invite/regenerate", "POST")).inviteCode
);

export const reportCloudTeam = async (teamId: string, reason: string): Promise<void> => {
  await teamRequest("/api/teams/report", "POST", { teamId, reason });
};

export async function resetCloudPassword(email: string, code: string, newPassword: string): Promise<string> {
  await requestJson("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ email, code, new_password: newPassword })
  });
  return "密码已重置，请使用新密码登录。";
}

export async function refreshCloudEntitlements(): Promise<EntitlementState | undefined> {
  const { token } = await getCloudSession();
  if (!token) return undefined;
  const data = await requestJson<CloudEntitlements>("/api/entitlements", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` }
  });
  // 云端"非 Pro"不能覆盖本地 StoreKit 权益:买断/订阅可能还没在云端核验过
  // (比如服务端未配置 Apple 密钥)。本地过期由 getEntitlements 自身处理。
  if (data && !data.isPro && getEntitlements().source === "storekit") {
    return undefined;
  }
  return applyCloudEntitlements(data);
}

export async function refreshLaunchGiftAvailability(): Promise<LaunchGiftAvailability | undefined> {
  const { token } = await getCloudSession();
  const data = await requestJson<CloudEntitlements>("/api/entitlements", {
    method: "GET",
    headers: token ? { authorization: `Bearer ${token}` } : undefined
  });
  if (!data.launchGift) return undefined;
  saveEntitlements({ launchGift: data.launchGift });
  return data.launchGift;
}

export async function verifyCloudPurchase(productId: ProductId, transactionId: string): Promise<EntitlementState | undefined> {
  const { token } = await getCloudSession();
  if (!token) return undefined;
  const data = await requestJson<CloudEntitlements>("/api/purchases/verify", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ product_id: productId, transaction_id: transactionId })
  });
  return applyCloudEntitlements(data);
}

export async function claimLaunchGift(): Promise<EntitlementState | undefined> {
  const { token } = await getCloudSession();
  if (!token) return undefined;
  const data = await requestJson<CloudEntitlements>("/api/entitlements/launch-gift", {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` }
  });
  return applyCloudEntitlements(data);
}

export const hasLocalLearningData = (): boolean => {
  const db = getDatabase();
  const tableStatement = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
  const tables = new Set<string>();
  try {
    while (tableStatement.step()) tables.add(String(tableStatement.get()[0]));
  } finally {
    tableStatement.free();
  }
  const checks: Array<[string, string]> = [
    ["reviews", "1"],
    ["grammar_reviews", "1"],
    ["kanji_unit_reviews", "1"],
    ["kanji_char_reviews", "1"],
    ["confusion_reviews", "1"],
    ["kana_reviews", "1"],
    ["word_notes", "1"],
    ["content_favorites", "1"],
    ["checkins", "1"],
    ["progress", "seen_count > 0 OR known_forever = 1"],
    ["grammar_progress", "seen_count > 0 OR known_forever = 1"],
    ["kanji_reading_memory", "seen_count > 0"],
    ["kanji_memory", "seen_count > 0"],
    ["reverse_memory", "seen_count > 0"]
  ];
  return checks.some(([table, condition]) => {
    if (!tables.has(table)) return false;
    const statement = db.prepare(`SELECT COUNT(*) FROM ${table} WHERE ${condition}`);
    try {
      return statement.step() && Number(statement.get()[0] ?? 0) > 0;
    } finally {
      statement.free();
    }
  });
};

const assertLocalSyncOwnership = async (email: string, bindUnownedData = false): Promise<void> => {
  const owner = await getLocalSyncOwner();
  if (owner && owner !== email) {
    throw new Error("本机仍保留另一个账号的学习数据，请先导出并清除本机数据，再操作当前账号的云备份。");
  }
  if (!owner && hasLocalLearningData() && !bindUnownedData) {
    throw new Error("本机已有尚未绑定账号的学习数据，请先上传并绑定当前账号，不能直接混入另一份云端数据。");
  }
};

const pushCloudDatabase = async (
  session: CloudSession,
  baseGeneration: number | undefined,
  baseModified: string | undefined,
  automatic: boolean
): Promise<CloudSyncEventDetail> => {
  if (!session.token || !session.email) throw new Error("请先登录云同步账号。");
  ensureSyncSchema();
  const localRevisionAtUpload = getLocalDataRevision();
  const snapshot = await perfTimeAsync("同步 · 导出本机快照", () => exportSyncSnapshot());
  const { bytes, compression } = await perfTimeAsync("同步 · 压缩快照", () => compressSyncSnapshot(snapshot));

  const operationId = crypto.randomUUID();
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.token}`,
    "content-type": "application/octet-stream",
    "x-sync-format": SYNC_SNAPSHOT_FORMAT,
    "x-sync-protocol-version": String(SYNC_PROTOCOL_VERSION),
    "x-sync-compression": compression,
    "x-sync-operation-id": operationId,
    "x-sync-device-id": getDeviceId()
  };
  if (typeof baseGeneration === "number") headers["x-sync-base-generation"] = String(baseGeneration);
  if (baseModified) headers["x-sync-base-modified"] = baseModified;

  const response = await requestJson<PushResponse>("/api/sync/push", {
    method: "POST",
    headers,
    body: bytesToArrayBuffer(bytes)
  }, 60_000);
  let changedDuringUpload = getLocalDataRevision() !== localRevisionAtUpload;
  await saveSyncState(session.email, {
    lastSyncedGeneration: response.generation,
    lastSyncedModified: response.timestamp,
    localDirty: changedDuringUpload,
    conflictModified: undefined
  });
  await setLocalSyncOwner(session.email);
  // Preferences 写入本身也是异步的；再次检查，覆盖“响应回来后、状态落盘时”
  // 恰好新增答案的窄竞态窗口。
  if (!changedDuringUpload && getLocalDataRevision() !== localRevisionAtUpload) {
    changedDuringUpload = true;
    await saveSyncState(session.email, {
      lastSyncedGeneration: response.generation,
      lastSyncedModified: response.timestamp,
      localDirty: true,
      conflictModified: undefined
    });
  }
  localChangePending = changedDuringUpload;
  lastCloudUploadAt = Date.now();
  if (changedDuringUpload) {
    // 上传期间又产生了答案：重新按“静默 30 秒 + 5 分钟上传间隔”排队，
    // 不能让旧计时器在本次上传刚结束时立刻再发一整份数据库。
    requestCloudAutoSync("local-change");
  } else if (autoSyncTimer !== null) {
    clearTimeout(autoSyncTimer);
    autoSyncTimer = null;
  }
  if (automatic || cloudSyncIssue) emitCloudSyncEvent({ status: "uploaded", automatic });
  return { status: "uploaded", automatic };
};

const pullCloudDatabase = async (
  session: CloudSession,
  automatic: boolean,
  generation?: number,
  expectedLocalRevision?: number
): Promise<CloudSyncEventDetail> => {
  if (!session.token || !session.email) throw new Error("请先登录云同步账号。");
  const data = await requestCloudSnapshot(session);
  if (expectedLocalRevision !== undefined && getLocalDataRevision() !== expectedLocalRevision) {
    throw new Error("同步期间本机产生了新学习记录，已保留本机数据，稍后会自动重试。");
  }
  // 新格式只含用户表；旧格式虽然是整库，也只取其中用户表合并，永不再用
  // 云端快照覆盖本机随 App 版本发布的 words / grammar_points 等内容。
  await perfTimeAsync("同步 · 合并云端快照", async () => {
    const { mergeDatabaseBytes } = await import(/* webpackMode: "lazy", webpackChunkName: "lazy/sync-merge" */ "./sync/merge");
    return mergeDatabaseBytes(data.bytes);
  });
  cloudMergedThisLaunch = true;
  await ensureStructureAfterMerge();
  ensureSyncSchema();
  (await import("./level-plan")).hydrateLevelPlanPreferences();
  await saveDatabase({ notifyCloud: false });
  await saveSyncState(session.email, {
    lastSyncedGeneration: generation ?? data.generation,
    lastSyncedModified: data.lastModified,
    localDirty: localChangePending,
    conflictModified: undefined
  });
  await setLocalSyncOwner(session.email);
  notifyProgressUpdated();
  const message = `已恢复云端备份：${new Date(data.lastModified).toLocaleString()}`;
  if (automatic || cloudSyncIssue) emitCloudSyncEvent({ status: "downloaded", automatic, message });
  return { status: "downloaded", automatic, message };
};

export async function pushCloudBackup(): Promise<string> {
  return withSyncLock(async () => {
    await flushBeforeCloudSync();
    const session = await getCloudSession();
    if (!session.token || !session.email) throw new Error("请先登录云同步账号。");
    await assertLocalSyncOwnership(session.email, true);
    const state = await getSyncState(session.email);
    const remote = await requestJson<SyncStatusResponse>("/api/sync/status", {
      method: "GET",
      headers: { authorization: `Bearer ${session.token}` }
    });
    // ⚠️ 手动上传也先并云端（2026-11-09 cherish 丢数据排查）：重装后「先不登录」学了几题再登录，自动同步报冲突，
    // 拉取又被 assertLocalSyncOwnership 拦住，用户唯一能点的就是「上传」——原来这一下用几题的新库整份盖掉云端旧进度。
    // 合并是按行并集，不会丢本机任何一行。
    if (remote.available && remote.last_modified) await mergeCloudDatabase(session, false);
    await pushCloudDatabase(
      session,
      typeof remote.generation === "number" ? remote.generation : state.lastSyncedGeneration,
      remote.last_modified ?? state.lastSyncedModified,
      false
    );
    return "云端备份已上传。";
  });
}

export async function pullCloudBackup(): Promise<string> {
  return withSyncLock(async () => {
    await flushBeforeCloudSync();
    const localRevision = getLocalDataRevision();
    const session = await getCloudSession();
    if (!session.token || !session.email) throw new Error("请先登录云同步账号。");
    await assertLocalSyncOwnership(session.email);
    const result = await pullCloudDatabase(session, false, undefined, localRevision);
    return result.message ?? "云端备份已恢复。";
  });
}

const mergeCloudDatabase = async (
  session: CloudSession,
  automatic: boolean,
  expectedLocalRevision?: number
): Promise<CloudSyncEventDetail> => {
  if (!session.token || !session.email) throw new Error("请先登录云同步账号。");
  const data = await requestCloudSnapshot(session);
  if (expectedLocalRevision !== undefined && getLocalDataRevision() !== expectedLocalRevision) {
    throw new Error("同步期间本机产生了新学习记录，已保留本机数据，稍后会自动重试。");
  }
  await perfTimeAsync("同步 · 合并云端快照", async () => {
    const { mergeDatabaseBytes } = await import(/* webpackMode: "lazy", webpackChunkName: "lazy/sync-merge" */ "./sync/merge");
    return mergeDatabaseBytes(data.bytes);
  });
  cloudMergedThisLaunch = true;
  await ensureStructureAfterMerge();
  ensureSyncSchema();
  (await import("./level-plan")).hydrateLevelPlanPreferences();
  await saveDatabase({ notifyCloud: false });
  notifyProgressUpdated();
  const message = "已合并两台设备的学习进度，正在上传合并结果。";
  if (automatic) emitCloudSyncEvent({ status: "merged", automatic: true, message });
  return { status: "merged", automatic, message };
};

let silentReloginTried = false;

/**
 * 会话已失效（token 过期或在别处被吊销）：清掉本地登录态并提示重新登录。
 * 学习数据一律保留 —— 本机数据的归属仍然是这个账号，重新登录后按行合并即可。
 */
const handleExpiredSession = async (): Promise<CloudSyncEventDetail> => {
  await removeCloudAccessToken();
  await Preferences.remove({ key: EMAIL_VERIFIED_KEY });
  localChangePending = false;
  emitCloudAuthEvent(await getCloudSession());
  const message = "云同步登录已过期，请重新登录后继续同步。";
  emitCloudSyncEvent({ status: "signed-out", automatic: true, message });
  return { status: "signed-out", automatic: true, message };
};

export async function autoSyncCloudDatabase(trigger: CloudSyncTrigger = "startup"): Promise<CloudSyncEventDetail> {
  if (autoSyncInFlight) return autoSyncInFlight;

  const now = Date.now();
  if (now < autoSyncBlockedUntil) {
    return { status: "skipped", automatic: true };
  }
  // 高频切换前后台或网络抖动不应反复查询服务端。登录、启动和本地修改
  // 仍可立即进入各自的同步流程。
  if (
    (trigger === "foreground" || trigger === "online" || trigger === "poll")
    && now - lastAutoSyncCheckAt < AUTO_SYNC_MIN_CHECK_INTERVAL_MS
  ) {
    return { status: "idle", automatic: true };
  }
  lastAutoSyncCheckAt = now;

  autoSyncInFlight = (async () => {
    return withSyncLock(async () => {
      try {
        const session = await getCloudSession();
        if (!session.token || !session.email) return { status: "skipped", automatic: true } as CloudSyncEventDetail;
        // 小程序首次安装：库还在后台下，登录（首次设定第一页）就已经能发生。跳过这一次，库好了 WeappPage 会再发一次 startup。
        try { getDatabase(); } catch { return { status: "skipped", automatic: true } as CloudSyncEventDetail; }

        // 前台同步不能抢在 2 秒自动保存之前导入云端,否则内存里的最后一个答案会被覆盖。
        await flushBeforeCloudSync();
        const localRevisionAtSyncStart = getLocalDataRevision();
        ensureSyncSchema();
        let state = await getSyncState(session.email);
        let owner = await getLocalSyncOwner();
        // 兼容旧版本:旧同步状态按邮箱保存,虽然没有 owner 标记,但它能证明
        // 这份本地库曾经成功同步到当前账号,可以安全地完成一次绑定迁移。
        if (!owner && (typeof state.lastSyncedGeneration === "number" || state.lastSyncedModified)) {
          await setLocalSyncOwner(session.email);
          owner = session.email;
        }
        const localHasData = hasLocalLearningData();
        // 本机有数据但没绑过账号（先「先不登录」学了一阵、之后才登录）不在这里拦：云端是空账号就走下面的上传并绑定，
        // 云端也有数据才落到下面「本机和云端都有学习记录」报冲突。原来这里无条件报冲突、登录后永远不上传
        // （2026-11-05 线上 13 个微信账号只有 1 个有过快照）。
        if (owner && owner !== session.email) {
          const detail: CloudSyncEventDetail = {
            status: "conflict",
            automatic: true,
            message: "检测到本机仍保留另一个账号的学习数据，请在设置中手动选择上传或拉取。"
          };
          emitCloudSyncEvent(detail);
          return detail;
        }

        if (localChangePending) {
          state = { ...state, localDirty: true };
          localChangePending = false;
          await saveSyncState(session.email, state);
        }

        const remote = await requestJson<SyncStatusResponse>("/api/sync/status", {
          method: "GET",
          headers: { authorization: `Bearer ${session.token}` }
        });
        const remoteModified = remote.last_modified;
        if (!remote.available || !remoteModified) {
          // 空云端也有 generation=0；带上它可避免两台设备首次上传时互相覆盖。
          return await pushCloudDatabase(session, remote.generation, remoteModified ?? undefined, true);
        }

        const remoteGeneration = remote.generation;
        const hasSyncedVersion = typeof state.lastSyncedGeneration === "number" || Boolean(state.lastSyncedModified);
        const remoteChanged = typeof remoteGeneration === "number" && typeof state.lastSyncedGeneration === "number"
          ? remoteGeneration !== state.lastSyncedGeneration
          : state.lastSyncedModified !== remoteModified;

        // 本机没有学习记录：绝不上传（库文件丢了 / 重建过，Preferences 的 dirty 标记却可能还在 —— 原来这时会拿空库盖掉云端）。
        // 云端这一版已经并过、又不是启动 / 登录，就不再反复下载。
        if (!localHasData) {
          if (hasSyncedVersion && !remoteChanged && trigger !== "startup" && trigger !== "login") return { status: "idle", automatic: true };
          return await pullCloudDatabase(session, true, remoteGeneration, localRevisionAtSyncStart);
        }
        if (hasSyncedVersion && !remoteChanged && !state.localDirty) {
          return { status: "idle", automatic: true };
        }

        if (!hasSyncedVersion) {
          // 同一账号已绑定但旧同步状态丢失时,按行合并而不是整库覆盖。
          // 小程序的本地文件按微信号隔离，没绑定的本机库只可能是这个微信号自己的（重装后「先不登录」先学了几题）：
          // 直接合并。报冲突的话用户只能点「上传」，见 pushCloudBackup 的注释。
          if (owner === session.email || Capacitor.getPlatform() === "wechat") {
            await mergeCloudDatabase(session, true, localRevisionAtSyncStart);
            return await pushCloudDatabase(session, remoteGeneration, remoteModified, true);
          }
          const detail: CloudSyncEventDetail = {
            status: "conflict",
            automatic: true,
            message: "本机和云端都有学习记录，请在设置中手动选择上传或拉取。"
          };
          emitCloudSyncEvent(detail);
          return detail;
        }

        if (state.localDirty && remoteChanged) {
          await mergeCloudDatabase(session, true, localRevisionAtSyncStart);
          return await pushCloudDatabase(session, remoteGeneration, remoteModified, true);
        }
        if (state.localDirty) {
          const uploadTooSoon = lastCloudUploadAt > 0
            && Date.now() - lastCloudUploadAt < AUTO_SYNC_MIN_UPLOAD_INTERVAL_MS
            && trigger !== "startup"
            && trigger !== "login";
          if (uploadTooSoon) return { status: "idle", automatic: true };
          // 见 cloudMergedThisLaunch 的注释。
          if (!cloudMergedThisLaunch) await mergeCloudDatabase(session, true, localRevisionAtSyncStart);
          return await pushCloudDatabase(session, remoteGeneration, remoteModified, true);
        }
        return await pullCloudDatabase(session, true, remoteGeneration, localRevisionAtSyncStart);
      } catch (error) {
        if (error instanceof CloudRequestError && error.status === 429) {
          const retryAfterSeconds = Number(error.data.retryAfterSeconds);
          const retryDelay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
            ? retryAfterSeconds * 1000
            : AUTO_SYNC_POLL_MS;
          autoSyncBlockedUntil = Date.now() + retryDelay;
        }
        // token 有效期 30 天。过期后如果什么都不做，自动同步只会每 5 分钟
        // 静默失败一次，用户完全不知道自己早就没在同步了。
        if (error instanceof CloudRequestError && error.status === 401) {
          /*
         * 小程序：令牌过期（连续 30 天没打开，服务端用着会滑动续期）时先用 wx.login 静默换一张，
         * 不让用户看见「登录已过期」、也不让同步停摆（审计 #12，2026-12-06）。
         * 只认同一个账号：服务端按 openid 找到的账号 email 必须和本机存的一致，否则不保存、照旧登出 ——
         * 换了微信号还静默换成别人的账号，下一次同步就把本机整库并进那个账号（审计 B-2 同一类）。
         * 每次启动只试一次，失败就走原来的登出提示。
         * （写成内联、不单独一个 async 函数：Taro 主包只剩几百字节，每个 async 函数都会展开成一整段 regenerator。）
         */
          const { email, authProviders } = await getCloudSession();
          if (!silentReloginTried && Capacitor.getPlatform() === "wechat" && authProviders?.includes("wechat")) {
            silentReloginTried = true;
            // 不带 create_account：服务端只认已有账号，静默路径绝不建号
            const data = await new Promise<{ code: string }>((success, fail) => (globalThis as any).wx.login({ success, fail }))
              .then(({ code }) => requestJson<TokenResponse>("/api/auth/wechat", { method: "POST", body: JSON.stringify({ code }) }))
              .catch(() => null);
            if (data && data.email === email) {
              await saveCloudSession(data);
              // 这一轮还占着 autoSyncInFlight，当场请求会被并进这一轮吞掉；等它收尾再同步
              setTimeout(() => requestCloudAutoSync("login"), 0);
              return { status: "idle", automatic: true };
            }
          }
          return await handleExpiredSession();
        }
        if (!(error instanceof CloudRequestError && error.status === 409)) {
          console.warn(`[cloud-sync] 自动同步失败(${trigger}):`, error);
        }
        const detail: CloudSyncEventDetail = { status: "error", automatic: true, message: error instanceof Error ? error.message : "自动同步失败。" };
        emitCloudSyncEvent(detail);
        return detail;
      } finally {
        autoSyncInFlight = null;
      }
    });
  })();

  return autoSyncInFlight;
}

const runAutoSync = (trigger: CloudSyncTrigger): Promise<CloudSyncEventDetail | undefined> => (
  autoSyncCloudDatabase(trigger).catch((error) => {
    console.warn(`[cloud-sync] 自动同步未完成(${trigger}):`, error);
    return undefined;
  })
);

export function registerCloudAutoSyncLifecycle(): void {
  if (autoSyncLifecycleRegistered || typeof window === "undefined") return;
  autoSyncLifecycleRegistered = true;

  const lifecycleWindow = window as CloudSyncLifecycleWindow;
  lifecycleWindow.__shushugoCloudSyncCleanup?.();

  const scheduleLocalSync = () => {
    if (autoSyncTimer) clearTimeout(autoSyncTimer);
    const now = Date.now();
    const uploadThrottleDelay = Math.max(0, lastCloudUploadAt + AUTO_SYNC_MIN_UPLOAD_INTERVAL_MS - now);
    const serverBackoffDelay = Math.max(0, autoSyncBlockedUntil - now);
    const delay = Math.max(AUTO_SYNC_DEBOUNCE_MS, uploadThrottleDelay, serverBackoffDelay);
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null;
      runAutoSync("local-change");
    }, delay);
  };
  const handleRequest = (event: Event) => {
    const trigger = (event as CustomEvent<{ reason?: CloudSyncTrigger }>).detail?.reason ?? "local-change";
    // 本地一有改动就把退避打回 5 分钟：接下来多半马上要上传。
    wakePoll();
    if (trigger === "local-change") scheduleLocalSync();
    else void runAutoSync(trigger);
  };
  const pollDelay = () => Math.min(
    AUTO_SYNC_POLL_MS * 2 ** Math.min(idlePollStreak, 3),
    AUTO_SYNC_POLL_MAX_MS
  );
  const schedulePoll = () => {
    if (autoSyncPollTimer) clearTimeout(autoSyncPollTimer);
    autoSyncPollTimer = setTimeout(runPoll, pollDelay());
  };
  const wakePoll = () => {
    idlePollStreak = 0;
    schedulePoll();
  };
  const runPoll = () => {
    // 藏起来的页面不发请求。回到前台由 visibilitychange 立刻补一次，
    // 所以这里跳过不会漏掉任何一次同步 —— 只是不再对着空气问「变了吗」。
    if (document.visibilityState !== "visible") {
      schedulePoll();
      return;
    }
    void runAutoSync("poll").then((detail) => {
      // idle / skipped = 白跑一趟；error 也算 —— 后端挂着的时候更不该每 5 分钟撞一次。
      // 只有真的拉到/传出/撞上冲突才说明这条线上有事发生。
      if (!detail || detail.status === "idle" || detail.status === "skipped" || detail.status === "error") {
        idlePollStreak += 1;
      }
      else idlePollStreak = 0;
      schedulePoll();
    });
  };

  const handleOnline = () => {
    wakePoll();
    void runAutoSync("online");
  };
  const handleVisibility = () => {
    if (document.visibilityState !== "visible") return;
    wakePoll();
    void runAutoSync("foreground");
  };
  schedulePoll();

  window.addEventListener(CLOUD_SYNC_REQUEST_EVENT, handleRequest);
  window.addEventListener("online", handleOnline);
  document.addEventListener("visibilitychange", handleVisibility);

  const cleanup = () => {
    window.removeEventListener(CLOUD_SYNC_REQUEST_EVENT, handleRequest);
    window.removeEventListener("online", handleOnline);
    document.removeEventListener("visibilitychange", handleVisibility);
    if (autoSyncPollTimer !== null) {
      clearTimeout(autoSyncPollTimer);
      autoSyncPollTimer = null;
    }
    if (autoSyncTimer !== null) {
      window.clearTimeout(autoSyncTimer);
      autoSyncTimer = null;
    }
    if (lifecycleWindow.__shushugoCloudSyncCleanup === cleanup) {
      lifecycleWindow.__shushugoCloudSyncCleanup = undefined;
    }
    autoSyncLifecycleRegistered = false;
  };

  lifecycleWindow.__shushugoCloudSyncCleanup = cleanup;
  import.meta.hot?.dispose(cleanup);
}
