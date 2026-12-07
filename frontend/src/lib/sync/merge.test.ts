import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import initSqlJs, { type Database } from "sql.js";

let testDb: Database;
let SQL: Awaited<ReturnType<typeof initSqlJs>>;

vi.mock("../database", () => ({
  getDatabase: () => testDb,
  exportDatabase: () => testDb.export(),
  openDatabase: async (data: Uint8Array) => new SQL.Database(data),
  createDatabase: async () => new SQL.Database(),
  initDatabase: async () => testDb
}));

// 占位行那一条用例会走 ensureProgressInitialized，它末尾 persistSoon() 会动态 import
// storage.ts 去排落盘定时器 —— 纯 Node 环境里没有浏览器那套，桩掉即可。
vi.mock("../storage", () => ({
  scheduleSave: () => undefined,
  requestFullSnapshot: () => undefined,
  persistSoon: () => undefined
}));
vi.mock("../progress-events", () => ({ PROGRESS_UPDATED_EVENT: "test", notifyProgressUpdated: () => undefined }));

import { mergeDatabaseBytes } from "./merge";
import { ensureSyncSchema, withoutSyncStamp } from "./schema";
import { recordStudySeconds } from "./study-time";
import { ensureUserTables } from "../study-core";
import { compressSyncSnapshot, decompressSyncSnapshot, exportSyncSnapshot, isUserSyncSnapshot, SYNC_PROTOCOL_VERSION } from "./snapshot";
import { createKanjiUnitTasks, materializeKanjiUnitIndex, recordKanjiUnitReview } from "../kanji-unit-scheduler";
import { loadKanjiUnitIndex } from "../kanji-unit-index";
import { customWordId, importExternalWordList } from "../word-list-import";
import { setState } from "../database/db-utils";
import { SYNCED_TABLES } from "./tables";

const seedPath = fileURLToPath(new URL("../../../public/nihongo.db", import.meta.url));

const rows = (db: Database, sql: string) => {
  const result = db.exec(sql)[0];
  if (!result) return [] as Record<string, unknown>[];
  return result.values.map((value) => Object.fromEntries(
    result.columns.map((column, index) => [column, value[index]])
  ));
};

beforeAll(async () => {
  // 词单导入会广播 PROGRESS_UPDATED;这套测试跑在纯 Node 环境里,先挂个最小桩。
  (globalThis as unknown as { window?: unknown }).window ??= {
    dispatchEvent: () => true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };
  await loadKanjiUnitIndex();
  SQL = await initSqlJs();
});

beforeEach(() => {
  testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
  ensureSyncSchema();
});

describe("database snapshot merge", () => {
  it("十分钟窗口跨设备保留，未满窗口留本机，同一天奖励档位不会合并翻倍", async () => {
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    setState("study_focus_partial_windows", '{"word":{"device":"first"}}');
    testDb.run(`INSERT INTO study_focus_windows
      (id,kind,source,started_at,completed_at,active_ms,words,remembered,fuzzy,forgotten)
      VALUES ('window-first','baseline','word',1000,601000,600000,10,6,1,3)`);
    testDb.run("INSERT INTO yuzu_ledger(kind,key,amount,day) VALUES('focus','2026-09-28:1',100,'2026-09-28')");
    const snapshot = await exportSyncSnapshot();
    const firstDevice = testDb;

    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    setState("study_focus_partial_windows", '{"word":{"device":"second"}}');
    testDb.run(`INSERT INTO study_focus_windows
      (id,kind,source,started_at,completed_at,active_ms,words,remembered,fuzzy,forgotten)
      VALUES ('window-second','baseline','word',2000,602000,600000,8,5,1,2)`);
    testDb.run("INSERT INTO yuzu_ledger(kind,key,amount,day) VALUES('focus','2026-09-28:1',100,'2026-09-28')");
    await mergeDatabaseBytes(snapshot);
    await mergeDatabaseBytes(snapshot);
    expect(rows(testDb, "SELECT id FROM study_focus_windows ORDER BY id")).toEqual([{ id: "window-first" }, { id: "window-second" }]);
    expect(rows(testDb, "SELECT value FROM app_state WHERE key='study_focus_partial_windows'"))
      .toEqual([{ value: '{"word":{"device":"second"}}' }]);
    expect(rows(testDb, "SELECT SUM(amount) total FROM yuzu_ledger WHERE kind='focus'")).toEqual([{ total: 100 }]);
    firstDevice.close();
  });

  it("起点、计划额度和 FSRS 基线随账号同步到另一台设备", async () => {
    const firstDevice = testDb;
    ensureUserTables();
    ensureSyncSchema();
    setState("starting_level", "N4");
    setState("type_familiarity", JSON.stringify({ words: 75, grammar: 50, kanji: 25, confusion: 0 }));
    setState("jlpt_plan_target", "N3");
    setState("jlpt_plan_exam_date", "2026-12-06");
    setState("level_plan_quotas", JSON.stringify({ dailyGoal: 35, grammarDailyGoal: 3 }));
    firstDevice.run(`INSERT INTO level_prior_baselines
      (entity,entity_key,stability,difficulty,due,last_review,state,steps,reps,lapses,starting_level,familiarity)
      VALUES ('words','1',30,5,'2026-10-01T00:00:00Z','2026-09-01T00:00:00Z',2,0,0,0,'N4',75)`);
    const snapshot = await exportSyncSnapshot();

    const secondDevice = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    testDb = secondDevice;
    ensureUserTables();
    ensureSyncSchema();
    await mergeDatabaseBytes(snapshot);
    expect(rows(secondDevice, "SELECT key,value FROM app_state WHERE key IN ('starting_level','jlpt_plan_target','level_plan_quotas') ORDER BY key"))
      .toEqual([
        { key: "jlpt_plan_target", value: "N3" },
        { key: "level_plan_quotas", value: JSON.stringify({ dailyGoal: 35, grammarDailyGoal: 3 }) },
        { key: "starting_level", value: "N4" }
      ]);
    expect(rows(secondDevice, "SELECT stability,last_review FROM level_prior_baselines WHERE entity='words' AND entity_key='1'"))
      .toEqual([{ stability: 30, last_review: "2026-09-01T00:00:00Z" }]);
    firstDevice.close();
  });

  it("云同步快照只包含用户数据，不重复打包出厂词典", async () => {
    testDb.run("INSERT OR REPLACE INTO progress (word_id, score, seen_count) VALUES (1, 10, 1)");
    testDb.run("INSERT INTO reviews (word_id, answer, score_after, reviewed_on) VALUES (1, 'know', 10, '2026-08-03')");
    testDb.run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('sync_cursor', 'device-only')");
    setState("runtime_schema_sync_ddl", "local-fingerprint");
    setState("runtime_schema_user_ddl", "local-fingerprint");

    const fullBytes = testDb.export();
    const snapshotBytes = await exportSyncSnapshot();
    const snapshot = new SQL.Database(snapshotBytes);
    const tables = new Set(rows(snapshot, "SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name));

    expect(tables.has("sync_snapshot_meta")).toBe(true);
    expect(rows(snapshot, "SELECT format, protocol_version FROM sync_snapshot_meta")).toEqual([
      { format: "master-nihongo-user-sqlite-v1", protocol_version: SYNC_PROTOCOL_VERSION }
    ]);
    expect(isUserSyncSnapshot(snapshot)).toBe(true);
    expect(tables.has("progress")).toBe(true);
    expect(tables.has("reviews")).toBe(true);
    expect(tables.has("words")).toBe(false);
    expect(tables.has("grammar_points")).toBe(false);
    expect(rows(snapshot, "SELECT key FROM app_state WHERE key = 'sync_cursor'")).toHaveLength(0);
    expect(rows(snapshot, "SELECT key FROM app_state WHERE key LIKE 'runtime_schema_%_ddl'")).toHaveLength(0);
    expect(rows(snapshot, "SELECT key FROM app_state WHERE key = 'content_marker_repair'")).toHaveLength(0);
    expect(snapshotBytes.byteLength).toBeLessThan(fullBytes.byteLength / 4);
    snapshot.close();
  });

  it("合并不能用对端的结构指纹让本机跳过迁移", async () => {
    setState("runtime_schema_sync_ddl", "local-fingerprint");
    // An old/imported archive must still repair its own content even when the
    // other device was installed from the newly certified factory database.
    testDb.run("DELETE FROM app_state WHERE key='content_marker_repair'");
    const remote = new SQL.Database(await exportSyncSnapshot());
    remote.run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('runtime_schema_sync_ddl', 'remote-fingerprint')");
    remote.run("INSERT OR REPLACE INTO app_state (key, value) VALUES ('content_marker_repair', 'remote-factory-check')");
    await mergeDatabaseBytes(remote.export());
    expect(rows(testDb, "SELECT value FROM app_state WHERE key = 'runtime_schema_sync_ddl'")).toEqual([
      { value: "local-fingerprint" }
    ]);
    expect(rows(testDb, "SELECT key FROM app_state WHERE key='content_marker_repair'")).toHaveLength(0);
    remote.close();
  });

  it("当日任务表只上传最近 14 天,而且不会因此删掉对端的历史行", async () => {
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    const today = day(0);
    const old = day(60);
    testDb.run("INSERT OR REPLACE INTO stage1_tasks (reviewed_on, word_id, task_type, order_index) VALUES (?, 1, 'new', 1)", [today]);
    testDb.run("INSERT OR REPLACE INTO stage1_tasks (reviewed_on, word_id, task_type, order_index) VALUES (?, 2, 'review', 1)", [old]);

    const fromDeviceA = await exportSyncSnapshot();
    const snapshot = new SQL.Database(fromDeviceA);
    const shipped = rows(snapshot, "SELECT reviewed_on FROM stage1_tasks").map((row) => row.reviewed_on);
    expect(shipped).toContain(today);
    expect(shipped).not.toContain(old);
    snapshot.close();

    // 关键:另一台设备上那条 60 天前的任务行不能因为快照里没有就被删掉。
    // 合并是按键取并集,删除只走墓碑 —— 这条测试就是钉住这一点。
    const deviceB = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    testDb = deviceB;
    ensureSyncSchema();
    deviceB.run("INSERT OR REPLACE INTO stage1_tasks (reviewed_on, word_id, task_type, order_index) VALUES (?, 2, 'review', 1)", [old]);
    await mergeDatabaseBytes(fromDeviceA);
    expect(rows(deviceB, "SELECT reviewed_on FROM stage1_tasks WHERE word_id = 2").map((r) => r.reviewed_on)).toEqual([old]);
    // A 那条今天的任务也确实合并进来了
    expect(rows(deviceB, "SELECT reviewed_on FROM stage1_tasks WHERE word_id = 1").map((r) => r.reviewed_on)).toEqual([today]);
  });

  it("用户手改的题面跨设备同步,清除时靠墓碑传播", async () => {
    // 出厂词库里还没有这张表 —— 生产上由 ensureSeedData 先建表再挂触发器
    // (main.tsx 的顺序),这里照抄那个顺序,顺带把「触发器有没有挂上」一起测了。
    const bootDevice = (db: Database) => {
      testDb = db;
      ensureUserTables();
      ensureSyncSchema();
    };

    const deviceA = testDb;
    bootDevice(deviceA);
    deviceA.run("INSERT OR REPLACE INTO word_question_meanings (word_id, prompt_meaning) VALUES (1, '相当（书面·程度高）')");
    const fromA = await exportSyncSnapshot();

    const deviceB = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    bootDevice(deviceB);
    await mergeDatabaseBytes(fromA);
    expect(rows(deviceB, "SELECT prompt_meaning FROM word_question_meanings WHERE word_id = 1"))
      .toEqual([{ prompt_meaning: "相当（书面·程度高）" }]);

    // B 上「恢复原文」= 删行。删除必须留墓碑,否则 A 那份更早的旧值合并回来会把它复活。
    deviceB.run("DELETE FROM word_question_meanings WHERE word_id = 1");
    expect(rows(deviceB, "SELECT row_key FROM sync_tombstones WHERE table_name = 'word_question_meanings'"))
      .toHaveLength(1);
    const fromB = await exportSyncSnapshot();

    bootDevice(deviceA);
    await mergeDatabaseBytes(fromB);
    expect(rows(deviceA, "SELECT prompt_meaning FROM word_question_meanings")).toHaveLength(0);
  });

  it("用户导入的自定义词条跨设备落地：id 由内容算、内容随快照走", async () => {
    const bootDevice = (db: Database) => {
      testDb = db;
      ensureUserTables();
      ensureSyncSchema();
    };

    const deviceA = testDb;
    bootDevice(deviceA);
    const result = importExternalWordList("单词,假名,释义\n蜃気楼,しんきろう,海市蜃楼");
    expect(result.inserted).toBe(1);
    const wordId = Number(rows(deviceA, "SELECT id FROM words WHERE kana = 'しんきろう'")[0].id);
    // ⚠️ 不能是自增 id：出厂词典最大 id 才一万出头,自增分配出来的身份两台设备会撞。
    expect(wordId).toBe(customWordId("蜃気楼", "しんきろう"));
    expect(wordId).toBeGreaterThan(1_000_000_000_000);
    deviceA.run("INSERT INTO reviews (word_id, answer, score_after, reviewed_on) VALUES (?, 'know', 0, '2026-09-09')", [wordId]);
    const fromA = await exportSyncSnapshot();

    // 出厂词典本身仍然不进快照,进去的只有 custom_words 这一行内容。
    const snapshot = new SQL.Database(fromA);
    expect(rows(snapshot, "SELECT name FROM sqlite_master WHERE type='table' AND name='words'")).toHaveLength(0);
    expect(rows(snapshot, "SELECT kanji, kana FROM custom_words"))
      .toEqual([{ kanji: "蜃気楼", kana: "しんきろう" }]);
    snapshot.close();

    // 全新设备：没有这个自定义词,合并之后必须把词行补出来 ——
    // 否则收到的只是一条指向不存在词条的学习记录。
    const deviceB = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    bootDevice(deviceB);
    expect(rows(deviceB, "SELECT id FROM words WHERE kana = 'しんきろう'")).toHaveLength(0);
    await mergeDatabaseBytes(fromA);
    expect(rows(deviceB, "SELECT id, kanji, meaning FROM words WHERE kana = 'しんきろう'"))
      .toEqual([{ id: wordId, kanji: "蜃気楼", meaning: "海市蜃楼" }]);
    // 学习记录挂得上,而且这个词进得了调度队列(progress 有行)。
    expect(rows(deviceB, "SELECT COUNT(*) AS n FROM reviews WHERE word_id = ?".replace("?", String(wordId)))[0].n).toBe(1);
    expect(rows(deviceB, `SELECT COUNT(*) AS n FROM progress WHERE word_id = ${wordId}`)[0].n).toBe(1);

    // 再合并一次不能长出第二行。
    await mergeDatabaseBytes(fromA);
    expect(rows(deviceB, "SELECT id FROM words WHERE kana = 'しんきろう'")).toHaveLength(1);
  });

  it("划重点和语法阅读位置随用户快照跨设备合并", async () => {
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    testDb.run(`
      INSERT INTO grammar_highlights
        (grammar_id, block, start, end, text, dataset_version, sync_updated_at, sync_origin_device)
      VALUES ('pdf-n3-001', 'example-0', 0, 2, '風か', 'grammar-v1', '2030-01-01T00:00:01.000Z', 'source')
    `);
    testDb.run(`
      INSERT INTO grammar_reading_positions
        (kind, level, grammar_id, updated_at, sync_updated_at, sync_origin_device)
      VALUES ('immersive', 'N3', 'pdf-n3-041', CURRENT_TIMESTAMP, '2030-01-01T00:00:01.000Z', 'source')
    `);
    const snapshotBytes = await exportSyncSnapshot();

    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    await mergeDatabaseBytes(snapshotBytes);

    expect(rows(testDb, "SELECT grammar_id, block, start, end FROM grammar_highlights")).toEqual([
      { grammar_id: "pdf-n3-001", block: "example-0", start: 0, end: 2 }
    ]);
    expect(rows(testDb, "SELECT kind, level, grammar_id FROM grammar_reading_positions")).toEqual([
      { kind: "immersive", level: "N3", grammar_id: "pdf-n3-041" }
    ]);
  });

  it("新汉字读音记忆跨设备同步，旧汉字记忆仍作为归档保留", async () => {
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    testDb.run(`
      INSERT INTO kanji_reading_memory
        (word_id, seen_count, right_count, sync_updated_at, sync_origin_device)
      VALUES (1, 2, 2, '2030-01-01T00:00:01.000Z', 'source')
    `);
    const snapshotBytes = await exportSyncSnapshot();

    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    await mergeDatabaseBytes(snapshotBytes);

    expect(rows(testDb, "SELECT word_id, seen_count, right_count FROM kanji_reading_memory")).toEqual([
      { word_id: 1, seen_count: 2, right_count: 2 }
    ]);
    expect(rows(testDb, "SELECT COUNT(*) AS count FROM kanji_memory WHERE seen_count > 0")).toEqual([
      { count: 0 }
    ]);
  });

  it("unit 事件跨设备取并集，并重放为新的记忆 checkpoint", async () => {
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    materializeKanjiUnitIndex();
    const [unitKey] = createKanjiUnitTasks("2026-08-22", 1).units;
    recordKanjiUnitReview(unitKey, "know", new Date("2026-08-22T10:00:00.000Z"));
    const snapshotBytes = await exportSyncSnapshot();

    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    materializeKanjiUnitIndex();
    await mergeDatabaseBytes(snapshotBytes);

    expect(rows(testDb, "SELECT unit_key, seen_count FROM kanji_unit_memory WHERE unit_key = '" + unitKey.replace(/'/g, "''") + "'")).toEqual([
      { unit_key: unitKey, seen_count: 1 }
    ]);
    expect(rows(testDb, "SELECT unit_key, answer FROM kanji_unit_reviews")).toEqual([
      { unit_key: unitKey, answer: "know" }
    ]);
  });

  it("压缩后的用户快照可无损解压并合并到新设备", async () => {
    testDb.run("INSERT OR REPLACE INTO progress (word_id, score, seen_count) VALUES (7, 21, 2)");
    testDb.run(`
      INSERT INTO word_study_time_by_device (studied_on, device_id, seconds)
      VALUES ('2026-08-03', 'source-device', 300)
    `);
    const snapshotBytes = await exportSyncSnapshot();
    const compressed = await compressSyncSnapshot(snapshotBytes);
    const repeatedSnapshot = await exportSyncSnapshot();
    const repeatedCompressed = await compressSyncSnapshot(repeatedSnapshot);
    expect(repeatedSnapshot).toEqual(snapshotBytes);
    expect(repeatedCompressed.bytes).toEqual(compressed.bytes);
    const restored = await decompressSyncSnapshot(compressed.bytes, compressed.compression);

    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureSyncSchema();
    testDb.run(`
      INSERT INTO word_study_time_by_device (studied_on, device_id, seconds)
      VALUES ('2026-08-03', 'target-device', 120)
    `);
    await mergeDatabaseBytes(restored);

    expect(rows(testDb, "SELECT word_id, score FROM progress WHERE word_id = 7")).toEqual([
      { word_id: 7, score: 21 }
    ]);
    expect(rows(testDb, `
      SELECT device_id, seconds FROM word_study_time_by_device
      WHERE studied_on = '2026-08-03' ORDER BY device_id
    `)).toEqual([
      { device_id: "source-device", seconds: 300 },
      { device_id: "target-device", seconds: 120 }
    ]);
  });

  it("保留两台设备对不同单词的修改", async () => {
    testDb.run("INSERT OR REPLACE INTO progress (word_id, score, seen_count) VALUES (1, 10, 1)");
    testDb.run("INSERT OR REPLACE INTO progress (word_id, score, seen_count) VALUES (2, 20, 1)");

    const remote = new SQL.Database(testDb.export());
    testDb.run("UPDATE progress SET score = 11, seen_count = 2, sync_updated_at = '2030-01-01T00:00:01.000Z' WHERE word_id = 1");
    remote.run("UPDATE progress SET score = 22, seen_count = 2, sync_updated_at = '2030-01-01T00:00:02.000Z', sync_origin_device = 'remote' WHERE word_id = 2");

    await mergeDatabaseBytes(new Uint8Array(remote.export()));
    const result = rows(testDb, "SELECT word_id, score FROM progress WHERE word_id IN (1, 2) ORDER BY word_id");
    expect(result).toEqual([
      { word_id: 1, score: 11 },
      { word_id: 2, score: 22 }
    ]);
  });

  it("复习流水按 sync_uid 取并集", async () => {
    testDb.run("INSERT INTO reviews (word_id, answer, score_after, reviewed_on) VALUES (1, 'know', 5, '2026-08-02')");
    const remote = new SQL.Database(testDb.export());
    remote.run("INSERT INTO reviews (word_id, answer, score_after, reviewed_on) VALUES (2, 'fuzzy', 3, '2026-08-02')");

    await mergeDatabaseBytes(new Uint8Array(remote.export()));
    expect(rows(testDb, "SELECT word_id FROM reviews ORDER BY word_id")).toHaveLength(2);
  });

  it("同一秒的两次作答不会因 created_at 撞键而丢失", async () => {
    testDb.run("DELETE FROM sync_device");
    testDb.run("INSERT INTO sync_device (id) VALUES ('local-device')");
    testDb.run(`
      INSERT INTO reviews (word_id, answer, score_after, reviewed_on, created_at, direction)
      VALUES (1, 'know', 0, '2026-08-22', '2026-08-22 10:00:00', 'forward')
    `);
    const remote = new SQL.Database(testDb.export());
    remote.run("DELETE FROM sync_device");
    remote.run("INSERT INTO sync_device (id) VALUES ('remote-device')");
    remote.run(`
      INSERT INTO reviews (word_id, answer, score_after, reviewed_on, created_at, direction)
      VALUES (1, 'forgot', 0, '2026-08-22', '2026-08-22 10:00:00', 'forward')
    `);
    testDb.run(`
      INSERT INTO reviews (word_id, answer, score_after, reviewed_on, created_at, direction)
      VALUES (1, 'fuzzy', 0, '2026-08-22', '2026-08-22 10:00:00', 'forward')
    `);

    await mergeDatabaseBytes(new Uint8Array(remote.export()));
    expect(rows(testDb, "SELECT answer FROM reviews").map((row) => row.answer).sort())
      .toEqual(["forgot", "fuzzy", "know"]);
    const countAfterFirstMerge = rows(testDb, "SELECT sync_uid FROM reviews").length;
    await mergeDatabaseBytes(new Uint8Array(remote.export()));
    expect(rows(testDb, "SELECT sync_uid FROM reviews")).toHaveLength(countAfterFirstMerge);
  });

  it("两端各自自增的复习 id 撞车时，本机记录不会被顶掉", async () => {
    // 两台设备从同一份备份分头学习：各自的 reviews.id 一定会撞车。
    // 曾经的实现照抄云端 id 做 INSERT OR REPLACE，本机那条会被静默删掉
    // （REPLACE 不触发 DELETE 触发器，所以连墓碑都没有）。
    const remote = new SQL.Database(new Uint8Array(testDb.export()));
    remote.run(`
      INSERT INTO reviews (id, word_id, answer, score_after, reviewed_on, sync_uid)
      VALUES (9001, 11, 'know', 5, '2026-08-03', 'remote-device:9001')
    `);
    testDb.run("INSERT INTO reviews (id, word_id, answer, score_after, reviewed_on) VALUES (9001, 22, 'forgot', 0, '2026-08-03')");

    await mergeDatabaseBytes(new Uint8Array(remote.export()));

    const merged = rows(testDb, "SELECT word_id FROM reviews ORDER BY word_id");
    expect(merged).toEqual([{ word_id: 11 }, { word_id: 22 }]);
  });

  it("学习时长记进本设备那行，并按天汇总回 word_study_time", async () => {
    // 换一份「还没建过同步结构」的库，才能覆盖到首次建表时的存量迁移
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    testDb.run("INSERT INTO word_study_time (studied_on, seconds) VALUES ('2026-08-01', 600)");
    ensureSyncSchema();
    // 存量历史要先补进 by_device，否则第一次汇总就把它清零
    expect(rows(testDb, "SELECT SUM(seconds) AS s FROM word_study_time_by_device WHERE studied_on = '2026-08-01'"))
      .toEqual([{ s: 600 }]);

    recordStudySeconds("2026-08-03", 120);
    recordStudySeconds("2026-08-03", 60);
    expect(rows(testDb, "SELECT seconds FROM word_study_time WHERE studied_on = '2026-08-03'"))
      .toEqual([{ seconds: 180 }]);

    // 对端同一天也学了：合并后应当是两台设备求和，而不是互相覆盖
    const remote = new SQL.Database(new Uint8Array(testDb.export()));
    remote.run(`
      INSERT INTO word_study_time_by_device (studied_on, device_id, seconds, sync_updated_at)
      VALUES ('2026-08-03', 'remote-device', 240, '2026-08-03T10:00:00.000Z')
    `);
    await mergeDatabaseBytes(new Uint8Array(remote.export()));

    expect(rows(testDb, "SELECT seconds FROM word_study_time WHERE studied_on = '2026-08-03'"))
      .toEqual([{ seconds: 420 }]);
  });

  it("较新的墓碑会阻止旧数据复活", async () => {
    testDb.run("INSERT OR REPLACE INTO progress (word_id, score, seen_count) VALUES (42, 10, 1)");
    const remote = new SQL.Database(testDb.export());
    testDb.run("DELETE FROM progress WHERE word_id = 42");
    remote.run("UPDATE progress SET sync_updated_at = '2000-01-01T00:00:00.000Z', sync_origin_device = 'remote' WHERE word_id = 42");

    await mergeDatabaseBytes(new Uint8Array(remote.export()));
    expect(rows(testDb, "SELECT word_id FROM progress WHERE word_id = 42")).toHaveLength(0);
    expect(rows(testDb, "SELECT row_key FROM sync_tombstones WHERE table_name = 'progress' AND row_key = '42'")).toHaveLength(1);
  });

  it("无法保留的新表在合并前拒绝,不会被下一次上传静默削掉", async () => {
    const remote = new SQL.Database();
    remote.run(`
      CREATE TABLE sync_snapshot_meta (format TEXT PRIMARY KEY, protocol_version INTEGER NOT NULL);
      INSERT INTO sync_snapshot_meta VALUES ('master-nihongo-user-sqlite-v1', 2);
      CREATE TABLE future_user_table (id TEXT PRIMARY KEY, value TEXT);
      INSERT INTO future_user_table VALUES ('1', 'must survive');
    `);
    testDb.run("INSERT OR REPLACE INTO progress (word_id, score) VALUES (1, 13)");
    await expect(mergeDatabaseBytes(new Uint8Array(remote.export())))
      .rejects.toThrow(/无法保留.*表/);
    expect(rows(testDb, "SELECT score FROM progress WHERE word_id = 1")).toEqual([{ score: 13 }]);
    remote.close();
  });

  it("cloud: false 的表只在本机：本地照常盖章留墓碑，不进快照、合并不碰，收到带它的快照整次拒绝", async () => {
    const entry = { table: "x_local_only", keys: ["k"], strategy: "lww" as const, cloud: false as const };
    SYNCED_TABLES.push(entry);
    try {
      testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
      testDb.run("CREATE TABLE x_local_only (k TEXT PRIMARY KEY, v TEXT)");
      ensureSyncSchema();
      testDb.run("INSERT INTO x_local_only (k, v) VALUES ('keep', 'a'), ('gone', 'b')");
      testDb.run("DELETE FROM x_local_only WHERE k = 'gone'");
      // 本地增量靠 sync_updated_at 和墓碑，这两样必须有
      expect(rows(testDb, "SELECT sync_updated_at IS NOT NULL AS stamped FROM x_local_only")).toEqual([{ stamped: 1 }]);
      expect(rows(testDb, "SELECT row_key FROM sync_tombstones WHERE table_name = 'x_local_only'")).toEqual([{ row_key: "gone" }]);

      const snapshot = new SQL.Database(await exportSyncSnapshot());
      expect(rows(snapshot, "SELECT name FROM sqlite_master WHERE name = 'x_local_only'")).toHaveLength(0);
      expect(rows(snapshot, "SELECT row_key FROM sync_tombstones WHERE table_name = 'x_local_only'")).toHaveLength(0);

      // 对端的普通快照合进来，本机那张表一行不动、墓碑还在
      await mergeDatabaseBytes(snapshot.export());
      expect(rows(testDb, "SELECT k, v FROM x_local_only")).toEqual([{ k: "keep", v: "a" }]);
      expect(rows(testDb, "SELECT row_key FROM sync_tombstones WHERE table_name = 'x_local_only'")).toEqual([{ row_key: "gone" }]);

      // 云端要是真带了这张表（上线后的新版本推的），本版本拒绝，而不是收下再在下一次上传时削掉
      snapshot.run("CREATE TABLE x_local_only (k TEXT PRIMARY KEY, v TEXT, sync_updated_at TEXT, sync_origin_device TEXT)");
      await expect(mergeDatabaseBytes(snapshot.export())).rejects.toThrow(/无法保留.*x_local_only/);
      snapshot.close();
    } finally {
      SYNCED_TABLES.splice(SYNCED_TABLES.indexOf(entry), 1);
    }
  });
});

/*
 * ⚠️ 占位行不能赢过云端那条真学过的行。
 *
 * progress / grammar_progress 的合并是 LWW，而 ensureProgressInitialized 会给每个词补
 * 一行空 progress。那些占位行要是盖上「现在」的时间戳，今天刚装上的设备就会用一堆空行
 * 把云端的学习状态静默盖掉（现象：换台设备打开，学过的词全变回未学）。
 * 所以它们在 applying_remote 下写、sync_updated_at 留空，见 sync/schema 的 withoutSyncStamp。
 */
describe("占位行不参与 LWW", () => {
  it("新设备补出来的空 progress 行不会盖掉云端学过的那一行", async () => {
    const wordId = Number(rows(testDb, "SELECT MIN(id) AS id FROM words")[0].id);
    // bootstrap 的 initProgress 就是这一句（外面包着 withoutSyncStamp）；这里不走 bootstrap
    // 本体是因为它末尾会 persistSoon()，在纯 Node 里要拉起整个 storage.ts。
    const initPlaceholders = () => withoutSyncStamp(() => {
      testDb.run("INSERT OR IGNORE INTO progress (word_id) SELECT id FROM words");
    });

    // 云端那台：学过这个词，时间戳是很早以前
    ensureUserTables();
    initPlaceholders();
    testDb.run("UPDATE progress SET seen_count = 9 WHERE word_id = ?", [wordId]);
    testDb.run("UPDATE progress SET sync_updated_at = '2026-01-01T00:00:00.000Z' WHERE word_id = ?", [wordId]);
    const snapshot = await exportSyncSnapshot();

    // 今天刚装上的那台：占位行是刚补出来的，必须没有时间戳
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureSyncSchema();
    ensureUserTables();
    initPlaceholders();
    expect(rows(testDb, `SELECT sync_updated_at FROM progress WHERE word_id = ${wordId}`)[0].sync_updated_at).toBe(null);

    await mergeDatabaseBytes(snapshot);
    expect(Number(rows(testDb, `SELECT seen_count FROM progress WHERE word_id = ${wordId}`)[0].seen_count)).toBe(9);
  });

  it("重启之后的回填也不给占位行盖「现在」（新设备装完没当场同步、第二天才登录）", async () => {
    const wordId = Number(rows(testDb, "SELECT MIN(id) AS id FROM words")[0].id);
    const initPlaceholders = () => withoutSyncStamp(() => {
      testDb.run("INSERT OR IGNORE INTO progress (word_id) SELECT id FROM words");
    });

    ensureUserTables();
    initPlaceholders();
    testDb.run("UPDATE progress SET seen_count = 9 WHERE word_id = ?", [wordId]);
    testDb.run("UPDATE progress SET sync_updated_at = '2026-01-01T00:00:00.000Z' WHERE word_id = ?", [wordId]);
    const snapshot = await exportSyncSnapshot();

    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureSyncSchema();
    ensureUserTables();
    initPlaceholders();
    // 冷启动：同一份库换一个实例重新打开，ensureSyncSchema 按实例再跑一遍（含元数据回填）
    testDb = new SQL.Database(testDb.export());
    ensureSyncSchema();
    const stamped = rows(testDb, `SELECT sync_updated_at FROM progress WHERE word_id = ${wordId}`)[0].sync_updated_at;
    expect(stamped === null || stamped === "1970-01-01T00:00:00.000Z").toBe(true);

    await mergeDatabaseBytes(snapshot);
    expect(Number(rows(testDb, `SELECT seen_count FROM progress WHERE word_id = ${wordId}`)[0].seen_count)).toBe(9);
  });

  it("起点先验不盖「现在」：重装后先选起点再登录，云端真学过的进度不被先验盖掉；反过来本机真学过的也不被云端先验盖掉（审计 #1）", async () => {
    const { applyLevelStartingPoint } = await import("../level-starting-point");
    const settings = {
      startingLevel: "N4", target: "N3", examKind: "jlpt", examDate: "2026-12-06", startedOn: "2026-09-22",
      familiarity: { words: 60, grammar: 60, kanji: 60, confusion: 60 }
    } as const;
    // 重装后的新库：先不登录，选了起点
    ensureUserTables();
    await applyLevelStartingPoint(settings, new Date("2026-09-22T12:00:00Z"), "test");
    const wordId = Number(rows(testDb, "SELECT CAST(entity_key AS INTEGER) AS id FROM level_prior_baselines WHERE entity = 'words' LIMIT 1")[0].id);
    const local = testDb.export();

    // 云端：同一个词真学过（盖着更早的真实时间戳）
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureSyncSchema();
    ensureUserTables();
    withoutSyncStamp(() => testDb.run("INSERT OR IGNORE INTO progress (word_id) SELECT id FROM words"));
    testDb.run("UPDATE progress SET seen_count = 9, fsrs_stability = 77 WHERE word_id = ?", [wordId]);
    testDb.run("UPDATE progress SET sync_updated_at = '2026-01-01T00:00:00.000Z' WHERE word_id = ?", [wordId]);
    const snapshot = await exportSyncSnapshot();

    testDb = new SQL.Database(local);
    ensureSyncSchema();
    await mergeDatabaseBytes(snapshot);
    const merged = rows(testDb, `SELECT seen_count, fsrs_stability FROM progress WHERE word_id = ${wordId}`)[0];
    expect(Number(merged.seen_count)).toBe(9);
    expect(Number(merged.fsrs_stability)).toBe(77);

    // 反方向：本机真学过（戳更早），云端是另一台设备刚写的先验 —— 本机真实那行留下
    const prior = await (async () => {
      testDb = new SQL.Database(local);
      ensureSyncSchema();
      return exportSyncSnapshot();
    })();
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureSyncSchema();
    ensureUserTables();
    withoutSyncStamp(() => testDb.run("INSERT OR IGNORE INTO progress (word_id) SELECT id FROM words"));
    testDb.run("UPDATE progress SET seen_count = 4, fsrs_reps = 3, fsrs_stability = 55, fsrs_state = 2 WHERE word_id = ?", [wordId]);
    testDb.run("UPDATE progress SET sync_updated_at = '2026-01-01T00:00:00.000Z' WHERE word_id = ?", [wordId]);
    await mergeDatabaseBytes(prior);
    expect(Number(rows(testDb, `SELECT fsrs_stability FROM progress WHERE word_id = ${wordId}`)[0].fsrs_stability)).toBe(55);
  }, 60000);

  it("混合学习那两张表的占位行也不盖时间戳", async () => {
    const { materializeKanjiChars } = await import("../kanji-char-cards");
    const { materializeConfusionCards } = await import("../confusion-cards");
    // 这两张表在 local-schema.sql 里（懒建的表拿不到同步列和触发器）。真实启动顺序是
    // ensureUserTables → ensureSyncSchema，而 ensureSyncSchema 按 db 实例只跑一次，
    // 所以换一个新库再按那个顺序走一遍。
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    ensureUserTables();
    ensureSyncSchema();
    materializeKanjiChars();
    materializeConfusionCards();
    for (const [table, key] of [["kanji_char_memory", "char"], ["confusion_progress", "group_key"]] as const) {
      const stamped = rows(testDb, `SELECT COUNT(*) AS n FROM ${table} WHERE sync_updated_at IS NOT NULL`)[0];
      expect(Number(stamped.n)).toBe(0);
      expect(Number(rows(testDb, `SELECT COUNT(*) AS n FROM ${table}`)[0].n)).toBeGreaterThan(0);
      expect(rows(testDb, `SELECT ${key} FROM ${table} LIMIT 1`).length).toBe(1);
    }
  });
});
