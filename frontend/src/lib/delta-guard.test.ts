/** 故障只注入平台 I/O；开库、回放、事务、同步结构和落盘均使用真实 sql.js。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DbRow } from './database/db-utils';
import type { LocalDelta } from './local-delta';

const io = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(), browser: new Map<string, unknown>(), platform: 'wechat',
  reads: new Map<string, number>(), failures: new Map<string, number>(), failRename: false,
  failDirectory: false, failWrite: false, failArchiveRename: false, failStashRename: false, autoSend: true,
  integrityChoice: null as 'on' | 'off' | null, post: vi.fn(), candidate: vi.fn(), cloud: vi.fn()
}));
vi.mock('@capacitor/core', () => ({ Capacitor: {
  isNativePlatform: () => io.platform === 'ios', getPlatform: () => io.platform
} }));
vi.mock('@capacitor/preferences', () => ({ Preferences: {
  get: async () => ({ value: null }), remove: async () => undefined
} }));
vi.mock('sql.js/dist/sql-wasm.wasm?url', () => ({
  default: fileURLToPath(new URL('../../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url))
}));
vi.mock('@capacitor/filesystem', () => ({ Directory: { Library: 'LIBRARY' }, Encoding: { UTF8: 'utf8' }, Filesystem: {
  readdir: async ({ path }: { path: string }) => {
    if (io.failDirectory) throw new Error('目录暂时不可读');
    const names = path === '' ? (io.files.size ? ['masternihongo'] : [])
      : [...io.files.keys()].map(name => name.split('/').pop()!);
    return { files: names.map(name => ({ name })) };
  },
  readFile: async ({ path, encoding }: { path: string; encoding?: string }) => {
    io.reads.set(path, (io.reads.get(path) ?? 0) + 1);
    const failures = io.failures.get(path) ?? 0;
    if (failures) { io.failures.set(path, failures - 1); throw new Error('读取失败 PRIVATE_SQL_VALUE'); }
    const bytes = io.files.get(path);
    if (!bytes) throw new Error('ENOENT');
    return { data: encoding === 'binary' ? bytes.slice() : Buffer.from(bytes).toString(encoding === 'utf8' ? 'utf8' : 'base64') };
  },
  writeFile: async ({ path, data, encoding }: { path: string; data: string | Uint8Array; encoding?: string }) => {
    if (io.failWrite) throw new Error('磁盘暂时不可写');
    io.files.set(path, typeof data === 'string'
      ? new Uint8Array(Buffer.from(data, encoding === 'utf8' ? 'utf8' : 'base64')) : data.slice());
  },
  rename: async ({ from, to }: { from: string; to: string }) => {
    if (io.failRename || (io.failArchiveRename && to.includes('recovered-')) || (io.failStashRename && to.includes('delta.failed-'))) throw new Error('改名暂时不可用');
    if (!io.files.has(from)) throw new Error('ENOENT');
    if (io.files.has(to)) throw new Error('目标已存在，禁止覆盖');
    io.files.set(to, io.files.get(from)!); io.files.delete(from);
  },
  stat: async ({ path }: { path: string }) => { if (!io.files.has(path)) throw new Error('ENOENT'); return {}; },
  deleteFile: async ({ path }: { path: string }) => { io.files.delete(path); }
} }));
vi.mock('./sync-api', () => ({ postFeedbackReport: io.post, requestCloudAutoSync: io.cloud }));
vi.mock('./feedback', () => ({ getAutoSendErrors: () => io.autoSend, getIntegrityReportChoice: () => io.integrityChoice, emitReportCandidate: io.candidate }));

// 浏览器只替换 IndexedDB 边界；add 不得覆盖，搬移和删除要在同一事务提交。
const installBrowserStorage = () => {
  const request = (result: unknown) => {
    const resultRequest = { result, onsuccess: undefined as (() => void) | undefined };
    queueMicrotask(() => resultRequest.onsuccess?.());
    return resultRequest;
  };
  const browserDb = {
    objectStoreNames: { contains: () => true }, close: () => undefined,
    transaction: (_store: string, mode: string) => {
      const staged = new Map(io.browser);
      const transaction = { oncomplete: undefined as (() => void) | undefined, objectStore: () => ({
        get: (key: string) => request(staged.get(key)), getAllKeys: () => request([...staged.keys()]),
        put: (value: unknown, key: string) => { staged.set(key, value); },
        add: (value: unknown, key: string) => { if (staged.has(key)) throw new Error('重复 key'); staged.set(key, value); },
        delete: (key: string) => { staged.delete(key); }
      }) };
      setTimeout(() => {
        if (mode === 'readwrite') { io.browser.clear(); for (const [key, value] of staged) io.browser.set(key, value); }
        transaction.oncomplete?.();
      }, 0);
      return transaction;
    }
  };
  vi.stubGlobal('indexedDB', { open: () => request(browserDb) });
};

const MAIN = 'masternihongo/nihongo.db';
const DELTA = 'masternihongo/nihongo.delta.json';
const FIXED = 'masternihongo/nihongo.delta.failed.json';
const seed = new Uint8Array(readFileSync(new URL('../../public/nihongo.db', import.meta.url)));
let database: typeof import('./database');
let storage: typeof import('./storage');
let core: typeof import('./study-core');
let schema: typeof import('./sync/schema');
let local: typeof import('./local-delta');
const db = () => database.getDatabase();
const value = (sql: string) => db().exec(sql)[0]?.values[0]?.[0];
const put = (name: string, raw: string) => {
  if (io.platform === 'web') io.browser.set(name === DELTA ? 'study-database-delta' : name, raw);
  else io.files.set(name, new Uint8Array(Buffer.from(raw)));
};
const rawFile = (name: string) => io.platform === 'web' ? io.browser.get(name) : Buffer.from(io.files.get(name)!).toString();
const failedFiles = () => [...(io.platform === 'web' ? io.browser.keys() : io.files.keys())].filter(name => storage.isFailedDeltaFile(name));
const progress = (id: number, seen: number, at = new Date(Date.now() - 1_000).toISOString()): DbRow =>
  ({ word_id: id, seen_count: seen, sync_updated_at: at });
const delta = (rows: LocalDelta['rows'], to = new Date(Date.now() + 10_000).toISOString()): LocalDelta =>
  ({ from: '', to, rows, tombstones: [] });
const flush = async () => { storage.scheduleSave(100_000); await storage.flushPendingSave(); };
const openModules = async () => {
  database = await import('./database'); storage = await import('./storage'); core = await import('./study-core');
  schema = await import('./sync/schema'); local = await import('./local-delta');
};
const restart = async () => {
  db().close(); vi.resetModules(); await openModules();
  expect(await storage.loadDatabase()).toBe(true);
  core.ensureUserTables(); schema.ensureSyncSchema(); await storage.replayDeferredDelta();
};

beforeEach(async () => {
  vi.resetModules();
  io.files.clear(); io.browser.clear(); io.reads.clear(); io.failures.clear(); io.platform = 'wechat';
  io.failRename = io.failDirectory = io.failWrite = io.failArchiveRename = io.failStashRename = false; io.autoSend = true;
  io.integrityChoice = null;
  io.post.mockReset().mockResolvedValue(undefined); io.candidate.mockReset(); io.cloud.mockReset();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('navigator', { locks: { request: async (_name: string, _options: unknown, callback: (lock: object) => unknown) => callback({}) } });
  installBrowserStorage();
  await openModules(); await database.importDatabase(seed);
  core.ensureUserTables(); schema.ensureSyncSchema();
  db().run('INSERT INTO progress(word_id) VALUES(1),(2)');
  await storage.saveDatabase({ notifyCloud: false });
});
afterEach(async () => {
  await vi.dynamicImportSettled();
  vi.clearAllTimers(); vi.useRealTimers();
  db().close(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, '__shushugoBrowserWriter');
});

describe('增量读不出也要保全', () => {
  it('前两次读取失败、第三次成功：进度完整', async () => {
    // 改前 catch continue 把第一次临时读错当成没有增量，下一次保存覆盖原件。
    put(DELTA, JSON.stringify(delta({ progress: [progress(1, 7)] })));
    io.failures.set(DELTA, 2);
    expect(await storage.loadDatabase()).toBe(true);
    expect(io.reads.get(DELTA)).toBe(3);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(failedFiles()).toHaveLength(0);
    expect(storage.getPersistenceFailure()).toBeNull();
  });

  it('始终读失败：原样改名，按快照启动，下一次强制整库且横幅可见', async () => {
    // 改前读失败返回 null，stash 还要求读成功，原文件会被后续增量覆盖。
    const raw = JSON.stringify(delta({ progress: [progress(1, 9)] }));
    put(DELTA, raw); io.failures.set(DELTA, 100);
    expect(await storage.loadDatabase()).toBe(true);
    expect(io.reads.get(DELTA)).toBe(3);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(0);
    expect(failedFiles()).toHaveLength(1);
    expect(rawFile(failedFiles()[0])).toBe(raw);
    expect(storage.getPersistenceFailure()).toBe('recovery');
    const exported = vi.spyOn(database, 'exportDatabase');
    await flush();
    expect(exported).toHaveBeenCalledTimes(1);
    expect(io.files.has(DELTA)).toBe(false);
    expect(rawFile(failedFiles()[0])).toBe(raw);
    await vi.dynamicImportSettled();
    expect(io.post.mock.calls[0][0].message).toBe('delta-lost:read rows=0');
    expect(JSON.stringify(io.post.mock.calls)).not.toContain('PRIVATE_SQL_VALUE');
  });

  it.each(['wechat', 'web'])('水位线挡住有行增量：%s 原件不被之后的保存覆盖', async platform => {
    // 改前 to <= mark 直接 return，既不回放也不保全。
    io.platform = platform; await storage.saveDatabase({ notifyCloud: false });
    const raw = JSON.stringify(delta({ progress: [progress(1, 8)] }, local.readSnapshotMark()));
    put(DELTA, raw);
    expect(await storage.loadDatabase()).toBe(true);
    expect(failedFiles()).toHaveLength(1);
    expect(rawFile(failedFiles()[0])).toBe(raw);
    await flush();
    expect(rawFile(failedFiles()[0])).toBe(raw);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(0);
    expect(storage.getPersistenceFailure()).toBeNull();
  });

  it('连续两次 apply 抛错：两个原件互不覆盖，已执行的前一行也回滚', async () => {
    // 改前固定 failed 文件名会被第二次故障覆盖，第一份从此找不回。
    for (const count of [7, 9]) {
      const raw = JSON.stringify(delta({ progress: [progress(1, count)], word_notes: [{ word_id: 2, note: null }] }));
      put(DELTA, raw); expect(await storage.loadDatabase()).toBe(true);
      expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(0);
      expect(failedFiles().some(name => rawFile(name) === raw)).toBe(true);
    }
    expect(failedFiles()).toHaveLength(2);
    await vi.dynamicImportSettled();
    expect(io.post.mock.calls.filter(([payload]) => payload.message.startsWith('delta-lost:apply'))).toHaveLength(1);
  });

  it('坏 JSON 与 tmp 都保全；旧固定文件和 recovered 凭据不参与五份裁剪', async () => {
    // 改前解析坏 JSON 后，下次保存会覆盖 main/tmp；固定 failed 也会被覆盖。
    put(FIXED, '旧固定原件');
    const recovered = 'masternihongo/nihongo.delta.failed-1.recovered-2.json';
    put(recovered, '已恢复凭据');
    for (let stamp = 1; stamp <= 5; stamp++) put(`masternihongo/nihongo.delta.failed-${stamp}.json`, `旧${stamp}`);
    put(DELTA, '{broken'); put(`${DELTA}.tmp`, '{new broken');
    expect(await storage.loadDatabase()).toBe(true);
    expect(failedFiles().filter(name => name !== FIXED)).toHaveLength(5);
    expect(failedFiles().map(rawFile)).toEqual(expect.arrayContaining(['{broken', '{new broken']));
    expect(rawFile(FIXED)).toBe('旧固定原件'); expect(rawFile(recovered)).toBe('已恢复凭据');
    expect(io.files.has('masternihongo/nihongo.delta.failed-1.json')).toBe(false);
    expect(io.files.has('masternihongo/nihongo.delta.failed-2.json')).toBe(false);
    await storage.clearStorage();
    expect(failedFiles()).toHaveLength(0); expect(io.files.has(recovered)).toBe(false);
  });

  it('保全改名一直失败：保存不被堵死，只写整库、不动那份增量；改名恢复后再保全', async () => {
    // 改前保全出错被吞掉，随后直接删除/覆盖唯一增量。第一版修法又走到另一头：保全不成功就让所有保存抛错，
    // 改名一直失败（或异步块加载不了）时这一整次学习都落不了盘。两头都要保：整库照写，增量原封不动。
    const raw = '{broken'; put(DELTA, raw); io.failStashRename = true;
    expect(await storage.loadDatabase()).toBe(true);
    for (const seen of [5, 6]) {
      db().run(`UPDATE progress SET seen_count=${seen} WHERE word_id=2`);
      await flush();
      expect(rawFile(DELTA)).toBe(raw);
      expect(failedFiles()).toHaveLength(0);
    }
    io.failStashRename = false; await flush();
    expect(rawFile(failedFiles()[0])).toBe(raw);
    expect(io.files.has(DELTA)).toBe(false);
    await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=2')).toBe(6);
  });

  it('正式增量完好、tmp 是写到一半的残留：只用正式那份，不算事故', async () => {
    // 写增量是 写 tmp → 删 delta → 改名；写 tmp 途中被杀是正常残留。把它当成解析失败会让好的那份也不回放。
    put(DELTA, JSON.stringify(delta({ progress: [progress(1, 7)] })));
    put(`${DELTA}.tmp`, '{"from":"","to":"2026');
    expect(await storage.loadDatabase()).toBe(true);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(failedFiles()).toHaveLength(0);
    expect(storage.getPersistenceFailure()).toBeNull();
  });

  it('过期增量和新 tmp 同时在：新的照常回放，过期的安静保全、不亮横幅', async () => {
    // 「整库写完、删增量前被杀」留下的过期增量内容已在快照里，不是事故；但它也可能是时钟回拨的产物，所以仍要保全。
    put(DELTA, JSON.stringify(delta({ progress: [progress(2, 3)] }, local.readSnapshotMark())));
    put(`${DELTA}.tmp`, JSON.stringify(delta({ progress: [progress(1, 7)] })));
    expect(await storage.loadDatabase()).toBe(true);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(failedFiles()).toHaveLength(2);
    expect(storage.getPersistenceFailure()).toBeNull();
    await vi.dynamicImportSettled();
    expect(io.post.mock.calls.some(([payload]) => String(payload.message).startsWith('delta-lost'))).toBe(false);
  });

  it('整库已经不在时，首次保存也不能覆盖剩下的增量', async () => {
    // 改前 loadDatabase 返回 false 后，出厂库的首次保存会删除尚在的增量。
    const raw = JSON.stringify(delta({ progress: [progress(1, 8)] }));
    io.files.delete(MAIN); put(DELTA, raw);
    expect(await storage.loadDatabase()).toBe(false);
    expect(rawFile(failedFiles()[0])).toBe(raw);
    await database.importDatabase(seed); core.ensureUserTables(); schema.ensureSyncSchema();
    await storage.saveDatabase({ notifyCloud: false });
    await storage.replayDeferredDelta();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(8);
  });
});

describe('建表后补放', () => {
  it('缺失的已登记同步表在建表后补齐；中间发生整库保存也不会丢行', async () => {
    // 改前 applyDelta 遇到快照没有的表整表 continue，原增量下一次保存即被覆盖。
    db().run("DROP TABLE word_notes; DELETE FROM app_state WHERE key LIKE 'runtime_schema_%'");
    await storage.saveDatabase({ notifyCloud: false });
    put(DELTA, JSON.stringify(delta({ word_notes: [{ word_id: 1, note: '待补放', sync_updated_at: new Date().toISOString() }] })));
    expect(await storage.loadDatabase()).toBe(true);
    const exported = vi.spyOn(database, 'exportDatabase'); await flush();
    expect(exported).toHaveBeenCalledTimes(1);
    expect(failedFiles()).toHaveLength(1);
    core.ensureUserTables(); schema.ensureSyncSchema(); await storage.replayDeferredDelta();
    expect(value('SELECT note FROM word_notes WHERE word_id=1')).toBe('待补放');
    await flush(); await restart();
    expect(value('SELECT note FROM word_notes WHERE word_id=1')).toBe('待补放');
  });

  it('建表后仍不支持的表必须另存、告警；不能静默丢掉', async () => {
    // 改前不在当前表清单的行被忽略，落盘后只剩不含它们的新状态。
    const raw = JSON.stringify(delta({ future_table: [{ id: 1, value: '保留' }] }));
    put(DELTA, raw); await storage.loadDatabase(); await storage.replayDeferredDelta();
    expect(rawFile(failedFiles()[0])).toBe(raw);
    expect(storage.getPersistenceFailure()).toBe('recovery');
    await vi.dynamicImportSettled();
    expect(io.post.mock.calls.some(([payload]) => payload.message.startsWith('delta-lost:table'))).toBe(true);
  });

  it('两份启动入口均在 ensureSyncSchema 之后调用补放', () => {
    // 改前两份启动序列都没有这个调用；只补一端会让另一端继续静默跳表。
    const web = readFileSync(new URL('../main.tsx', import.meta.url), 'utf8');
    const weapp = readFileSync(new URL('../../../taro-spike-2/src/platform/database-runtime.weapp.ts', import.meta.url), 'utf8');
    expect(web).toMatch(/ensureSyncSchema\(\);\s*await replayDeferredDelta\(\)/);
    expect(weapp).toMatch(/perfTime\('启动 · 同步结构', ensureSyncSchema\);[\s\S]*?await replayDeferredDelta\(\)/);
  });
});

describe('只补不盖的历史救回', () => {
  it('只在历史文件有开口流水时借用既有重放，补齐本机检查点', async () => {
    // 改前 failed 永不读取，旧开口流水和检查点都留在另存文件里。
    put(FIXED, JSON.stringify(delta({ talk_reviews: [{ card_key: 'f:F02', answer: 'know',
      reviewed_on: '2026-11-09', reviewed_at: new Date('2026-11-09T10:00:00Z').getTime(),
      sync_uid: 'old-talk', sync_updated_at: '2026-11-09T10:00:00Z' }] })));
    await storage.loadDatabase(); await storage.replayDeferredDelta();
    expect(value("SELECT seen_count FROM talk_memory WHERE card_key='f:F02'")).toBe(1);
    expect(value("SELECT fsrs_reps FROM talk_memory WHERE card_key='f:F02'")).toBe(1);
    expect(failedFiles()).toHaveLength(0);
  });

  it('复用已有汉字流水重放补回 FSRS，并保住更晚的检查点', async () => {
    // 改前 failed 不读，流水和缺失的派生记忆都不会回来；全库重放又会覆盖较新的检查点。
    (await import('./kanji-char-cards')).ensureKanjiCharTables();
    db().run("INSERT INTO kanji_char_memory(char,seen_count,fsrs_reps,sync_updated_at) VALUES('漢',12,12,'2026-11-12T12:00:00Z')");
    await storage.saveDatabase({ notifyCloud: false });
    const at = new Date('2026-11-09T10:00:00Z').getTime();
    const event = { answer: 'know', reviewed_on: '2026-11-09', reviewed_at: at, sync_updated_at: '2026-11-09T10:00:00Z' };
    put(FIXED, JSON.stringify(delta({ kanji_char_reviews: [
      { ...event, char: '漢', sync_uid: 'old-kanji' }, { ...event, char: '語', sync_uid: 'missing-kanji' }
    ] })));
    await storage.loadDatabase(); await storage.replayDeferredDelta();
    expect(value("SELECT seen_count FROM kanji_char_memory WHERE char='漢'")).toBe(12);
    expect(value("SELECT fsrs_reps FROM kanji_char_memory WHERE char='漢'")).toBe(12);
    expect(value("SELECT seen_count FROM kanji_char_memory WHERE char='語'")).toBe(1);
    expect(value("SELECT fsrs_reps FROM kanji_char_memory WHERE char='語'")).toBe(1);
    expect(failedFiles()).toHaveLength(0);
  });

  it.each(['wechat', 'ios', 'web'])('%s 补流水、保留新行、忽略墓碑，并持久化 recovered；二次启动不重放', async platform => {
    // 改前启动从不读取 failed 文件；这部分记录永久缺席。
    io.platform = platform;
    db().run("INSERT INTO reviews(word_id,answer,score_after,reviewed_on,sync_uid) VALUES(1,'know',10,'2026-11-10','current')");
    db().run("UPDATE progress SET seen_count=12, sync_updated_at='2026-11-12T12:00:00Z' WHERE word_id=1");
    db().run("UPDATE progress SET sync_updated_at='2026-11-08T00:00:00Z' WHERE word_id=2");
    await storage.saveDatabase({ notifyCloud: false });
    const oldReview = { id: 1, word_id: 1, answer: 'fuzzy', score_after: 3, reviewed_on: '2026-11-09', sync_origin_device: 'legacy-device', sync_updated_at: '2026-11-09T10:00:00Z' };
    const archive = delta({ reviews: [oldReview, { ...oldReview, sync_uid: 'current', answer: 'forgot' }],
      progress: [progress(1, 2, '2026-11-12T19:00:00+08:00'), progress(2, 4, '2026-11-12T12:00:00+08:00')] });
    archive.tombstones.push({ table_name: 'progress', row_key: '1', deleted_at: '2099-01-01', origin_device: 'old' });
    const name = platform === 'web' ? 'recovery-failed-delta' : FIXED;
    put(name, JSON.stringify(archive));
    const updated = vi.fn(); window.addEventListener('shushugo-progress-updated', updated);
    await storage.loadDatabase(); await storage.replayDeferredDelta();
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(2);
    expect(value("SELECT answer FROM reviews WHERE sync_uid='current'")).toBe('know');
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='legacy-device:1'")).toBe(1);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(12);
    expect(value('SELECT seen_count FROM progress WHERE word_id=2')).toBe(4);
    expect(failedFiles()).toHaveLength(0);
    const names = [...(platform === 'web' ? io.browser.keys() : io.files.keys())];
    const recovered = names.find(key => key.includes('recovered-'))!;
    expect(rawFile(recovered)).toBe(JSON.stringify(archive));
    expect(updated).toHaveBeenCalledTimes(1);
    await vi.dynamicImportSettled();
    expect(io.post.mock.calls.some(([payload]) => payload.message.startsWith('delta-rescued'))).toBe(true);
    io.post.mockClear(); await restart(); await vi.dynamicImportSettled();
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(2);
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(12);
    expect(io.post).not.toHaveBeenCalled();
  });

  it('救回不复活后来删掉的记录；删除之后重新写下的照常补回', async () => {
    // 墓碑不回放，但只补不盖会把「另存之后用户撤销的作答」当成缺失行插回去。
    const { SYNCED_TABLES } = await import('./sync/tables');
    const keys = SYNCED_TABLES.find(entry => entry.table === 'reviews')!.keys;
    const review = (uid: string, at: string) => ({ word_id: 1, answer: 'know', score_after: 3, reviewed_on: at.slice(0, 10), sync_uid: uid, sync_updated_at: at });
    const undone = review('undone', '2026-11-09T10:00:00.000Z');
    const redone = review('redone', '2026-11-11T10:00:00.000Z');
    for (const row of [undone, redone]) {
      db().run("INSERT OR REPLACE INTO sync_tombstones(table_name,row_key,deleted_at,origin_device) VALUES('reviews',?,'2026-11-10T00:00:00.000Z','x')",
        [keys.map(key => String((row as Record<string, unknown>)[key] ?? '')).join(String.fromCharCode(31))]);
    }
    await storage.saveDatabase({ notifyCloud: false });
    put(FIXED, JSON.stringify(delta({ reviews: [undone, redone] })));
    await storage.loadDatabase(); await storage.replayDeferredDelta();
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='undone'")).toBe(0);
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='redone'")).toBe(1);
    expect(failedFiles()).toHaveLength(0);
  });

  it('救回不恢复设备本地键：内容迁移标记、结构指纹、水位线都不从另存件补进来', async () => {
    // 第一版只挡水位线和 runtime_schema_*；旧增量里的内容迁移标记补进来，这台设备会以为已经迁过、从此跳过迁移。
    const { DEVICE_LOCAL_STATE_KEYS } = await import('./sync/tables');
    const key = [...DEVICE_LOCAL_STATE_KEYS].find(name => name.includes('version') || name.includes('migration'))!;
    db().run('DELETE FROM app_state WHERE key = ?', [key]);
    await storage.saveDatabase({ notifyCloud: false });
    put(FIXED, JSON.stringify(delta({ app_state: [
      { key, value: '999', sync_updated_at: new Date(Date.now() + 60_000).toISOString() },
      { key: 'starting_level', value: 'n3', sync_updated_at: new Date(Date.now() + 60_000).toISOString() }
    ] })));
    await storage.loadDatabase(); await storage.replayDeferredDelta();
    expect(db().exec('SELECT value FROM app_state WHERE key = ?', [key])[0]).toBeUndefined();
    expect(value("SELECT value FROM app_state WHERE key = 'starting_level'")).toBe('n3');
  });

  it.each(['apply', 'save', 'rename'])('救回的 %s 失败：原文件留下，下次启动重试', async stage => {
    // 改前 failed 不会被处理；半成品若先改 recovered 再存库，存库失败就失去下次恢复入口。
    const archive = delta({ progress: [progress(1, 7, new Date(Date.now() + 60_000).toISOString())], word_notes: [{ word_id: 1, note: '原件' }] });
    if (stage === 'apply') archive.rows.word_notes[0].note = null;
    const raw = JSON.stringify(archive); put(FIXED, raw);
    await storage.loadDatabase();
    io.failWrite = stage === 'save'; io.failArchiveRename = stage === 'rename';
    await storage.replayDeferredDelta();
    expect(rawFile(FIXED)).toBe(raw);
    if (stage === 'apply') expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(0);
    else {
      io.failWrite = io.failArchiveRename = false; await restart();
      expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
      expect(failedFiles()).toHaveLength(0);
    }
  });
});

describe('快照年龄与失败上报', () => {
  it.each([[25, true], [1, false]] as const)('水位线 %s 小时前 + 1 行：压实=%s，且不抬 revision/通知云', async (hours, compact) => {
    // 改前只有 >300 行才压实；短会话的一行也可能压在装机快照上数周。
    local.stampSnapshotMark(new Date(Date.now() - hours * 60 * 60_000).toISOString());
    io.files.set(MAIN, db().export());
    put(DELTA, JSON.stringify(delta({ progress: [progress(1, 1)] })));
    vi.useFakeTimers();
    const exported = vi.spyOn(database, 'exportDatabase');
    const revision = storage.getLocalDataRevision();
    await storage.loadDatabase(); expect(exported).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exported).toHaveBeenCalledTimes(compact ? 1 : 0);
    expect(io.files.has(DELTA)).toBe(!compact);
    expect(storage.getLocalDataRevision()).toBe(revision);
    expect(io.cloud).not.toHaveBeenCalled();
  });

  it('未选择时不自动上传；同一类别每次启动最多一条，载荷没有学习内容或原始错误', async () => {
    // 改前这些失败无上报；直接上传原始 Error 又会泄漏 SQL/学习内容并越过同意边界。
    io.autoSend = false;
    const report = storage;
    await report.reportDeltaIssue('delta-lost:read', 3);
    await report.reportDeltaIssue('delta-lost:read', 5);
    expect(io.post).not.toHaveBeenCalled(); expect(io.candidate).toHaveBeenCalledTimes(1);
    io.autoSend = true;
    await report.reportDeltaIssue('delta-lost:apply', 2);
    await report.reportDeltaIssue('delta-lost:apply', 10);
    expect(io.post).toHaveBeenCalledTimes(1);
    expect(io.post.mock.calls[0][0]).toMatchObject({ kind: 'error', message: 'delta-lost:apply rows=2', platform: 'wechat' });
    expect(JSON.stringify([...io.post.mock.calls, ...io.candidate.mock.calls])).not.toContain('PRIVATE_SQL_VALUE');
    io.post.mockRejectedValueOnce(new Error('离线'));
    await expect(report.reportDeltaIssue('delta-rescued', 2)).resolves.toBeUndefined();
  });

  it.each(['on', 'off', null] as const)('普通错误自动发送关闭、学习记录故障选择为 %s 时遵循独立选择', async (choice) => {
    io.autoSend = false;
    io.integrityChoice = choice;
    await storage.reportDeltaIssue('delta-lost:apply', 2);
    await storage.reportDeltaIssue('delta-lost:apply', 5);
    expect(io.post).toHaveBeenCalledTimes(choice === 'on' ? 1 : 0);
    expect(io.candidate).toHaveBeenCalledTimes(choice === 'on' ? 0 : 1);
    if (choice === 'on') {
      expect(io.post.mock.calls[0][0]).toEqual({ kind: 'error', message: 'delta-lost:apply rows=2',
        platform: 'wechat', app_version: expect.any(String), route: '' });
    }
  });

  it('异步报告块首次加载时，并发的同类故障也只发送一条', async () => {
    io.autoSend = false;
    io.integrityChoice = 'on';
    await Promise.all([storage.reportDeltaIssue('delta-lost:apply', 2), storage.reportDeltaIssue('delta-lost:apply', 5)]);
    expect(io.post).toHaveBeenCalledOnce();
    expect(io.candidate).not.toHaveBeenCalled();
  });
});
