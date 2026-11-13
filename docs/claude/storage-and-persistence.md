# 本地存储、落盘与迁移

## 落盘：整库最多 5 分钟一次，中间只写改过的行（2026-09-06）

`local-delta.ts` + `storage.ts`。以前 `scheduleSave` 是 2 秒 debounce 后**整库** export
再写下去 —— 真人节奏下等于每答一张卡就重写 35.9MB：浏览器端占住主线程 100~510ms，
原生端还要先 base64（36MB → 48MB 字符串）再走三代文件轮转。

现在：中间只写「上次整库快照之后改过的行」（实测 **每张卡约 0.9 KB**），
整库最多 5 分钟一次（`FULL_SNAPSHOT_INTERVAL_MS`）。

- **增量是白捡的**：云同步早就给每张用户表加了 `sync_updated_at`（触发器盖章）和
  `sync_tombstones`。这里没有第二套变更追踪，只是换个地方用同一份；回放也用同一套
  `beginSyncApply` 把触发器压住（回放不是新的本地改动，不该重新盖时间戳）。
- **只有一份增量**：每条增量都是「快照之后改过的所有行」，后一条整个盖住前一条 ——
  不需要序号、不需要排序，也不会出现「回放了一半」。
- **水位线写在库里**（`app_state.local_snapshot_mark`，导出前写），所以快照自带
  「我是哪一刻的」，不用另存 mark 文件，也就没有「mark 写成功快照没写成功」的中间态。

⚠️ **一个看着最诱人的方案是错的：把出厂词典拆出去并不解决问题。** 实测 35.95 MB 里
出厂数据（words / grammar_points / archive / kanji_units + 索引）只有 **8.8 MB**，
用户数据 26 MB —— 光 reviews 加它的四个索引就 15.9 MB，stage1_tasks 5.6 MB。
拆完还剩 26 MB，而且只增不减，代价是每个 `words ⋈ progress` 都要跨库。

⚠️ **`words` 表的改动不在增量里**（它没有 `sync_updated_at`）。词单导入（插行）和
「合并重复词条」（删行）**必须自己喊 `requestFullSnapshot()`**，两处都已经喊了；
再加动 words 的路要记得跟上。启动时的种子迁移和 shuffle_rank 回填也写 words，
但它们每次启动都会幂等地再跑一遍，自愈，不用管。

⚠️ **`local_snapshot_mark` 已加进 `DEVICE_LOCAL_STATE_KEYS`，绝不能跨设备同步。**
它说的是「本机磁盘上那份快照停在哪一刻」，拿对端的值当基准去收增量，收出来的行
对不上本机快照，重启后是一份两边拼起来的库。

⚠️ **换库之后第一次落盘一律整库**（`needsFullSnapshot` 里那条 `snapshotDb !== 当前 db`）。
恢复备份、导入、云同步合并都会换掉 db 实例，而磁盘上那份快照还是换之前的。

⚠️ **`clearStorage` 要把增量一起清掉**，否则「清除数据」之后下次启动会把旧增量
回放到刚重建的出厂库上。

- `flushPendingSave`（退到后台 / 页面隐藏）走的也是增量：那一刻页面随时会被杀，
  写几百行比写 36MB 靠谱得多。硬崩溃最多丢到上一次增量为止（2 秒）。
- DEV 下往 `.local/live.db` 镜像整库改成自己带一道 20 秒的闸（`mirrorForDev`）——
  不挡的话每写一次增量都要为了镜像 export 一遍整库。`npm run db` 的数据新鲜度不变。
- 判据在 `local-delta.test.ts`：拿两份真实的库对着比（改 / 删 / 删了又插回来 /
  回放不改时间戳 / 回放幂等 / **中途写不下去要整条回滚**），不看中间结构。

## ⚠️ 落盘的四条不变量（2026-09-10 审查后补齐）

上面那一节讲的是「什么时候写、写多少」。这一节是「写的过程中不许发生什么」。
四条都曾经真的会发生，而且**全部是静默的** —— 没有报错、没有日志，
只有第二天少一段进度。判据在 `storage-durability.test.ts` 和 `local-delta.test.ts`。

### ① 所有落盘走同一条串行队列（`enqueueWrite`）

定时保存、页面隐藏兜底、显式 `saveDatabase()` 三条路都能同时进到写盘流程，
而它们共用 tmp 文件、`pendingSave` 和快照基准。**让旧的那次晚一点完成，
主文件就从新版本退回旧版本。**

⚠️ `persistNow` 里只能调 `saveDatabaseNow`，不能调 `saveDatabase` ——
后者会在自己那格队列里再排一次队，直接死锁。

⚠️ **写盘期间又有改动的话 `pendingSave` 不许清掉**（拿 `localDataRevision` 前后对比）。
清掉的话退到后台时 `flushPendingSave` 会以为没东西要写，那几百毫秒里答的题就没了。

### ② 增量回放是一个事务

`beginSyncApply()` 只是把同步触发器压住，**它不是 BEGIN TRANSACTION**。
没有事务时，中途某一行写不下去会留下一份「放了一半」的库，而启动代码只在
控制台说一句「已按快照那一刻启动」。回放失败的增量会被**原样另存**
（`stashFailedDelta`），不然下一次落盘就把它盖掉，连查都没得查。

### ③ 「有存档但打不开」≠「没有存档」

`loadDatabase` 现在**抛 `LocalArchiveUnreadableError`**，不再返回 false。
返回 false 的那条路是静默毁数据的：`main.tsx` 拿到 false 就加载出厂库，
下一次落盘用的还是同一个 key/文件名 —— 那份可能只是这次读不出来的存档就没了。
现在停在启动画面上问人：**重试 / 导出这份存档 / 明确同意重建**。
原生端三代文件全读不出来时同理（文件原样留在磁盘上）。

⚠️ `storage-unreadable-archive.test.ts` 钉的就是「必须抛，不许返回 false」。

### ④ 原生端启动要读 `nihongo.delta.json.tmp`

写增量的顺序是 write tmp → delete delta → rename tmp→delta。
**在 delete 之后、rename 之前被杀掉，完整的新增量只剩 tmp 那一份**。
只认 delta 等于把它扔了。半份 tmp（writeFile 途中被杀）解析不出 JSON，
由 `replayDeltaRecord` 的 catch 丢掉，所以多读这一个候选是安全的。

### ⑤ 同一时间只有一个标签页能写（2026-09-17 修，2026-09-23 才合进来）

两个标签页各开一份内存库、各写各的增量，后写的那份把先写的整个盖掉 —— Codex 实测
「两页各保存一次，最终只剩第二页的答案」。现在 `storage.ts` 的 `requireBrowserWriter`
用 Web Locks 拿一把排他锁，从读库一直拿到页面关闭；第二个标签页停在「请使用一个学习窗口」。

⚠️ **拿到的锁记在 `globalThis.__shushugoBrowserWriter`，不是模块变量。** Vite 开发时会把
`storage.ts` 原地热替换，新模块实例看不到旧变量，再申请同一把锁会被「自己」挡住，之后每次
保存都失败 —— 而作者就是开着 5173 学习页改代码的。`self-audit-tabs.test.ts` 两条都钉着：
两个标签页（各自的 globalThis）互斥；同一页热替换后继续用原来那把锁。
拿锁**失败**不记住，否则关掉另一个窗口后「在此窗口重试」永远失败。

### ⑥ 对端快照里有本机存不下的表或列，整次合并拒绝（同一批）

Worker 把每次上传当完整备份。本机静默忽略一张新表或一列，下一次上传就把它从云端削掉。
所以 `merge.ts` 的 `assertSnapshotWritable` 在动本机数据之前先检查。三个口子，都踩过：

- `fsrs_*` 列是运行时按需补的（混合学习的汉字卡 / 辨析卡 / 假名卡也有）。检查前**按对端有什么就补什么**，
  不手列实体 —— 9-17 那版只列了单词 / 语法四张表，9-20 加的 `kanji_char_memory` 就被误拒。
- 小程序 0.1.x 的 `reverse_memory` / `kanji_reading_memory` 带旧评分列（`mistake_streak` 等），
  由 `schema.ts` 的 `ensureLegacyMemoryColumns` 补上，合并前也调一次（表可能晚于同步初始化才建）。
- 小程序 0.1.x 自创的 `direction_tasks` / `mode_tasks` / `achievement_unlocked` 在白名单里，丢弃即可。

⚠️ 以后**新加同步表或新列**，发版顺序很重要：先发能收的版本，再让任何一端开始写。
旧版本收到带新列的快照会拒绝同步（提示「请先更新应用」），这是设计如此，不是 bug。

作答流水的 `sync_uid` 新行改成「设备号 : 随机 32 位十六进制」（旧行保持「设备号 : 本机 id」）：
两台设备从同一份存档出发时自增 id 相同，不能再靠它区分事件。

### ⑦ 小程序本地文件合计只有 200 MB（2026-09-26，`taro/main` 的 `37d8d5b`）

微信官方「文件系统」文档：本地用户文件 + 缓存文件合计最多 200 MB，超了 `writeFile` 直接失败
（下载的临时文件另算，不占这个额度）。整库落盘原来的顺序（写 tmp → 删 prev → main 改名 prev → tmp 改名 main）
在写 tmp 那一刻磁盘上有**三整份**：作者 2026-09-26 的库 57 MB，峰值 172 MB。再长一点每次整库快照都会失败，
而失败是静默累积的——增量只涨不清、写盘失败横幅常驻。现在 `saveFileDatabase` 在 wechat 平台上**先删 prev**，
峰值两份（main 在写 tmp 的全程都是完整的，prev 只防 main 读不出来，网页端本来就只存一份）。
⚠️ 别为了「多一代更安全」把顺序改回去；要多留备份，得先算清楚那份库最大会长到多大。

同一批：原生版旧库（`shushugo/nihongo.db` 三代）迁移时三代都试、新库落盘成功后删掉旧文件
（留着的话「清除数据」之后下次启动会把旧库导回来）；小程序上整库恢复点只留最近一份；
分享图写新图前清掉旧的。判据在 `storage-durability.test.ts`（「最多同时两整份」那几条）。

量过的库构成（作者 57 MB，空闲页 0，VACUUM 省不了）：作答流水连 5 个索引约 21 MB、出厂词库 10 MB、
**`grammar_points_archive` 7 MB**（语法种子每重建一次存一整份，作者的库重建过九次）、`stage1_tasks` 连索引约 5 MB。
新用户起步约 15–20 MB。两份的峰值撞 200 MB 大约在库长到 95 MB 时；到那一步之前要么裁
`grammar_points_archive` 的旧代，要么把出厂词库移出用户库文件。

**背词音频按学习日缓存（W26，2026-09-27）**：主页就绪后，按 `stage1_tasks.order_index` 把当天未完成的复习词和新词的单词音频、例句音频逐个下载到
`wx.env.USER_DATA_PATH/audio/<学习日>/…`，每个文件之间用 `setTimeout` 让出主线程；播放先查本地文件，缺失或写盘失败就直接播云地址。
每日计划重排和加餐会补入新增词。学习日切换时删除旧日期目录，所以这份缓存始终只占当天的磁盘空间；按单词约 3 KB、例句约 14 KB 估算，
100 词约 1.7 MB，按约 2 MB 计入本地 200 MB 上限。网页端音频仍使用现有包内文件 / 浏览器缓存，不执行这份小程序预下载队列。

吉祥物皮肤按需缓存在 `USER_DATA_PATH/skins/`，整套压缩图约 1 MB，也计入本地 200 MB 上限。

> **2026-10-13 增补（发布前对照 V2；取代上面「按学习日缓存、约 2 MB」的预算）**：背词音频已改成音频包缓存
> （`audio-pack-cache.ts`，LRU 上限 80 MiB，目录 `USER_DATA_PATH/audio-packs/`），不再按学习日、也不再是 2 MB。
> 同一块 200 MB 里现在最多同时住着：两整份库（写 tmp 的峰值）+ 音频包 80 MiB + 皮肤约 1 MB。作者 09-26 的库 57 MB 时
> 2×57 + 84 + 1 ≈ 199 MB，已经贴着上限；安全线从「库约 95 MB」降到约 55 MB。
> **让位方向必须是库赢**：音频一侧写入撞配额时自己淘汰最旧的包再试（原有）；整库一侧写 tmp 失败时，`saveFileDatabase`
> 先调 `globalThis.__shushugoAudioPackClient.reclaim()` 把音频缓存清空（含今天受保护的包）再重试一次——库不可重建，
> 音频随时能重下（正常用户一天约 4 MiB）。不判断错误文字（平台本地化）；没东西可腾就照旧抛错、写盘失败横幅照旧。
> 判据：`storage-durability.test.ts`「整库写不下时先清空音频包缓存」、`audio-pack-cache.test.ts` 的 `reclaim`。
> ⚠️ 别把 80 MiB 当成独占保证，也别删掉 `reclaim` 这条路；还没用作者的真实库量过（库 + 缓存都满时整库快照能否落盘），上线前要真机量一次。

### ⑧ 增量不能无限攒：小程序冷启动曾在回放上花 13.4 秒（2026-09-27）

iPhone 小程序真机计时：冷启动 14 秒，其中「增量回放」13.4 秒，其余各段加起来不到半秒。两层原因：
- **整库快照要「这次打开之后满 5 分钟再写盘」才触发**，小程序每次常只用几分钟 → 增量从装机起一路累积（起点水平一次写上千行），
  每次冷启动全部重放。现在 `loadDatabase` 回放超过 300 行就在 8 秒后整库落一次（`compactIfLarge`，`notifyCloud: false`，
  不算本地改动、不触发云同步），把增量清掉；小程序的 `deltaRowLimit()` 也从 20,000 收到 2,000。
- **回放每行两句 `db.run(sql, params)`，每次都重新 prepare**，解析 SQL 在解释执行的 wasm 里是毫秒级。`applyDelta` 改成按 SQL 文本
  缓存 prepared statement（Node：3000 行 158 → 27 ms，8000 行 484 → 69 ms），语句、顺序、事务边界都没变。
- ⚠️ 别把压实改成 `requestFullSnapshot()` + `scheduleSave()`：`markSnapshotLoaded()` 紧接着会把 `snapshotDb` 设回来，请求就丢了；
  而且那样会抬 revision、触发一次云同步。判据在 `storage-durability.test.ts`「启动回放的增量行数多」。
- 同类问题还可能在云同步合并（`sync/merge.ts`）里：它也是逐行 `db.run`。真机上登录后第一次同步很慢时先查这里。

2026-10-09 iPhone 镜像补验：从微信菜单重新进入小程序时，画面短暂显示「正在载入学习数据…」，随后首页可用，学习计划显示 45 词、新词 5/50、复习 0/0；另一次从最近使用的小程序入口恢复到同一首页。镜像自动化的截图等待不能作为原屏启动计时，也没有与 2026-09-27 的 14 秒基准同条件复测。

### ⑨ 结构指纹不进增量；指纹对上了也要确认同步列真在（2026-09-30）

`runtime_schema_user_ddl` / `runtime_schema_sync_ddl` 是「这份库已经跑过哪一版建表」的指纹，存在 `app_state`。
它们原来会跟着每 2 秒一次的增量走，而建表 / 加列只有整库快照（最多 5 分钟一次）带得走。于是：
带新表的版本第一次启动后 5 分钟内关页面 → 下次 = 旧快照（没有新表）+ 增量回放出来的**新指纹** → 指纹说「已是最新」、建表被跳过 →
新表之后被模块自己懒建出来、没有同步列 → 同步指纹也被存下 → 再下一次启动 `backfillMissingSyncMetadata` 撞上
`no such column: sync_updated_at`，**整个 App 停在「本地词库读取失败」**（开口练习预览里实测到，作者 5173 每次合并带新表的代码都可能碰上）。

- `collectDelta` 不收 `runtime_schema_*`（`SCHEMA_FINGERPRINT_FILTER`）：指纹只跟整库快照走。
- `ensureSyncSchema` 指纹对上了也用一条查询确认同步表都有 `sync_updated_at`，缺了重跑结构，不在回填里抛错。
- ⚠️ **同步表别在模块里自己 `CREATE TABLE`**，只写进 `local-schema.sql`（`ensureKanjiCharTables` / `ensureConfusionCardTables`
  还留着那种兜底 DDL，有上面两条护着不会再出事，但别照抄）。
- 判据在 `local-delta.test.ts` 那两条（去掉修复都会红）。
- 代价：带新表的版本第一次启动后、整库快照写下去之前，新表里的改动在增量回放时会被跳过（回放早于建表），最多丢一次启动后几分钟的那几行。
- **运行时加的列同理**（2026-10-01）：`ensureFsrsColumns` 给 talk / 汉字卡 / 连线卡补的 `fsrs_*` 列只有整库快照带得走，
  回放增量时原来按「快照里有的列」过滤，加列之后写的值被静默丢掉（实测：开口练习答对的卡重启后 FSRS 清零）。
  现在 `applyDelta` 先把增量里出现、快照里没有的列 `ALTER TABLE ADD COLUMN` 补上（增量只可能是本机写的，列名可信）。
  判据在 `local-delta.test.ts`「快照之后运行时加的列」。

### ⚠️ 内容迁移必须喊 `persistContentSoon()`，不是 `persistSoon()`

内容迁移改的是 `words` / `grammar_points` / `dictionary_entries` 这些
**不带 `sync_updated_at`、因而不进增量**的表，而它写下的版本号在 `app_state`，
那张表是进增量的。用普通 `persistSoon` 的话，离下一次整库还有几分钟时重启，
拿到的就是**旧内容 + 新版本号** —— 而迁移的入口判断是「版本号相等就返回」，
于是这台设备的内容永远停在旧版，每次启动都在同一个相等判断上早退。
**「反正每次启动幂等重跑」在这里不成立，版本门控把重跑挡住了。**
判据在 `seed-migrations.test.ts`（清空版本戳跑一遍，断言 `requestFullSnapshot` 被调用）。

### ⚠️ 导入整库备份必须换设备号（`restoreDatabaseBackup`）

作答流水的跨端身份 `sync_uid` = `设备号 : 本机自增 id`。备份里带着导出那台设备的
设备号，不换掉的话，两台设备从同一份备份出发、各自答一道**不同**的题，
会生成一模一样的 uid —— 云端按 uid 合并时把两次不同的作答当成同一件事，
后到的那条直接丢掉。`resetDeviceId()` 早就写好了，只是**从来没有调用方**。

⚠️ 只有「用户主动导入整库备份」这一条路换号。普通启动恢复每次换号的话，
每次重启都是一台新设备，墓碑和 append 表的来源全乱。

### ⚠️ `importDatabase` 换库之后要关掉旧实例

一个整库就是几十 MB 的 WASM 堆，恢复几次备份就叠几份；校验不过的那份也要关。
关的只有「已经不可能再从 `getDatabase()` 拿到」的那一个。

## ⚠️ 写盘失败的提示挂在常驻层（`App.tsx` 的 `PersistenceBanner`，2026-09-10）

`PERSISTENCE_ERROR_EVENT` 以前只有 `GrammarHighlightProvider` 在听，而那个 Provider
只包着语法页和详情页 —— **在单词学习页写盘失败时，除了控制台一行 error 之外
什么都不会发生**，用户会接着答几十张卡，以为都记下了。

配套加了 `PERSISTENCE_OK_EVENT`（只有真出过错才派，平时每 2 秒一次的成功不广播），
所以自动重试成功之后横幅会自己消失。

**故意不做「正在保存」那一档**：正常节奏下每 2 秒就有一次写入，
一个每两秒闪一下的指示器只是噪音。要说的只有「没存下去」和「又好了」。

## 老库重复词条：先搬记录，再删行

同一个词录了两遍的行，判据一直在 `confusion-groups` 的 `duplicateMergeTargets()`
（原来只吐一个 id 集合，现在连「并到谁」一起吐；辨析过滤和合并迁移共用这一份）。

**去重当年刻意没做数据迁移**，因为直接删行会连带删掉挂在那行上的学习记录。代价是这些行
还躺在词库和新词池里：用户学到 25 次的 一昨日 旁边有一行从没出现过的 おととい 写着「未学」，
而且迟早被当新词教一遍 —— 实测用户库里 77 对两行都学过了。

`duplicate-merge.ts` 把这件事做完：`mergeWordInto`（从 ビル 那次一次性迁移里抽出来的）
逐表把流水、便签、收藏、三个方向的记忆、当天任务挂到存活的那行，然后删词条行。

- **reviews 必须先删后插，不能 UPDATE word_id。** 它的同步身份是 (word_id, created_at, direction)，
  UPDATE 不写墓碑 → 旧身份在别的设备上原样留着，同步回来就多出一份。删触发墓碑杀掉旧身份。
- 删行**必须**走同步触发器留墓碑，否则另一台设备把重复行复活（`words` 表本身不同步，
  但它的 progress 行同步；墓碑没了 `ensureProgressInitialized` 会重新长出来）。
- 三个方向的长期记忆各自按 seen_count 多的一行取胜（沿用 ビル 那次的口径），
  不做加总 —— stability/difficulty 不是能相加的量。
- 入口在首页「进度维护」里，**手动触发 + 二次确认 + 先存整库恢复点**
  （`saveRecoverySnapshot("before-duplicate-merge")`，浏览器端落在 IndexedDB 的
  `recovery-before-duplicate-merge` 键上）。删行不可逆，不做成开机自动迁移。
- 实测用户库：11,056 → 10,858 行，搬走 1,651 条作答，**作答总数 35,767 一条没变**，
  新词池里少了 120 个幽灵行。`duplicate-merge.test.ts` 盯的就是这几条
  （跑真实库：`MERGE_DB=../../.local/live.db npx vitest run src/lib/duplicate-merge.test.ts`）。

### ⚠️ 它从上线起一次都没成功过（2026-08-23 查明并修复）

用户报告「メモ 在词库里写着未学，但我肯定学过很多次」。查下来 メモ 有两行：
`memo|メモ`(#839，N5) 和 `メモ|メモ`(#2429)，学过 11 次的记录全在 #2429 上，#839 一直显示未学。
判据本身没问题（`duplicateMergeTargets()` 认得这一对），**是合并每次都在同一行上回滚**：

`reviews` 里有 1 条（36,759 条中的 メールアドレス 2026-08-02）`sync_uid IS NULL`。删它时
delete 触发器算出 `row_key = NULL`，撞 `sync_tombstones.row_key` 的 NOT NULL 约束，
**把整个批量迁移的事务掀翻**。所以点多少次都没用，而且报错埋在事务里不显眼。

NULL 是怎么来的：uid 回填原来写在 `!columns.has(SYNC_UID_COL)` 分支里，**只在第一次加列
那一次跑**。而 insert 触发器补 uid 的前提是 `applying_remote` 没开 —— 云端合并全程开着它，
于是从对端合并进来、自己又没带 uid 的行永远补不上。

两处都修了（`sync/schema.ts`，回归测试在 `schema.test.ts`）：
1. **uid 回填改成每次启动都跑**，不再只跑一次；
2. **delete 触发器加守卫**：`row_key` 算不出来（某列 NULL）就跳过墓碑，而不是抛错。
   没有同步身份的行本来就不可能被对端按键复活，跳过是安全的；抛错则会掀翻调用方。

修完在用户真实库上试跑：11,056 → 10,858（−198），**36,765 条作答一条没变**，
known_forever 322 → 287，墓碑 515 → 4,672。メモ 的 11 次记录和 FSRS 状态（due 2026-08-30、
lapses 1）正确落到 #839 上，用户当天误标的「熟知」被真实状态覆盖掉。
**198 行里有 18 行是「被标了熟知、但真正学过的是另一行」** —— 这个误导一直在发生，不止 メモ 一个。

注：两行都学过的 94 对**不加总 seen_count**（按 seen 多的一行整行取胜，沿用 ビル 那次的口径），
所以合并后 seen_count 合计会掉 461，而 reviews 一条不少。这是有意的 —— stability/difficulty 不是能相加的量。

## 2026-11-06 T3：出厂库的内容标记先验真，再免首装重放

**问题与边界。** `e8a3569d` 的出厂库已有 JLPT seed / metadata / 级别覆盖、词典补充和振假名五个当前版本戳，
却没有 `content_marker_repair`。首次 `ensureSeedData` 会按旧同步事故的修复规则清掉这些戳，重复运行已经烧好的迁移。
这次只在制库阶段认证出厂内容；`study-core.ts` 的 `repairSyncedContentMarkers`、旧词合并、内容迁移入口没有改动。
固定搭配 790 条和假名读音修复原本没有对应的出厂完成标记，仍走现行迁移，不能顺手给它们盖「已完成」。

**打标判据。** `scripts/factory-db-runtime.mjs` 仅供 Node 制库/校验使用，以已安装的 esbuild 加载现行 TS，
只替换数据库实例与落盘入口；同步、迁移和 FSRS 本体使用生产代码。五个版本常量和 repair 常量从构建时的源码导出，
不为构建工具向生产模块增加导出，也不抄第二套迁移 SQL。`bake-seed-db.mjs` 在写 repair 之前必须同时满足：

1. 泄漏守卫确认没有用户进度、流水、同步设备、墓碑或未许可状态；仍不允许拿真实存档制库。
2. 五个版本戳等于现行常量，10,609 条 seed 中的每个词形＋读音都存在（含 10,599 个不同身份）。
   不能只依赖运行时的「总量超过一万就不补词」捷径，否则删掉一词仍可能被错误认证。
3. 在一次性内存副本清掉五个戳，调用现行词典、JLPT、级别、振假名迁移；
   `words`、`grammar_points`、`dictionary_entries` 的**全部列、全部行**与原库完全相同。
4. 三组 FSRS 列已存在，类型与生产定义相符，允许 NULL、没有默认记忆状态，用户表仍没有行。

发布校验再次执行同样的内容重放与 FSRS 检查，并要求当前 repair 标记。
错戳、错误词性/语法分词/词典释义、缺失种子词、缺 FSRS 列或非空默认状态均有反例测试，
`npm test` 会先运行 `node --test scripts/factory-db-checks.mjs`。不能为了免重放而削掉这些校验。
`legacy_biru_merge_version` 只预留**空字符串**：原 repair 无条件写过这个空哨兵，保留它使最终状态行也一致；
发布校验拒绝非空值，不宣称老库的合并已经执行。

**只预建结构。** 使用 `ensureUserTables` 建空表和同类列/索引，再用 `ensureFsrsColumns` 建
`progress`、`kanji_reading_memory`、`grammar_progress` 的八列。没有运行同步初始化、生成设备号、
预填学习占位或随机 shuffle_rank。制库期间产生的 `runtime_schema_user_ddl` / `runtime_schema_sync_ddl` 必须删掉：
结构指纹含函数 `toString()`，Node 构建与 Web/Taro 编译后的函数文本不保证一致，不能把 Node 的指纹烧给设备当早退依据。
运行时缺词补行、旧表加列、FSRS 历史回填、`withoutSyncStamp` 和 `persistContentSoon` 全部保留。

**结果对照与可复现入口。** `tmp/perf/seed-before.db` 是修改前 `e8a3569d` 的出厂字节，
SHA-256 `29520124897ff9e9a4784d8832ec24fe33ec6a4dd3445d1f89fc12139a19eb80`。
在仓库根目录运行 `node tmp/perf/seed-bake-bench.mjs`：使用同一 sql.js/WASM，每次新建业务模块图、数据库和偏好，
固定 JS 时钟/随机种子，禁用 fetch 与真实落盘，依次调用 `ensureSeedData`、`ensureProgressInitialized`、
进度总览、内容 loader、首页 stats 的所有惰性字段、备考状态和升级提示。
首装两边均为 **11,709 词、66 张表**；`before.dump` / `after.dump` 及首页 JSON 的 `cmp` 均为 exit 0。
旧库另外插入已有进度、两条历史、语法进度、便签和错误内容，重开后修复内容/加列/回填 FSRS，记录保留，升级 dump 亦 exit 0。
默认测试另从新库去掉 repair 与 FSRS 列重建旧结构，保证这条兼容路径继续可执行。

规范化**不排除整张表**：所有表按名字、列名排序，行按 JSON 排序；`sqlite_master` 保留表/索引/触发器定义，
只统一空白、简单标识符引号和 CREATE TABLE 顶层列/约束的物理排列，复合键内部顺序与字符串常量保留。
排除清单同时写在 `seed-bake-results.json.exclusions`：

- `words.shuffle_rank`；`stage1_tasks.word_id / order_index`（设计上由 SQLite RANDOM 选择，仍保留日期、任务类型、行数）。
- `created_at / updated_at / deleted_at / sync_updated_at` 统一为时间占位，包括 NULL；
  `sync_uid / sync_origin_device / origin_device / device_id`、`sync_device.id` 和文本中的 UUID 统一为身份占位。
- 仅排除新增的 `app_state.content_marker_repair` 行。空的旧词修复哨兵是实际保留，未在对照里隐藏。
- FSRS 状态、稳定性、难度、due、last_review、计数、所有内容和其余迁移状态都参与比较。
  普通单词/语法空占位的同步时间戳还在规范化**之前**单独断言 NULL；真实快照合并回归另验云端进度能赢，不能靠抹时间掩盖盖章错误。

**本机实测，不混用旧报告。** 两个模型都预热两组、保留七组，交替执行旧/新库；无逐 SQL 钩子，计时不含构建、开库、网络、React 或落盘。
`node tmp/perf/seed-bake-node.mjs` 使用原审计的 Vitest Node 模块重置法，日志/原始样本为 `seed-bake-node.log` / `seed-bake-node-results.json`：

| Node 中位数 ms | 改前 | 改后 |
| --- | ---: | ---: |
| ensureSeedData | 588.711 | 138.403 |
| initProgress | 85.302 | 29.417 |
| 两步逐轮合计再取中位数 | 674.995 | 166.006 |
| 包含首页数据的逐轮合计 | 978.923 | 446.929 |

两步净省 **508.989 ms（75.4%）**，本机这次没有达到任务要求的绝对 **800 ms**；脚本保留 `>=800` 断言并退出失败，未改阈值。
原报告 `1,299.93→282.61 ms` 是另一轮实测，不能写成当前验收通过。预打包 CJS 快速模型另得
ensureSeedData `492.265→99.400`、initProgress `57.438→20.339`、逐轮合计 `549.778→119.790 ms`，只作独立一致性/诊断，
它把模块解析提前到计时之外，不能和 Vitest 模型混算或拿更好数字替换。

**这次的夹具坑。** 出厂库预建后，「无条件 ALTER 方向/FSRS/档位列」「无条件 CREATE talk_reviews」和
「直接断言某用户表不存在」都不再能模拟旧库。对应测试只更新准备数据：删除重复建列，或者先明确 DROP 目标表/列再重开模拟旧备份；
保留原来的进度、合并、加列、失败回滚断言。Node 内建测试脚本命名为 `factory-db-checks.mjs`，
不要命名成 `*.test.mjs`：否则 Vitest 默认会再次收集它，报 `No test suite found`。

### 2026-11-07 续验：当前字节的新进程对照通过，历史口径不混算

上面的 11-06 数字和未达标记录保留为历史。续做时重新执行 bake、汉字索引生成及全部 Web prebuild，
当前出厂库为 **12,226,560 B**，SHA-256
`b3e303b3adf95a1020a9171a3a03274aa0caa56b8e5d931a738ca452c731af6b`；iOS 副本逐字节相同。
`tmp/perf/seed-bake-cold.mjs` 是本次新进程验收入口，在仓库根目录执行：

```bash
node tmp/perf/seed-bake-cold.mjs > tmp/perf/seed-bake-cold.log 2>&1
```

脚本先校验旧库摘要确为当前 HEAD `e8a3569d` 的原始出厂字节，再用已安装的 esbuild 编译两臂。
使用 split ESM 保留真正的动态 import；每一臂、每一次都起全新 Node v24.16.0 进程，
初始静态入口 import、WASM 初始化、读库和构造放在计时外，`ensureSeedData` 内的动态内容 import 仍在计时内。
不设置 CPU/V8 减速参数、不装逐 SQL 钩子、不运行网络或真实落盘；JS 时钟和随机种子固定，SQLite RANDOM 不固定。
先两组预热，再交替执行七组旧/新库，各阶段单独计时，合计从每轮实际起止时间计算后取中位数。
这与上面的「同进程 Vitest 重置模块」及「预打包 CJS」是三种口径，不能把它们的各阶段数字拼接。

| 新进程 Node 中位数 ms | 改前 | 改后 |
| --- | ---: | ---: |
| ensureSeedData | 1898.322 | 444.276 |
| initProgress | 191.306 | 75.626 |
| 两步逐轮合计 | 2076.026 | 519.903 |
| 包含首页数据的逐轮合计 | 2843.644 | 1243.104 |

本次两步净省 **1556.123 ms（75.0%）**，脚本原有 `>=800` 断言通过、exit 0；
逐轮、方法、源库摘要和排除清单保存在 `seed-bake-cold-results.json`，cmp 输出在同名 `.log`。
11-06 同一新进程脚本曾得 **1028.385→327.766 ms，省 700.619 ms**；历史 Vitest/CJS 口径也未达绝对门槛。
因此绝对毫秒受宿主状态和加载口径影响，本次通过不能解释成任意负载、任意设备都保证省 800 ms。
没有反复重跑本次新进程样本挑绿灯，也没有以构建负载或人为等待放大基线；这次测量在构建结束后串行执行。
未测 Safari、WKWebView、真实磁盘/网络、React 渲染或小程序真机等待时间。

**结果与老存档证据。** 两臂均执行真实 `ensureSeedData`、进度初始化及首页数据入口，
最终均为 **11,709 词 / 66 张表**。首装全库规范化 dump SHA-256 两边同为
`b9f5065599f2876bd10ba8bbb9cc377a05d041be1d269e8b81f787391dc9159b`；
`cold-before.dump` / `cold-after.dump` 以及首页 JSON 的 `cmp` 均 exit 0。
排除项完全沿用上节清单，没有为本次结果新增忽略列或整表排除。

旧存档从**修改前真实出厂字节**加已有单词进度、两条流水、语法进度、便签以及故意写坏的词义/词性/sense_key，
导出后分别交给 HEAD 与当前生产代码（仅变化的 `sync/tables.ts` 在旧臂从 Git 读取；脚本断言生产 diff 清单）。
两边均修复内容、补 FSRS 列并回填历史，原进度/流水/语法记录/便签保留；普通/语法新占位的同步时间戳仍为空。
升级 dump 两边同为 `ee3e1de7c88483494ccaaac9e607c160d3f614d1b588f29cd79d91b3da8c60c7`，
`cold-upgrade-before.dump` / `cold-upgrade-after.dump` 及对应首页 JSON 的 `cmp` 均 exit 0。
上节 CJS 脚本的两次旧存档运行只是同一实现的确定性检查；**HEAD/当前行为不变**由这里的新进程两臂对照证明。

**全量测试。** 实际运行 `cd frontend && npm test`：Node 制库校验 4 项通过；
Vitest **190 文件 / 1607 项通过**，另 5 文件、30 项跳过、1 项 todo；唯一失败是 brief 已说明的
`fsrs-store.test.ts:204` 顽固词测试全量负载下 5 秒超时（该次 6939 ms）。未改这个测试、超时或学习算法。
续验把错误版本戳的反例扩至全部五个已认证键，重新跑 `node --test scripts/factory-db-checks.mjs`，4 项仍全部通过。
原生小程序夹具、32 个脚本和 Taro 构建的证据边界见小程序/发布专题同日 T3 节。


## ⚠️ 小程序启动失败页必须给「重试」，不许让用户只能删小程序（2026-11-09）

**起因**：2026-11-09 微信小程序用户学习数据全丢。事故预演发现：小程序启动时 `ensureDatabase` 一旦失败（存档读不出抛 `LocalArchiveUnreadableError`、首装出厂库下载失败、升级后分包 / 迁移加载失败），
`WeappPage.tsx` 以前只渲染一行原始报错文字，没有任何按钮。用户唯一能做的是删小程序重装，而那会清空本机全部学习记录。网页版在 `main.tsx` 有恢复界面，小程序没有。

**现在**：失败页标题「没能打开学习记录」，说明记录还在、不要删小程序，按钮「重试」「复制错误信息」。
重试 = 清 error、`retry` 计数 +1 让启动 `useEffect` 整套重跑（`ensureDatabase` 出错时已把 `opening` 置空，可重入；`loadShell` 失败也会清缓存）。不放吉祥物图（WeappPage 在主包，余量只有几 KB）。**以后任何启动期失败路径都不许退回「只有一行字」。**

**`loadFileDatabase` 的两条判据（别改混）**：
1. main 或 prev 任何一个存在、全都打不开 → 仍抛 `LocalArchiveUnreadableError`，文件原样留着，不自动重建。这条不许放宽。
2. 目录里**只有** tmp（没有 main 也没有 prev）且打不开 → 把 tmp **改名**为 `nihongo.db.broken-<时间戳>`（不删），按「没有存档」返回 false，走出厂库。
   为什么成立：`saveFileDatabase` 的顺序是 写 tmp → main 改名 prev → tmp 改名 main。有过存档的用户，写 tmp 全程 main 在，main→prev 改名后 prev 在，所以「只有 tmp」不可能是用户存档，
   只可能是首次装机那次整库写盘（还没有 main）在写 tmp 时被杀掉留下的半截文件。若仍抛错，这种用户永远卡在失败页。
   测试：`storage-durability.test.ts`「首装只剩一份打不开的 tmp」。

## ⚠️ 增量文件不许被静默丢掉（2026-11-12 线上丢数据）

**已经核实的事故事实。** 一位微信小程序用户的云快照表明：2026-10-18 装机后一直使用同一份本机库，
设备号与 `first_study_day` 均未变化；10-18 至 11-08 的学习记录没有一行，也没有相应删除墓碑。
11-08 早上应用回到了装机时的空快照，再次弹出首次设定。这证明整段记录没有进入最终存档，
不是一次正常的逐行删除；这些事实不能单独区分下面四条故障中的哪一条在该设备上发生。

**为什么短会话尤其危险。** 整库原来只在本次会话超过五分钟、微信增量超过 2,000 行，
或启动回放超过 300 行时重写。每天只打开几分钟的人，主存档可能一直停在装机那天，
数周进度只压在 `masternihongo/nihongo.delta.json`。增量写入沿用 tmp → 删除旧 delta → 改名，
所以启动时不认领旧增量，下一次保存就会永久覆盖它。上文旧记录中「坏增量丢掉」及
「缺表最多丢几行」是当时的已知缺陷，现行判据以本节为准，不能继续沿用这些容忍。

四条路径及现行修法：

1. **读失败被当成不存在。** 原生/iOS/微信端先成功枚举根目录与 `masternihongo`，
   只有明确没有 delta 和 delta.tmp 才返回没有增量；目录枚举和已有文件的读取都最多尝试三次，
   相邻尝试间隔 250 ms。main 与 tmp 两份都检查，不能读到 main 就漏掉可能更新的 tmp。
   ⚠️ 但 **tmp 解析不了、正式那份解析得了时，tmp 不算事故**：「写 tmp → 删 delta → 改名」途中被杀留下半截 tmp 是正常残留，
   照旧只用正式那份、不保全不亮横幅（把它当解析失败会让好的那份也不回放）。只剩 tmp 且解析不了才按失败处理。
   三次仍失败就改名保全、按快照继续启动，设置 `recoveryFailed` 并复用常驻持久化横幅，不无限等待。
   枚举也失败时不能假定文件不存在；保全无法完成时每次保存先重试保全，仍不成功就**只写整库、不删也不覆盖那份增量**（见下面「保全失败不许堵死保存」）。
2. **`to <= local_snapshot_mark` 直接跳过。** 这可能是已入快照的旧增量，也可能来自系统时钟回拨。
   仍不直接用它覆盖快照；只要里面有行，就把原件保全，建表后按下面的保守合并规则救回。
   这条路**不亮横幅、不报 `delta-lost`**：最常见的成因是「整库写完、删增量之前被杀」，内容已在快照里，不是事故；
   两种成因分不出来，所以统一保全 + 只补不盖地并一次，真补回了行才报 `delta-rescued rows=N`。
   同一次启动里「过期的正式增量 + 新的 tmp」并存时，新的照常回放，过期的安静保全（逐份判断，不是一份过期就全部不放）。
   JSON/结构解析失败也同样保全，不能拿一次成功保存充当「此前已经完整恢复」。
3. **apply 抛错后固定另存名覆盖。** 回放继续使用同步触发器抑制和单个 SQLite 事务，失败整条回滚。
   另存改为直接 rename，不再依赖先把坏文件读成功；每份使用不同的时间戳名，第二次失败不能覆盖第一次。
   rename 自身失败时原件留在原处，所有后续保存先重试这道保护；保护仍失败时见下面「保全失败不许堵死保存」。
4. **快照没有的表被整表跳过。** `applyDelta` 返回尚未应用的行/墓碑；`storage.ts` 留住它们及所属数据库。
   Web/iOS 的 `bootWithDatabase` 与微信的 `ensureDatabase` 都在 `ensureSyncSchema()` 后
   `await replayDeferredDelta()`。延后行未成功应用时，`needsFullSnapshot()` 必须为真；中途发生保存，
   先把原增量改名保全再存整库，不能用不含延后行的新 JSON 覆盖旧件。建表后仍有不支持的表，
   或数据库实例已经更换，原件按失败路径保全并提示，不能静默跳过。补放成功后的第一次保存仍强制整库。

**所有未完整回放的原件先保全。** 原生文件名为 `masternihongo/nihongo.delta.failed-<毫秒时间戳>.json`，
delta 和 delta.tmp 各占一个独立名字；同毫秒或时钟回拨时按已有名字继续递增，避免覆盖。
浏览器用同一 IndexedDB store 中的 `recovery-failed-delta-<时间戳>`，在单个事务里 add 新 key、删除旧 key。
最多保留五份新 failed，超出按文件名时间戳删除最旧的；
旧固定名 `nihongo.delta.failed.json` / `recovery-failed-delta` 不参与裁剪，也不能被新失败改写。
`recovered` 是救回凭据，不参加 failed 的五份裁剪；用户主动 `clearStorage()` 才把这些增量另存和凭据一起清除。
已有 `saveDeltaRecord` / `removeDeltaRecord` 的写入、删除含义不变，安全检查放在调用它们之前。
即使整库文件已完全不在、准备加载出厂库，也须先保全仍在的增量，不能让首次整库保存把它删掉。
原生小程序旧库、Preferences 旧库的迁移路径同样在加载后认领尚在的增量。

**建表后的历史救回。** 正常启动只检查目录/key 中有没有旧固定或新 failed；存在时才异步加载
`delta-rescue.ts`（`webpackMode: "lazy", webpackChunkName: "lazy/delta-rescue"`）。
storage/local-delta 在微信主包，主包上限仍是 **1,900,000 B**；不能让只在故障用户上执行的合并、
文件裁剪和 FSRS 重放依赖挤进正常启动主包。失败保全、清除另存也复用这份异步模块；
诊断在 storage 沿现有反馈模块发送，避免在另一个包复制带候选队列的反馈模块。

每个文件的全部合并在一次 `beginSyncApply()` 和单个事务内完成，事务中没有 await：

- `strategy === "append"` 按 `sync_uid` 不存在才插入；已有流水原样保留。
  无 uid 的旧流水复用 `applyDelta` 的「来源设备（缺失为 legacy）:旧 id」稳定兜底键。
  插入时不沿用非身份自增 id，避免旧 id 撞掉新流水或集合中的另一行。
- 其他表按登记的主键补缺；同主键已存在，只在另存行的 `sync_updated_at` **严格更新**时替换。
  以解析后的时刻比较，兼容 Z/时区偏移；同时间、无有效时间戳的旧行都不盖现有行。
  本机快照水位线和 `runtime_schema_*` 结构指纹不能从历史文件恢复到当前库。
- **另存文件里的墓碑一律不回放**，避免旧删除删掉后来重新学过的记录。
  反过来也不许复活：要补的行在当前库里不存在、而 `sync_tombstones` 里有同表同键且 `deleted_at >= 该行 sync_updated_at` 的墓碑，
  说明这行写下之后用户又删了它（撤销的作答、取消的收藏、答完清掉的队列），跳过；删除之后重新写下的（行比墓碑新）照常补回。
  未支持的非空表、约束错误及任何派生计算失败，都让这份文件回滚并保持原名，下次启动再试。
- 汉字词卡、单字卡、疑难辨析、假名、开口练习的派生状态复用已有流水重放函数；
  只处理本次补入流水涉及的键，并保住更晚的检查点；假名无按键入口，额外保住无关行。
  先验节奏、学习用时汇总和自定义词物化也复用既有实现。
  未找到单词正/反/读音、语法、拼写的公开通用历史重放入口，因此只按上述规则补流水和检查点，
  不在本修复中另造 FSRS 算法；这些类别缺失且无法从另存行找回的检查点仍属恢复边界。
  单词现有 `backfillFsrsFromHistory()` 是带全库一次性标记且自行开事务的旧迁移，不能嵌进救回事务或清标重跑。
  开口练习的隔离守卫只为 `delta-rescue.ts` 增加精确路径例外，并断言只能异步引用 `talk/schedule`；
  Taro 重放依赖仍落在 `study/delta-talk`，不在 lazy 包复制另一份开口状态。

**先确保持久化，再确认 recovered。** 合并后强制 `saveDatabase({ notifyCloud: false })` 整库保存，
成功后把文件改名为 `…recovered-<时间戳>.json`（浏览器为对应 recovered key），不删除正文，
再 `notifyProgressUpdated()`。如果先改 recovered、后保存，中间被杀或保存失败时，下次启动就找不到待救回入口。
反过来即使保存后改名失败，原 failed 还在，按 uid/主键合并可安全重试。recovered 不再参与下一次自动救回。

**主快照必须前进。** `compactIfLarge` 除原来的 >300 行之外，再接受「本次回放至少一行，
且快照水位线比当前时间早超过 24 小时」；仍延后八秒，仍 `notifyCloud: false`、不抬本机 revision。
一小时前的快照加一行不触发；25 小时前加一行必须触发。不能通过删除原来的小增量断言，
或削弱 24 小时条件来消除夹具红灯；`storage-durability.test.ts` 的该场景明确提供近期水位线。

**失败有声音，载荷不带学习内容。** 使用服务端 CHECK 已允许的 `kind: "error"`，
message 为固定前缀加 `rows=N`；`delta-lost:read / parse / mark / apply / table` 区分未完整回放的原因，
`delta-rescued` 表示确实补回了行（rows 是真正写入的行数，0 行不报），`delta-rescue:read / apply / save / rename` 区分救回失败阶段。
每次进程启动、每个前缀最多一条；读/解析失败不能可信计数时 rows=0，不代表没有损失。
不上传原始 Error、SQL、绑定值、文件正文、学习内容或设备唯一标识。
按 `prod-health.md` 的同意边界，只有开启自动发送才调 `postFeedbackReport`；否则交现有候选报告入口确认，
发送失败静默忽略，不干扰启动。这里是本任务明确授权的旧 error kind + 固定前缀，
不是接通上文仍需新迁移的四种失败 kind。`scripts/prod-health.sh` 只读统计这些前缀，
自测仍证明原 CHECK 不接受那四种未来 kind；不能把「未收到报告」解释为「无人丢数据」。

2026-11-13 增补：学习记录故障现在由本地 `shushugo:integrity-report` 决定是否自动发送（一次性同意或设置写 `on`；`off` / 未选择则询问），原有 `getAutoSendErrors()` 为真时仍自动发送；主存档的 `archive-*` 前缀也走同一判断，政策与发布顺序见 `prod-health.md` 同日修订。

**以后改 `loadDatabase` / `replayDeltaRecord` / `applyDelta` 必须跑 `delta-guard.test.ts`。**
该测试使用真实 sql.js，覆盖三次重试、原样改名、跳水位线保全、连续失败不覆盖、五份裁剪/清除、
缺表延后与中途保存、未知表保全、历史救回/二次启动幂等、事务/落盘/改名失败、FSRS 复用、
24 小时压实和两个启动入口源码守护。并一起跑 local-delta、storage-durability、
storage-recovery-regression、storage-unreadable-archive、sync-recovery.e2e，重建 Taro 并保留 fresh reports，
最后跑 `scripts/ci-local.sh`。这些机器回归不证明已发布，也不能恢复已被旧版本永久覆盖或被宿主清除的文件。

**2026-11-13 续做验收。** 改动前 HEAD `9648be9f` 的报告为主包 **1,899,722 B**（实际余 278 B，
不是任务背景估计的约 110 B）；本次最终干净构建为 **1,899,480 / 1,900,000 B**，余 520 B。
清理 app.css / styles.css / design.css 中源码无引用的 89 个旧选择器分支，减少 7,665 B 源码：
包括旧 zoo 标题/工具卡/计划预设、word-kanji / word-kana / word-meaning、grammar-level、mascot-say / farewell 等。
检索覆盖网页、Taro 和原生小程序的 TS/JS/WXML；quick-study-rating、sg-voice、ach-tag、yz-art、confetti 等动态类不删。
原生 tokens.wxss 仅重新生成源摘要，变量值不变；分包上限、允许清单不变，六份 reports 保留最终构建版本。

类型检查、六组指定回归 **67 项**（含新增守护 **22 项**）、体检脚本自测均通过。
最终 `ci-local.sh` 退出 0、末行「全部通过」：前端 **1,804 项通过 / 31 跳过 / 1 todo**，
原生小程序 32 脚本、Taro smoke/分包检查和服务端检查全通过，没有遗留无关红项。
日志在本工作树 `tmp/delta-guard/{acceptance-final,taro-final,ci-final,health-final}.log`。

构建环境使用工作树内插件副本，避免 Taro 改写指向主目录的只读依赖；验收后依赖软链已恢复，
生成的 plugin-html runtime 与原依赖逐字节一致。Doctor 使用同一原生 binding 的内置 schema，
实际项目通过、错误类型/缺必填项被拒；没有使用 --no-check，不能把它写成默认远端 Doctor 已通过。
Tailwind 共享缓存拒写的非致命日志保留；完整构建与所有后处理闸门均退出 0。
没有 Git 写命令、部署或刷新 5173。独立网页端口 5196 被 `listen EPERM` 拒绝，浏览器访问宿主不可用，
因此视觉、开发者工具运行及真机验收未完成；CLAUDE.md 指定由 Claude 新会话做的全量终审也不由本次 Codex 代替。

**保全失败不许堵死保存（2026-11-13 Opus 复核时改）。** 第一版是「保全不成功就让所有保存抛错」。保全要 rename，
还要先加载异步块 `lazy/delta-rescue`；这两步任何一步持续失败（网页离线时拉不到新哈希的块、平台 rename 异常），
用户这一整次学习都落不了盘——为了不丢旧的把新的全丢了。现在 `deltaNeedsProtection` 还在时：整库照常写；
写完**不删增量**；`deltaNeedsSnapshot` 不清，所以之后每次落盘都是整库、不会去写新增量覆盖它。
代价是这种病态状态下每次落盘都整库（慢），换来新旧两份都在。下次启动那份增量 `to <= 水位线`，走上面的安静保全再试。
判据在 `delta-guard.test.ts`「保全改名一直失败」。

**Opus 复核后的体积。** 上面三处修正让主包多了约 600 B，第一次重建超限 96 B；去掉三条中文 console 文案后
最终干净构建 **1,899,850 / 1,900,000 B，余 150 B**。主包余量已经小到每个安全修复都要先腾地方——
下一个动 `storage.ts` 的改动开工前先从主包腾出几十 KB（见 `release-and-deployment.md`）。

## ⚠️ 主存档读不出时不许静默用旧一代（2026-11-13）

**同一事故的另外两条路径，不能用增量守护代替。** B2：`loadFileDatabase` 原来按 main → tmp → prev
逐个试，一次 readFile / importDatabase 异常就 continue；main 只是暂时读不出时，也会按旧 prev 启动。
小程序短会话很少写整库，prev 可能就是装机那天。随后两次整库轮转，先把好的旧 main 改名 prev，再把它删除，
进度既没有删除墓碑，也再没有本机恢复入口。B8：上次轮转停在 main→prev 之后、tmp→main 之前，
启动读完整 tmp 却不归位；下次先删唯一的 prev，再截断重写 tmp，中途配额失败或被杀就两头空。
这两条在本轮改前 `storage.ts` 中仍能复现，但不能仅凭它们判断某位线上用户的事故根因。

**已有文件读失败先重试。** 每一代只在成功目录枚举证明存在时才读，读取和导入作为一整个尝试，
最多三次、相邻间隔 250 ms；与增量目录枚举/读取共用 `retryRead`。main 第三次读成功就继续用 main，
不改名、不回退、不亮恢复失败横幅。main 或 prev 存在、三代都打不开仍抛 `LocalArchiveUnreadableError`，
三份原件不动；只有半截 tmp 的首次安装例外仍改名 `nihongo.db.broken-<时间戳>` 并返回 false。

**回退必须保住读不出的 main。** main 存在且三次失败，而 tmp 或 prev 读成功时，直接 rename 为
`masternihongo/nihongo.db.unreadable-<毫秒时间戳>`，不依赖先读出正文。正常最多一份，按文件名时间戳留较新者；
同毫秒名字碰撞就递增，改名成功后才裁剪旧件。设置 `recoveryFailed`，复用常驻持久化横幅，
并保留下一次强制整库标志，不能被 `markSnapshotLoaded()` 抵消；普通轮转只碰 main/tmp/prev，删不到保全件。

**保全失败不能堵死新的学习落盘。** rename 或 `lazy/delta-rescue` 拉取持续失败时，原 main 不动，
后续每次仍导出整库，写入独立的 `masternihongo/nihongo.db.pending-<毫秒时间戳>`。
每次用未占用的新名字，不能截断上一次成功的 pending；它们同样由建表后的异步救回入口按行并回。
pending 是异常期间已落盘的新学习，不能参与 unreadable 的一份裁剪或配额牺牲；因此病态状态可能多留几份整库，
直到救回后逐份删除。空间确实连一份新库都放不下仍须报写盘失败，不能假报成功。

**建表后自动并回，成功落盘后才删原件。** Web/iOS 与微信共用的 `replayDeferredDelta()` 先处理延后增量及另存增量，
再检查 unreadable/pending。正常主包只枚举/判断是否有待救回文件；文件读取、年龄清理与合并放在 `lazy/delta-rescue`，
真正合并再异步借用 `lazy/sync-merge` 的 `mergeDatabaseBytes(bytes, true)`。本机旧整库模式覆盖全部登记用户表，
含 cloud:false 的拼写/开口/JLPT 表及免费账号周报；普通云同步的表、权益过滤和上传格式不变。
同主键按 `sync_updated_at` 取新、流水按 `sync_uid` 合并，墓碑沿既有合并规则处理；本机水位线/迁移标记仍不从对端覆盖。
它合并当前实例，不调用整库导入或 `resetDeviceId`，所以回退后新学的记录与旧 main 独有的记录可以同时保留，设备号不变。

合并后 `requestFullSnapshot()`、`await saveDatabase({ notifyCloud: false })`，成功才删除那份文件，
再 `notifyProgressUpdated()` 和发起 `archive-rescued` 诊断。写盘失败、结构不兼容、合并或删除失败均原样留下，下次启动再试，
不能影响正常启动。正在救回的原件不参加保存期间的配额牺牲，否则可能出现「救回保存失败，原件也没了」。
读取或与启动相同的整库校验持续失败、且文件名年龄超过十四天时，发起 `archive-abandoned` 再尝试删除；
文件可读但合并/保存失败，不能用十四天规则删除。该期限按文件名墙上时钟计算，时钟回拨或未来时间戳会延后清理。

**写 tmp 时盘上必须至少有一份完整存档。** 微信端只有 main 存在才能先删 prev；main 缺失且本次确实从完整 tmp 启动，
先 tmp→main 再继续。若从 prev 启动、tmp 是半截残留，不能盲目把「tmp 存在」当成「tmp 完整」，须保留 prev 到新 tmp 写完。
现有用户正常峰值仍为两整份；加一份 unreadable 时约为三份，作者历史 57 MB 库约 171 MB，还没计音频缓存。
写失败时按 **音频包缓存 reclaim → 重试 → unreadable 保全件 → 重试 → 仍不足抛错** 的顺序腾空间；
没有音频可腾时直接进入保全件这一步。删除保全件前发起 `archive-abandoned:quota`，不得提高微信 200 MB 预算。
`clearStorage()` 同时清除 unreadable、异常 pending 和上一轮增量另存/凭据，避免清数据后又恢复旧学习。

**诊断只带固定错误文字和字节数。** 沿上一轮 F 的 `kind: error`、每次启动每前缀最多一次、自动发送开关/候选确认通道：
`archive-fallback:tmp / archive-fallback:prev`、`archive-rescued`、`archive-abandoned`、`archive-abandoned:quota`。
bytes 来自目录元数据/stat，不上传数据库正文、原始 SQL/绑定值或设备号；读不出大小时为 0，不代表没有数据。
发送失败或网络久不返回不能卡住启动/写盘，所以删除前仅发起异步诊断，不等待远端收件确认。

**改 `loadFileDatabase` / `saveFileDatabase` 必须跑 `archive-guard.test.ts`。** 使用真实 sql.js，
覆盖读/导入三次重试、原样改名与连续轮转、两边学习并回/设备号/二次启动幂等、本机表与周报、保全失败仍存新学习、
B8 写半截、半截 tmp + 好 prev、音频/保全件配额顺序、保存失败留原件、十四天读失败与可读文件区分、清除、同意与隐私边界，
并钉住三代全坏仍抛错及首装 tmp 例外。一起跑上一节列出的六组存储/同步回归，重建共享层和 Taro、保留 fresh reports，
最后跑 `scripts/ci-local.sh`；机器回归不证明真机、线上发布或已找回某位用户的数据。

**本轮验收与材料边界。** 改前 HEAD 为 `ce1c944b`（包含上一轮 `810cca25`），B2 的原始位置是
`storage.ts:636-645`，B8 是 `storage.ts:586-588`；改前源码副本与失败用例输出保存在
`tmp/archive-guard/storage-before.ts`、`guard-before.log`（新增回归改前 13 项失败）。
本轮另守住两个边界：正在救回的旧件也不参加保全裁剪，整库保存失败宁可暂时多留一份；
stat 失败仍继续尝试读正文，不能拿元数据读取失败充当十四天清理依据。

类型检查与指定七组回归加两组合并器回归 **115 项通过**，其中新文件 **19 项**；
Taro 原 `build:weapp` 全链通过，主包 **1,898,925 → 1,898,969 / 1,900,000 B**，余 **1,031 B**。
为腾主包，将原有 `saveRecoverySnapshot` 和浏览器坏库另存的函数体移入已有 `lazy/delta-rescue`，
入口、原有异常处理和恢复点语义保留；未删样式、未改预算或重复许可。共享包与三份 fresh reports 随本轮保留。
Doctor 使用本工作树临时适配选择同一原生 binding 的内置 schema，当前配置通过、错误类型/缺必填被拒；
没有跳过 Doctor，也没有修改工作树外依赖。Taro 的 plugin-html 使用工作树副本，避免生成 runtime 时改写共享依赖；
Tailwind 共享缓存拒写的非致命输出保留。CLAUDE.md 只增补既有两行，`wc -m` 为 **14,953**。

当前工作树没有任务引用的 risk-audit/B.md、repro/B-storage.test.ts 与 catastrophic-bug-audit.md，
本地 Git 历史亦未找到，故使用新文件直接复现，未伪造普查总表原文；第 5/11 条待追加文字在
`tmp/archive-guard/audit-status-additions.md`。独立网页 5196 监听被 `listen EPERM` 拒绝，
因此没有实际页面/窄屏视觉、开发者工具运行或真机验收；5173 未访问或刷新，未提交、合并、部署或连接生产库。

改前 `ci-before.log` 与最终 `ci-final.log` 的 `scripts/ci-local.sh` 均退出 **0**；没有改前就红的无关项。
最终前端 **1,832 项通过 / 31 跳过 / 1 todo**，原生小程序 32 脚本、Taro 闸门与服务端检查全部通过。
定向回归和构建完整日志为 `tmp/archive-guard/{acceptance-final,taro-final,ci-final}.log`，
Doctor 正反例为 `doctor-selfcheck.json`，最终 diff 的文件摘要为 `final-source-sha256.json`。
这些是本工作树机器验收证据，不能代替开发者工具/真机、Claude 新会话终审或发布后的恢复验证。

**2026-11-13 退回复修：stat 失败不能绕过 tmp 归位。** 上一版虽然记住了 `loadedFromTmp`，仍在归位前调用
`fileExists(tmp)`；它把任何 stat 异常都当成不存在。只有完整 tmp 的用户，下一次 stat 短暂失败后便跳过归位，
随后 writeFile 截断同一个 tmp；模拟写到 32 字节再失败，仍会毁掉唯一完整存档。元数据失败不等于正文不存在，
不能把它作为允许覆盖的依据。现在以本次启动实际读成功的标志为准，直接尝试 tmp→main，成功才解除该标志；
归位失败时 tmp 原样不动，改写独立 pending 整库，沿本节建表后的救回入口自动并回。
归位标志未解除时，`needsFullSnapshot()` 始终为真，连续保存也不会转去覆盖增量；新 pending 写到一半失败仍保留完整 tmp。
`archive-guard.test.ts` 增加三条真实 sql.js 回归：stat(tmp) 失败后写 tmp 失败仍能重启恢复、归位持续失败时连续另存并回且设备号不变、
归位和另存写入都失败时 tmp 字节原样。三条均先在上一版复现失败；不以 stat 重试成功代替安全归位，也不以抛归位错误堵住新学习。

同一次复修另钉住 pending 自身的防覆盖：文件名时间戳按启动目录中已有 pending 与本进程已分配的最大值继续递增，
不能只靠 `fileExists` 探测重名。否则重启后时钟停在旧时间戳、旧 pending 的 stat 又暂时失败，新写入失败会截断上次已经保存成功的记录。
第四条回归先复现该覆盖，再验证另存写到一半仍保留原 pending，下一次启动能并回那次已成功保存的新学习。

**本次退回复修的机器证据。** 类型检查与七组指定回归串行运行 **93 项通过**，其中 `archive-guard.test.ts` **23 项**；
四条新增回归各自的改前失败证据为 `tmp/archive-guard/rejected-before.log` 与 `round2-pending-before.log`，
最终定向验收为 `round2-acceptance-serial.log`。Taro 原 `build:weapp` 全链退出 **0**，主包相对本轮基线
**1,898,925 → 1,899,112 / 1,900,000 B**，余 **888 B**；被拒版本为 **1,898,969 B**。
沿用工作树内插件副本和同一 Doctor 原生 binding 的内置 schema，正反例自检保存在 `round2-doctor-selfcheck.json`，
未改包体预算、许可清单、依赖或测试超时；最终构建日志为 `round2-taro-final.log`。`CLAUDE.md` 仍为 **14,953 字符**，行数未增加。

视觉与运行验收仍未通过：独立网页 5196 再次因 `listen EPERM` 无法监听（`round2-preview.log`）；
计算机工具的浏览器访问服务不可用，连接微信开发者工具超时，未观察到本次小程序运行画面，不能记作模拟器或真机通过。
没有执行 Git 写命令，5173 未访问或刷新。普查原表仍不在工作树或本地 Git 历史中，第 5/11 条仍只能保留待追加文字，不能伪造原文。

最终 `VITEST_MAX_WORKERS=1 bash scripts/ci-local.sh` 退出 **0**、末行「全部通过」，日志为
`tmp/archive-guard/round2-ci-serial.log`：前端 **1,836 项通过 / 31 跳过 / 1 todo**，原生小程序 **32 个脚本**、
Taro smoke/分包闸门和服务端检查全部通过。并发运行曾出现 Vitest worker 意外退出，日志原样留在
`round2-ci-final.log` 与 `round2-acceptance-final.log`；串行重验未修改断言、测试超时或跳过项。
首次 CI 另因共享生成器从仓库根目录执行，导致语法分包三行源路径注释不同而被 check-shared 拦截，
已在 `wechat-miniprogram` 目录重新生成并通过检查；没有手改生成文件。改前 `ci-before.log` 为退出 0，
没有证据支持列出任何「改动前就红」的无关项，也没有修复无关业务。当前文件摘要在 `round2-source-sha256.json`。

**仍有范围之外的回退入口。** `loadLegacyWechatDatabase()` 对旧 `shushugo/` 三代仍是逐份单次尝试，
迁移保存成功后删除旧三代；旧 main 仅暂时读不出时仍可能迁入旧 prev 并删除旧 main，本轮未改这条旧版迁移入口。
此外，本机 main 本身能正常打开、但里面已经是旧进度，不会触发本节的 unreadable 救回；已经被旧版本覆盖、被宿主清除的文件也无法凭本修复重建。

**2026-11-13 第三轮补交：普查状态进入正式文档。** 上文「第 5/11 条仍只能保留待追加文字」是前两轮的交付缺口，
本轮已在正式路径 [普查总表修复状态增补](../audits/2026-11-10-catastrophic-bug-audit.md) 分别补记
第 5 条（B2）和第 11 条（B8）的「2026-11-13 已修，见……」，链接本节与 `archive-guard.test.ts`。
该文件不受 `tmp/` 忽略规则影响，可随本补丁提交；原报告正文仍未提供，因此明确标为状态增补，未编造其余条目或改写既有段落。

**Opus 复核（2026-11-13）后的两处改动。**
- **pending 不许无限堆积。** 归位 / 保全改名持续失败时，每次整库落盘都另写一份 `nihongo.db.pending-<时间戳>`。第一版从不删，
  一份库 20–57 MB，200 MB 配额三四次就满，最后连新学习也写不下。现在只删「本进程自己上一次写的那份」（它是新那份的真子集）；
  别的进程留下、还没并回的 pending 不动，启动并回成功才删。判据：`archive-guard.test.ts`「tmp 无法归位时连续另存整库」「上一次进程留下的 pending」。
- **救回不恢复任何设备本地键。** 另存增量救回原来只挡水位线和 `runtime_schema_*`；旧增量里的内容迁移标记补进来，
  这台设备会以为已经迁过、从此跳过迁移（就是「本机内容迁到哪一版的标记绝不能跨设备同步」那条的同一种错）。
  现在和云合并共用 `sync/tables.ts` 的 `isDeviceLocalStateKey` 名单。判据：`delta-guard.test.ts`「救回不恢复设备本地键」。
- 已知边界：网页端「存档打不开」时把原始字节另存（`stashUnreadableBrowserDatabase`）为了腾主包挪进了异步块 `lazy/delta-rescue`，
  离线且新版本异步块没缓存时这一步会失败（静默跳过）。启动仍抛 `LocalArchiveUnreadableError`、恢复页仍能导出这份存档，不会被出厂库覆盖。
