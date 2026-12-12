import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type { Database, SqlJsStatic } from "sql.js";
import seed from "../data/grammar_seed.json";

const require = createRequire(import.meta.url);
const SQL: SqlJsStatic = await require("../../../wechat-miniprogram/src/vendor/sql-wasm.js")({
  wasmBinary: readFileSync(new URL("../../../wechat-miniprogram/src/assets/sql-wasm.wasm", import.meta.url))
});
// 对应 Taro 的 sql.js 别名。用发布胶水和真 wasm，开库、临时连接、迁移、同步和导出都走生产代码。
vi.mock("sql.js", () => ({ default: async () => SQL }));
const factory = new Uint8Array(readFileSync(new URL("../../public/nihongo.db", import.meta.url)));
const runtimePath = fileURLToPath(new URL("../../../taro-spike-2/src/platform/database-runtime.weapp.ts", import.meta.url));
const download = vi.fn();
const readCompressed = vi.fn();
const removeFile = vi.fn();
const fullSnapshot = vi.fn();
const restored = vi.fn();
const flush = vi.fn();
vi.mock("../../../wechat-miniprogram/src/runtime/wx-promise", () => ({
  downloadFile: download, readCompressedFile: readCompressed, readFile: async () => factory, removeFile
}));
vi.mock("./storage", () => ({
  loadDatabase: restored, registerPersistenceLifecycle: vi.fn(), replayDeferredDelta: async () => undefined,
  getLocalDataRevision: () => 0, requestFullSnapshot: fullSnapshot, scheduleSave: vi.fn(),
  flushPendingSave: flush, saveDatabase: vi.fn()
}));
const prefs = new Map<string, string>();
vi.mock("@capacitor/preferences", () => ({ Preferences: {
  get: async ({ key }: { key: string }) => ({ value: prefs.get(key) ?? null }),
  set: async ({ key, value }: { key: string; value: string }) => { prefs.set(key, value); },
  remove: async ({ key }: { key: string }) => { prefs.delete(key); }
} }));

let db: Database;
let database: typeof import("./database");
const scalar = (sql: string) => db.exec(sql)[0]?.values[0][0];
const version = () => scalar("SELECT value FROM grammar_state WHERE key='dataset_version'");
const setOldVersion = "UPDATE grammar_state SET value='old' WHERE key='dataset_version'";
const makeOld = () => {
  // 交换两个 id，旧 id 仍然合法，按号码直接沿用会把两份进度恰好记反。
  db.run(`
    ${setOldVersion};
    UPDATE grammar_points SET id=9000 WHERE id=1;
    UPDATE grammar_points SET id=1 WHERE id=2;
    UPDATE grammar_points SET id=2 WHERE id=9000;
    INSERT INTO grammar_progress(grammar_id,seen_count,fsrs_reps) VALUES (2,7,4),(1,3,1);
    INSERT INTO grammar_reviews(grammar_id,answer,score_after,reviewed_on) VALUES (2,'know',7,'2026-11-01');
    INSERT INTO grammar_mistakes(grammar_id,answer,first_seen_on,last_seen_on) VALUES (1,'forgot','2026-10-30','2026-11-01');
    INSERT INTO grammar_state(key,value) VALUES ('queue','[1]'),('quiz_undo:N5','[2]');
    INSERT OR REPLACE INTO app_state(key,value) VALUES ('review_queue_grammar','[2]'),('furigana_version','old');
  `);
};

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  prefs.clear();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => prefs.get(key) ?? null,
    setItem: (key: string, value: string) => prefs.set(key, value),
    removeItem: (key: string) => prefs.delete(key)
  });
  vi.stubEnv("VITE_SYNC_API_URL", "https://sync.invalid");
  vi.stubGlobal("fetch", vi.fn());
  restored.mockResolvedValue(true);
  download.mockResolvedValue("tmp.db.br");
  readCompressed.mockResolvedValue(factory);
  removeFile.mockResolvedValue(undefined);
  database = await import("./database");
  await database.importDatabase(factory);
  db = database.getDatabase();
  // 预跑与语法无关的升级，失败用例可以逐字节比较整个存档。
  const { ensureUserTables, ensureJlptCollocationContent } = await import("./study-core");
  ensureUserTables();
  (await import("./sync/schema")).ensureSyncSchema();
  await ensureJlptCollocationContent();
  await vi.dynamicImportSettled();
  fullSnapshot.mockClear();
  vi.spyOn(database, "importDatabase");
});

afterEach(async () => {
  await vi.dynamicImportSettled();
  database.getDatabase().close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function open() {
  const runtime = await import(runtimePath);
  const onDownload = vi.fn();
  await expect(runtime.ensureDatabase({ onDownload })).resolves.toBe(db);
  await runtime.grammarUpgrade;
  await vi.dynamicImportSettled();
  expect(onDownload).not.toHaveBeenCalled();
  expect(database.importDatabase).not.toHaveBeenCalled();
  expect(database.getDatabase()).toBe(db);
}

it("老库从实际 Taro 入口按 pattern 重排三张表，13 列与种子逐行一致", async () => {
  makeOld();
  await open();
  expect(version()).toBe(seed.version);
  expect(scalar("SELECT COUNT(*) FROM grammar_points")).toBe(753);
  expect(db.exec(`SELECT pattern,meaning,prompt,formation,example_jp,example_meaning,notes,confusions,
    level,importance,example_furigana,example_tokens,example_lemmas FROM grammar_points ORDER BY id`)[0].values).toEqual(seed.rows);
  expect(db.exec("SELECT grammar_id,seen_count,fsrs_reps FROM grammar_progress WHERE seen_count>0 ORDER BY 1")[0].values)
    .toEqual([[1,7,4],[2,3,1]]);
  expect(scalar("SELECT grammar_id FROM grammar_reviews")).toBe(1);
  expect(scalar("SELECT grammar_id FROM grammar_mistakes")).toBe(2);
  expect(scalar("SELECT COUNT(*) FROM grammar_points_archive WHERE dataset_version='old'")).toBe(753);
  expect(scalar("SELECT value FROM grammar_state WHERE key='queue'")).toBe("[]");
  expect(scalar("SELECT COUNT(*) FROM grammar_state WHERE key LIKE 'quiz_undo:%'")).toBe(0);
  expect(scalar("SELECT value FROM app_state WHERE key='review_queue_grammar'")).toBe("[]");
  expect(scalar("SELECT value FROM app_state WHERE key='furigana_version'")).toBe((await import("./study-core")).FURIGANA_VERSION);
  expect(fullSnapshot).toHaveBeenCalled();
  expect(download).toHaveBeenCalledTimes(1);
  expect(removeFile).toHaveBeenCalledWith("tmp.db.br");
});

it.each([
  ["出厂库版本不符", setOldVersion],
  ["出厂库行数不符", "DELETE FROM grammar_points WHERE id=2"],
  ["出厂库编号不连续", "UPDATE grammar_points SET id=999 WHERE id=2"],
  ["解析失败", "invalid"],
  ["两种下载都失败", "offline"],
  ["重建中途失败", "rollback"]
])("%s 时正常开库，整份存档不变", async (_, fault) => {
  makeOld();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  if (fault === "offline") download.mockRejectedValue(new Error("offline"));
  else if (fault === "invalid") readCompressed.mockResolvedValue(new Uint8Array([1,2,3]));
  else if (fault === "rollback") {
    db.run("CREATE TRIGGER fail_rebuild BEFORE UPDATE ON grammar_progress BEGIN SELECT RAISE(ABORT,'blocked'); END");
  } else {
    const other = new SQL.Database(factory);
    other.run(fault);
    readCompressed.mockResolvedValue(other.export());
    other.close();
  }
  const before = Buffer.from(db.export());
  await open();
  expect(warn).toHaveBeenCalled();
  expect(Buffer.from(db.export()).equals(before)).toBe(true);
  expect(fullSnapshot).not.toHaveBeenCalled();
  expect(download).toHaveBeenCalledTimes(fault === "offline" ? 2 : 1);
});

it("云端出厂库还是旧版：同一天只下载一次，换天再试，下载失败不记", async () => {
  const { loadFactoryGrammar } = await import("../../../taro-spike-2/src/platform/grammar-seed.weapp");
  const other = new SQL.Database(factory);
  other.run(setOldVersion);
  const stale = other.export();
  other.close();
  const fetchStale = vi.fn(async () => stale);
  await expect(loadFactoryGrammar("old", fetchStale)).rejects.toThrow("版本不符");
  await expect(loadFactoryGrammar("old", fetchStale)).rejects.toThrow("明天再试");
  expect(fetchStale).toHaveBeenCalledTimes(1);
  prefs.set("shushugo:grammar-seed-stale-factory", `${seed.version}|2000-1-1`);
  await expect(loadFactoryGrammar("old", fetchStale)).rejects.toThrow("版本不符");
  expect(fetchStale).toHaveBeenCalledTimes(2);
  prefs.clear();
  const offline = vi.fn(async (): Promise<Uint8Array> => { throw new Error("offline"); });
  await expect(loadFactoryGrammar("old", offline)).rejects.toThrow("offline");
  expect(prefs.size).toBe(0);
});

it("版本和行数均正确，重复开库也零下载", async () => {
  await open();
  await open();
  expect(download).not.toHaveBeenCalled();
  expect(fullSnapshot).not.toHaveBeenCalled();
});

it("首装只下载一次，不再为语法下载", async () => {
  restored.mockResolvedValue(false);
  const runtime = await import(runtimePath);
  vi.useFakeTimers();
  try {
    await runtime.ensureDatabase();
    await runtime.grammarUpgrade;
    expect(download).toHaveBeenCalledTimes(1);
    expect(database.importDatabase).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("同版少行会自愈，压缩失败回退原库，已初始化过的首页补新 id", async () => {
  db.run("DELETE FROM grammar_points WHERE id=2");
  (await import("./grammar-api")).ensureGrammarProgressInitialized();
  readCompressed.mockRejectedValue(new Error("br"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await open();
  expect(download.mock.calls.map(([url]) => url.split("/").pop())).toEqual(["nihongo.db.br","nihongo.db"]);
  expect(scalar("SELECT COUNT(*) FROM grammar_points")).toBe(753);
  expect(db.exec("SELECT seen_count,sync_updated_at FROM grammar_progress WHERE grammar_id=2")[0].values).toEqual([[0,null]]);
});

it("首页先返回，首次同步等下载和事务结束，真实上传快照带下载期间写入的进度", async () => {
  makeOld();
  let finish!: (bytes: Uint8Array) => void;
  const pending = new Promise<Uint8Array>(resolve => { finish = resolve; });
  readCompressed.mockReturnValue(pending);
  prefs.set("mn_cloud_sync_token", "fixture");
  prefs.set("mn_cloud_sync_email", "test@example.invalid");
  const runtime = await import(runtimePath);
  const { autoSyncCloudDatabase } = await import("./sync-api");
  const versions: string[] = [];
  vi.mocked(fetch).mockImplementation(async url => {
    versions.push(version());
    return Response.json(String(url).endsWith("/status") ? { available: false, generation: 0 }
      : { generation: 1, timestamp: "2026-12-12T00:00:00Z" });
  });
  const opening = runtime.ensureDatabase();
  const sync = autoSyncCloudDatabase("startup");
  await expect(opening).resolves.toBe(db);
  await vi.waitFor(() => expect(readCompressed).toHaveBeenCalled());
  expect(version()).toBe("old");
  expect(flush).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  db.run("UPDATE grammar_progress SET seen_count=11 WHERE grammar_id=2");
  finish(factory);
  await expect(sync).resolves.toMatchObject({ status: "uploaded" });
  expect(versions).toEqual([seed.version,seed.version]);
  const [, init] = vi.mocked(fetch).mock.calls[1];
  const bytes = new Uint8Array(await new Response(init?.body).arrayBuffer());
  const snapshot = new SQL.Database(new Headers(init?.headers).get("x-sync-compression") === "gzip" ? gunzipSync(bytes) : bytes);
  try {
    expect(snapshot.exec("SELECT grammar_id,seen_count FROM grammar_progress WHERE seen_count>0 ORDER BY 1")[0].values)
      .toEqual([[1,11],[2,3]]);
  } finally { snapshot.close(); }
});

it.each(["2099-01-01-grammar-v1", seed.version.replace(/-v\d+$/, "-v999")])("较新的本地语法库 %s 不降级", async newer => {
  makeOld();
  db.run("UPDATE grammar_state SET value=? WHERE key='dataset_version'", [newer]);
  const before = Buffer.from(db.export());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await open();
  expect(download).not.toHaveBeenCalled();
  expect(Buffer.from(db.export()).equals(before)).toBe(true);
});

it.each(["pushCloudBackup", "pullCloudBackup"] as const)("%s 等待后台升级，升级失败后仍放行", async method => {
  makeOld();
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  download.mockReturnValue(pending);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const email = "test@example.invalid";
  prefs.set("mn_cloud_sync_token", "fixture");
  prefs.set("mn_cloud_sync_email", email);
  prefs.set("mn_cloud_sync_owner_email", email);
  vi.mocked(fetch).mockResolvedValue(new Response("offline", { status: 503 }));
  const runtime = await import(runtimePath);
  await runtime.ensureDatabase();
  const client = await import("./sync-api");
  const sync = expect(client[method]()).rejects.toThrow();
  await vi.waitFor(() => expect(download).toHaveBeenCalled());
  expect(flush).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  fail(new Error("offline"));
  await sync;
  expect(flush).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(version()).toBe("old");
});
