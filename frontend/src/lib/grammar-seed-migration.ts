import type { Database } from "sql.js";
import type { GrammarSeed } from "./study-core";
import { firstValue, persistContentSoon, rowsFor, setState } from "./database/db-utils";

const GRAMMAR_PROGRESS_TABLES = ["grammar_progress", "grammar_reviews", "grammar_mistakes"] as const;
// 迁移期间把旧 grammar_id 挪出正常取值范围,避免新旧 id 数值重叠时串数据。
const GRAMMAR_ID_OFFSET = 1_000_000;
/**
 * 升版本时按 pattern 迁移进度，改过标题的条目要在这里登记旧名 → 新名，
 * 否则用户在它上面的进度会被当成「新版本里已经不存在的语法点」删掉。
 *
 * 2026-09-18 把「A／B」两个写法拆成两条（见 scripts/grammar-variant-splits.json）：
 * 旧进度归第一个写法，第二个写法作为新条目从零开始 —— 拆的理由正是
 * 「看到 A 就点了认识，B 其实不会」，所以 B 不该继承 A 的 FSRS 状态。
 * 2026-11-02 类目卡改成具体变形/读音题：旧卡的「认识」只针对术语，
 * 不能证明会做新题，因此这 12 条刻意不登记重命名，从零开始学。
 * 同日自他动词卡从具体词对改成通用句型，作者要求保留这一步的进度；
 * 只登记具体词对的旧名，最初的类目名仍不继承。
 */
const GRAMMAR_PATTERN_RENAMES: Record<string, string> = {
  "～が開く／～を開ける": "～が＋自動詞／～を＋他動詞",
  "誰／どなた／どの方": "誰",
  "どう／いかが": "どう",
  "なぜ／どうして／なんで": "なぜ",
  "かな／かしら": "かな",
  "～たち／がた": "～たち",
  "～だろう／でしょう": "～だろう",
  "あげる／さしあげる": "あげる",
  "～てあげる／てさしあげる": "～てあげる",
  "もらう／いただく": "もらう",
  "～てもらう／ていただく": "～てもらう",
  "くれる／くださる": "くれる",
  "～てくれる／てくださる": "～てくれる",
  "～うちは／ないうちに": "～うちは",
  "～てしかた（が）ない／てしようがない": "～てしかた（が）ない",
  "～てもしかた（が）ない／てもしようがない": "～てもしかた（が）ない",
  "～というのは／とは": "～というのは",
  "～なんか／なんて": "～なんか",
  "～ていらっしゃる／ておいでになる": "～ていらっしゃる",
  "～かねる／かねない": "～かねる",
  "～次第／次第だ／次第で（は）": "～次第",
  "～だけあって／だけに／だけのことはある": "～だけあって",
  "～はもちろん／はもとより": "～はもちろん",
  // N3 那条「～とは」（下定义）排在前面，N1 这条（吃惊）拿到重名后缀
  "～とは／なんて": "～とは（N1-2）",
  "～とはいうものの／とは言い条": "～とはいうものの",
  "～にたえる／にたえない": "～にたえる",
  "～や／や否や": "～や"
};

// 所有下载、解压和校验都在事务外做完。进入事务才读旧映射，下载期间新写的进度一起迁。
export const migrateGrammarSeed = (db: Database, grammarVersion: string, grammarSeed: GrammarSeed) => {
  db.run("BEGIN TRANSACTION");
  try {
    const oldIdByPattern = new Map<string, number>();
    rowsFor("SELECT id, pattern FROM grammar_points").forEach((row) => {
      oldIdByPattern.set(String(row.pattern ?? ""), Number(row.id));
    });

    if (oldIdByPattern.size > 0) {
      db.run(`
        INSERT INTO grammar_points_archive (
          dataset_version, id, pattern, meaning, prompt, formation,
          example_jp, example_meaning, notes, confusions, level,
          importance, example_furigana, example_tokens, example_lemmas, sort_order
        )
        SELECT ?, id, pattern, meaning, prompt, formation, example_jp,
          example_meaning, notes, confusions, level, importance, example_furigana, example_tokens, example_lemmas, sort_order
        FROM grammar_points
      `, [grammarVersion || "legacy-before-pdf-n4"]);
    }

    db.run("DELETE FROM grammar_points");
    // ⚠️ AUTOINCREMENT 在 DELETE 之后接着上次的最大值往下编，不重置的话重建出来的 id
    // 是 742..、1483..（实测一台设备重建九次后 id 落在 6600+），和新装用户的 1..N
    // 永远对不上 —— 而 grammar_progress 正是按数字 grammar_id 跨设备同步的。
    // 重置之后 id = 种子行号 = 出厂库的 id（build-furigana.mjs 用同一个顺序编号）。
    db.run("DELETE FROM sqlite_sequence WHERE name = 'grammar_points'");
    const newIdByPattern = new Map<string, number>();
    grammarSeed.rows.forEach((row, index) => {
      // pattern 带 UNIQUE 约束;种子数据里同一 pattern 出现多次时保留第一条,
      // 否则整个初始化事务回滚,全新安装直接起不来。
      if (newIdByPattern.has(row[0])) {
        console.warn(`grammar_seed 存在重复 pattern,已跳过后出现的一条: ${row[0]}`);
        return;
      }
      db.run(`
        INSERT INTO grammar_points (
          pattern, meaning, prompt, formation, example_jp, example_meaning,
          notes, confusions, level, importance, example_furigana, example_tokens, example_lemmas, sort_order
        )
        -- ⚠️ 14 个列名就要 14 个占位符。这里曾经只有 13 个,而种子行是 13 个字段
        -- 加上 sort_order 正好 14 个值 —— 少一个 ? 就是 "13 values for 14 columns",
        -- 而且这段只在**语法种子升版本**时才跑,所以从写下来到 2026-08-23 一次都没执行过。
        -- 真升一次版本的话,每个已安装用户启动时都会崩在 initDatabase(界面显示
        -- 「本地词库读取失败」),等于一次内容更新把所有人的 App 变砖。
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [...row, index + 1]);
      newIdByPattern.set(row[0], firstValue<number>("SELECT last_insert_rowid()", [], 0));
    });

    // 按 pattern 把用户的语法进度/复习记录/错题迁移到新 id;只清掉新版本里
    // 已经不存在的语法点,而不是整体清空。
    GRAMMAR_PROGRESS_TABLES.forEach((table) => {
      db.run(`UPDATE ${table} SET grammar_id = grammar_id + ${GRAMMAR_ID_OFFSET}`);
    });
    oldIdByPattern.forEach((oldId, pattern) => {
      const newId = newIdByPattern.get(GRAMMAR_PATTERN_RENAMES[pattern] ?? pattern);
      if (!newId) return;
      GRAMMAR_PROGRESS_TABLES.forEach((table) => {
        db.run(`UPDATE ${table} SET grammar_id = ? WHERE grammar_id = ?`, [newId, oldId + GRAMMAR_ID_OFFSET]);
      });
    });
    GRAMMAR_PROGRESS_TABLES.forEach((table) => {
      db.run(`DELETE FROM ${table} WHERE grammar_id >= ${GRAMMAR_ID_OFFSET}`);
    });

    db.run("INSERT OR REPLACE INTO grammar_state (key, value) VALUES (?, ?)", ["queue", "[]"]);
    // 考题的撤销栈和当天重刷队列里存的是旧 id：重建后按旧 id 撤销会删掉一条已经迁走的流水，
    // 而计数一个都退不回去。清掉比留着强 —— 它们本来就只管当天。
    db.run("DELETE FROM grammar_state WHERE key LIKE 'quiz_undo:%'");
    setState("review_queue_grammar", "[]");
    db.run("INSERT OR REPLACE INTO grammar_state (key, value) VALUES (?, ?)", ["dataset_version", grammarSeed.version]);
    db.run("COMMIT");
  } catch (error) {
    db.run("ROLLBACK");
    throw error;
  }
  persistContentSoon();
};
