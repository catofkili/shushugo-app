import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Preferences } from '@capacitor/preferences';
import { exportDatabase, getDatabase, importDatabase } from './database';
import { ensureSyncSchema, resetDeviceId } from './sync/schema';
import {
  applyDelta,
  collectDelta,
  currentMark,
  deltaRowCount,
  readSnapshotMark,
  stampSnapshotMark,
  type LocalDelta
} from './local-delta';
import { rebuildStudyTimeAggregate } from './sync/study-time';
import { perfTime, perfTimeAsync } from './perf-marks';

// 供当前页面把“数据库写盘失败”显示出来；旧版 localStorage 配额异常曾被静默吞掉。
export const PERSISTENCE_ERROR_EVENT = 'persistence-error';
/** 上一次失败之后又写成功了。只有真出过错才派 —— 平时每 2 秒一次的成功不用广播。 */
export const PERSISTENCE_OK_EVENT = 'persistence-ok';

let persistenceFailed = false;
let recoveryFailed = false;
export const getPersistenceFailure = (): 'recovery' | 'save' | null =>
  recoveryFailed ? 'recovery' : persistenceFailed ? 'save' : null;

const notifyPersistenceError = () => {
  persistenceFailed = true;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PERSISTENCE_ERROR_EVENT));
};

const notifyPersistenceOk = () => {
  if (!persistenceFailed || recoveryFailed) return;
  persistenceFailed = false;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PERSISTENCE_OK_EVENT));
};

/**
 * 「有存档、但打不开」。
 *
 * ⚠️ 这和「没有存档」必须分开抛给调用方。以前两种都返回 false,而 main.tsx 拿到
 * false 就去加载出厂库 —— 用户看到的是一份崭新的空库,下一次 saveDatabase 又用
 * 同一个 key/文件名写回去,那份可能只是暂时读不出来的存档就被出厂库盖掉了。
 * 现在这条路必须停下来问人:重试 / 导出这份存档 / 明确同意重建。
 */
export class LocalArchiveUnreadableError extends Error {
  constructor(readonly archive: Uint8Array | null, readonly reason: unknown) {
    super('本机学习存档读取失败');
    this.name = 'LocalArchiveUnreadableError';
  }
}

// 旧方案:数据库 base64 后分块存 Capacitor Preferences(iOS 上是 UserDefaults)。
// UserDefaults 不适合放大数据(整份 plist 常驻内存、每次写整体重写),
// 现在原生平台改为 Filesystem 单文件 + 三代轮转,这些键只用于一次性迁移。
const DB_KEY = 'nihongo_db';
const DB_MANIFEST_KEY = 'nihongo_db_manifest';
const DB_CHUNK_KEY_PREFIX = 'nihongo_db_chunk_';

// 原生平台的数据库文件。写入顺序 tmp → (main→prev) → (tmp→main),
// 任何一步中断都能从 main / tmp / prev 之一恢复出完整数据库。
const DB_DIRECTORY = Directory.Library;
const DB_FILE_MAIN = 'masternihongo/nihongo.db';
const DB_FILE_TMP = 'masternihongo/nihongo.db.tmp';
const DB_FILE_PREV = 'masternihongo/nihongo.db.prev';
// 增量。**永远只有一份**:每条增量都是「快照之后改过的所有行」,后一条整个盖住前一条,
// 所以不需要序号、不需要排序、也不会出现「回放了一半」的中间态。
const DB_FILE_DELTA = 'masternihongo/nihongo.delta.json';
const DB_FILE_DELTA_TMP = 'masternihongo/nihongo.delta.json.tmp';
// 未完整回放前，旧文件必须先改名保全，整库保存也不能绕过这道保护。
let deltaNeedsProtection = false;
let deltaNeedsSnapshot = false;
let deferredDeltas: LocalDelta[] = [];
let deferredDatabase: object | null = null;

// 浏览器端不能把整份 SQLite 数据库存进 localStorage：它有严格的容量限制，
// 大一点的个人学习库会在“恢复备份”时写入失败。IndexedDB 专门用于二进制数据。
const BROWSER_DB_NAME = 'master-nihongo-storage';
const BROWSER_DB_STORE = 'databases';
const BROWSER_DB_KEY = 'study-database';
const BROWSER_RECOVERY_KEY_PREFIX = 'recovery-';
const BROWSER_DELTA_KEY = 'study-database-delta';
const LOCAL_SYNC_OWNER_KEY = 'mn_cloud_sync_owner_email';

// 页面从读库到关闭始终持有同一把锁；只锁保存不能阻止旧内存覆盖共享增量。
// 不支持 Web Locks 时拒绝进入可写学习页，不能静默降级到不安全的多写者模式。
export class BrowserDatabaseInUseError extends Error {
  constructor(message = '学习数据已在另一个窗口打开，请回到那个窗口继续。关闭那个窗口后，可以在这里重试。') {
    super(message);
    this.name = 'BrowserDatabaseInUseError';
  }
}
// 已拿到的锁记在 globalThis 上而不是模块变量里：开发时 Vite 会原地热替换这个模块，
// 新模块实例看不到旧实例的变量，再去申请同一把锁就会被「自己」挡住，之后每次保存都失败 ——
// 而作者恰恰是在 5173 开着学习页的时候改代码。页面真正关闭时浏览器照样释放锁。
const writerHolder = globalThis as { __shushugoBrowserWriter?: Promise<void> };
const requireBrowserWriter = (): Promise<void> => {
  if (isNativeFileStorage()) return Promise.resolve();
  if (writerHolder.__shushugoBrowserWriter) return writerHolder.__shushugoBrowserWriter;
  const locks = globalThis.navigator?.locks;
  if (!locks) return Promise.reject(new BrowserDatabaseInUseError('当前浏览器无法安全保存学习数据，请使用支持 Web Locks 的浏览器并通过 HTTPS 或 localhost 打开。'));
  const browserWriter = new Promise<void>((resolve, reject) => {
    void locks.request('shushugo-study-database-write', { mode: 'exclusive', ifAvailable: true }, lock => {
      if (!lock) { reject(new BrowserDatabaseInUseError()); return; }
      resolve();
      // 浏览器在页面关闭/销毁时释放锁。不可在 visibilitychange/pagehide 提前释放：
      // 旧页可能从后台或 bfcache 恢复，仍持有旧内存库。
      return new Promise<void>(() => {});
    }).catch(reject);
  });
  writerHolder.__shushugoBrowserWriter = browserWriter;
  // 拿锁失败（另一个窗口占着）不能记住：关掉那个窗口后「在此窗口重试」要能重新申请。
  browserWriter.catch(() => { if (writerHolder.__shushugoBrowserWriter === browserWriter) delete writerHolder.__shushugoBrowserWriter; });
  return browserWriter;
};

const isNativeFileStorage = () => Capacitor.isNativePlatform() || Capacitor.getPlatform?.() === 'wechat';

export const openBrowserDatabase = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  const request = indexedDB.open(BROWSER_DB_NAME, 1);
  request.onupgradeneeded = () => {
    if (!request.result.objectStoreNames.contains(BROWSER_DB_STORE)) {
      request.result.createObjectStore(BROWSER_DB_STORE);
    }
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('Unable to open browser database storage'));
});

const saveBrowserDatabase = async (data: Uint8Array): Promise<void> => {
  const browserDb = await openBrowserDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = browserDb.transaction(BROWSER_DB_STORE, 'readwrite');
    transaction.objectStore(BROWSER_DB_STORE).put(data.slice().buffer, BROWSER_DB_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Unable to save browser database'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Browser database save aborted'));
  });
  browserDb.close();
};

/**
 * 数据迁移前的整库恢复点。
 *
 * 浏览器端和正式数据库放在同一个 IndexedDB store、不同 key 下；正常启动只读取
 * study-database，不会把恢复点误当成当前数据。原生端保存为 Library 下的独立文件。
 * 同名迁移只需要保留最近一次执行前的状态，因此 key/path 固定，不无限堆积。
 */
export async function saveRecoverySnapshot(label: string): Promise<string> {
  await requireBrowserWriter();
  const data = exportDatabase();
  if (!data) throw new Error('Database is not ready for recovery snapshot');
  const safeLabel = label.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'migration';

  if (isNativeFileStorage()) {
    const path = `masternihongo/recovery-${safeLabel}.db`;
    if (isWechatFileStorage()) {
      // 每个恢复点都是一整份库，小程序 200 MB 上限（见 saveFileDatabase）下只留最近一份。
      const { files } = await Filesystem.readdir({ path: 'masternihongo', directory: DB_DIRECTORY })
        .catch(() => ({ files: [] as { name: string }[] }));
      for (const file of files) {
        if (file.name.startsWith('recovery-')) await deleteFileIfExists(`masternihongo/${file.name}`);
      }
    }
    await Filesystem.writeFile({
      path,
      data: fileData(data),
      directory: DB_DIRECTORY,
      recursive: true
    });
    return path;
  }

  const key = `${BROWSER_RECOVERY_KEY_PREFIX}${safeLabel}`;
  const browserDb = await openBrowserDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = browserDb.transaction(BROWSER_DB_STORE, 'readwrite');
    transaction.objectStore(BROWSER_DB_STORE).put(data.slice().buffer, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Unable to save recovery snapshot'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Recovery snapshot save aborted'));
  });
  browserDb.close();
  return `${BROWSER_DB_NAME}/${BROWSER_DB_STORE}/${key}`;
}

const loadBrowserDatabase = async (): Promise<Uint8Array | null> => {
  const browserDb = await openBrowserDatabase();
  const stored = await new Promise<ArrayBuffer | null>((resolve, reject) => {
    const request = browserDb.transaction(BROWSER_DB_STORE, 'readonly').objectStore(BROWSER_DB_STORE).get(BROWSER_DB_KEY);
    request.onsuccess = () => resolve(request.result instanceof ArrayBuffer ? request.result : null);
    request.onerror = () => reject(request.error ?? new Error('Unable to read browser database'));
  });
  browserDb.close();
  return stored ? new Uint8Array(stored) : null;
};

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
const stashUnreadableBrowserDatabase = async (data: Uint8Array): Promise<void> => {
  const key = `${BROWSER_RECOVERY_KEY_PREFIX}unreadable-archive`;
  const browserDb = await openBrowserDatabase();
  try {
    const existing = await new Promise<unknown>((resolve, reject) => {
      const request = browserDb.transaction(BROWSER_DB_STORE, 'readonly').objectStore(BROWSER_DB_STORE).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('Unable to read stash'));
    });
    if (existing) return;
    await new Promise<void>((resolve, reject) => {
      const transaction = browserDb.transaction(BROWSER_DB_STORE, 'readwrite');
      transaction.objectStore(BROWSER_DB_STORE).put(data.slice().buffer, key);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('Unable to stash unreadable database'));
      transaction.onabort = () => reject(transaction.error ?? new Error('Stash aborted'));
    });
    console.warn(`[storage] 本机存档打不开，已原样保留在 ${BROWSER_DB_NAME}/${BROWSER_DB_STORE}/${key}`);
  } finally {
    browserDb.close();
  }
};

const clearBrowserDatabase = async (): Promise<void> => {
  const browserDb = await openBrowserDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = browserDb.transaction(BROWSER_DB_STORE, 'readwrite');
    transaction.objectStore(BROWSER_DB_STORE).delete(BROWSER_DB_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Unable to clear browser database'));
  });
  browserDb.close();
};

/**
 * 增量的读/写/删。两个平台各一份实现,语义完全一样:**要么是上一份完整的增量,
 * 要么是这一份完整的增量,不会读到半份**(浏览器靠 IndexedDB 事务,原生靠 rename)。
 */
const saveDeltaRecord = async (json: string): Promise<void> => {
  if (isNativeFileStorage()) {
    await Filesystem.writeFile({
      path: DB_FILE_DELTA_TMP, data: json, directory: DB_DIRECTORY, encoding: Encoding.UTF8, recursive: true
    });
    await deleteFileIfExists(DB_FILE_DELTA);
    await Filesystem.rename({
      from: DB_FILE_DELTA_TMP, to: DB_FILE_DELTA, directory: DB_DIRECTORY, toDirectory: DB_DIRECTORY
    });
    return;
  }
  const browserDb = await openBrowserDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = browserDb.transaction(BROWSER_DB_STORE, 'readwrite');
    transaction.objectStore(BROWSER_DB_STORE).put(json, BROWSER_DELTA_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Unable to save delta'));
    transaction.onabort = () => reject(transaction.error ?? new Error('Delta save aborted'));
  });
  browserDb.close();
};

/** 只有成功枚举才能证明不存在；枚举失败不许变成空列表。 */
export const listDeltaFiles = async (): Promise<string[]> => {
  if (isNativeFileStorage()) {
    const root = await Filesystem.readdir({ path: '', directory: DB_DIRECTORY });
    if (!root.files.some(file => file.name === 'masternihongo')) return [];
    const { files } = await Filesystem.readdir({ path: 'masternihongo', directory: DB_DIRECTORY });
    return files.map(file => `masternihongo/${file.name}`);
  }
  const browserDb = await openBrowserDatabase();
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const request = browserDb.transaction(BROWSER_DB_STORE, 'readonly').objectStore(BROWSER_DB_STORE).getAllKeys();
      request.onsuccess = () => resolve(request.result.map(String));
      request.onerror = () => reject(request.error);
    });
  } finally { browserDb.close(); }
};

export const isFailedDeltaFile = (name: string): boolean =>
  /^(masternihongo\/nihongo\.delta\.failed(?:-\d+)?\.json|recovery-failed-delta(?:-\d+)?)$/.test(name);

const readDeltaRecord = async (): Promise<Array<{ tmp: boolean; raw: string }>> => {
  if (isNativeFileStorage()) {
    let paths: string[] = [];
    // 目录短暂不可读也重试；仍失败时由调用方保全并阻止覆盖。
    for (let attempt = 0; ; attempt++) {
      try { paths = await listDeltaFiles(); break; } catch (error) {
        if (attempt === 2) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    const records: Array<{ tmp: boolean; raw: string }> = [];
    // 两份都检查：main 尚在时 tmp 也可能带着更新的记录，不能读到 main 就早退。
    for (const path of [DB_FILE_DELTA, DB_FILE_DELTA_TMP].filter(path => paths.includes(path))) {
      for (let attempt = 0; ; attempt++) {
        try {
          const { data } = await Filesystem.readFile({ path, directory: DB_DIRECTORY, encoding: Encoding.UTF8 });
          if (typeof data !== 'string' || !data) throw new Error('增量文件为空');
          records.push({ tmp: path === DB_FILE_DELTA_TMP, raw: data });
          break;
        } catch (error) {
          if (attempt === 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    }
    return records;
  }
  const browserDb = await openBrowserDatabase();
  const value = await new Promise<unknown>((resolve, reject) => {
    const request = browserDb.transaction(BROWSER_DB_STORE, 'readonly').objectStore(BROWSER_DB_STORE).get(BROWSER_DELTA_KEY);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  browserDb.close();
  if (value === undefined) return [];
  if (typeof value !== 'string' || !value) throw new Error('增量格式无效');
  return [{ tmp: false, raw: value }];
};

const removeDeltaRecord = async (): Promise<void> => {
  if (isNativeFileStorage()) {
    await deleteFileIfExists(DB_FILE_DELTA);
    await deleteFileIfExists(DB_FILE_DELTA_TMP);
    return;
  }
  const browserDb = await openBrowserDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = browserDb.transaction(BROWSER_DB_STORE, 'readwrite');
    transaction.objectStore(BROWSER_DB_STORE).delete(BROWSER_DELTA_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('Unable to clear delta'));
  });
  browserDb.close();
};

/**
 * 启动时把增量放回去。
 *
 * ⚠️ `delta.to <= 快照自带的 mark` 一定要跳过:那说明这份增量比快照还旧,
 * 放上去等于拿旧值盖掉新值。正常情况下整库落盘之后就把增量删了,这条是兜底
 * (比如删增量那一步没跑完就被杀掉)。
 *
 * ⚠️ 坏掉的增量不许拖垮启动，也不许被下一次落盘覆盖：先改名保全，再按快照启动。
 */
const replayDeltaRecord = async (): Promise<number> => {
  let reason = 'read';
  let count = 0;
  try {
    const records = await readDeltaRecord();
    if (!records.length) return 0;
    reason = 'parse';
    const deltas: LocalDelta[] = [];
    for (const { tmp, raw } of records) {
      try {
        const delta = JSON.parse(raw) as LocalDelta;
        if (!delta?.to || !delta.rows || !Array.isArray(delta.tombstones)
          || Object.values(delta.rows).some(rows => !Array.isArray(rows))) throw new Error('增量格式无效');
        deltas.push(delta);
      } catch (error) {
        // 半截 tmp（writeFile 途中被杀）是「写 tmp → 删 delta → 改名」的正常残留：
        // 正式增量读得出来时它不算事故，照旧只用正式那份。只剩 tmp 且解析不了才按失败保全。
        if (!tmp || !deltas.length) throw error;
      }
    }
    // ⚠️ `to <= 水位线` 的那份不回放（它比快照旧，放上去是拿旧值盖新值），但也不许再被下一次落盘覆盖：
    // 正常成因是「整库写完、删增量之前被杀」，内容已在快照里；时钟回拨过则里面可能有快照没有的行。
    // 两种情况分不出来，所以安静地改名保全，交给 delta-rescue 只补不盖地并一次——不亮横幅，真补回了行才上报。
    const mark = readSnapshotMark();
    const fresh = deltas.filter(delta => delta.to > mark);
    const stale = deltas.some(delta => delta.to <= mark && deltaRowCount(delta) > 0);
    count = fresh.reduce((sum, delta) => sum + deltaRowCount(delta), 0);
    reason = 'apply';
    for (const delta of fresh) {
      const deferred = applyDelta(delta);
      if (deferred) {
        deferredDeltas.push(deferred);
        deferredDatabase = safeDatabase();
        deltaNeedsProtection = deltaNeedsSnapshot = true;
      }
    }
    if (stale) {
      deltaNeedsProtection = deltaNeedsSnapshot = true;
      requestFullSnapshot();
      await stashFailedDelta().catch(() => undefined);
    }
    // word_study_time_by_device 是同步/增量的明细表，而统计读取旧的日汇总表。
    // 增量回放也必须重建派生汇总，否则重启后明细在、统计却少算。
    rebuildStudyTimeAggregate();
    console.log('✅ 本机增量已回放');
    return count;
  } catch (error) {
    // 回放本身是原子的(applyDelta 自带事务),失败时库还停在快照那一刻。
    // 但那份增量里的改动就此没人认领了,所以**原样留一份**再走 —— 下一次落盘
    // 会把 delta 覆盖掉,不另存的话它连查都没得查。
    await failDelta(reason, count);
    console.error('[storage] 本机增量回放失败,已按快照那一刻启动(增量已另存):', error);
    return 0;
  }
};

/** 失败路径共用一次保护；保全失败时禁止后续整库/增量覆盖旧文件，下次保存再试。 */
const stashFailedDelta = async (): Promise<void> => {
  await (await import(/* webpackMode: "lazy", webpackChunkName: "lazy/delta-rescue" */ './delta-rescue')).preserveFailedDelta();
  deltaNeedsProtection = false;
};

const reportedDeltaIssues = new Set<string>();
export async function reportDeltaIssue(prefix: string, rows: number): Promise<void> {
  if (reportedDeltaIssues.has(prefix)) return;
  reportedDeltaIssues.add(prefix);
  // 只传固定错误类别及行数，不转发可能带 SQL 绑定值/学习内容的原始 Error。
  try {
    const { getAutoSendErrors, emitReportCandidate } = await import('./feedback');
    const message = `${prefix} rows=${rows}`;
    const diagnostics = {
      appVersion: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
      platform: isWechatFileStorage() ? 'wechat' as const : Capacitor.isNativePlatform() ? 'ios' as const : 'web' as const,
      system: { name: '', version: '' }, route: '', recentErrors: [], perfMarks: [], recentRoutes: [], lastOperation: ''
    };
    if (getAutoSendErrors()) {
      await (await import('./sync-api')).postFeedbackReport({ kind: 'error', message,
        platform: diagnostics.platform, app_version: diagnostics.appVersion, route: '' });
    } else emitReportCandidate({ kind: 'error', message, diagnostics });
  } catch { /* 上报失败不影响保全或启动。 */ }
}

const failDelta = async (reason: string, count: number): Promise<void> => {
  deltaNeedsProtection = deltaNeedsSnapshot = recoveryFailed = true;
  requestFullSnapshot();
  notifyPersistenceError();
  reportDeltaIssue(`delta-lost:${reason}`, count);
  await stashFailedDelta().catch(() => undefined);
};

/** 整库不在也不能让首次保存覆盖仍在的增量；先保全，建表后按历史文件救回。 */
const protectOrphanDelta = async (): Promise<void> => {
  try { if (!(await readDeltaRecord()).length) return; } catch { /* 读不出仍须保全。 */ }
  await failDelta('read', 0);
};

/** 两端都在用户表和同步结构就绪后调用；这里同时处理历史另存文件。 */
export async function replayDeferredDelta(): Promise<void> {
  await enqueueWrite(async () => {
    if (!deferredDeltas.length) return;
    try {
      if (deferredDatabase !== safeDatabase()) throw new Error('增量所属数据库已更换');
      for (const delta of deferredDeltas) {
        if (applyDelta(delta)) throw new Error('建表后仍有无法回放的表');
      }
      rebuildStudyTimeAggregate();
      deferredDeltas = [];
      deltaNeedsProtection = false;
      requestFullSnapshot();
    } catch {
      await failDelta('table', deferredDeltas.reduce((sum, delta) => sum + deltaRowCount(delta), 0));
      deferredDeltas = [];
    }
  });
  try {
    const files = (await listDeltaFiles()).filter(isFailedDeltaFile);
    if (files.length) {
      await (await import(/* webpackMode: "lazy", webpackChunkName: "lazy/delta-rescue" */ './delta-rescue')).rescueFailedDeltas(files);
    }
  } catch {
    reportDeltaIssue('delta-rescue:read', 0);
  }
}

const bytesToBase64 = (data: Uint8Array): string => {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < data.length; index += chunkSize) {
    binary += String.fromCharCode(...data.slice(index, index + chunkSize));
  }
  return btoa(binary);
};

const base64ToBytes = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    data[i] = binary.charCodeAt(i);
  }
  return data;
};

/*
 * ⚠️ 小程序里整库文件必须按二进制读写，不能走 Capacitor 约定的 base64 字符串。
 * 小程序没有原生 atob / btoa，补丁版要在 JS 里逐字节循环；iOS 微信又没有 JIT。
 * 2026-09-26 实测（关 JIT 的 Node 模拟）：55 MB 的库读一次 ≈ 2.0 s、写一次 ≈ 2.2 s，
 * 同时多出约 450 MB 的中间字符串——按 iPhone 慢约 2.5 倍折算，重度用户每次冷启动多等约 5 秒，
 * 每次整库快照（最多 5 分钟一次）再卡约 5 秒，旧机器可能直接被系统杀掉。
 * 所以在 wechat 平台上把字节直接交给文件垫片（taro-spike-2/src/platform/filesystem.weapp.cjs），
 * `FILE_BINARY` 这个编码值只有那个垫片认得；网页 / iOS 仍走 base64，一个字没改。
 */
const FILE_BINARY = 'binary' as unknown as Encoding;
const isWechatFileStorage = () => Capacitor.getPlatform?.() === 'wechat';

const readFileBytes = async (path: string): Promise<Uint8Array> => {
  if (isWechatFileStorage()) {
    const { data } = await Filesystem.readFile({ path, directory: DB_DIRECTORY, encoding: FILE_BINARY });
    return data as unknown as Uint8Array;
  }
  const { data } = await Filesystem.readFile({ path, directory: DB_DIRECTORY });
  if (typeof data !== 'string') throw new Error('Unexpected binary file payload');
  return base64ToBytes(data);
};

const fileData = (data: Uint8Array): string =>
  isWechatFileStorage() ? data as unknown as string : bytesToBase64(data);

const chunkKey = (index: number) => `${DB_CHUNK_KEY_PREFIX}${index}`;

const removeChunkedDatabase = async (chunkCount = 80): Promise<void> => {
  await Preferences.remove({ key: DB_MANIFEST_KEY });
  for (let index = 0; index < chunkCount; index += 1) {
    await Preferences.remove({ key: chunkKey(index) });
  }
};

const loadChunkedDatabase = async (): Promise<string | null> => {
  const { value } = await Preferences.get({ key: DB_MANIFEST_KEY });
  if (!value) return null;

  const manifest = JSON.parse(value) as { chunkCount?: number; length?: number };
  const chunkCount = Number(manifest.chunkCount) || 0;
  if (!Number.isInteger(chunkCount) || chunkCount <= 0) throw new Error('Invalid database manifest');

  const parts: string[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    const part = await Preferences.get({ key: chunkKey(index) });
    if (!part.value) throw new Error(`Missing database chunk ${index}`);
    parts.push(part.value);
  }

  const base64 = parts.join("");
  if (manifest.length && base64.length !== manifest.length) {
    throw new Error("Saved database is incomplete");
  }
  return base64;
};

const loadLegacyBase64 = async (): Promise<string | null> => {
  const chunked = await loadChunkedDatabase();
  if (chunked) return chunked;
  const legacy = await Preferences.get({ key: DB_KEY });
  return legacy.value ?? null;
};

const fileExists = async (path: string): Promise<boolean> => {
  try {
    await Filesystem.stat({ path, directory: DB_DIRECTORY });
    return true;
  } catch {
    return false;
  }
};

const deleteFileIfExists = async (path: string): Promise<void> => {
  try {
    await Filesystem.deleteFile({ path, directory: DB_DIRECTORY });
  } catch {
    // 文件不存在时忽略
  }
};

// base64 字符串只剩 iOS 从旧 Preferences 分块迁移那一处在传；其余一律传字节。
const saveFileDatabase = async (data: Uint8Array | string): Promise<void> => {
  // ⚠️ 小程序：本地用户文件 + 缓存文件合计最多 200 MB（微信官方「文件系统」文档），超了 writeFile 直接失败。
  // 照下面的顺序，写 tmp 那一刻磁盘上同时有 tmp / main / prev 三整份：作者 57 MB 的库峰值 172 MB，
  // 再长一点就每次整库快照都失败（增量从此只涨不清，写盘失败横幅常驻）。先删 prev，峰值压到两份。
  // 代价很小：main 在写 tmp 的全程都是完整的，prev 只防 main 读不出来；浏览器端本来就只存一份。
  if (isWechatFileStorage()) await deleteFileIfExists(DB_FILE_PREV);
  const writeTmp = () => Filesystem.writeFile({
    path: DB_FILE_TMP,
    data: typeof data === 'string' ? data : fileData(data),
    directory: DB_DIRECTORY,
    recursive: true
  });
  try {
    await writeTmp();
  } catch (error) {
    // ⚠️ 同一块 200 MB 里还住着音频包缓存（最多 80 MiB，见 audio-pack-cache.ts）。音频是下载来的、随时能再下，
    // 库不是：写不下就把音频缓存清空再试一次，绝不能让库让位给音频（音频那一侧遇到配额失败本来就会自己腾地方）。
    // 不判断错误文字（平台本地化），清空后没有东西可腾就原样抛出。
    const audio = isWechatFileStorage()
      ? (globalThis as typeof globalThis & { __shushugoAudioPackClient?: { reclaim?: () => Promise<boolean> } }).__shushugoAudioPackClient
      : undefined;
    if (!audio?.reclaim || !await audio.reclaim().catch(() => false)) throw error;
    await writeTmp();
  }
  if (await fileExists(DB_FILE_MAIN)) {
    await deleteFileIfExists(DB_FILE_PREV);
    await Filesystem.rename({
      from: DB_FILE_MAIN,
      to: DB_FILE_PREV,
      directory: DB_DIRECTORY,
      toDirectory: DB_DIRECTORY
    });
  }
  await Filesystem.rename({
    from: DB_FILE_TMP,
    to: DB_FILE_MAIN,
    directory: DB_DIRECTORY,
    toDirectory: DB_DIRECTORY
  });
};

const loadFileDatabase = async (): Promise<boolean> => {
  // main 是最新完整版本;tmp 只在"写完但还没轮转完"被中断时存在,
  // 内容完整且比 main 新;prev 是上一代备份。
  // 用成功的目录枚举证明不存在，不依赖平台本地化的 readFile 错误文字。
  const root = await Filesystem.readdir({ path: '', directory: DB_DIRECTORY });
  if (!root.files.some(file => file.name === 'masternihongo')) return false;
  const directory = await Filesystem.readdir({ path: 'masternihongo', directory: DB_DIRECTORY });
  const names = new Set(directory.files.map(file => file.name));
  let sawArchive = false;
  let lastError: unknown = null;
  for (const path of [DB_FILE_MAIN, DB_FILE_TMP, DB_FILE_PREV]) {
    if (!names.has(path.split('/').pop()!)) continue;
    sawArchive = true;
    try {
      const bytes = await perfTimeAsync('启动 · 本地数据库文件读取', () => readFileBytes(path));
      if (!bytes.length) throw new Error('Empty database archive');
      await importDatabase(bytes, { validateBackup: true });
      if (path !== DB_FILE_MAIN) {
        console.warn(`[storage] 主数据库文件不可用，已从 ${path} 恢复`);
      }
      return true;
    } catch (error) {
      lastError = error;
      continue;
    }
  }
  // 三代都在、三代都打不开 ≠ 首次安装。文件原样留在磁盘上,不许自动重建。
  if (sawArchive) {
    // ⚠️ 唯一的例外：目录里**只有** tmp（没有 main 也没有 prev）且它打不开。
    // saveFileDatabase 的顺序是 先写 tmp → main 改名 prev → tmp 改名 main：只要用户有过一份存档，
    // 写 tmp 的全程 main 都在，main→prev 改名之后 prev 在，所以「只有 tmp」不可能是有存档的用户，
    // 只可能是首次装机那次整库写盘（此时还没有 main）在写 tmp 时被杀掉，留下半截文件。
    // 这种情况抛错会把用户卡死在启动失败页（出厂库永远下不了）。改名而不是删，留个后手。
    // main 或 prev 只要有一个存在，就仍按上面的规矩抛，不许放宽。
    if (!names.has(DB_FILE_MAIN.split('/').pop()!) && !names.has(DB_FILE_PREV.split('/').pop()!)) {
      await Filesystem.rename({
        from: DB_FILE_TMP,
        to: `${DB_FILE_TMP.replace(/\.tmp$/, '')}.broken-${Date.now()}`,
        directory: DB_DIRECTORY,
        toDirectory: DB_DIRECTORY
      });
      return false;
    }
    throw new LocalArchiveUnreadableError(null, lastError);
  }
  return false;
};

// 原生小程序（wechat-miniprogram/src/runtime/database-store.js）的三代文件，它自己也按这个顺序读。
const LEGACY_WECHAT_FILES = ['shushugo/nihongo.db', 'shushugo/nihongo.db.tmp', 'shushugo/nihongo.db.prev'];

const loadLegacyWechatDatabase = async (): Promise<boolean> => {
  if (!isWechatFileStorage()) return false;
  // 和 loadFileDatabase 一样用目录枚举证明「不存在」；枚举本身出错照样抛，不当成首次启动。
  const root = await Filesystem.readdir({ path: '', directory: DB_DIRECTORY });
  if (!root.files.some(file => file.name === 'shushugo')) return false;
  const directory = await Filesystem.readdir({ path: 'shushugo', directory: DB_DIRECTORY });
  const names = new Set(directory.files.map(file => file.name));
  // ⚠️ 三代都要试：原生版写到一半被杀时主文件可能只剩 tmp / prev，只认主文件等于把这位老用户
  // 当成新用户从出厂库开始——之后启动只看 masternihongo/，旧数据再也不会被读到。
  let bytes: Uint8Array | null = null;
  let sawArchive = false;
  let lastError: unknown = null;
  for (const path of LEGACY_WECHAT_FILES) {
    if (!names.has(path.split('/').pop()!)) continue;
    sawArchive = true;
    try {
      const candidate = await readFileBytes(path);
      if (!candidate.length) throw new Error('原生小程序数据库为空');
      await importDatabase(candidate, { validateBackup: true });
      bytes = candidate;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!bytes) {
    if (sawArchive) throw new LocalArchiveUnreadableError(null, lastError);
    return false;
  }
  await saveFileDatabase(bytes);
  // 新库落盘成功才删旧库。留着有两个坏处：白占一整份空间（200 MB 上限，见 saveFileDatabase），
  // 以及「清除数据」只清 masternihongo/，下次启动这里又会把旧库导回来。
  for (const path of LEGACY_WECHAT_FILES) await deleteFileIfExists(path);
  console.log('✅ Database imported from the native Mini Program store');
  return true;
};

/**
 * 落盘串行队列。
 *
 * ⚠️ 定时保存、页面隐藏兜底、显式 saveDatabase 三条路都能同时进到写盘流程,
 * 而它们共用 tmp 文件、pendingSave 和快照基准。实测:让旧的那次晚一点完成,
 * 主文件就从新版本退回旧版本。**所有落盘一律排队走**,一次只有一个在写。
 */
let writeQueue: Promise<unknown> = Promise.resolve();
const enqueueWrite = <T>(task: () => Promise<T>): Promise<T> => {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => undefined);
  return run;
};

// 保存数据库到本地存储。云同步通知默认打开,从云端恢复时显式关闭,
// 避免把刚拉下来的云端备份又当成本机新修改推回去。
export function saveDatabase(options: { notifyCloud?: boolean } = {}): Promise<void> {
  return enqueueWrite(() => saveDatabaseNow(options));
}

async function saveDatabaseNow(options: { notifyCloud?: boolean } = {}): Promise<void> {
  await requireBrowserWriter();
  return saveDatabaseNowUnlocked(options);
}

async function saveDatabaseNowUnlocked(options: { notifyCloud?: boolean } = {}): Promise<void> {
  const { notifyCloud = true } = options;
  if (notifyCloud) localDataRevision += 1;
  const revisionAtStart = localDataRevision;
  const snapshotGenerationAtStart = snapshotGeneration;
  const exportedDb = safeDatabase();
  try {
    // ⚠️ 保全失败（改名出错、异步块加载不了）不许堵死保存——否则这一整次学习都落不了盘。
    // 整库照常写；只要保护标志还在，下面就不删增量，needsFullSnapshot 也一直为真（不会去写新增量覆盖它）。
    if (deltaNeedsProtection) await stashFailedDelta().catch(() => undefined);
    // 水位线写进库里再导出 —— 这样快照自带「我是哪一刻的」,不用另存一个 mark 文件,
    // 也就不会出现「mark 写成功了快照没写成功」这种对不上的中间态。
    try {
      stampSnapshotMark(currentMark());
    } catch {
      // 库还没起来,下面 exportDatabase() 会返回 null
    }
    const data = perfTime('落盘 · 整库导出', exportDatabase);
    if (!data) {
      console.warn('No database to save');
      return;
    }

    if (isNativeFileStorage()) {
      await perfTimeAsync('落盘 · 整库写文件', () => saveFileDatabase(data));
    } else {
      await saveBrowserDatabase(data);
      // 顺手把整库镜像到 frontend/.local/live.db,好让命令行查得到今天的真实状态。
      if (import.meta.env.DEV) {
        void import('./dev-snapshot').then(({ mirrorLiveSnapshot }) => mirrorLiveSnapshot(data)).catch(() => undefined);
      }
    }
    // ⚠️ 只有「写盘期间没有新改动」才算清账。写这一份的几百毫秒里用户又答了题的话,
    // pendingSave 得留着,否则退到后台时 flushPendingSave 会以为没东西要写。
    if (localDataRevision === revisionAtStart) pendingSave = false;
    // ⚠️ 顺序不能反:快照写成功了才删增量。反过来的话,中间被杀掉就两头空。
    if (!deltaNeedsProtection) await removeDeltaRecord().catch(() => undefined);
    // 写盘期间的新内容快照请求不能被旧导出确认；换库也必须重新完整保存。
    if (snapshotGeneration === snapshotGenerationAtStart) snapshotDb = exportedDb;
    snapshotAt = Date.now();
    if (!deferredDeltas.length && !deltaNeedsProtection) deltaNeedsSnapshot = false;

    console.log('✅ Database saved to local storage');
    notifyPersistenceOk();
    if (notifyCloud && typeof window !== 'undefined') {
      void import('./sync-api')
        .then(({ requestCloudAutoSync }) => requestCloudAutoSync('local-change'))
        .catch(() => undefined);
    }
  } catch (error) {
    // 内存水位已推进但磁盘未成功：在完整保存成功之前禁止再写增量。
    requestFullSnapshot();
    pendingSave = true;
    console.error('❌ Failed to save database:', error);
    notifyPersistenceError();
    throw error;
  }
}

// 从本地存储恢复数据库
export async function loadDatabase(): Promise<boolean> {
  await requireBrowserWriter();
  try {
    if (isNativeFileStorage()) {
      if (await loadFileDatabase() || await loadLegacyWechatDatabase()) {
        const replayed = await perfTimeAsync('启动 · 增量回放', replayDeltaRecord);
        markSnapshotLoaded();
        compactIfLarge(replayed);
        return true;
      }

      // 从旧的 Preferences 分块存储迁移到文件存储(一次性)。
      const legacy = await loadLegacyBase64();
      if (legacy) {
        await importDatabase(base64ToBytes(legacy));
        await saveFileDatabase(legacy);
        await removeChunkedDatabase();
        await Preferences.remove({ key: DB_KEY });
        compactIfLarge(await replayDeltaRecord());
        markSnapshotLoaded();
        console.log('✅ Database migrated from Preferences to Filesystem');
        return true;
      }
      console.log('No saved database found');
      await protectOrphanDelta();
      return false;
    }

    const browserData = await loadBrowserDatabase();
    if (browserData) {
      try {
        await importDatabase(browserData, { validateBackup: true });
      } catch (error) {
        // 「有存档但打不开」和「没有存档」在这里必须分开:后者才该去加载出厂库。
        await stashUnreadableBrowserDatabase(browserData).catch(() => undefined);
        throw new LocalArchiveUnreadableError(browserData, error);
      }
      const replayed = await perfTimeAsync('启动 · 增量回放', replayDeltaRecord);
      markSnapshotLoaded();
      compactIfLarge(replayed);
      console.log('✅ Database loaded from IndexedDB');
      // 开着 dev server 打开页面就先落一份快照,不必等到答完第一题。
      if (import.meta.env.DEV) {
        void import('./dev-snapshot')
          .then(({ mirrorLiveSnapshot }) => mirrorLiveSnapshot(browserData, { force: true }))
          .catch(() => undefined);
      }
      return true;
    }

    // 兼容旧版浏览器 localStorage 数据，并在首次读取后迁移到 IndexedDB。
    const value = await loadLegacyBase64();
    if (!value) {
      console.log('No saved database found');
      await protectOrphanDelta();
      return false;
    }

    const legacyData = base64ToBytes(value);
    await importDatabase(legacyData, { validateBackup: true });
    await saveBrowserDatabase(legacyData);
    await removeChunkedDatabase();
    await Preferences.remove({ key: DB_KEY });
    compactIfLarge(await replayDeltaRecord());
    markSnapshotLoaded();
    console.log('✅ Database migrated from local storage to IndexedDB');
    return true;
  } catch (error) {
    console.error('❌ Failed to load database:', error);
    // ⚠️ 「打不开」不能退化成「没有」—— 那条路会静默拿出厂库盖掉用户的存档。
    if (error instanceof LocalArchiveUnreadableError) throw error;
    throw new LocalArchiveUnreadableError(null, error);
  }
}

/**
 * 恢复一份完整的本机备份(设置页「导入学习数据」)。
 *
 * ⚠️ **必须换设备号。** 备份里带着导出那台设备的 sync_device 行,而作答流水的
 * 跨端身份 `sync_uid` 带设备号和随机尾段。两台设备从同一份备份出发时，
 * 新作答也不会因为继承相同的自增 id 而撞身份；已有历史流水保留原 uid。
 *
 * ⚠️ 这一条只属于「用户主动导入整库备份」。普通启动恢复不能每次换号 ——
 * 那样每次重启都是一台新设备,墓碑和 append 表的来源全乱。
 */
export async function restoreDatabaseBackup(data: Uint8Array): Promise<void> {
  await requireBrowserWriter();
  await importDatabase(data, { validateBackup: true });
  ensureSyncSchema();
  resetDeviceId();
  await saveDatabase();
}

// 清除本地存储
export async function clearStorage(): Promise<void> {
  await requireBrowserWriter();
  try {
    await Preferences.remove({ key: DB_KEY });
    // 增量必须跟着一起清:留着的话下次启动会把它回放到刚重建的出厂库上,
    // 「清除数据」就成了「清一半」。
    await removeDeltaRecord().catch(() => undefined);
    await (await import(/* webpackMode: "lazy", webpackChunkName: "lazy/delta-rescue" */ './delta-rescue')).clearDeltaArchives();
    await removeChunkedDatabase();
    if (isNativeFileStorage()) {
      await deleteFileIfExists(DB_FILE_MAIN);
      await deleteFileIfExists(DB_FILE_TMP);
      await deleteFileIfExists(DB_FILE_PREV);
    } else {
      await clearBrowserDatabase();
    }
    snapshotDb = null;
    deferredDeltas = [];
    deltaNeedsProtection = deltaNeedsSnapshot = false;
    // 存储清除成功后才解除账号绑定；清除失败时保留归属，避免残留数据被
    // 下一位登录用户误当成自己的库。
    await Preferences.remove({ key: LOCAL_SYNC_OWNER_KEY });
    console.log('✅ Local storage cleared');
  } catch (error) {
    console.error('❌ Failed to clear storage:', error);
    throw error;
  }
}

// 自动保存功能（每次提交答案后调用）
let autoSaveTimer: NodeJS.Timeout | null = null;
let pendingSave = false;
// 网络同步可能持续数秒;用运行期版本号判断期间是否又有本地改动,
// 防止后台拉取覆盖用户刚答完的题。它不需要持久化。
let localDataRevision = 0;

/** 上一份整库快照是从哪个 db 实例导出的、什么时候导的。 */
let snapshotDb: object | null = null;
let snapshotAt = 0;

/**
 * 整库落盘的间隔上限。
 *
 * 以前每次 scheduleSave 都是整库:实测 35.9 MB,浏览器端占住主线程 100~510ms,
 * 原生端还要先 base64(36MB → 48MB 字符串)。而 debounce 只有 2 秒 ——
 * 真人节奏下等于**每答一张卡冻一次**。
 *
 * 现在中间只写增量(几百行的 JSON),整库最多 5 分钟一次。答题时约 35 张卡才碰
 * 一次整库,其余都是几毫秒的小写入。代价:硬崩溃(不是正常退到后台/关页面 ——
 * 那两条都会 flushPendingSave 写增量)最多丢到上一次增量为止,也就是 2 秒。
 */
const FULL_SNAPSHOT_INTERVAL_MS = 5 * 60_000;

/**
 * 增量大到这个份上就不如直接整库(词单导入这种一次改上万行的场合)。
 * ⚠️ 小程序单独收紧到 2,000：增量每次冷启动都要整条回放，而 iPhone 小程序里 SQLite 是解释执行的，
 * 2026-09-27 真机实测回放一份约 5000 行的增量要 13.4 秒（那时还没缓存 prepared statement）。
 * 宁可偶尔多写一次整库（后台一两百毫秒到一秒），也不让每次冷启动都背着上千行。
 */
const deltaRowLimit = (): number => (Capacitor.getPlatform?.() === 'wechat' ? 2_000 : 20_000);

/**
 * 启动时回放的增量超过这么多行，就在稍后整库落盘一次，把增量清掉。
 * 为什么需要：整库快照要「这次打开之后满 5 分钟再写盘」才会触发，而小程序每次常常只用几分钟 ——
 * 增量从装机那天起一路累积、每次冷启动全部重放（起点水平一次就写上千行）。清掉之后下次启动只回放最近的改动。
 */
const REPLAY_COMPACT_ROWS = 300;
const REPLAY_COMPACT_DELAY_MS = 8_000;
const compactIfLarge = (replayedRows: number): void => {
  if (replayedRows <= REPLAY_COMPACT_ROWS
    && !(replayedRows > 0 && Date.now() - Date.parse(readSnapshotMark()) > 24 * 60 * 60_000)) return;
  // 不算一次本地改动：不抬 revision、不通知云同步（和小程序首装那次 first-save 同一种写法）。
  setTimeout(() => {
    void saveDatabase({ notifyCloud: false }).catch((error) => console.warn('[storage] 启动后整库压实失败，下次启动再试:', error));
  }, REPLAY_COMPACT_DELAY_MS);
};

/** DEV 下把整库镜像到 .local/live.db 的最小间隔(和 dev-snapshot 里那道闸同一个数)。 */
const DEV_MIRROR_INTERVAL_MS = 20_000;
let devMirroredAt = 0;

const safeDatabase = (): object | null => {
  try {
    return getDatabase() as unknown as object;
  } catch {
    return null;
  }
};

/**
 * ⚠️ `snapshotDb !== 当前 db` 这一条是必须的:恢复备份、导入、云同步合并都会整个
 * 换掉 db 实例,而磁盘上那份快照还是换之前的。这时候写增量 = 把新库的行贴到旧库的
 * 快照上,重启后是一份两边拼起来的假数据。换库之后第一次落盘一律整库。
 */
const needsFullSnapshot = (): boolean =>
  deltaNeedsSnapshot || deferredDeltas.length > 0 || snapshotDb === null
  || snapshotDb !== safeDatabase()
  || Date.now() - snapshotAt > FULL_SNAPSHOT_INTERVAL_MS;

/**
 * 磁盘上已经有一份对得上当前 db 的快照(启动时刚读进来的那份)。
 * 不认这一条的话,进 App 之后第一次改动就要整库重写一遍,白扔一秒。
 */
const markSnapshotLoaded = (): void => {
  snapshotDb = safeDatabase();
  snapshotAt = Date.now();
};

/** 下一次落盘强制整库(词单导入、合并重复词条这类会动 words 表的路要自己喊)。 */
let snapshotGeneration = 0;
export function requestFullSnapshot(): void {
  snapshotGeneration += 1;
  snapshotDb = null;
}

const mirrorForDev = (): void => {
  // ⚠️ 写成「DEV 才进块」，别改回 `if (!DEV) return;`：小程序用 webpack 打包，它看不出提前 return 后面走不到，
  // 会把 dev-snapshot 整个打进主包（Vite 看得出，网页版一直没这个问题）。
  if (import.meta.env.DEV && !isNativeFileStorage()) {
    const now = Date.now();
    // 自己先挡一道:不挡的话每写一次增量都要为了镜像整库 export 一遍。
    if (now - devMirroredAt < DEV_MIRROR_INTERVAL_MS) return;
    devMirroredAt = now;
    const bytes = exportDatabase();
    if (!bytes) return;
    void import('./dev-snapshot').then(({ mirrorLiveSnapshot }) => mirrorLiveSnapshot(bytes)).catch(() => undefined);
  }
};

/**
 * 真正落盘的那一下:够条件就整库,否则只写「快照之后改过的行」。
 * ⚠️ 整库和增量共用一条串行队列(见 enqueueWrite),所以这里只调 saveDatabaseNow ——
 * 调 saveDatabase 会在自己的队列格子里再排一次队,直接死锁。
 */
const persistNow = (): Promise<void> => enqueueWrite(persistNowInQueue);

const persistNowInQueue = async (): Promise<void> => {
  await requireBrowserWriter();
  if (needsFullSnapshot()) {
    await saveDatabaseNow();
    return;
  }
  const revisionAtStart = localDataRevision;
  try {
    const since = readSnapshotMark();
    // 老装机(或刚清过数据)的库里还没有水位线 —— 没有基准就无从算增量,
    // 而且拿空串去收会把整库都收进来。先整库落一次,把水位线种下去。
    if (!since) {
      await saveDatabaseNow();
      return;
    }
    const delta = perfTime('落盘 · 收集增量', () => collectDelta(since));
    // 触发器和水位线都使用墙上时钟。系统时间回拨后，新的改动可能比旧水位线
    // 更早；继续写这份增量会把它永久漏掉。整库快照能把现有状态完整带走，
    // 同时把下一次增量的基准重置到回拨后的时间。
    if (delta.to < since) {
      await saveDatabaseNow();
      return;
    }
    if (deltaRowCount(delta) > deltaRowLimit()) {
      await saveDatabaseNow();
      return;
    }
    await perfTimeAsync('落盘 · 写增量', () => saveDeltaRecord(JSON.stringify(delta)));
    if (localDataRevision === revisionAtStart) pendingSave = false;
    notifyPersistenceOk();
    mirrorForDev();
    if (typeof window !== 'undefined') {
      void import('./sync-api')
        .then(({ requestCloudAutoSync }) => requestCloudAutoSync('local-change'))
        .catch(() => undefined);
    }
  } catch (error) {
    // 增量写不下去就退回整库 —— 慢,但不能让这次改动丢了。
    console.warn('[storage] 增量写入失败,改写整库:', error);
    await saveDatabaseNow();
  }
};

export function getLocalDataRevision(): number {
  return localDataRevision;
}

export function scheduleSave(delayMs: number = 2000): void {
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
  }

  localDataRevision += 1;
  pendingSave = true;
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null;
    persistNow().catch(console.error);
  }, delayMs);
}

// 立即写盘(仅当有待保存的改动时),用于 App 退到后台/页面隐藏时兜底,
// 避免 2 秒 debounce 窗口内被杀掉丢进度。
//
// ⚠️ 这里走的是 persistNow 而不是 saveDatabase:被叫到这一步时页面随时可能被杀,
// 写一份几百行的增量比写 36MB 靠谱得多。整库交给上面那条 5 分钟的上限。
export async function flushPendingSave(): Promise<void> {
  if (!pendingSave) return;
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
  }
  await persistNow().catch(console.error);
}

let lifecycleRegistered = false;

export function registerPersistenceLifecycle(): void {
  if (lifecycleRegistered) return;
  lifecycleRegistered = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void flushPendingSave();
    }
  });
  window.addEventListener('pagehide', () => {
    void flushPendingSave();
  });
}
