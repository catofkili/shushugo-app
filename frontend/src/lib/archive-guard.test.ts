/** 只替换平台 I/O；开库、合并、同步结构和落盘均使用真实 sql.js。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const io = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(), reads: new Map<string, number>(), failures: new Map<string, number>(),
  statFailures: new Set<string>(),
  renames: [] as string[], deleted: [] as string[], writes: [] as string[],
  failWrites: 0, failPreserve: false, failTmpRestore: false, autoSend: true, post: vi.fn(), candidate: vi.fn()
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false, getPlatform: () => 'wechat' } }));
vi.mock('@capacitor/preferences', () => ({ Preferences: { get: async () => ({ value: null }), remove: async () => undefined } }));
vi.mock('sql.js/dist/sql-wasm.wasm?url', () => ({
  default: fileURLToPath(new URL('../../node_modules/sql.js/dist/sql-wasm.wasm', import.meta.url))
}));
vi.mock('@capacitor/filesystem', () => ({ Directory: { Library: 'LIBRARY' }, Encoding: { UTF8: 'utf8' }, Filesystem: {
  readdir: async ({ path }: { path: string }) => ({ files: path === ''
    ? (io.files.size ? [{ name: 'masternihongo', size: 0 }] : [])
    : [...io.files].map(([name, bytes]) => ({ name: name.split('/').pop()!, size: bytes.length })) }),
  readFile: async ({ path, encoding }: { path: string; encoding?: string }) => {
    io.reads.set(path, (io.reads.get(path) ?? 0) + 1);
    const failures = io.failures.get(path) ?? 0;
    if (failures) { io.failures.set(path, failures - 1); throw new Error('读取失败 PRIVATE_SQL_VALUE'); }
    const bytes = io.files.get(path);
    if (!bytes) throw new Error('ENOENT');
    return { data: encoding === 'binary' ? bytes.slice() : Buffer.from(bytes).toString(encoding === 'utf8' ? 'utf8' : 'base64') };
  },
  writeFile: async ({ path, data, encoding }: { path: string; data: string | Uint8Array; encoding?: string }) => {
    io.writes.push(path);
    const bytes = typeof data === 'string' ? new Uint8Array(Buffer.from(data, encoding === 'utf8' ? 'utf8' : 'base64')) : data.slice();
    // 模拟写到一半才报错，不能依赖平台失败时会替我们保住旧 tmp。
    if (io.failWrites > 0) { io.failWrites--; io.files.set(path, bytes.slice(0, 32)); throw new Error('写盘失败'); }
    io.files.set(path, bytes);
  },
  rename: async ({ from, to }: { from: string; to: string }) => {
    if (io.failPreserve && to.includes('.unreadable-')) throw new Error('保全改名失败');
    if (io.failTmpRestore && from === 'masternihongo/nihongo.db.tmp' && to === 'masternihongo/nihongo.db') throw new Error('tmp 归位失败');
    if (!io.files.has(from)) throw new Error('ENOENT');
    if (io.files.has(to)) throw new Error('不许覆盖');
    io.renames.push(`${from} -> ${to}`); io.files.set(to, io.files.get(from)!); io.files.delete(from);
  },
  stat: async ({ path }: { path: string }) => {
    if (io.statFailures.has(path)) throw new Error('元数据暂时不可读');
    const bytes = io.files.get(path); if (!bytes) throw new Error('ENOENT'); return { size: bytes.length };
  },
  deleteFile: async ({ path }: { path: string }) => { io.deleted.push(path); io.files.delete(path); }
} }));
vi.mock('./sync-api', () => ({ postFeedbackReport: io.post, requestCloudAutoSync: vi.fn() }));
vi.mock('./feedback', () => ({ getAutoSendErrors: () => io.autoSend, getIntegrityReportChoice: () => null, emitReportCandidate: io.candidate }));

const MAIN = 'masternihongo/nihongo.db';
const TMP = `${MAIN}.tmp`;
const PREV = `${MAIN}.prev`;
const seed = new Uint8Array(readFileSync(new URL('../../public/nihongo.db', import.meta.url)));
let database: typeof import('./database');
let storage: typeof import('./storage');
let core: typeof import('./study-core');
let schema: typeof import('./sync/schema');
const db = () => database.getDatabase();
const value = (sql: string) => db().exec(sql)[0]?.values[0]?.[0];
const archives = () => [...io.files.keys()].filter(name => /\.unreadable-\d+$/.test(name));
const flush = async () => { storage.scheduleSave(100_000); await storage.flushPendingSave(); };
const openModules = async () => {
  database = await import('./database'); storage = await import('./storage');
  core = await import('./study-core'); schema = await import('./sync/schema');
};
const restart = async (rescue = true) => {
  db().close(); vi.resetModules(); await openModules();
  expect(await storage.loadDatabase()).toBe(true);
  core.ensureUserTables(); schema.ensureSyncSchema();
  if (rescue) await storage.replayDeferredDelta();
};
const learn = (id: number, seen: number, uid: string) => {
  db().run('UPDATE progress SET seen_count=?, sync_updated_at=? WHERE word_id=?',
    [seen, new Date(Date.UTC(2026, 10, seen === 7 ? 10 : 13, 10, 0, seen)).toISOString(), id]);
  db().run("INSERT INTO reviews(word_id,answer,score_after,reviewed_on,sync_uid) VALUES(?,'know',3,'2026-11-13',?)", [id, uid]);
};
const prepareFallback = async () => {
  io.files.set(PREV, io.files.get(MAIN)!.slice());
  learn(1, 7, 'only-old-main');
  const bytes = db().export(); io.files.set(MAIN, bytes); io.failures.set(MAIN, 100);
  await restart(false);
  return bytes;
};

beforeEach(async () => {
  vi.resetModules(); io.files.clear(); io.reads.clear(); io.failures.clear(); io.statFailures.clear();
  io.renames = []; io.deleted = []; io.writes = []; io.failWrites = 0; io.failPreserve = io.failTmpRestore = false; io.autoSend = true;
  io.post.mockReset().mockResolvedValue(undefined); io.candidate.mockReset();
  vi.stubGlobal('window', new EventTarget());
  await openModules(); await database.importDatabase(seed); core.ensureUserTables(); schema.ensureSyncSchema();
  db().run('INSERT INTO progress(word_id) VALUES(1),(2)');
  db().run("UPDATE progress SET sync_updated_at='2026-11-01T00:00:00.000Z'");
  await storage.saveDatabase({ notifyCloud: false }); io.renames = []; io.writes = []; io.deleted = [];
});
afterEach(async () => {
  await vi.dynamicImportSettled(); vi.clearAllTimers(); vi.useRealTimers();
  db().close(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, '__shushugoAudioPackClient');
});

describe('主存档重试与保全', () => {
  it('main 前两次读失败、第三次成功：仍用 main，进度完整，没有改名', async () => {
    // 改之前第一次读失败就用 prev，main 独有的进度消失。
    io.files.set(PREV, io.files.get(MAIN)!.slice()); learn(1, 7, 'main'); io.files.set(MAIN, db().export());
    io.failures.set(MAIN, 2); await restart(false);
    expect(io.reads.get(MAIN)).toBe(3); expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='main'")).toBe(1);
    expect(io.renames).toHaveLength(0); expect(storage.getPersistenceFailure()).toBeNull();
  });

  it('导入失败也要重试，而不是只重试 readFile', async () => {
    // 改之前 importDatabase 的一次临时异常同样会静默退到 prev。
    const original = database.importDatabase;
    const importing = vi.spyOn(database, 'importDatabase').mockRejectedValueOnce(new Error('内存不足'))
      .mockRejectedValueOnce(new Error('内存不足')).mockImplementation(original);
    expect(await storage.loadDatabase()).toBe(true);
    expect(importing).toHaveBeenCalledTimes(3); expect(io.renames).toHaveLength(0);
  });

  it('main 一直读不出、prev 可读：原样改名，连续两次整库轮转也删不到', async () => {
    // 改之前只警告一行，第二次整库轮转就把好的旧 main 永久删掉。
    const bytes = await prepareFallback();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(0);
    expect(io.reads.get(MAIN)).toBe(3); expect(archives()).toHaveLength(1);
    const name = archives()[0]; expect(Buffer.from(io.files.get(name)!).equals(Buffer.from(bytes))).toBe(true); expect(io.files.has(MAIN)).toBe(false);
    expect(storage.getPersistenceFailure()).toBe('recovery');
    const exported = vi.spyOn(database, 'exportDatabase'); await flush(); expect(exported).toHaveBeenCalledTimes(1);
    await storage.saveDatabase({ notifyCloud: false }); expect(Buffer.from(io.files.get(name)!).equals(Buffer.from(bytes))).toBe(true);
    await vi.dynamicImportSettled();
    expect(io.post.mock.calls.some(([payload]) => payload.message.startsWith(`archive-fallback:prev bytes=${bytes.length}`))).toBe(true);
    expect(JSON.stringify(io.post.mock.calls)).not.toContain('PRIVATE_SQL_VALUE');
  });

  it('下一次启动自动并回旧 main 和回退后新学的记录；设备号不变，保存后才删原件', async () => {
    // 改之前两边整库互相覆盖，旧 main 独有流水永远不会自动回来。
    await prepareFallback(); const name = archives()[0];
    const device = value('SELECT id FROM sync_device'); learn(2, 9, 'after-fallback'); await flush();
    const updated = vi.fn(); window.addEventListener('shushugo-progress-updated', updated);
    io.failures.clear(); await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value('SELECT seen_count FROM progress WHERE word_id=2')).toBe(9);
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(2); expect(value('SELECT id FROM sync_device')).toBe(device);
    expect(io.files.has(name)).toBe(false); expect(updated).toHaveBeenCalledTimes(1);
    await vi.dynamicImportSettled(); expect(io.post.mock.calls.some(([payload]) => payload.message.startsWith('archive-rescued'))).toBe(true);
    io.post.mockClear(); const reads = io.reads.get(name); await restart(); await vi.dynamicImportSettled();
    expect(io.reads.get(name)).toBe(reads); expect(io.post).not.toHaveBeenCalled();
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(2);
  });

  it('另存保留数为一，已有较新文件时不覆盖它；清除数据一并清掉', async () => {
    // 改之前没有保全文件的保留与清除规则。
    const older = `${MAIN}.unreadable-1`; const newer = `${MAIN}.unreadable-${Date.now() + 60_000}`;
    io.files.set(older, seed.slice()); io.files.set(newer, seed.slice());
    await prepareFallback(); expect(archives()).toEqual([newer]); expect(Buffer.from(io.files.get(newer)!).equals(Buffer.from(seed))).toBe(true);
    await storage.clearStorage(); expect(archives()).toHaveLength(0);
  });

  it('本机整库救回包含不上云的学习表和免费账号周报', async () => {
    // 改之前无整库救回；直接套云端表过滤再删原件，会永久丢掉拼写/JLPT 等本机记录和免费账号周报。
    io.files.set(PREV, io.files.get(MAIN)!.slice());
    db().run('INSERT INTO spelling_memory(word_id,seen_count) VALUES(1,7)');
    db().run("INSERT INTO spelling_reviews(word_id,answer,reviewed_on,reviewed_at,typed,form,sync_uid) VALUES(1,'know','2026-11-10',1,'a','a','spelling-old')");
    db().run("INSERT INTO weekly_reports(week_start,week_end,generated_at,content_json) VALUES('2026-11-02','2026-11-08',1,'{}')");
    io.files.set(MAIN, db().export()); io.failures.set(MAIN, 3);
    await restart();
    expect(value('SELECT seen_count FROM spelling_memory WHERE word_id=1')).toBe(7);
    expect(value("SELECT COUNT(*) FROM spelling_reviews WHERE sync_uid='spelling-old'")).toBe(1);
    expect(value("SELECT COUNT(*) FROM weekly_reports WHERE week_start='2026-11-02'")).toBe(1);
    expect(archives()).toHaveLength(0);
  });

  it('保全改名持续失败也能保存新学习；再次启动后新旧都能并回', async () => {
    // 改之前原件被轮转删掉；若直接让保全异常冒泡，又会让整次新学习落不了盘。
    io.failPreserve = true; const bytes = await prepareFallback();
    for (const seen of [8, 9]) { learn(2, seen, `new-${seen}`); await flush(); }
    expect(Buffer.from(io.files.get(MAIN)!).equals(Buffer.from(bytes))).toBe(true);
    io.failPreserve = false; io.failures.clear(); await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value('SELECT seen_count FROM progress WHERE word_id=2')).toBe(9);
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(3);
  });
});

describe('轮转和空间不足', () => {
  it('B8：只剩完整 tmp，下一次写 tmp 失败后仍能重启恢复全部进度', async () => {
    // 改之前先删 prev 再截断 tmp，main 缺失时重启会被当成首次安装。
    learn(1, 7, 'before-crash'); io.files.set(TMP, db().export()); io.files.set(PREV, io.files.get(MAIN)!); io.files.delete(MAIN);
    await restart(false); io.failWrites = 1;
    await expect(storage.saveDatabase({ notifyCloud: false })).rejects.toThrow('写盘失败');
    expect(io.files.get(MAIN)?.length).toBeGreaterThan(4096);
    await restart(); expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='before-crash'")).toBe(1);
  });

  it('B8：stat(tmp) 暂时失败也必须先归位，写 tmp 失败后原件仍完整', async () => {
    // 改之前 stat 失败被当成不存在，跳过归位后把唯一完整 tmp 截成 32 字节。
    learn(1, 7, 'stat-failure'); const bytes = db().export();
    io.files.set(TMP, bytes); io.files.delete(MAIN);
    await restart(false); io.statFailures.add(TMP); io.failWrites = 1;
    await expect(storage.saveDatabase({ notifyCloud: false })).rejects.toThrow('写盘失败');
    expect(Buffer.from(io.files.get(MAIN)!).equals(Buffer.from(bytes))).toBe(true);
    io.statFailures.clear(); await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='stat-failure'")).toBe(1);
  });

  it('tmp 无法归位时连续另存整库，恢复后新旧学习都能并回', async () => {
    // 改之前归位 rename 直接抛错，持续失败时整次新学习都落不了盘。
    learn(1, 7, 'tmp-before-rename'); const bytes = db().export();
    io.files.set(TMP, bytes); io.files.delete(MAIN); await restart(false);
    const device = value('SELECT id FROM sync_device'); const exported = vi.spyOn(database, 'exportDatabase');
    io.failTmpRestore = true;
    for (const seen of [8, 9]) { learn(2, seen, `pending-${seen}`); await flush(); }
    expect(exported).toHaveBeenCalledTimes(2);
    expect(Buffer.from(io.files.get(TMP)!).equals(Buffer.from(bytes))).toBe(true); expect(io.files.has(MAIN)).toBe(false);
    const pending = [...io.files.keys()].filter(name => /\.pending-\d+$/.test(name));
    // 两次整库都另写了 pending，但本进程旧的那份是新那份的子集，新的写完整后删掉旧的——否则配额几次就满（Opus 复核改）。
    expect(io.writes).toHaveLength(2); expect(io.writes.every(name => /\.pending-\d+$/.test(name))).toBe(true);
    expect(pending).toEqual([io.writes[1]]);
    io.failTmpRestore = false; await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value('SELECT seen_count FROM progress WHERE word_id=2')).toBe(9);
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(3); expect(value('SELECT id FROM sync_device')).toBe(device);
    for (const name of pending) expect(io.files.has(name)).toBe(false);
    await restart(); expect(value('SELECT COUNT(*) FROM reviews')).toBe(3);
  });

  it('上一次进程留下的 pending 不因本进程的新 pending 被删；并回成功后才清', async () => {
    // pending 只删「本进程自己写过的上一份」；别的进程留下、还没并回的那份必须留着。
    learn(1, 7, 'tmp-old'); io.files.set(TMP, db().export()); io.files.delete(MAIN); await restart(false);
    io.failTmpRestore = true; learn(2, 8, 'first-process'); await flush();
    const earlier = io.writes[io.writes.length - 1];
    // 第二个进程：启动时把上一进程的 pending 并回来，但归位仍失败，所以它自己也写 pending。
    await restart();
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='first-process'")).toBe(1);
    learn(3, 9, 'second-process'); await flush();
    expect(io.writes.filter(name => /\.pending-\d+$/.test(name)).length).toBeGreaterThanOrEqual(2);
    io.failTmpRestore = false; await restart();
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(3);
    expect(io.files.has(earlier)).toBe(false);
  });

  it('tmp 归位失败、另存写到一半也失败：唯一完整 tmp 不能被截断', async () => {
    // 改之前无法归位就堵住保存；若失败后仍重写 tmp，又会毁掉唯一完整副本。
    learn(1, 7, 'tmp-preserved'); const bytes = db().export();
    io.files.set(TMP, bytes); io.files.delete(MAIN); await restart(false);
    io.failTmpRestore = true; io.failWrites = 1;
    await expect(storage.saveDatabase({ notifyCloud: false })).rejects.toThrow('写盘失败');
    expect(Buffer.from(io.files.get(TMP)!).equals(Buffer.from(bytes))).toBe(true); expect(io.writes).toHaveLength(1);
    expect(io.writes[0]).toMatch(/\.pending-\d+$/);
    io.failTmpRestore = false; await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
    expect(value("SELECT COUNT(*) FROM reviews WHERE sync_uid='tmp-preserved'")).toBe(1);
  });

  it('归位失败且重启后时钟停在旧时间戳：stat 失败也不能覆盖已保存的 pending', async () => {
    // 改之前只靠 stat 避免重名，元数据失败会把已保存成功的新学习截成半份 pending。
    learn(1, 7, 'tmp-original'); io.files.set(TMP, db().export()); io.files.delete(MAIN); await restart(false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now()); io.failTmpRestore = true;
    learn(2, 8, 'pending-saved'); await flush();
    const name = io.writes[io.writes.length - 1]; const bytes = io.files.get(name)!.slice();
    await restart(false); io.statFailures.add(name); io.failWrites = 1;
    await expect(storage.saveDatabase({ notifyCloud: false })).rejects.toThrow('写盘失败');
    expect(Buffer.from(io.files.get(name)!).equals(Buffer.from(bytes))).toBe(true);
    expect(io.writes[io.writes.length - 1]).not.toBe(name);
    clock.mockRestore(); io.failTmpRestore = false; io.statFailures.clear(); await restart();
    expect(value('SELECT seen_count FROM progress WHERE word_id=2')).toBe(8);
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(2);
  });

  it('main 缺失、tmp 半截、prev 完好时，不能把半截 tmp 冒充完整 main', async () => {
    // 改之前先删唯一的 prev；盲目把存在的 tmp 改成 main 同样会删掉唯一好副本。
    learn(1, 7, 'prev'); io.files.set(PREV, db().export()); io.files.delete(MAIN); io.files.set(TMP, seed.slice(0, 32));
    await restart(false); io.failWrites = 1;
    await expect(storage.saveDatabase({ notifyCloud: false })).rejects.toThrow();
    await restart(); expect(value('SELECT seen_count FROM progress WHERE word_id=1')).toBe(7);
  });

  it('写 tmp 失败：先腾音频，再删保全文件，重试成功；删除前上报', async () => {
    // 改之前只尝试腾音频，保全库占用空间时新学习仍无法落盘。
    const name = `${MAIN}.unreadable-1`; io.files.set(name, seed.slice());
    const reclaim = vi.fn(async () => { expect(io.files.has(name)).toBe(true); return true; });
    vi.stubGlobal('__shushugoAudioPackClient', { reclaim });
    io.failWrites = 2; await storage.saveDatabase({ notifyCloud: false });
    expect(reclaim).toHaveBeenCalledTimes(1); expect(io.writes).toEqual([TMP, TMP, TMP]); expect(io.files.has(name)).toBe(false);
    await vi.dynamicImportSettled(); expect(io.post.mock.calls.some(([payload]) => payload.message.startsWith('archive-abandoned:quota'))).toBe(true);
  });

  it('没有音频可腾时，第一次写失败也会删除保全文件再试', async () => {
    // 改之前没有音频可腾就直接抛错，不会释放保全文件的空间。
    // 诊断网络久不返回也不能挡住这次本机保存。
    io.post.mockImplementationOnce(() => new Promise(() => {}));
    io.files.set(`${MAIN}.unreadable-1`, seed.slice()); io.failWrites = 1;
    await storage.saveDatabase({ notifyCloud: false }); expect(archives()).toHaveLength(0); expect(io.writes).toEqual([TMP, TMP]);
  });
});

describe('救回失败与启动边界', () => {
  it('保全终于能改名时，也不能裁剪正在救回但尚未落盘的旧件', async () => {
    // 改之前无此保护；保存前重新保全若裁掉当前原件，后续写盘失败就失去恢复入口。
    const name = `${MAIN}.unreadable-1`; io.files.set(name, io.files.get(MAIN)!.slice());
    io.failPreserve = true; await prepareFallback();
    io.failPreserve = false; io.failWrites = 10;
    await storage.replayDeferredDelta(); expect(io.files.has(name)).toBe(true);
  });

  it('合并后整库保存失败：原件仍在，下次启动安全重试', async () => {
    // 改之前无自动救回；若先删原件再存库，写盘失败会丢掉唯一恢复入口。
    await prepareFallback(); learn(2, 9, 'new'); await flush(); io.failures.clear(); await restart(false);
    const name = archives()[0]; const bytes = io.files.get(name)!.slice();
    io.failWrites = 10; await expect(storage.replayDeferredDelta()).resolves.toBeUndefined();
    expect(Buffer.from(io.files.get(name)!).equals(Buffer.from(bytes))).toBe(true); io.failWrites = 0; await restart();
    expect(value('SELECT COUNT(*) FROM reviews')).toBe(2); expect(archives()).toHaveLength(0);
  });

  it.each([1, 15])('保全文件 %s 天仍读不出：只在超过 14 天时删除', async days => {
    // 改之前没有失败重试和过期清理，保全文件不会自动处理。
    const name = `${MAIN}.unreadable-${Date.now() - days * 86_400_000}`;
    io.files.set(name, seed.slice(0, 32)); await restart();
    expect(io.files.has(name)).toBe(days <= 14); await vi.dynamicImportSettled();
    expect(io.post.mock.calls.some(([payload]) => payload.message.startsWith('archive-abandoned '))).toBe(days > 14);
  });

  it('超过 14 天但已能读的存档，合并失败仍不能按读不出清理', async () => {
    // 改之前没有救回；把所有失败都当作读失败会过早删掉可读原件。
    const name = `${MAIN}.unreadable-${Date.now() - 15 * 86_400_000}`;
    io.files.set(name, io.files.get(MAIN)!.slice()); await restart(false); io.failWrites = 10;
    io.statFailures.add(name);
    await storage.replayDeferredDelta(); expect(io.files.has(name)).toBe(true);
  });

  it('默认只发候选报告，错误文字不夹带原始 SQL/学习内容', async () => {
    // 改之前只有 console.warn，直接自动上传原始异常又会越过同意和隐私边界。
    io.autoSend = false; await prepareFallback(); await vi.dynamicImportSettled();
    expect(io.post).not.toHaveBeenCalled(); expect(io.candidate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(io.candidate.mock.calls)).not.toContain('PRIVATE_SQL_VALUE');
  });

  it('三代都读不出仍抛 LocalArchiveUnreadableError，文件原样保留', async () => {
    // 改之前这条保护已存在，不能因新增回退路径而放宽成出厂库。
    for (const name of [MAIN, TMP, PREV]) io.files.set(name, seed.slice(0, 32));
    await expect(storage.loadDatabase()).rejects.toBeInstanceOf(storage.LocalArchiveUnreadableError);
    for (const name of [MAIN, TMP, PREV]) expect(io.files.get(name)).toEqual(seed.slice(0, 32));
    expect(archives()).toHaveLength(0);
  });

  it('只有半截 tmp 的首装例外仍返回 false，并原样改名', async () => {
    // 改之前已有这个首装例外，修 B8 不能把真正的首装残留卡死。
    io.files.delete(MAIN); io.files.set(TMP, seed.slice(0, 32));
    expect(await storage.loadDatabase()).toBe(false);
    const broken = [...io.files.keys()].find(name => name.includes('.broken-'))!;
    expect(io.files.get(broken)).toEqual(seed.slice(0, 32));
  });
});
