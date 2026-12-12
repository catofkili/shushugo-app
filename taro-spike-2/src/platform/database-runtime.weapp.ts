import config from '../../../wechat-miniprogram/src/config';
import { downloadFile, readCompressedFile, readFile, removeFile } from '../../../wechat-miniprogram/src/runtime/wx-promise';
import { ensureFuriganaAnnotations, ensureGrammarSeedFrom, ensureJlptCollocationContent, ensureUserTables, FURIGANA_VERSION } from '../../../frontend/src/lib/study-core';
import { fillGrammarProgress } from '../../../frontend/src/lib/grammar-api';
import { notifyProgressUpdated } from '../../../frontend/src/lib/progress-events';
import { deferCloudSyncUntil } from '../../../frontend/src/lib/sync-api';
import { getDatabase, importDatabase } from '../../../frontend/src/lib/database';
import { getLocalDataRevision, loadDatabase, registerPersistenceLifecycle, replayDeferredDelta, saveDatabase } from '../../../frontend/src/lib/storage';
import { ensureSyncSchema } from '../../../frontend/src/lib/sync/schema';
import { perfTime, perfTimeAsync, recordStartupMilestone } from '../../../frontend/src/lib/perf-marks';

let opening: Promise<unknown> | null = null;
export let grammarUpgrade: Promise<void> | undefined;
type StartupObserver = {
  onStage?: (name: string, elapsedMs: number) => void;
  onDownload?: (progress: { compressed: boolean; percent: number | null; fallback?: boolean }) => void;
};

const elapsed = (started: number) => Math.max(0, Math.round(Date.now() - started));

async function downloadSeed(url: string, compressed: boolean, observer?: StartupObserver) {
  const tempPath = await perfTimeAsync(`启动 · ${compressed ? '压缩出厂库云下载' : '出厂库云下载'}`, () => downloadFile(url, {
    onProgress: (event) => observer?.onDownload?.({
      compressed,
      percent: Number.isFinite(Number(event?.progress)) ? Number(event.progress) : null
    })
  }));
  try {
    if (!compressed) return await perfTimeAsync('启动 · 出厂库文件读取', () => readFile(tempPath));
    const started = Date.now();
    const decompressed = await perfTimeAsync('启动 · 出厂库解压', () => readCompressedFile(tempPath, 'br'));
    observer?.onStage?.('seed-decompress', elapsed(started));
    return decompressed;
  } finally {
    await removeFile(tempPath).catch(() => undefined);
  }
}

async function downloadFactoryDatabase(observer?: StartupObserver) {
  if (!config.seedDatabaseUrl) throw new Error('微信云存储未配置出厂数据库');
  // ⚠️ 必须是 Brotli：微信 FileSystemManager.readCompressedFile 的 compressionAlgorithm「目前仅支持 br」。
  // 2026-09-27 之前下的是 .db.gz —— 真机上解压必定失败，每个新用户都是先白下 2.2 MB、再回退下 11.5 MB 原库。
  // Brotli 版 1.34 MB，原生解压（Node 里 16 ms）。上传见 wechat-miniprogram/scripts/upload-cloud-content.sh。
  const brUrl = config.seedDatabaseBrUrl || config.seedDatabaseUrl.replace(/\.db(?=($|[?#]))/, '.db.br');
  let seed: Uint8Array | null = null;
  if (brUrl && brUrl !== config.seedDatabaseUrl) {
    const started = Date.now();
    try {
      observer?.onDownload?.({ compressed: true, percent: 0 });
      seed = await downloadSeed(brUrl, true, observer);
      observer?.onStage?.('seed-download', elapsed(started));
    } catch (error) {
      console.warn('[database] 压缩出厂库不可用，回退原库', error);
      observer?.onDownload?.({ compressed: false, percent: 0, fallback: true });
    }
  }
  if (!seed) {
    const started = Date.now();
    seed = await downloadSeed(config.seedDatabaseUrl, false, observer);
    observer?.onStage?.('seed-download', elapsed(started));
  }
  return seed;
}

// 升级不传首装 observer：它收到下载进度就会弹首次设定。
function upgradeGrammar() {
  return ensureGrammarSeedFrom(installedVersion => import(
    /* webpackMode: "lazy", webpackChunkName: "lazy/grammar-seed" */ './grammar-seed.weapp'
  ).then(({ loadFactoryGrammar }) => loadFactoryGrammar(installedVersion, downloadFactoryDatabase)))
    .then(seed => {
      if (!seed) return;
      // 首页可能已经按旧 id 跑过 oncePerDatabase，给新增的语法点补空行。
      fillGrammarProgress();
      notifyProgressUpdated();
      if (seed.furiganaVersion === FURIGANA_VERSION) return ensureFuriganaAnnotations(seed.rows);
    })
    .catch(error => console.warn('[database] 语法种子升级未完成', error))
    .finally(() => { grammarUpgrade = undefined; });
}

async function openStudyDatabase(observer?: StartupObserver) {
  let started = Date.now();
  const restored = await perfTimeAsync('启动 · 本机存档检查与恢复', () => loadDatabase());
  observer?.onStage?.('local-database', elapsed(started));
  if (restored) recordStartupMilestone('本机学习库恢复完成');
  if (!restored) {
    const seed = await downloadFactoryDatabase(observer);
    recordStartupMilestone('出厂库字节到手');
    started = Date.now();
    await perfTimeAsync('启动 · 导入出厂库', () => importDatabase(seed, { validateBackup: true }));
    observer?.onStage?.('database-import', elapsed(started));
  }
  // 其它种子仍走下载库；固定搭配必须在返回数据库前完成独立迁移。
  started = Date.now();
  perfTime('启动 · 用户表结构', ensureUserTables);
  observer?.onStage?.('user-schema', elapsed(started));
  started = Date.now();
  perfTime('启动 · 同步结构', ensureSyncSchema);
  observer?.onStage?.('sync-schema', elapsed(started));
  await replayDeferredDelta();
  await perfTimeAsync('启动 · 固定搭配内容迁移', ensureJlptCollocationContent);
  registerPersistenceLifecycle();
  if (restored) grammarUpgrade = upgradeGrammar();
  if (!restored) {
    // 首次装机那次整库写盘（出厂库十几 MB）不让用户等：推迟到页面出来之后。没写成只是下次启动再下一遍出厂库。
    // 推迟期间有作答也安全：导入后还没有快照基准（storage.ts 的 snapshotDb 为空），第一次落盘必定整库，不会只留一份增量。
    // 也正因为如此，首页补进度行排的那次落盘（约 2 秒后）就已经是整库：本地改动号变了就不再重复写一遍。
    const revision = getLocalDataRevision();
    setTimeout(() => {
      if (getLocalDataRevision() !== revision) return;
      const saveStarted = Date.now();
      perfTimeAsync('启动 · 首次保存出厂库', () => saveDatabase({ notifyCloud: false }))
        .then(() => observer?.onStage?.('first-save', elapsed(saveStarted)))
        .catch((error) => console.error('[database] 首次保存出厂库失败', error));
    }, 3000);
  }
  return getDatabase();
}

export function ensureDatabase(observer?: StartupObserver) {
  if (!opening) {
    opening = openStudyDatabase(observer).catch(error => {
      opening = null;
      throw error;
    });
    // 在 loadDatabase 第一次让出线程时就挂好，覆盖开库途中登录、前台恢复等早于 startup 的同步。
    deferCloudSyncUntil(opening.then(() => grammarUpgrade));
  }
  return opening;
}
