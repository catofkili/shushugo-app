/**
 * 落盘本身的两条判据。都不看中间结构,只问「重启之后磁盘上是哪一份」。
 *
 * 这两条以前是**通过的测试覆盖不到的路**:现有测试盯的是调度纯函数和增量行往返,
 * 而这里出错的方式是「写完了,但写下去的是旧的那份」和「完整的新增量在磁盘上,
 * 启动却不读它」——两者都没有报错、没有日志,只有第二天少一段进度。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const exportDatabase = vi.fn<() => Uint8Array | null>();
const files = new Map<string, Uint8Array>();
const directories = new Set(['/wx-user']);
const platform = { value: 'web' };

const fail = (options: { fail?: (error: { errMsg: string }) => void }, message = 'no such file or directory') =>
  options.fail?.({ errMsg: `operate:fail ${message}` });
const fileManager = {
  mkdir({ dirPath, recursive, success, fail: onFail }: any) {
    if (recursive) {
      let current = '';
      dirPath.split('/').filter(Boolean).forEach((part: string) => {
        current += `/${part}`;
        directories.add(current);
      });
    } else if (directories.has(dirPath)) return fail({ fail: onFail }, 'file already exists');
    else directories.add(dirPath);
    success?.();
  },
  writeFile({ filePath, data, encoding, success }: any) {
    if (typeof data === 'string') files.set(filePath, new Uint8Array(Buffer.from(data, encoding || 'binary')));
    else files.set(filePath, new Uint8Array(data.slice(0)));
    success?.();
  },
  readFile({ filePath, encoding, success, fail: onFail }: any) {
    const data = files.get(filePath);
    if (!data) return fail({ fail: onFail });
    success?.({ data: encoding === 'utf8' ? Buffer.from(data).toString('utf8') : data.slice().buffer });
  },
  unlink({ filePath, success, fail: onFail }: any) {
    if (!files.delete(filePath)) return fail({ fail: onFail });
    success?.();
  },
  rename({ oldPath, newPath, success, fail: onFail }: any) {
    const data = files.get(oldPath);
    if (!data) return fail({ fail: onFail });
    files.set(newPath, data);
    files.delete(oldPath);
    success?.();
  },
  stat({ path, success, fail: onFail }: any) {
    if (files.has(path)) return success?.({ stats: { size: files.get(path)!.length, mtime: 1, ctime: 1, isDirectory: () => false } });
    if (directories.has(path)) return success?.({ stats: { size: 0, mtime: 1, ctime: 1, isDirectory: () => true } });
    return fail({ fail: onFail });
  },
  readdir({ dirPath, success, fail: onFail }: any) {
    if (!directories.has(dirPath)) return fail({ fail: onFail });
    const prefix = `${dirPath.replace(/\/$/, '')}/`;
    const names = new Set<string>();
    for (const path of [...files.keys(), ...directories]) {
      if (!path.startsWith(prefix)) continue;
      const name = path.slice(prefix.length).split('/')[0];
      if (name) names.add(name);
    }
    success?.({ files: [...names] });
  }
};
const fakeWx = {
  env: { USER_DATA_PATH: '/wx-user' },
  getFileSystemManager: () => fileManager,
  arrayBufferToBase64: (data: ArrayBuffer) => Buffer.from(data).toString('base64'),
  base64ToArrayBuffer: (data: string) => Uint8Array.from(Buffer.from(data, 'base64')).buffer
};
const setFile = (path: string, value: string) => {
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  let current = '';
  parts.forEach((part) => { current += `/${part}`; directories.add(current); });
  files.set(path, new Uint8Array(Buffer.from(value)));
};

vi.mock("@capacitor/core", () => ({ Capacitor: {
  isNativePlatform: () => false,
  getPlatform: () => platform.value
} }));
vi.mock("@capacitor/preferences", () => ({ Preferences: { get: async () => ({ value: null }), remove: async () => undefined } }));
vi.mock("@capacitor/filesystem", async () => {
  // @ts-expect-error This platform CJS module is exercised directly by the fake wx filesystem.
  const shim = await import("../../../taro-spike-2/src/platform/filesystem.weapp.cjs");
  return shim.default ?? shim;
});
const importDatabase = vi.fn(async (_data: Uint8Array) => undefined);
vi.mock("./database", () => ({
  exportDatabase: () => exportDatabase(),
  getDatabase: () => ({ run: () => undefined }),
  importDatabase: (data: Uint8Array) => importDatabase(data)
}));

const applyDelta = vi.fn();
const readSnapshotMark = vi.fn(() => '2026-09-10T00:00:00.000Z');
const resetDeviceId = vi.fn(() => "new-device");
vi.mock("./sync/schema", () => ({
  ensureSyncSchema: () => undefined,
  resetDeviceId: () => resetDeviceId()
}));

vi.mock("./local-delta", () => ({
  applyDelta: (delta: unknown) => applyDelta(delta),
  collectDelta: () => ({ from: "", to: "", rows: {}, tombstones: [] }),
  currentMark: () => "2026-09-10T00:00:00.000Z",
  deltaRowCount: (delta: { rows?: Record<string, unknown[]>; tombstones?: unknown[] }) =>
    Object.values(delta?.rows ?? {}).reduce((sum, list) => sum + list.length, 0) + (delta?.tombstones?.length ?? 0),
  readSnapshotMark: () => readSnapshotMark(),
  stampSnapshotMark: () => undefined
}));

/**
 * 假 IndexedDB:**第一次**写盘故意慢一拍(50ms),后面的立刻完成。
 * 真实世界里两次写盘的完成顺序本来就不保证跟发起顺序一致 —— 旧的那次晚一点
 * 落地,磁盘上剩下的就是旧版本。
 */
const installIndexedDb = () => {
  const store = new Map<string, unknown>();
  let openedTransactions = 0;
  const objectStore = (queued: Array<() => void>) => ({
    get: (key: string) => {
      const request: Record<string, unknown> = { result: store.get(key) };
      queueMicrotask(() => (request.onsuccess as (() => void) | undefined)?.());
      return request;
    },
    put: (value: unknown, key: string) => { queued.push(() => store.set(key, value)); return {}; },
    delete: (key: string) => { queued.push(() => store.delete(key)); return {}; }
  });
  const db = {
    transaction: () => {
      const queued: Array<() => void> = [];
      const delay = openedTransactions++ === 0 ? 50 : 0;
      const transaction: Record<string, unknown> = { objectStore: () => objectStore(queued) };
      setTimeout(() => {
        for (const apply of queued) apply();
        (transaction.oncomplete as (() => void) | undefined)?.();
      }, delay);
      return transaction;
    },
    close: () => undefined,
    objectStoreNames: { contains: () => true }
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: { open: () => {
      const request: Record<string, unknown> = { result: db };
      queueMicrotask(() => (request.onsuccess as (() => void) | undefined)?.());
      return request;
    } }
  });
  return { store };
};

beforeEach(() => {
  vi.useFakeTimers();
  readSnapshotMark.mockReturnValue('2026-09-10T00:00:00.000Z');
  directories.clear();
  directories.add('/wx-user');
  vi.stubGlobal('wx', fakeWx);
  vi.stubGlobal('navigator', { locks: { request: (_name: string, _options: unknown, callback: (lock: object) => unknown) => Promise.resolve(callback({})) } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  files.clear();
  platform.value = 'web';
  applyDelta.mockReset();
  resetDeviceId.mockReset();
  Reflect.deleteProperty(globalThis as Record<string, unknown>, "indexedDB");
  exportDatabase.mockReset();
  importDatabase.mockClear();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("同时保存", () => {
  it("排队执行,后发起的那次不会被先发起的那次盖回去", async () => {
    const io = installIndexedDb();
    const { saveDatabase } = await import("./storage");

    exportDatabase.mockReturnValueOnce(new Uint8Array([1])); // 旧版本
    const first = saveDatabase();
    exportDatabase.mockReturnValueOnce(new Uint8Array([2])); // 新版本
    const second = saveDatabase();

    await vi.runAllTimersAsync();
    await Promise.all([first, second]);

    // ⚠️ 没有串行队列时,两次写盘共用同一份 tmp/基准,完成顺序一变主文件就从
    // 版本 2 退回版本 1。排队之后「最后发起的那次」一定是最后落盘的那次。
    expect(new Uint8Array(io.store.get("study-database") as ArrayBuffer)).toEqual(new Uint8Array([2]));
    // 而且第二次导出必须发生在第一次写完之后 —— 否则它导的是同一时刻的库。
    expect(exportDatabase).toHaveBeenCalledTimes(2);
  });
});

describe("微信文件存储", () => {
  it("增量只剩 .tmp 那一份时也要回放", async () => {
    platform.value = 'wechat';
    // 写增量的顺序是 write tmp → delete delta → rename tmp→delta。
    // ⚠️ 在 delete 之后、rename 之前被杀掉,磁盘上就是这个样子:
    // **完整的新增量在 tmp 里**,而启动只认 delta 的话它就白写了。
    setFile("/wx-user/masternihongo/nihongo.db", "ZmFrZQ==");
    setFile(
      "/wx-user/masternihongo/nihongo.delta.json.tmp",
      JSON.stringify({ from: "", to: "2099-01-01T00:00:00.000Z", rows: {}, tombstones: [] })
    );

    const { loadDatabase } = await import("./storage");
    expect(await loadDatabase()).toBe(true);
    expect(applyDelta).toHaveBeenCalledTimes(1);
  });

  // 小程序每次常常只用几分钟，碰不到「满 5 分钟整库」那一条，增量会从装机起一路累积、每次冷启动全部重放
  // （2026-09-27 真机：回放 13.4 秒）。回放得多就稍后整库落一次，把增量清掉。
  it("启动回放的增量行数多：稍后整库落盘一次并清掉增量；行数少：不动", async () => {
    platform.value = 'wechat';
    const delta = (rows: number) => JSON.stringify({ from: "", to: "2099-01-01T00:00:00.000Z", rows: { progress: Array.from({ length: rows }, (_, id) => ({ word_id: id })) }, tombstones: [] });
    setFile("/wx-user/masternihongo/nihongo.db", "ZmFrZQ==");
    setFile("/wx-user/masternihongo/nihongo.delta.json", delta(500));
    const { loadDatabase } = await import("./storage");
    expect(await loadDatabase()).toBe(true);
    exportDatabase.mockReturnValue(new Uint8Array([9]));
    expect(exportDatabase).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exportDatabase).toHaveBeenCalledTimes(1);
    expect(Buffer.from(files.get('/wx-user/masternihongo/nihongo.db')!).toString('base64')).toBe('CQ==');
    expect(files.has('/wx-user/masternihongo/nihongo.delta.json')).toBe(false);

    vi.resetModules();
    exportDatabase.mockClear();
    // 新规则也按快照年龄压实；这里明确模拟刚写过整库，保留“小增量不整库导出”的原断言。
    readSnapshotMark.mockReturnValue(new Date(Date.now() - 60 * 60_000).toISOString());
    setFile("/wx-user/masternihongo/nihongo.delta.json", delta(20));
    const small = await import("./storage");
    expect(await small.loadDatabase()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(exportDatabase).not.toHaveBeenCalled();
  });

  it("首装只剩一份打不开的 tmp：改名留着、按没有存档走出厂库；有 main 时仍抛错且文件原样", async () => {
    platform.value = 'wechat';
    importDatabase.mockRejectedValue(new Error('corrupt'));
    setFile('/wx-user/masternihongo/nihongo.db.tmp', 'half');
    const first = await import('./storage');
    // 整库读/导入失败现在也会等待 250 ms 重试，推进假时钟后再检查原来的边界。
    const loading = first.loadDatabase();
    await vi.runAllTimersAsync();
    expect(await loading).toBe(false);
    const names = [...files.keys()];
    expect(names.some((n) => n.endsWith('nihongo.db.tmp'))).toBe(false);
    const broken = names.find((n) => /nihongo\.db\.broken-\d+$/.test(n));
    expect(broken).toBeTruthy();
    expect(Buffer.from(files.get(broken!)!).toString()).toBe('half');

    files.clear();
    vi.resetModules();
    setFile('/wx-user/masternihongo/nihongo.db', 'bad-main');
    setFile('/wx-user/masternihongo/nihongo.db.tmp', 'bad-tmp');
    const second = await import('./storage');
    const failed = expect(second.loadDatabase()).rejects.toBeInstanceOf(second.LocalArchiveUnreadableError);
    await vi.runAllTimersAsync();
    await failed;
    expect([...files.keys()].sort()).toEqual(['/wx-user/masternihongo/nihongo.db', '/wx-user/masternihongo/nihongo.db.tmp']);
    importDatabase.mockReset();
  });

  it("串行保存时保留最后一次数据库", async () => {
    platform.value = 'wechat';
    const { saveDatabase } = await import("./storage");
    exportDatabase.mockReturnValueOnce(new Uint8Array([1]));
    const first = saveDatabase();
    exportDatabase.mockReturnValueOnce(new Uint8Array([2]));
    const second = saveDatabase();

    await Promise.all([first, second]);

    expect(Buffer.from(files.get('/wx-user/masternihongo/nihongo.db')!).toString('base64')).toBe('Ag==');
    expect(exportDatabase).toHaveBeenCalledTimes(2);
  });

  it("迁移原生小程序数据库：新库落盘后删掉旧的三代文件", async () => {
    // 留着旧库的话，「清除数据」之后下次启动会把它重新导回来，还白占 200 MB 上限里的一整份。
    platform.value = 'wechat';
    setFile('/wx-user/shushugo/nihongo.db', 'bGVnYWN5');
    setFile('/wx-user/shushugo/nihongo.db.prev', 'b2xkZXI=');
    const { loadDatabase } = await import("./storage");

    expect(await loadDatabase()).toBe(true);
    expect(Buffer.from(files.get('/wx-user/masternihongo/nihongo.db')!).toString()).toBe('bGVnYWN5');
    expect([...files.keys()].filter(path => path.startsWith('/wx-user/shushugo/'))).toEqual([]);
  });

  it("原生版主文件读不出来时，从 .tmp / .prev 迁", async () => {
    // 原生版写到一半被杀会只剩 tmp / prev。只认主文件的话这位老用户会从出厂库开始。
    platform.value = 'wechat';
    setFile('/wx-user/shushugo/nihongo.db', 'broken');
    setFile('/wx-user/shushugo/nihongo.db.prev', 'good');
    importDatabase.mockImplementation(async (data: Uint8Array) => {
      if (Buffer.from(data).toString() === 'broken') throw new Error('file is not a database');
    });
    const { loadDatabase } = await import("./storage");

    expect(await loadDatabase()).toBe(true);
    expect(Buffer.from(files.get('/wx-user/masternihongo/nihongo.db')!).toString()).toBe('good');
    importDatabase.mockImplementation(async () => undefined);
  });

  it("原生版三代都读不出来：报「存档打不开」，旧文件原样留着", async () => {
    platform.value = 'wechat';
    setFile('/wx-user/shushugo/nihongo.db', 'broken');
    importDatabase.mockImplementation(async () => { throw new Error('file is not a database'); });
    const { LocalArchiveUnreadableError, loadDatabase } = await import("./storage");

    await expect(loadDatabase()).rejects.toBeInstanceOf(LocalArchiveUnreadableError);
    expect(files.has('/wx-user/shushugo/nihongo.db')).toBe(true);
    importDatabase.mockImplementation(async () => undefined);
  });

  it("整库落盘时磁盘上最多同时两整份（200 MB 上限）", async () => {
    platform.value = 'wechat';
    setFile('/wx-user/masternihongo/nihongo.db', 'main');
    setFile('/wx-user/masternihongo/nihongo.db.prev', 'prev');
    let peak = 0;
    const count = () => [...files.keys()].filter(path => /\/masternihongo\/nihongo\.db(\.|$)/.test(path)).length;
    const writeFile = fileManager.writeFile.bind(fileManager);
    vi.spyOn(fileManager, 'writeFile').mockImplementation((options: any) => {
      writeFile(options);
      peak = Math.max(peak, count());
    });
    const { saveDatabase } = await import("./storage");
    exportDatabase.mockReturnValueOnce(new Uint8Array([9]));
    await saveDatabase();

    expect(peak).toBe(2);
    expect(files.get('/wx-user/masternihongo/nihongo.db')).toEqual(new Uint8Array([9]));
    expect(Buffer.from(files.get('/wx-user/masternihongo/nihongo.db.prev')!).toString()).toBe('main');
  });

  it("整库写不下时先清空音频包缓存再重试一次；没东西可腾就照旧报错", async () => {
    platform.value = 'wechat';
    const client = { reclaim: vi.fn(async () => true) };
    (globalThis as any).__shushugoAudioPackClient = client;
    const writeFile = fileManager.writeFile.bind(fileManager);
    let first = true;
    vi.spyOn(fileManager, 'writeFile').mockImplementation((options: any) => {
      if (first) { first = false; return fail(options, 'exceed the storage limit'); }
      writeFile(options);
    });
    const { saveDatabase } = await import("./storage");
    exportDatabase.mockReturnValueOnce(new Uint8Array([5]));
    await saveDatabase();
    expect(client.reclaim).toHaveBeenCalledTimes(1);
    expect(files.get('/wx-user/masternihongo/nihongo.db')).toEqual(new Uint8Array([5]));

    client.reclaim.mockResolvedValue(false);
    vi.spyOn(fileManager, 'writeFile').mockImplementation((options: any) => fail(options, 'exceed the storage limit'));
    exportDatabase.mockReturnValueOnce(new Uint8Array([6]));
    await expect(saveDatabase()).rejects.toBeDefined();
    delete (globalThis as any).__shushugoAudioPackClient;
  });

  it("小程序上的整库恢复点只留最近一份", async () => {
    platform.value = 'wechat';
    setFile('/wx-user/masternihongo/recovery-before-biru-2480-to-775.db', 'old');
    const { saveRecoverySnapshot } = await import("./storage");
    exportDatabase.mockReturnValueOnce(new Uint8Array([7]));
    await saveRecoverySnapshot('before-duplicate-merge');

    expect([...files.keys()].filter(path => path.includes('/recovery-')))
      .toEqual(['/wx-user/masternihongo/recovery-before-duplicate-merge.db']);
  });

  it("整库读写按二进制直通，不经过 base64", async () => {
    // 小程序没有原生 atob / btoa，iOS 又没有 JIT：55 MB 的库绕一圈 base64 读写各要好几秒、
    // 还多占几百 MB（见 storage.ts FILE_BINARY 那段注释）。这里钉住「整库那条路上一次都不转」。
    platform.value = 'wechat';
    const toBase64 = vi.spyOn(fakeWx, 'arrayBufferToBase64');
    const fromBase64 = vi.spyOn(fakeWx, 'base64ToArrayBuffer');
    const bytes = new Uint8Array(4096).map((_, index) => (index * 31) & 255);
    const { saveDatabase } = await import("./storage");
    exportDatabase.mockReturnValueOnce(bytes);
    await saveDatabase();
    expect(files.get('/wx-user/masternihongo/nihongo.db')).toEqual(bytes);

    vi.resetModules();
    const reloaded = await import("./storage");
    expect(await reloaded.loadDatabase()).toBe(true);
    expect(importDatabase).toHaveBeenLastCalledWith(bytes);
    expect(toBase64).not.toHaveBeenCalled();
    expect(fromBase64).not.toHaveBeenCalled();
  });

  it("检查旧库时的 I/O 错误不能当成首次启动", async () => {
    platform.value = 'wechat';
    setFile('/wx-user/shushugo/nihongo.db', 'bGVnYWN5');
    const readdir = fileManager.readdir.bind(fileManager);
    vi.spyOn(fileManager, 'readdir').mockImplementation((options: any) => {
      if (options.dirPath === '/wx-user/shushugo') return options.fail?.({ errMsg: 'operate:fail permission denied' });
      readdir(options);
    });
    const { LocalArchiveUnreadableError, loadDatabase } = await import("./storage");

    await expect(loadDatabase()).rejects.toBeInstanceOf(LocalArchiveUnreadableError);
  });
});

describe("导入整库备份", () => {
  it("换掉本机设备号 —— 否则两台设备会生成一模一样的 sync_uid", async () => {
    installIndexedDb();
    exportDatabase.mockReturnValue(new Uint8Array([1]));
    const { restoreDatabaseBackup } = await import("./storage");

    const restore = restoreDatabaseBackup(new Uint8Array([9]));
    await vi.runAllTimersAsync();
    await restore;

    // ⚠️ 备份里带着导出那台设备的设备号；新 sync_uid 还带随机尾段。
    // 不换的话,两台设备各答一道**不同**的题会撞成同一个 uid,云端按 uid
    // 合并时把后到的那条当重复丢掉 —— 一次静默的、不可逆的丢数据。
    expect(resetDeviceId).toHaveBeenCalled();
  });
});
