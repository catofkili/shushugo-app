// 仅在增量需要保全/救回/清理时加载；正常启动只在 storage.ts 中枚举文件。
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { exportDatabase, getDatabase, openDatabase, validateAppDatabase } from './database';
import { rowsFor, statementCache, type DbRow, type SqlValue } from './database/db-utils';
import { deltaRowCount, deltaRowWithUid, quote, SNAPSHOT_MARK_KEY, type LocalDelta } from './local-delta';
import { beginSyncApply, endSyncApply } from './sync/schema';
import { isDeviceLocalStateKey, SYNCED_TABLES } from './sync/tables';
import { rebuildStudyTimeAggregate } from './sync/study-time';
import { rebuildPriorPace } from './prior-pacing';
import { notifyProgressUpdated } from './progress-events';
import { deleteFileIfExists, fileData, isFailedDeltaFile, isRecoveryArchive, listDeltaFiles, openBrowserDatabase, readFileBytes, reportDeltaIssue, requestFullSnapshot, saveDatabase } from './storage';

const native = () => Capacitor.isNativePlatform() || Capacitor.getPlatform?.() === 'wechat';
const storeName = 'databases';
const failedPrefix = () => native() ? 'masternihongo/nihongo.delta.failed-' : 'recovery-failed-delta-';
const suffix = () => native() ? '.json' : '';
const archiveStamp = (name: string) => Number(name.match(/-(\d+)(?:\.json)?$/)?.[1] ?? 0);
const nextStamp = (names: string[]) => Math.max(Date.now(), ...names.map(archiveStamp).map(time => time + 1));

/** 原生只 rename，不读原文件；浏览器的搬移与裁剪在同一个事务里。 */
export async function preserveFailedDelta(): Promise<void> {
  const names = await listDeltaFiles();
  let stamp = nextStamp(names);
  const active = native()
    ? ['masternihongo/nihongo.delta.json', 'masternihongo/nihongo.delta.json.tmp']
    : ['study-database-delta'];
  if (native()) {
    for (const from of active.filter(name => names.includes(name))) {
      const to = `${failedPrefix()}${stamp++}${suffix()}`;
      await Filesystem.rename({ from, to, directory: Directory.Library, toDirectory: Directory.Library });
      names.push(to);
    }
    // 固定旧文件永远不参加裁剪；recovered 是救回凭据，也不在这里删除。
    const failed = names.filter(name => isFailedDeltaFile(name) && name.startsWith(failedPrefix())).sort((a, b) => archiveStamp(b) - archiveStamp(a));
    for (const path of failed.slice(5)) await Filesystem.deleteFile({ path, directory: Directory.Library });
    return;
  }
  const browserDb = await openBrowserDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = browserDb.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      for (const from of active.filter(name => names.includes(name))) {
        const to = `${failedPrefix()}${stamp++}`;
        const request = store.get(from);
        request.onsuccess = () => { store.add(request.result, to); store.delete(from); };
        names.push(to);
      }
      const failed = names.filter(name => isFailedDeltaFile(name) && name.startsWith(failedPrefix())).sort((a, b) => archiveStamp(b) - archiveStamp(a));
      for (const key of failed.slice(5)) store.delete(key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () => reject(transaction.error ?? new Error('增量保全失败'));
    });
  } finally { browserDb.close(); }
}

export async function clearDeltaArchives(): Promise<void> {
  const names = (await listDeltaFiles()).filter(name => isFailedDeltaFile(name) || isRecoveryArchive(name)
    || /^(masternihongo\/nihongo\.delta\..*recovered-\d+\.json|recovery-.*delta.*recovered-\d+)$/.test(name));
  if (native()) {
    for (const path of names) await Filesystem.deleteFile({ path, directory: Directory.Library });
    return;
  }
  const browserDb = await openBrowserDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = browserDb.transaction(storeName, 'readwrite');
      for (const name of names) transaction.objectStore(storeName).delete(name);
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally { browserDb.close(); }
}

async function readArchive(name: string): Promise<LocalDelta> {
  let raw: unknown;
  if (native()) {
    raw = (await Filesystem.readFile({ path: name, directory: Directory.Library, encoding: Encoding.UTF8 })).data;
  } else {
    const browserDb = await openBrowserDatabase();
    try {
      raw = await new Promise((resolve, reject) => {
        const request = browserDb.transaction(storeName, 'readonly').objectStore(storeName).get(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { browserDb.close(); }
  }
  const delta = JSON.parse(String(raw)) as LocalDelta;
  if (!delta?.rows || !Array.isArray(delta.tombstones)
    || Object.values(delta.rows).some(rows => !Array.isArray(rows))) throw new Error('另存增量格式无效');
  return delta;
}

async function markRecovered(from: string): Promise<void> {
  const stamp = nextStamp(await listDeltaFiles());
  const to = native() ? `${from.replace(/\.json$/, '')}.recovered-${stamp}.json` : `${from}-recovered-${stamp}`;
  if (native()) {
    await Filesystem.rename({ from, to, directory: Directory.Library, toDirectory: Directory.Library });
    return;
  }
  const browserDb = await openBrowserDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = browserDb.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      const request = store.get(from);
      request.onsuccess = () => { store.add(request.result, to); store.delete(from); };
      transaction.oncomplete = () => resolve();
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally { browserDb.close(); }
}

/** 每个文件单个事务；墓碑一律不回放，防止旧删除再次删掉后来重学的记录。 */
async function mergeRescueDelta(delta: LocalDelta): Promise<number> {
  const db = getDatabase();
  const tables = new Set(rowsFor("SELECT name FROM sqlite_master WHERE type='table'").map(row => String(row.name)));
  for (const [name, rows] of Object.entries(delta.rows)) {
    if (rows.length && (!tables.has(name) || !SYNCED_TABLES.some(entry => entry.table === name))) throw new Error('另存增量有未支持的表');
  }
  // 复用现有重放函数，并在关闭触发器前完成异步加载，事务中没有 await。
  const replayers: Array<{ events: string; memory: string; key: string; run: (keys: string[]) => unknown }> = [];
  if (delta.rows.kanji_unit_reviews?.length) replayers.push({ events: 'kanji_unit_reviews', memory: 'kanji_unit_memory', key: 'unit_key', run: (await import('./kanji-unit-scheduler')).replayKanjiUnitReviews });
  if (delta.rows.kanji_char_reviews?.length) replayers.push({ events: 'kanji_char_reviews', memory: 'kanji_char_memory', key: 'char', run: (await import('./kanji-char-cards')).replayKanjiCharReviews });
  if (delta.rows.confusion_reviews?.length) replayers.push({ events: 'confusion_reviews', memory: 'confusion_progress', key: 'group_key', run: (await import('./confusion-cards')).replayConfusionReviews });
  if (delta.rows.kana_reviews?.length) replayers.push({ events: 'kana_reviews', memory: 'kana_memory', key: 'symbol', run: (await import('./kana-progress')).replayKanaReviews });
  // 开口练习状态只在 study 包驻留；异步借用同包重放，不能再复制一份到 lazy 包。
  if (delta.rows.talk_reviews?.length) replayers.push({ events: 'talk_reviews', memory: 'talk_memory', key: 'card_key', run: (await import(/* webpackMode: "lazy", webpackChunkName: "study/delta-talk" */ './talk/schedule')).replayTalkReviews });
  const materialize = delta.rows.custom_words?.length
    ? (await import(/* webpackMode: "lazy", webpackChunkName: "lazy/word-list-import" */ './word-list-import')).materializeCustomWords : undefined;
  const appended = new Map<string, DbRow[]>();
  let written = 0;
  const cache = statementCache(db);
  beginSyncApply();
  db.run('BEGIN TRANSACTION');
  try {
    for (const entry of SYNCED_TABLES) {
      const incoming = delta.rows[entry.table];
      if (!incoming?.length) continue;
      const columns = new Set(rowsFor(`PRAGMA table_info(${quote(entry.table)})`).map(row => String(row.name)));
      for (const name of new Set(incoming.flatMap(row => Object.keys(row)))) {
        if (!columns.has(name)) { db.run(`ALTER TABLE ${quote(entry.table)} ADD COLUMN ${quote(name)}`); columns.add(name); }
      }
      for (const original of incoming) {
        const row = deltaRowWithUid(entry, original);
        // 设备本地键（水位线、结构指纹、内容迁移标记……）一律不从另存件恢复：和云合并同一份名单（sync/tables.ts）。
        // 旧增量里的内容迁移标记补进来，会让这台设备以为已经迁过、从此跳过迁移。
        if (row.key !== undefined && (row.key === SNAPSHOT_MARK_KEY || isDeviceLocalStateKey(entry.table, String(row.key)))) continue;
        const existing = rowsFor(`SELECT * FROM ${quote(entry.table)} WHERE ${entry.keys.map(key => `${quote(key)} = ?`).join(' AND ')}`, entry.keys.map(key => row[key]))[0];
        if (existing && (entry.strategy === 'append'
          || !(Date.parse(String(row.sync_updated_at ?? '')) > (Date.parse(String(existing.sync_updated_at ?? '')) || 0)))) continue;
        // 墓碑不回放，但也不许反过来复活：这一行写下之后用户又删掉的（撤销的作答、取消的收藏、答完清掉的队列），保持删除。
        if (!existing && rowsFor('SELECT 1 FROM sync_tombstones WHERE table_name = ? AND row_key = ? AND deleted_at >= ?',
          [entry.table, entry.keys.map(key => String(row[key] ?? '')).join(String.fromCharCode(31)), String(row.sync_updated_at ?? '')]).length) continue;
        // 自增 id 不是流水/集合的身份，不能让旧 id 撞掉后来插入的另一条记录。
        const names = Object.keys(row).filter(name => name !== 'id' || entry.keys.includes('id'));
        cache.run(`INSERT OR REPLACE INTO ${quote(entry.table)} (${names.map(quote).join(',')}) VALUES (${names.map(() => '?').join(',')})`, names.map(name => row[name]) as SqlValue[]);
        written += 1;
        if (entry.strategy === 'append') {
          if (!appended.has(entry.table)) appended.set(entry.table, []);
          appended.get(entry.table)!.push(row);
        }
      }
    }
    cache.free();
    for (const replay of replayers) {
      const events = appended.get(replay.events) ?? [];
      if (!events.length) continue;
      const newest = new Map<string, number>();
      for (const row of events) {
        const key = String(row[replay.key]);
        newest.set(key, Math.max(newest.get(key) ?? 0, Date.parse(String(row.sync_updated_at ?? '')) || 0));
      }
      // 旧流水不能倒灌较新的记忆；假名重放没有按键参数，还须保住所有未涉及的行。
      const keep = rowsFor(`SELECT * FROM ${quote(replay.memory)}`).filter(row =>
        !newest.has(String(row[replay.key])) || Date.parse(String(row.sync_updated_at ?? '')) >= newest.get(String(row[replay.key]))!);
      replay.run([...newest.keys()]);
      for (const row of keep) {
        const names = Object.keys(row);
        db.run(`INSERT OR REPLACE INTO ${quote(replay.memory)} (${names.map(quote).join(',')}) VALUES (${names.map(() => '?').join(',')})`, names.map(name => row[name]));
      }
    }
    materialize?.();
    for (const kind of ['words', 'grammar', 'kanji', 'confusion'] as const) rebuildPriorPace(kind);
    rebuildStudyTimeAggregate();
    db.run('COMMIT');
    return written;
  } catch (error) {
    cache.free();
    db.run('ROLLBACK');
    throw error;
  } finally { cache.free(); endSyncApply(); }
}

export async function rescueFailedDeltas(files: string[]): Promise<void> {
  for (const name of files.sort((a, b) => archiveStamp(a) - archiveStamp(b))) {
    let stage = 'read';
    let count = 0;
    try {
      const delta = await readArchive(name);
      count = deltaRowCount(delta);
      stage = 'apply';
      const written = await mergeRescueDelta(delta);
      stage = 'save';
      requestFullSnapshot();
      // 先落完整库再改 recovered，避免进程在两步之间退出后失去唯一恢复入口。
      await saveDatabase({ notifyCloud: false });
      stage = 'rename';
      await markRecovered(name);
      // 过期增量（内容本来就在快照里）并回来是 0 行：不算事故，不上报。
      if (written) { notifyProgressUpdated(); reportDeltaIssue('delta-rescued', written); }
    } catch {
      reportDeltaIssue(`delta-rescue:${stage}`, count);
      // 文件保持原名，下次启动继续尝试；失败不阻塞正常启动。
    }
  }
}

/** 不读原件；改名成功以后才裁剪旧件，正常最多一份。pending 是保全失败时另写的新学习，不能参加裁剪。 */
export async function preserveUnreadableArchive(): Promise<void> {
  const main = 'masternihongo/nihongo.db';
  const names = await listDeltaFiles();
  if (names.includes(main)) {
    let stamp = Date.now();
    while (names.includes(`${main}.unreadable-${stamp}`)) stamp++;
    const to = `${main}.unreadable-${stamp}`;
    await Filesystem.rename({ from: main, to, directory: Directory.Library, toDirectory: Directory.Library });
    names.push(to);
  }
  const archived = names.filter(name => isRecoveryArchive(name) && name.includes('.unreadable-'))
    .sort((a, b) => archiveStamp(b) - archiveStamp(a));
  for (const path of archived.slice(1).filter(name => name !== rescuingArchive)) {
    await Filesystem.deleteFile({ path, directory: Directory.Library });
  }
}

let rescuingArchive: string | null = null;

/** 写新库实在放不下才牺牲保全件；正在救回的原件须等那次整库保存成功后才能删除。 */
export async function abandonUnreadableArchives(): Promise<boolean> {
  let freed = false;
  for (const path of (await listDeltaFiles()).filter(name => isRecoveryArchive(name)
    && name.includes('.unreadable-') && name !== rescuingArchive)) {
    const { size } = await Filesystem.stat({ path, directory: Directory.Library }).catch(() => ({ size: 0 }));
    // 删除前发起诊断；网络发送不能挡住本机新学习落盘。
    void reportDeltaIssue('archive-abandoned:quota', size, '配额不足');
    await Filesystem.deleteFile({ path, directory: Directory.Library });
    freed = true;
  }
  return freed;
}

export async function rescueFailedArchives(files: string[]): Promise<void> {
  for (const path of files.sort((a, b) => archiveStamp(a) - archiveStamp(b))) {
    let readable = false;
    let size = 0;
    rescuingArchive = path;
    try {
      // 元数据暂时读不出也必须继续读正文，不能据一次 stat 失败就走十四天淘汰。
      size = (await Filesystem.stat({ path, directory: Directory.Library }).catch(() => ({ size: 0 }))).size;
      const bytes = await readFileBytes(path);
      size = bytes.length;
      // 与启动导入用同一校验；结构/合并/保存失败不等于文件读不出，不能据此走十四天清理。
      const candidate = await openDatabase(bytes);
      try { validateAppDatabase(candidate); } finally { candidate.close(); }
      readable = true;
      const { mergeDatabaseBytes } = await import(/* webpackMode: "lazy", webpackChunkName: "lazy/sync-merge" */ './sync/merge');
      // 同一台设备自己的旧整库；按行合并，不替换当前库，也不重置设备号。
      await mergeDatabaseBytes(bytes, true);
      requestFullSnapshot();
      await saveDatabase({ notifyCloud: false });
      await Filesystem.deleteFile({ path, directory: Directory.Library });
      notifyProgressUpdated();
      reportDeltaIssue('archive-rescued', size, '已合并并落盘');
    } catch {
      // 读/导入失败才按文件名年龄淘汰；可读原件的合并、保存或删除失败均留到下次启动。
      if (!readable && Date.now() - archiveStamp(path) > 14 * 86_400_000) {
        try {
          void reportDeltaIssue('archive-abandoned', size, '超过14天仍无法读取');
          await Filesystem.deleteFile({ path, directory: Directory.Library });
        } catch { /* 清理失败同样不影响启动。 */ }
      }
    } finally { rescuingArchive = null; }
  }
}

// 这些低频整库操作与故障保全共用异步块，不能再挤进仅余几百字节的微信主包。
export async function saveRecoverySnapshot(label: string): Promise<string> {
  const data = exportDatabase();
  if (!data) throw new Error('Database is not ready for recovery snapshot');
  const safeLabel = label.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'migration';

  if (native()) {
    const path = `masternihongo/recovery-${safeLabel}.db`;
    if (Capacitor.getPlatform?.() === 'wechat') {
      // 每个恢复点都是一整份库，小程序 200 MB 上限（见 saveFileDatabase）下只留最近一份。
      const { files } = await Filesystem.readdir({ path: 'masternihongo', directory: Directory.Library })
        .catch(() => ({ files: [] as { name: string }[] }));
      for (const file of files) {
        if (file.name.startsWith('recovery-')) await deleteFileIfExists(`masternihongo/${file.name}`);
      }
    }
    await Filesystem.writeFile({
      path,
      data: fileData(data),
      directory: Directory.Library,
      recursive: true
    });
    return path;
  }

  const key = `recovery-${safeLabel}`;
  const browserDb = await openBrowserDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = browserDb.transaction(storeName, 'readwrite');
    transaction.objectStore(storeName).put(data.slice().buffer, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Unable to save recovery snapshot'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Recovery snapshot save aborted'));
  });
  browserDb.close();
  return `master-nihongo-storage/${storeName}/${key}`;
}

/**
 * 存档读出来了但打不开(sql.js 打不开 / 缺表)时,先把原始字节挪到另一个 key。
 *
 * 不这么做的话这条路是静默毁数据的:loadDatabase 只能回答 true/false,
 * false 会让 main.tsx 去加载出厂词库,而下一次 saveDatabase 用的还是
 * BROWSER_DB_KEY —— 那份可能只是暂时读不出来的存档就被出厂库盖掉了。
 * 原生端有 main/tmp/prev 三代可退,浏览器端只有这一个 key。
 *
 * 第一份坏存档才是有价值的那份,所以已经存过就不再覆盖。
 *
 * 存完之后 loadDatabase 抛 LocalArchiveUnreadableError,由 main.tsx 的启动画面
 * 摆出「重试 / 导出这份存档 / 重建」三条路 —— 这条路发生在 root.render 之前,
 * 派 PERSISTENCE_ERROR_EVENT 没人听得见。
 */
export const stashUnreadableBrowserDatabase = async (data: Uint8Array): Promise<void> => {
  const key = 'recovery-unreadable-archive';
  const browserDb = await openBrowserDatabase();
  try {
    const existing = await new Promise<unknown>((resolve, reject) => {
      const request = browserDb.transaction(storeName, 'readonly').objectStore(storeName).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Unable to read stash'));
    });
    if (existing) return;
    await new Promise<void>((resolve, reject) => {
      const transaction = browserDb.transaction(storeName, 'readwrite');
      transaction.objectStore(storeName).put(data.slice().buffer, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Unable to stash unreadable database'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Stash aborted'));
    });
    console.warn(`[storage] 本机存档打不开，已原样保留在 master-nihongo-storage/databases/${key}`);
  } finally {
    browserDb.close();
  }
};
