// 仅在增量需要保全/救回/清理时加载；正常启动只在 storage.ts 中枚举文件。
import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { getDatabase } from './database';
import { rowsFor, statementCache, type DbRow, type SqlValue } from './database/db-utils';
import { deltaRowCount, deltaRowWithUid, quote, SNAPSHOT_MARK_KEY, type LocalDelta } from './local-delta';
import { beginSyncApply, endSyncApply } from './sync/schema';
import { SYNCED_TABLES } from './sync/tables';
import { rebuildStudyTimeAggregate } from './sync/study-time';
import { rebuildPriorPace } from './prior-pacing';
import { notifyProgressUpdated } from './progress-events';
import { isFailedDeltaFile, listDeltaFiles, openBrowserDatabase, reportDeltaIssue, requestFullSnapshot, saveDatabase } from './storage';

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
  const names = (await listDeltaFiles()).filter(name => isFailedDeltaFile(name)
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
        if (entry.table === 'app_state' && (row.key === SNAPSHOT_MARK_KEY || String(row.key).startsWith('runtime_schema_'))) continue;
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
