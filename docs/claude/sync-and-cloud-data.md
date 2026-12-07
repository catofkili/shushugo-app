# 云同步、快照与数据兼容

## ⚠️ 自定义词条的 id 由内容算，不用自增（2026-09-09 修）

`words` 表**不进云快照**（出厂词典两端一致），但 `progress` / `word_notes` /
`reviews` / 收藏全是按 `word_id` 同步的。用自增 id 给用户导入的新词分配身份，
后果是两条：两台设备各导入一个新词会拿到**同一个 id**（相同数字不代表同一个词），
而一台没有这个自定义词的新设备只会收到一堆悬空的学习记录。

现在：

- id = `customWordId(kanji, kana)` —— 内容哈希，落在 `1e12` 起的一段里
  （出厂词典最大 id 才一万出头，永不重叠），两端天生对上；
- 内容本身进同步表 **`custom_words`**（`union`，导入后不再改）；
- 合并之后 `materializeCustomWords()` 把本机还没有的词行补出来，并补 `progress` 行。
  这一步挂在 `mergeDatabaseBytes` 里 —— 所有合并路径都走那儿。

⚠️ 照例三处登记：`sync/tables.ts`、`scripts/user-data-tables.mjs`（出厂库泄漏守卫）、
`legacy-word-migrations` 的合并搬迁（合并重复词条时要把 `custom_words` 那行一起删掉，
否则同步下去会把刚合并掉的词复活）。

ponytail: 哈希空间 1e12 + 本机探测。真撞上（万级自定义词约 5e-5 概率）时，探测出来的
那个 id 只在本机成立，那**一个**词跨端对不上；要根治得给自定义词一个独立的字符串身份
并在合并时做引用重映射。

## ⚠️ 「本机内容迁到哪一版」的标记绝不能跨设备同步（2026-09-09 修）

`jlpt_seed_version`、`furigana_version`、`jlpt_word_metadata_version`、
`jlpt_collocation_content_version`、`dictionary_supplement_version`、
`jlpt_level_override_version`、`kana_reading_fix_version`、`legacy_biru_merge_version`
（在 `app_state`），以及 `grammar_state` 的 `dataset_version`。

这些描述的是**本地内容**，而 `words` / `grammar_points` 根本不进快照。
同步它们等于把对端的「已完成」写到一台还没跑过迁移的设备上，而迁移的入口判断是
「版本号相等就直接返回」—— 结果是版本标记新、词典是旧的，而且不会自己好：
每次启动都在同一个相等判断上早退。语法那条更贵：`ensureGrammarSeed` 是按 pattern
把用户进度迁到新 id 的，被跳过一次就意味着这台设备的 grammar_id 和别人错位。

现在导出（`snapshot.ts`）和导入（`merge.ts`）**两侧都过滤**，共用
`tables.ts` 的 `isDeviceLocalStateKey(table, key)` 一份判据。

已经被写坏的库分两种修法，**不能用同一种**：

- **app_state 那几个词典侧的标记**：`repairSyncedContentMarkers()` 一次性清掉重跑。
  它们对应的迁移都是「补行 / 补列」，幂等且只增不删，代价只是一次启动慢一点。
- ⚠️ **`grammar_state.dataset_version` 绝不能这样清。** 语法那条重建会
  `DELETE FROM grammar_points` + 重排 id + 清空 `grammar_state.queue` + 往 archive
  写一整份 741 行 —— 对没被写坏的库全是白付的代价和风险，而且它正是 CLAUDE.md
  里那条「从没跑过的代码路径」。改成**自愈判据**：`ensureGrammarSeed` 的早退条件
  从「版本戳相等」变成「版本戳相等**且** `COUNT(*) == GRAMMAR_SEED_ROW_COUNT`」。
  一次 COUNT 很便宜，只有真的对不上（比如被写坏后还停在 731 条）才付重建的代价，
  而且以后再被写坏也能自己爬回来，不需要再写一次性修复代码。
  常数由 `verify-release-db.mjs` 和出厂库、seed 一起钉住 —— 写错就等于那道兜底
  常年误触发或者常年不触发。

⚠️ **不能粗暴过滤所有带 `version` 的键**：`stage1_plan_version` 说的是
「今天的计划按哪一版算法排的」，那是用户调度状态，该同步。

## ⚠️ 快照容量有一个具体的死线：2026-11-03（2026-09-09 实测）

**这不是"长期会增长"，是八周。** 实测（真实库 49,696 条 reviews）：

| | |
|---|---:|
| 快照未压缩 | **13.48 MB（占 20 MB 上限 67.4%）** |
| gzip 后 | 1.64 MB |
| reviews 占 | 9.24 MB / 49,696 行 = **186 B/行** |
| 用户每天作答 | 636 条 ≈ 每天涨 **118 KB** |
| 按此速度撞 20 MB | **约 55 天，2026-11-03** |

⚠️ **gzip 后只有 1.64 MB 会让人以为还早得很** —— 闸门卡的是压缩**前**的字节数。

**已做：上限 20 → 48 MB**，买到约 292 天。理由是那个 20 MB 本来就是拍的，
而且**比 App 自己的内存基线还紧**：本机整库 39.28 MB 一直常驻在 sql.js 的 WASM 堆里，
「解压出 20 MB 会撑爆内存」这个担心在一个已经常驻 39 MB 的进程里不成立。
Worker 侧不受影响 —— 它只把 gzip blob 原样存进 R2，**从不解压**（查过了）。

⚠️⚠️ **这是买时间，不是修好了。** 48 MB 也会到。真正的问题是每次小改动仍然上传
全部历史。顺带一条实测：9.24 MB 的 reviews 里约 **3.6 MB 是同一个 36 字节设备 UUID**
在 `sync_origin_device` 和 `sync_uid` 两列里重复了五万遍（`distinct = 1`）——
这部分是纯冗余，但压掉它要动快照格式，前端和小程序两边的合并器都得跟着升，
属于协议 v3，不是顺手能做的。**云端增量协议必须在 48 MB 撞上之前落地**
（远端游标、删除、断线重试、离线设备重返、兼容窗口一起设计；
本地的 `local-delta.ts` **不是**那个东西）。

## 快照容量：上限卡的是压缩前的字节数（2026-09-09）

实测（2026-09-09 的 `live.db`）：本地整库 39.17 MB，**仅用户表快照未压缩 13.98 MB**，
gzip 后 1.73 MB。看着离 20 MB 还很远，实际已经用掉 **69.9%** —— 因为
`compressSyncSnapshot` 的上限卡在压缩**前**。reviews 只增不减，这个数只会往上走，
撞上限之后同步会直接停。

- 设置页的云同步卡里常驻一行「云备份体积 x / 20 MB（n%）」，≥85% 变橙并说明后果。
  这个数由**现导一次**得到 —— 没同步过的会话里摆一个 0 出来比不摆更误导。
- `copyTable` 改成**边读边写**：一条 prepare 好的 INSERT 复用到底，
  不再先把整张表装进 `values[]`（reviews 一张表四万多行，先攒后写等于在导出那一刻
  把整份用户数据在 JS 堆上再复制一份）。
- 导出保留窗口从 `stage1_tasks` 扩到 `stage2_progress` / `kanji_progress` /
  `kanji_reading_progress` / `kanji_unit_tasks`（各 14 天）。
  ⚠️ 这是**逐个查过消费者**的结论：这几张表的每一条读取都是 `reviewed_on = 今天`，
  `critical_reviews` 运行时干脆没有读取方。「stage1 裁了」不等于别的表自动享受同一条策略。

**不做的事**：不为了省几十 KB 删墓碑或历史 reviews（墓碑关系到旧设备会不会复活已删记录，
流水关系到统计和恢复）；也不把 20 MB 改成一个大数字了事（解压内存和新设备恢复仍然是约束）。
真要上云端增量协议，得连远端游标、删除、断线重试、离线设备重返和兼容窗口一起设计——
本地的 `local-delta.ts` **不是**已经实现了云端增量协议。

## 请求体、限速与配置降级（2026-09-09）

- **边读边数，超了当场断开**（`readBodyBytes`）。⚠️ 不能只看 `content-length`：
  那个头是可选的，分块传输的请求根本没有它，于是「先 `arrayBuffer()` 读完、
  再检查实际长度」在真正超大的请求上已经把内存占掉了才发现。
  JSON 路由默认 64 KB，个人资料 4 MB（要带 base64 头像），同步推送走原有上限。
- **认证限速改用 D1 的原子 UPSERT**（`auth_rate_limits`，迁移 `0010`）。
  原来是 KV 的 `get → put`：两个节点同时读到 4、同时写回 5，实际放过了两次。
  对同步接口那种「别刷爆账单」够用，对登录爆破和验证码枚举不够。
  改密码这类**认证之后**的昂贵路由也补上了按账号限速。
- **改昵称不再重发头像**：客户端记下上次推上去那份头像的指纹，没变就整个不带
  `avatar` 字段（服务端早就支持「字段缺席 = 不动」），响应也不再把 3 MB 头像原样送回。
- **`REQUIRE_AUTH_HARDENING=1`**：Turnstile 或邮件服务没配好时，注册/登录/找回密码
  直接 503。配置缺一半就整个关掉是给本地开发用的；部署时打错一个变量名会变成
  **静默降级** —— 人机验证没了、邮箱验证没了，而接口一切正常、没有任何告警。
  ⚠️ 这个开关**默认关着**，生产部署时要自己打开（打开之前先确认两样都配好了，
  否则线上会立刻 503）。

## 云同步：花钱的是请求次数和快照体积，不是表的数量

同步是**整份用户表快照**（`master-nihongo-user-sqlite-v1`，gzip 后进 R2），不是按表增量。
所以**加一张同步表不增加任何请求数**，只让快照多几 KB —— 别为了省钱不敢建表。

实测用户库（2026-08-23，86,361 行）：快照 12.75 MB 未压缩 / **1.59 MB gzip**。
行数前三：reviews 36,743 · stage1_tasks 25,463 · progress 11,056。

真正花钱的两处，都已经动过：

1. **`stage1_tasks` 只上传最近 14 天**（`sync/snapshot.ts` 的 `DATED_TABLE_RETENTION_DAYS`）。
   它是「今日计划」的物化不是源数据，读它的地方最远只看到昨天。裁完 1.59 → **1.17 MB
   gzip（−26.7%）**，还要乘以云端保留的 3 代。
   **安全性来自合并语义**：`mergeItems` 是按键取并集，删除只走 `sync_tombstones` ——
   快照里没有的行不会让对端的历史行消失。`merge.test.ts` 里钉住了这条。
2. **轮询会退避，页面藏起来时不发请求**（`sync-api.ts`）。原来固定 5 分钟一跳、
   后台也跳，一台开着不动的设备一天打 288 次 `/api/sync/status` 全是「没变化」。
   现在 5 → 10 → 20 → 40 分钟退避；本地改动 / 回到前台 / 网络恢复都打回 5 分钟。
   连 error 也算空转 —— 后端挂着时更不该每 5 分钟撞一次。

⚠️ **`sync_tombstones` 目前永不过期**（现在 515 行）。跑一次「合并重复词条」会**一次涨到
4,672 行**（实测：198 个词条 + 1,697 条流水 + progress/任务表等，共 +4,157），而且只进不出。
加过期时间是有代价的：离线超过保留期的设备回来会让被删的行复活。gzip 后还只有几十 KB 的
时候不值得冒这个险，等它涨到几万行再说。

⚠️ **本地 `stage1_tasks` 没裁**（只裁了快照）。删本地行会给每一行写墓碑 ——
两万五千条墓碑比省下来的那点空间贵得多。要裁得先想清楚怎么绕开触发器。

## ShuShuGo 命名与兼容边界（2026-09-10）

项目展示名称统一为 ShuShuGo，本地目标目录为 `~/Documents/shushugo`，GitHub 仓库为 `catofkili/shushugo-app`。旧设计稿与导出图片文件名也使用新名称。

以下旧字符串是已有数据或服务的标识，不能当作展示文案直接替换：

- `master-nihongo-storage`、原生 `masternihongo/` 路径：现有学习数据库及故障恢复文件。
- `master_nihongo_`：系统安全存储中的登录密钥前缀。
- `master-nihongo-user-sqlite-v1`：前端、小程序与 Worker 共同使用的同步格式。
- Cloudflare Worker 域名、D1 数据库名、R2 桶名：实际线上资源，改配置字符串不等于迁移资源。

迁移这些标识必须另行设计旧数据读取与恢复、跨版本同步及线上切换流程。历史审计 JSON 的 source 保留当时实测路径。正在学习时不可移动服务根目录、修改其页面源码触发热更新或刷新学习标签页；改名先在独立工作目录完成。


## 2026-10-12：拼写上线时单词撤销栈留本机

`spelling_memory.always_spell` 保持 cloud:false；正常单词撤销快照 `app_state.last_answer` 会记录作答前的这个标记，因此 last_answer 加入 `DEVICE_LOCAL_STATE_KEYS`，导出 / 合并两侧沿用现有过滤。不能只看表不上云就忽略 JSON 快照：否则另一个设备拿到并撤销这份快照时，会用别的设备的旧值覆盖本机的拼写标记。正常 reviews / 正向 FSRS 仍同步，当前设备原有两步撤销和本机增量落盘不变。


## ⚠️ 小程序的云同步曾经从没启动过：登录后不拉、改动不推（2026-11-05 查明并修）

作者报「同一个微信号登录，还是出先验，学习设置疑似被覆盖」。查下去不是先验判据的问题，是**小程序里没有任何地方在启动时起云同步**：

- 网页 / App 在 `main.tsx` 里 `registerCloudAutoSyncLifecycle()` + `autoSyncCloudDatabase('startup')`；Taro 小程序整个 `taro-spike-2/src` 里只有 `account/login/index.tsx`（「账号」页）调了前者。
  别处登录（首次设定第一页、付费墙、个人信息页）`cloudWechatMiniLogin` 发出的 `requestCloudAutoSync('login')` 是一个没人监听的 window 事件；
  本地改动触发的 `requestCloudAutoSync('local-change')`（`storage.ts`）同样落空。只有打开账号页那一次进程里才有同步。
- **线上证据**（阿里云 `worker.sqlite`，只读查）：`sync_heads` 全库只有 2 行——作者的邮箱开发账号（generation 2515）和 `aaa`（微信，generation 1，09-20 停在那一次）。
  其余 11 个微信账号（含 10-18 起的测试者）从没传过快照。也就是说：**换手机 / 重装后，同一个微信登进去永远是个空账号**，`shouldShowLevelSetup()` 看到本机没有任何真实记录，先验照弹。
  登录后 `LevelSetup` 等「第一次同步事件」最多 5 秒——事件根本不会来，等于白等。（10-19 那次「首次设定先登录」的提交假设了登录后会同步。）
- 修（2026-11-05）：
  1. `WeappPage.tsx`：`installGlobalEvents()` 里 `registerCloudAutoSyncLifecycle()`（监听器 + 轮询，不碰库）；第一次进页面做完首次设定判断的同一处 `requestCloudAutoSync('startup')`。**不要改成直接 import `autoSyncCloudDatabase`**：
     走事件版 `requestCloudAutoSync` 自带 catch，也少引一个导出（当时主包只剩 113 B 余量；之后清掉死样式腾出了 5 KB，见 mini-program 专题 2026-11-05 一节）。
     ⚠️ **启动同步必须放在首页数据算完之后**（`WeappPage` 的 `.then` 里），不能挪进 `ensureDatabase`：算首页数据会 `persistSoon`，同步开头的 `flushPendingSave` 把它冲掉之后才记本机改动号；
     挪早了，拉取会因「同步期间本机产生了新学习记录」放弃（试过一版，推理出来后撤回）。
  2. `sync-api.ts` `autoSyncCloudDatabase`：删掉早先对「本机有数据、没绑过账号」的无条件冲突。云端是空账号 → 直接走下面的上传并绑定；云端也有快照 → 落到后面「本机和云端都有学习记录」才报冲突
     （`!owner` 时 `owner === session.email` 不成立，不会误合并）。原来先不登录、先验、学了几天、再登录的人，永远卡在冲突、永远不上传。
     `owner` 是另一个账号仍然先拦，不动。
  3. 同一函数：本机库**是空的**而同步标记还在（库文件丢了 / 重建、`Preferences` 里的标记还在）时，`startup` / `login` 那次照拉，不当作「已是最新」返回 idle。
  4. `LevelSetup.tsx`：已登录的首次设定也先过那一页（「正在找回学习进度」，最多等 8 秒或第一次同步事件），否则重装后已登录的人立刻进选等级，点几下本机就有了新记录，
     `pullCloudDatabase` 的 `expectedLocalRevision` 检查会放弃拉取。
- 测试：`self-audit-account.test.ts` 末三条（空云端上传并绑定 / 云端有快照则冲突不合并 / 空库启动照拉）。
- ⚠️ 没修、也没验证的：
  - **真机上没验**（模拟器同样没跑过「登录 → 云端有旧快照 → 找回」一整条）。要验：开发者工具清库后用一个云端有数据的号登录。
  - `autoSyncCloudDatabase` 里 `return pullCloudDatabase(...)` / `return pushCloudDatabase(...)` 在 `try` 里**没有 `await`**，它们抛的错（包括 401）绕过下面的 `catch`，
    `handleExpiredSession` 和 429 退避对这两处不生效；调用方 `runAutoSync` 会接住并只打日志。改成 `return await` 很便宜，但会改变过期登录的表现，没顺手动。
  - 「本机有未绑定数据 + 云端已有快照」的老用户（例如作者的 `aaa`）仍是冲突，要在设置里手动选上传 / 拉取。自动合并有混入别人数据的风险，没替用户决定。
  - 作者说的「id 没有」没弄清是指什么（账号页没显示用户 ID？还是别的）：代码里没有任何面向用户的账号 ID 展示。

## 2026-11-06 T3：出厂 repair 认证也必须留本机

`content_marker_repair` 原先不在 `DEVICE_LOCAL_STATE_KEYS`，会随 app_state 的云快照传到另一台设备。
预烧出厂认证后必须把它加入同一份本机过滤清单：新库通过内容重放校验，只能证明这份库安全，不能证明对端的旧库/导入库已经修过。
`snapshot.ts` / `merge.ts` 继续共用 `isDeviceLocalStateKey`，没有修改旧库的 repair 条件或重放逻辑。

`sync/merge.test.ts` 直接调用真实导出和合并：出厂 repair 行不导出；本机没有 repair 时，即使对端快照被手工塞入该行，
合并也不落入本机。现有「占位行不参与 LWW」三条仍检验空 progress / grammar / 汉字 / 辨析占位不盖现在的戳，
重启后真实云记录也能赢。本次仅预建空表和 NULL FSRS 列，没有预填带同步时间戳的学习记录。
完整制库、旧存档回归与全表规范化方法见存储专题「2026-11-06 T3」。

## ⚠️ 云备份不能被空库或「上传」覆盖（2026-11-09，cherish 丢数据）

**起因。** 微信用户 cherish 在 2026-11-09 报告学习数据全丢。排查时云端没有她的备份：
已发布的 0.2.5 小程序只在账号页注册云同步，启动即注册的修复 `c97e9cc5` 尚未发版。
微信侧删除小程序、清存储或换机后，本地库文件可能消失；没有上传过的记录无法靠重新登录找回。
因此本节既保护已有云备份，也提醒尚未登录、尚无云备份的用户。

排查还发现另一条可复现的覆盖链：重装 →「先不登录」学几题 → 登录 → 本机和云端都有数据而报冲突
→ 拉取被未绑定本机库的归属检查拦住 → 用户只能点「上传」→ 小库整份覆盖旧云备份。
**Worker 保存的是账号的新一代完整快照，不会替客户端做按行合并。** generation 乐观锁只能阻止版本已变化的写入，
不能判断客户端是否遗漏了旧记录；客户端上传前必须先拿到并合并云端。

### 五条保护判据

1. **云端已有快照、本机没有真实学习记录时，自动同步绝不走上传。** `hasLocalLearningData()` 以真实流水、
   笔记、收藏、打卡和实际学过的进度判断，不拿出厂空占位行或 Preferences 的 `localDirty` 当作学习记录。
   这防止本地文件丢失、Preferences 却残留旧 dirty / 游标时，用空库盖掉云端。
   `startup` / `login` 即使游标相同也拉取；其余触发在游标相同时仍可返回 idle，随后启动或登录恢复，不能把 idle 写成已恢复。
   云端本来没有快照的初始化上传仍沿既有分支，本节没有改它的逻辑。
2. **小程序未绑定的本机库 + 云端已有快照，自动按行合并再上传。** 重装后游客新学的几条和旧云记录取并集，
   不再把用户送入「冲突、拉不下来、只能上传」的死路。已有 owner 且属于另一账号时仍然拦截。
3. **手动 `pushCloudBackup()` 也先合并云端再上传。**「上传」是保存当前学习进度，不是授权抹掉其他设备的历史；
   只修自动同步会让设置页按钮继续成为覆盖入口。合并仍走真实 `sync/merge.ts` 的逐行规则，流水按 `sync_uid` 取并集，
   冲突和墓碑保持原规则；上传继续带 generation，合并期间云端又变化时由服务端拒绝旧写入。
4. **每次启动后第一次实际上传前先并一次云端（`cloudMergedThisLaunch`）。** Preferences 的游标还在，
   不代表当前库完整：它可能从 `.prev` 恢复过或只剩一部分。首次合并保护这条「游标没变、小库却要上传」的路径；
   本次进程已经合并后才可沿现有游标省掉重复下载。不要把这个标记跨启动持久化。
5. **登录过期 / 冲突必须有常驻提示。** `getCloudSyncIssue()` 由同步事件维护，AppShell 的 `PersistenceBanner`
   持续提示用户处理；成功上传、拉取或合并后清掉。临时断网 / 5xx 继续自动重试，不永久挂红条。
   这防止用户以为一直有云备份，直到删掉本机数据才发现登录早已失效。

### 为什么只有小程序自动合并未绑定的本机库

微信小程序的本地文件按微信号隔离，重装后「先不登录」新学的库属于当前微信号，因此自动合并可保留同一人的新旧记录。
网页 / App 可能在别人的浏览器或设备上使用，未绑定本机库不能推断属于刚登录的账号；本机与云端都有记录时仍报冲突，
由用户明确操作。不能把小程序例外推广到 Web / App，也不能绕过「本机 owner 已是另一账号」的归属保护。
上文 2026-11-05 节的「未绑定库仍报冲突」「异步返回没有 await」是当时的历史记录；本节对应当前 HEAD 的修复，旧记录保留。

### 主页未登录提醒

共享组件 `frontend/src/components/CloudBackupReminder.tsx` 只由 `ZooHome.tsx` 挂载，Taro 继续编译同一份 TSX。
云同步已配置、`getCloudSession()` 对应的 AppContext 会话没有 token、导出的 `hasLocalLearningData()` 为真，
且本地日期今天没有点过「稍后」时，显示「还没登录，学习记录只存在这台设备上」。不另写一套「有记录」判据。
「登录备份」调用现有 `requireAccount()`：网页 / App 打开现有登录对话框，小程序进入已有微信登录流程；登录成功后会话更新，提醒消失。
「稍后」用 Preferences 键 `mn-cloud-backup-reminder-snoozed-on` 记本地日历日期，跨午夜 / 回到前台重新判断，第二天再次显示。
提醒使用设计系统的柔和 inset 面、无吉祥物，放在主页内容流中，与底部常驻错误横幅错开，不浮到学习页或测验页上。
组件跟随主页进入已有 `lazy/tabs`；不能为这条提醒提高主包预算或改无关代码腾空间。
条件与登录 / 稍后行为回归见 `frontend/src/components/CloudBackupReminder.test.tsx`。
微信的 `VITE_SYNC_API_URL` 故意为空，请求由已有云函数代理；提醒的「已配置」沿 `requireConfigured()` 口径，
接受 `cloudSession.configured || Capacitor.getPlatform() === "wechat"`，否则只看 configured 会把小程序提醒全部藏掉。

### 必须保留的真库端到端恢复回归

文件：`frontend/src/lib/sync-recovery.e2e.test.ts`。使用真实 sql.js、出厂库中的空用户表、真实 database / storage / 同步结构、
`sync/snapshot` 导出与压缩、`sync/merge` 合并、`sync-api.ts` 及登录事件监听器；没有 mock 掉合并或导出。
Node 缺少的 Capacitor 平台 I/O 接到官方 Preferences Web 实现与独立临时文件目录，网络 fetch 接内存假服务器。
服务器按 Worker 的 status / pull / push 元数据、压缩 blob、generation 乐观锁和幂等重试语义工作，不替客户端合并。

覆盖四个场景：

1. 六种真实作答流水（reviews / grammar_reviews / kana_reviews / kanji_unit_reviews / kanji_char_reviews / confusion_reviews）
   各两条 → 登录事件自动上传 → 全新空学习库并清 Preferences / 本地文件 / 模块单例 → 登录自动拉取，逐行恢复；恢复后的落盘文件也重新打开核对。
2. 重装后先不登录新学 3 条 → 微信登录自动合并上传，本机及云端都是旧记录 + 3 条，连 `sync_uid` 与流水内容一起核对。
3. 空库却留旧游标和 `localDirty: true`，分别触发 startup / login / local-change / foreground / poll / online，服务器不收到空快照；
   同游标下返回 idle 的时机再走 startup 找回，最终逐行核对全部旧记录。
4. 重装后只有 2 条新记录，手动 `pushCloudBackup()` 必须依次 status → pull → push，本机和云端均为并集，旧记录一条不少。

另有假服务器的旧 generation 拒写自检，避免假服务器过宽导致错误客户端也能通过。
**以后改同步必须让这条测试过**；不能把合并换成 mock 来让恢复场景变绿，也不能把构建 / Node 回归写成微信开发者工具或真机验收。

### 本次机器验收与未验证边界

2026-11-09：共享包重新生成，Taro `npm run build:weapp` 全链退出 0，提醒仅在 `lazy/tabs`；
fresh 主包 **1,898,619 / 1,900,000 B**，余 **1,381 B**，预算、允许清单、同步合并逻辑均未改。
`bash scripts/ci-local.sh` 最终退出 0、末行「全部通过。」；前端 **1,750 项通过 / 31 跳过 / 1 todo**，
原生小程序全部 32 个脚本、Taro 闸门和服务端回归通过。提醒测试 8 项、真库恢复测试 10 项，没有延长超时或跳过失败用例。
日志在本 worktree 的 `tmp/data-loss/`。首轮 CI 的临时配置缓存路径被沙箱拒写，改用 runner 加载与关闭测试缓存；
下一轮被新组件漏登记跨端配对拦住，补 `parity-map.json` 同源登记后重跑全链通过，没有加豁免。

构建沿发布专题已说明的离线 Doctor 方法，临时运行时适配选择原生 validator 的内置 schema，
实际项目配置通过，错误类型和缺必填项均被拒；未用 `--no-check`，未改共享 node_modules 软链或依赖。
Tailwind 补丁工具写共享缓存被拒并输出非致命 `write cache file fail!`，完整构建及后处理仍退出 0；未隐藏该输出。
服务端回归只读原目录源码，Wrangler dry-run 临时目录与日志移到本 worktree 的 `tmp/data-loss/`。

**视觉验收仍未完成。** 独立端口 5194 的监听被沙箱以 `listen EPERM` 拒绝，无头 Chromium 启动又被
`MachPortRendezvousServer ... Permission denied` 拒绝。因此没有实际页面 / 窄屏 / 横幅共存截图，不能写成显示已验收。
本任务遵守禁止 GUI 的要求，没有打开微信开发者工具或任何 GUI，也没有访问 / 刷新 5173、提交、合并、推送或部署。

## 云快照按天保留 + 备份体检（2026-11-09）

### 为什么只有 3 代不够

2026-11-09 用户报告学习数据全丢。服务器的一次上传会让整份新快照成为当前版本，
原来的清理只留最近 `SYNC_KEEP_GENERATIONS = 3` 代。客户端自动上传最快每 5 分钟一次：
空库或残缺库连续上传 3 次，约 15 分钟就能挤掉全部好的历史（从第一份坏快照起算仅 10 分钟）。
客户端再会合并，也无法从已经删除的服务器对象中恢复记录。

### 现行保留判据

`cloudflare-sync/src/index.ts` 的 `pushSync` 仅改变成功上传后的过期行选择，上传、拉取、
幂等操作和乐观锁不变；阿里云自托管和 Cloudflare Worker 使用同一份业务代码及 SQL。

- 每个用户按 `generation DESC, created_at DESC, id DESC` 保留最新 3 份，不受日期限制。
- 另外保留北京时间（UTC+8）**今天及前 13 个自然日**中每天最新的一份。
  SQL 用 `date(created_at, '+8 hours')` 分日，每日按 `created_at DESC, generation DESC, id DESC` 取第一份；
  日期上下界都包含。例如北京时间 2026-11-09 上传时，窗口为 2026-10-27 至 2026-11-09。
- 两组取并集，重合不重复保存；无上传的日子不凭空补快照。按不重合估算上限为每用户 17 份。
  同一天连续上传 10 次只剩最新 3 份；连续 20 天每天一份时，只剩最近 14 天，最新 3 份已经包含其中。
- 只在该用户成功上传后清理该用户。窗口外的快照仍可能因为属于最新 3 代而留下；
  没有后续上传的账号不会因时间流逝被后台清空。
- 其余行沿用 `deleteSyncObject`，按 `storage_backend` 删除 KV/R2 对象，再执行原来的
  `DELETE FROM sync_objects WHERE id = ?`。**无需数据库迁移。**

回归位于 `cloudflare-sync/scripts/sync-route.test.mjs`：真实路由和 SQLite SQL 覆盖密集上传、
20 天每日上传、每日快照与最新 3 代并存、稀疏上传、北京时间午夜和窗口首尾、账号隔离、KV/R2 对象与元数据一致。
`selfhost.test.mjs` 还通过真实自托管适配器检查旧对象清理、每日对象保留和当前快照仍能拉取。

按天留底不会识别快照好坏，也不能恢复部署前已删除的历史；当天的好快照仍可能被当天后续坏快照挤掉。
这提供跨日恢复窗口，不替代 `/var/lib/shushugo/r2/` 的异机备份。只有 SQLite 备份而缺少对象文件，不能恢复 R2 快照正文。

### 容量估算与硬约束

`sync_objects.byte_length` 写入的是**实际上传字节数**，gzip 上传时即压缩后体积。
本次未连接生产服务器，当前 `byte_length` 和账号数未经实查；下面使用本专题历史 gzip 实测
**1.17–1.73 MB/份**作为量级，MB/GB 按十进制计算，不能当作当前线上测量。

保守预算为 **单份实际字节数 × 17 × 用户数 N**。按历史量级即每用户 **19.89–29.41 MB**；
100 用户约 **1.989–2.941 GB**，1,000 用户约 **19.89–29.41 GB**。
这是对象正文预算，还需计入元数据、SQLite、SQLite 每日备份 14 份、系统和部署暂存空间。
`selfhost/README.md` 记录服务器磁盘为 40 GB；不能把它全部分配给快照，更不能凭历史均值承诺容量足够。

部署前作者应沿用下面的只读方式取得当前量级，并检查服务器 `df -h /var/lib/shushugo`：

```bash
ssh -i ~/.ssh/shushugo_server admin@8.148.68.155 \
  "sudo sqlite3 -readonly -header -column /var/lib/shushugo/worker.sqlite \"SELECT COUNT(*) AS snapshots, ROUND(AVG(byte_length)/1000000.0,3) AS avg_mb, MAX(byte_length) AS max_bytes, (SELECT COUNT(*) FROM users) AS accounts, ROUND(AVG(byte_length)*17*(SELECT COUNT(*) FROM users)/1000000000.0,3) AS projected_gb FROM sync_objects;\""
```

`projected_gb` 用当前平均快照大小乘所有账号数，便于把从未上传的账号也计入预算；
空表会返回 NULL，表示没有估算样本。还须关注 `max_bytes` 和用户之间的体积差异，不能只看均值。

本专题上文的 **48 MB** 是客户端压缩前的限制，仍须在撞上之前解决云端增量协议。
当前 Worker 的 `SYNC_MAX_BASE64_LENGTH = 20_000_000` 仍约束单份上传的实际字节数，
保留份数不会提高这个上限；按该服务器上限估算，17 份正文最多约 **340 MB/用户**，100 用户就可能占 34 GB。
本次不提高任何单份容量上限、不变更格式或客户端解压内存约束，保留策略不代表解决了快照持续增长的问题。

### 只读体检与执行频率

在有服务器 SSH 私钥的本机、仓库根目录执行：

```bash
bash scripts/sync-health.sh
```

脚本固定使用 `~/.ssh/shushugo_server`、`admin@8.148.68.155`，通过
`sudo sqlite3 -readonly -header -column /var/lib/shushugo/worker.sqlite` 查询正在运行的库，
不复制数据库文件，也不触发上传、拉取、修复或删除。两项查询放在同一个只读事务中：

1. 总账号数、`email LIKE 'wechat-%'` 的微信账号数、`sync_objects` 中有快照的去重账号数。
2. `users.last_login` 距服务器当前时间不超过 14 天，且没有快照或最新快照比最后登录早 **超过 3 天**的账号，
   列出 `id`、`display_name`、`last_login`、`latest_snapshot_at`。恰好差 3 天不列入；
   无快照时最新时间为 NULL。以实际 `sync_objects.created_at` 为准，避免把失败上传留下的空 `sync_heads` 行当作已有备份。

所有时间比较先过 SQLite `julianday`，兼容 ISO 字符串的 `T`、`Z`、时区偏移和小数秒，
不把 `users.last_login` 与 SQLite 的空格时间字符串直接作字典序比较。
`last_login` 按数据库原值显示，`latest_snapshot_at` 统一输出 UTC ISO（`Z`）。
异常列表无行只表示没有命中这两个条件，不证明对象文件存在或快照内容完整。

**每次发版前和每周跑一次**，保留输出并跟进异常账号；这是一条人工运维要求，本次没有安装定时任务或自动发送报告。
本地语法检查：`bash -n scripts/sync-health.sh`；生产 SSH 执行由作者完成。

### 作者部署步骤

1. 发版前运行体检、容量查询并核对磁盘余量；本 worktree 的依赖软链保持原样，不要为此删除或重装 `node_modules`。
2. 在待发布的 checkout 执行 `cd cloudflare-sync && npm run check && npm test && npm run selfhost:build`。
   最后一项使用 Wrangler **dry-run** 生成自托管 bundle，没有发布 Cloudflare Worker。
3. 按 `cloudflare-sync/selfhost/README.md` 的既有打包/上传步骤发布新的 `selfhost/dist`、适配层、现有迁移目录及 `wrangler.jsonc`，
   在阿里云重启 `shushugo-worker`，检查 `/api/health` 和服务日志。本次不新增迁移，不需要手工改库。
   不要执行根配置的 `wrangler deploy` 或 `npm run deploy`：线上 Cloudflare 部分只是转发层，此次无需更新转发层。
4. 用授权测试账号做一次正常上传，再只读核对该账号的 generation、每日保留对象和当前拉取，复跑体检。
   新规则从后续成功上传开始积累每日历史，不会立刻补齐过去 14 天。

## ⚠️ 真答过的进度行永远赢过「只有先验 / 占位」的行，不看时间戳（2026-12-07，审计 #1）

**现象（读码 + 单测复现，线上未见报告）**：删了重装 → 首次设定选「先不登录」并选了起点 → 之后再登录。
起点先验（`level-starting-point.ts`）给 progress / 语法进度 / 汉字卡 / 辨析卡写了上千行 `fsrs_state=2, fsrs_reps=0`，
触发器盖的是「现在」；按行 LWW 时这些先验行比云端真学过的那一行新，于是单词 / 语法的 FSRS 状态被整行盖掉，
再上传就连云端当前版也换掉了（作答流水还在，汉字 / 辨析会由流水重放救回来，单词 / 语法不会）。

**为什么不是在写先验时包 `withoutSyncStamp`**（审计里的「最小修法」，试过、是错的）：那样另一台设备
**换起点**后的先验也同步不过来 —— 两边进度行的戳一样（都是旧戳或空），本机赢；但 `level_prior_baselines`
照常同步过来，进度行和基线表对不上。`pool-change-guard.test.ts`「跨设备合并」当场红（语法先验首答 136 > 8）。

**修法（`sync/merge.ts` 的 `isPriorOrPlaceholder`）**：合并 lww 表时，若一边是「弱行」、另一边不是，不看时间戳，
直接取不弱的那边；两边同类才走原来的按戳 LWW。弱行 = 有 `fsrs_reps` 列、没标熟知、`fsrs_reps` 为 0 / 空，
并且要么没见过（`seen_count` 为 0 / 空）、要么是先验的形状（`fsrs_state = 2`）。
旧版（FSRS 之前）`seen_count > 0`、`fsrs_state` 为空的真实行不算弱。

- 双向都护住：本机真学过、云端是别的设备刚写的先验 → 本机赢；已经被先验盖坏的云端，
  只要还有一台设备留着真实那行，下一次合并就被它修回来。
- 代价（接受）：在一台设备上「撤销」把 `fsrs_reps` 退回 0 的那张卡，另一台设备若还是答过一次的状态，
  合并后保留答过的状态。撤销本身的流水删除照常同步。
- 守护测试：`sync/merge.test.ts`「起点先验不盖『现在』…（审计 #1）」，去掉修复会红（期望 9 得 1）。
- 以后再加「程序写的进度」（迁移、修复、先验之类）：只要写出来的形状满足上面的弱行判据，合并就不会让它赢过真实记录；
  写出来不满足（比如 `fsrs_reps > 0`）就必须自己想清楚 LWW 时会不会盖掉别处的真实进度。
