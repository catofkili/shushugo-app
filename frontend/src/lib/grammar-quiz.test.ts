import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import initSqlJs, { type Database } from "sql.js";

let testDb: Database;
const prefStore = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => prefStore.get(k) ?? null,
  setItem: (k: string, v: string) => { prefStore.set(k, String(v)); },
  removeItem: (k: string) => { prefStore.delete(k); },
  clear: () => prefStore.clear()
};
(globalThis as any).window = { dispatchEvent: () => true };

vi.mock("./database", () => ({
  getDatabase: () => testDb,
  initDatabase: async () => testDb,
  exportDatabase: () => null,
  importDatabase: async () => undefined
}));
vi.mock("./storage", () => ({ scheduleSave: () => undefined, requestFullSnapshot: () => undefined }));

import {
  extendGrammarQuizPlan,
  getGrammarQuizSession,
  GRAMMAR_DEFAULT_REVIEW_CAP,
  grammarReviewPool,
  grammarNewQuota,
  grammarAudioPlan,
  grammarQuizRanking,
  submitGrammarQuizAnswer,
  undoLastGrammarQuizAnswer,
  type GrammarQuizAnswer
} from "./grammar-quiz";
import { autoPlanReviewCap, PLAN_REVIEW_AUTO } from "./review-budget";
import { getStubbornGrammarToday } from "./word-api/stubborn-today";
import { grammarQuizQuestion, MANUAL_GRAMMAR_QUESTIONS } from "../data/grammar-quiz-questions";
import { GRAMMAR_SEED_ROW_COUNT, today } from "./study-core";

const SQL = await initSqlJs();
const seedPath = fileURLToPath(new URL("../../public/nihongo.db", import.meta.url));
const LEVEL = "N5";

const progressOf = (id: number, columns: string) =>
  testDb.exec(`SELECT ${columns} FROM grammar_progress WHERE grammar_id = ?`, [id])[0].values[0];

/** 一直答到今天没有卡为止 */
const drain = (answer: (index: number) => GrammarQuizAnswer) => {
  let session = getGrammarQuizSession(LEVEL);
  const seen: number[] = [];
  let guard = 0;
  while (session.card && guard++ < 600) {
    seen.push(session.card.id);
    session = submitGrammarQuizAnswer(LEVEL, session.card.id, answer(seen.length - 1));
  }
  return { seen, session };
};

describe("语法考题（和单词同一套 FSRS）", () => {
  beforeEach(() => {
    testDb = new SQL.Database(new Uint8Array(readFileSync(seedPath)));
    prefStore.clear();
  });

  it("同一级别的考题题面唯一，跨级同名允许", () => {
    const patternsByQuestion = new Map<string, string[]>();
    for (const [level, pattern] of testDb.exec("SELECT level, pattern FROM grammar_points ORDER BY sort_order")[0].values) {
      const key = `${level}: ${grammarQuizQuestion(String(pattern))}`;
      patternsByQuestion.set(key, [...(patternsByQuestion.get(key) ?? []), String(pattern)]);
    }
    expect([...patternsByQuestion].filter(([, patterns]) => patterns.length > 1)).toEqual([]);
  });

  it("语法复习上限没设（0）时走自动档（没历史 = floor），不再沿用单词的约 600", () => {
    grammarReviewPool("N1", 0);
    testDb.run(`UPDATE grammar_progress SET seen_count = 1, fsrs_state = 2, fsrs_stability = 5, fsrs_difficulty = 5,
      fsrs_reps = 1, fsrs_last_review = '2020-01-01T00:00:00.000Z', fsrs_due = '2020-01-06T00:00:00.000Z'`);
    const pool = grammarReviewPool("N1", 0);
    expect(pool.due).toBeGreaterThan(GRAMMAR_DEFAULT_REVIEW_CAP);
    expect(pool.review).toBe(PLAN_REVIEW_AUTO.grammar.floor);
    expect(grammarReviewPool("N1", 30).review).toBe(30);
  });

  it("自动档跟着近 14 天的语法量走：中位数 × 1.5，爆量那天不抬上限，封顶 60", () => {
    grammarReviewPool("N1", 0);
    const ids = testDb.exec("SELECT id FROM grammar_points LIMIT 100")[0].values.map((row) => Number(row[0]));
    const answer = (day: string, n: number) => ids.slice(0, n).forEach((id) =>
      testDb.run("INSERT INTO grammar_reviews (grammar_id, answer, score_after, reviewed_on) VALUES (?, 'know', 0, ?)", [id, day]));
    ["2026-11-01", "2026-10-31", "2026-10-30", "2026-10-29"].forEach((day) => answer(day, 24));
    answer("2026-10-28", 100); // 爆量那天
    answer("2026-10-01", 100); // 窗口外
    answer("2026-11-02", 100); // 当天自己不算
    expect(autoPlanReviewCap("grammar", "2026-11-02")).toBe(36);
    expect(autoPlanReviewCap("grammar", "2026-12-31")).toBe(PLAN_REVIEW_AUTO.grammar.floor);
    ["2026-12-01", "2026-12-02", "2026-12-03"].forEach((day) => answer(day, 50));
    expect(autoPlanReviewCap("grammar", "2026-12-04")).toBe(PLAN_REVIEW_AUTO.grammar.ceiling);
  });

  it("复习上限是一天的总量：答掉一条不会从到期池里再补一条", () => {
    grammarReviewPool("N1", 0);
    testDb.run(`UPDATE grammar_progress SET seen_count = 1, fsrs_state = 2, fsrs_stability = 5, fsrs_difficulty = 5,
      fsrs_reps = 1, fsrs_last_review = '2020-01-01T00:00:00.000Z', fsrs_due = '2020-01-06T00:00:00.000Z'`);
    testDb.run("INSERT INTO grammar_reviews (grammar_id, answer, score_after, reviewed_on) SELECT id, 'know', 0, '2020-01-01' FROM grammar_points");
    const seen = new Set<number>();
    let session = getGrammarQuizSession("N1");
    for (let guard = 0; session.card && guard < 500; guard++) {
      seen.add(session.card.id);
      session = submitGrammarQuizAnswer("N1", session.card.id, "know");
    }
    expect(session.card).toBeNull();
    expect(seen.size).toBe(PLAN_REVIEW_AUTO.grammar.floor);
  });

  it("prepares the planned grammar examples on page entry without recording answers", () => {
    const session = getGrammarQuizSession(LEVEL);
    const examples = grammarAudioPlan(LEVEL);
    expect(examples).toContain(session.card!.exampleJp);
    expect(examples.length).toBeLessThanOrEqual(session.newQuota);
    expect(testDb.exec("SELECT COUNT(*) FROM grammar_reviews")[0].values[0][0]).toBe(0);
  });

  it("题面仍是句型，答案是接续 + 中文意 + 例句", () => {
    const { card } = getGrammarQuizSession(LEVEL);
    expect(card).not.toBeNull();
    expect(grammarQuizQuestion(card!.pattern)).not.toBe("");
    expect(grammarQuizQuestion(card!.pattern)).toContain("名詞");
    expect(card!.pattern).not.toBe("");
    expect(card!.formation).not.toBe("");
    expect(card!.meaning).not.toBe("");
    expect(card!.exampleJp).not.toBe("");
    expect(card!.level).toBe(LEVEL);
    // 全新库里第一批全是没学过的
    expect(card!.isNew).toBe(true);
  });

  it("每道题使用逐条人工题面，不靠统一删字规则；重名后缀不上题面", () => {
    const rows = (["N5", "N4", "N3", "N2", "N1"] as const)
      .flatMap((level) => grammarQuizRanking(level));
    expect(rows).toHaveLength(GRAMMAR_SEED_ROW_COUNT);
    const patterns = new Set(rows.map((row) => row.pattern));
    expect(Object.keys(MANUAL_GRAMMAR_QUESTIONS)).toHaveLength(22);
    Object.keys(MANUAL_GRAMMAR_QUESTIONS).forEach((pattern) => {
      expect(patterns.has(pattern)).toBe(true);
      expect(MANUAL_GRAMMAR_QUESTIONS[pattern]).not.toBe("");
    });
    // 22 条人工题面 + 6 条跨级重名消歧后缀；同级重复已经删除。
    const suffixed = rows.filter((row) => /（N[1-5]-\d+）$/.test(row.pattern));
    expect(suffixed).toHaveLength(6);
    suffixed.forEach((row) => expect(grammarQuizQuestion(row.pattern)).toBe(row.pattern.replace(/（N[1-5]-\d+）$/, "")));
    expect(rows.filter((row) => grammarQuizQuestion(row.pattern) !== row.pattern)).toHaveLength(22 + 6);

    const spontaneous = rows.find((row) => row.pattern.includes("自発"));
    expect(grammarQuizQuestion(spontaneous!.pattern)).toBe("昔のことが思い出される");
    expect(grammarQuizQuestion(rows.find((row) => row.pattern.startsWith("可能助动词"))!.pattern)).toBe("漢字が読める・朝早く起きられる");
    // 自然的日语词形不是“泄题标签”：卷面怎么写，这里就怎么提示。
    expect(grammarQuizQuestion(rows.find((row) => row.pattern.includes("～間（あいだ）"))!.pattern)).toBe("～間（あいだ）");
    expect(grammarQuizQuestion(rows.find((row) => row.pattern === "ぜんぜん（全然）")!.pattern)).toBe("ぜんぜん（全然）");
    expect(grammarQuizQuestion(rows.find((row) => row.pattern === "～て以来（いらい）")!.pattern)).toBe("～て以来（いらい）");
    expect(grammarQuizQuestion(rows.find((row) => row.pattern === "～目／～番目")!.pattern)).toBe("～目／～番目");
    // 结构提示也保留汉字，避免把题面粗暴改成全假名。
    expect(grammarQuizQuestion(rows.find((row) => row.pattern.startsWith("名詞1＋"))!.pattern)).toContain("名詞");
  });

  it("⚠️ 一天只放新语法配额那么多条，不再是「把整个等级洗一遍」", () => {
    const quota = grammarNewQuota(LEVEL);
    expect(quota).toBeGreaterThan(0);
    expect(quota).toBeLessThan(122); // N5 一共 122 条
    // 首答就点认识 = Easy，当天直接毕业，所以一场正好走完配额
    const { seen } = drain(() => "know");
    expect(new Set(seen).size).toBe(quota);
  });

  it("⚠️ 新条目名额走自己的旋钮 grammarDailyGoal，改单词的每日新词数不动它", () => {
    prefStore.set("mn-study-preferences", JSON.stringify({ dailyGoal: 50, grammarDailyGoal: 3 }));
    expect(grammarNewQuota(LEVEL)).toBe(3);
    expect(new Set(drain(() => "know").seen).size).toBe(3);
  });

  it("语法强度设成 0 = 今天只复习，不进新条目", () => {
    prefStore.set("mn-study-preferences", JSON.stringify({ grammarDailyGoal: 0 }));
    expect(grammarNewQuota(LEVEL)).toBe(0);
    // 全新库里没有学过的条目，所以没有复习，今天就是空的
    expect(getGrammarQuizSession(LEVEL).card).toBeNull();
  });

  it("当天首答点认识就毕业；答错的当天还要再出", () => {
    const first = getGrammarQuizSession(LEVEL).card!;
    submitGrammarQuizAnswer(LEVEL, first.id, "know");
    const due = String(progressOf(first.id, "fsrs_due")[0]);
    expect(new Date(due).getTime()).toBeGreaterThan(Date.now() + 3600_000);

    const second = getGrammarQuizSession(LEVEL).card!;
    expect(second.id).not.toBe(first.id);
    submitGrammarQuizAnswer(LEVEL, second.id, "forgot");
    // 忘记 → 学习步骤里，下次到期就在几分钟后（当天还得再刷）
    const retryDue = new Date(String(progressOf(second.id, "fsrs_due")[0])).getTime();
    expect(retryDue).toBeLessThan(Date.now() + 3600_000);
    const { seen } = drain(() => "know");
    expect(seen).toContain(second.id);
  });

  it("四档评分都记账：模糊有自己的一栏（以前没有调度器接 Hard 档）", () => {
    const ids = drain(() => "know").seen;
    testDb.run("DELETE FROM grammar_reviews");
    const [a, b, c] = ids;
    testDb.run("UPDATE grammar_progress SET seen_count = 0, right_count = 0, fsrs_due = NULL");
    submitGrammarQuizAnswer(LEVEL, a, "fuzzy");
    submitGrammarQuizAnswer(LEVEL, b, "forgot");
    submitGrammarQuizAnswer(LEVEL, c, "know");
    expect(progressOf(a, "fuzzy_count, right_count, forgot_count")).toEqual([1, 0, 0]);
    expect(progressOf(b, "fuzzy_count, right_count, forgot_count")).toEqual([0, 0, 1]);
    expect(progressOf(c, "fuzzy_count, right_count, forgot_count")).toEqual([0, 1, 0]);
  });

  it("每次作答都记一条 grammar_reviews 流水 —— 备考页的「今天做了多少」读的是它", () => {
    const card = getGrammarQuizSession(LEVEL).card!;
    submitGrammarQuizAnswer(LEVEL, card.id, "know");
    const row = testDb.exec(
      "SELECT grammar_id, answer, reviewed_on FROM grammar_reviews"
    )[0].values[0];
    expect(row).toEqual([card.id, "know", today()]);
  });

  it("标了熟知就退出题库，不再出现", () => {
    const retired = getGrammarQuizSession(LEVEL).card!.id;
    submitGrammarQuizAnswer(LEVEL, retired, "known_forever");
    expect(progressOf(retired, "known_forever")).toEqual([1]);
    const { seen } = drain(() => "know");
    expect(seen).not.toContain(retired);
  });

  it("答错的不会当场再问一遍 —— 贴脸重复只是抄写，不是回忆", () => {
    const first = getGrammarQuizSession(LEVEL).card!.id;
    expect(submitGrammarQuizAnswer(LEVEL, first, "forgot").card!.id).not.toBe(first);
  });

  it("但连着错到阈值就当场接着刷 —— 顽固卡越出越密才攻得下来", () => {
    const id = getGrammarQuizSession(LEVEL).card!.id;
    submitGrammarQuizAnswer(LEVEL, id, "forgot");
    submitGrammarQuizAnswer(LEVEL, id, "forgot");
    const session = submitGrammarQuizAnswer(LEVEL, id, "forgot");
    expect(session.card!.id).toBe(id);
  });

  it("刷新之后接着到期的那批，不会从头再来", () => {
    const first = getGrammarQuizSession(LEVEL).card!.id;
    submitGrammarQuizAnswer(LEVEL, first, "know");
    const next = getGrammarQuizSession(LEVEL).card!.id;
    expect(getGrammarQuizSession(LEVEL).card!.id).toBe(next);
    expect(next).not.toBe(first);
  });

  it("上一个会回到刚答的那条，FSRS 状态和流水一起回滚", () => {
    const first = getGrammarQuizSession(LEVEL).card!.id;
    submitGrammarQuizAnswer(LEVEL, first, "forgot");
    expect(progressOf(first, "seen_count, forgot_count")).toEqual([1, 0 + 1]);

    const restored = undoLastGrammarQuizAnswer(LEVEL);
    expect(restored.card!.id).toBe(first);
    expect(restored.canUndo).toBe(false);
    expect(progressOf(first, "seen_count, forgot_count, mistake_streak")).toEqual([0, 0, 0]);
    // 撤销必须连 FSRS 一起回滚：只回滚计数的话，这条会带着一个凭空出现的 due 留在调度里
    expect(progressOf(first, "fsrs_due")).toEqual([null]);
    expect(testDb.exec("SELECT COUNT(*) FROM grammar_reviews")[0].values[0]).toEqual([0]);
  });

  it("撤销熟知会恢复原卡，不会被题库过滤后跳到别处", () => {
    const id = getGrammarQuizSession(LEVEL).card!.id;
    const next = submitGrammarQuizAnswer(LEVEL, id, "known_forever");
    expect(next.card?.id).not.toBe(id);

    const restored = undoLastGrammarQuizAnswer(LEVEL);
    expect(restored.card!.id).toBe(id);
    expect(progressOf(id, "known_forever, seen_count")).toEqual([0, 0]);
  });

  it("没有可撤销历史时，上一个原样停在当前卡，不重新抽题", () => {
    const card = getGrammarQuizSession(LEVEL).card!;
    const same = undoLastGrammarQuizAnswer(LEVEL);
    expect(same.card!.id).toBe(card.id);
    expect(same.canUndo).toBe(false);
  });

  it("今天的过完了就没卡了；加餐才会再放新的进来", () => {
    const { session } = drain(() => "know");
    expect(session.card).toBeNull();
    expect(session.remaining).toBe(0);

    const extended = extendGrammarQuizPlan(LEVEL, 5);
    expect(extended.card).not.toBeNull();
    expect(extended.card!.isNew).toBe(true);
    expect(extended.remaining).toBe(5);
  });

  it.each([new Date(2026, 10, 19, 2), new Date(2026, 11, 4, 2), new Date(2026, 11, 6, 2)])(
    "JLPT 停新期间 %s 不出新语法，也不追加加餐额度", (now) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(now);
        prefStore.set("mn-study-preferences", JSON.stringify({
          jlptExamDate: "2026-12-06", jlptPlanStartedOn: "2026-09-26", grammarDailyGoal: 3
        }));
        const oldEncore = JSON.stringify({ day: today(), count: 5 });
        testDb.run("INSERT INTO grammar_state (key, value) VALUES (?, ?)", [`quiz_encore:${LEVEL}`, oldEncore]);

        expect(grammarNewQuota(LEVEL)).toBe(0);
        expect(getGrammarQuizSession(LEVEL).card).toBeNull();
        expect(extendGrammarQuizPlan(LEVEL).card).toBeNull();
        expect(testDb.exec("SELECT value FROM grammar_state WHERE key = ?", [`quiz_encore:${LEVEL}`])[0].values).toEqual([[oldEncore]]);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("卡上带着「接续标在 `～` 头上」那一段（判据在 grammar-formation）", () => {
    const annotated = (["N5", "N4", "N3", "N2", "N1"] as const)
      .flatMap((level) => grammarQuizRanking(level))
      .filter((row) => row.attachment);
    // 出厂库 741 条里 554 条标得出来，其余的判不准，宁可不标
    expect(annotated.length).toBeGreaterThan(500);
    annotated.forEach((row) => {
      expect(row.pattern).toMatch(/[～〜~]/);
      // 标的每一段都必须是接续原文里真有的字，不能是拼出来的
      row.attachment!.split("／").forEach((part) => expect(row.formation).toContain(part));
    });
  });

  // 完成页那张「今天的顽固」表：语法用的是和单词一模一样的两条判据
  // （累计忘 > 8 次 **且** 今天错 ≥ 3 次）。只看累计的话，忘过 20 次但今天一次就答对的
  // 条目也会上榜；只看当天的话，新条目第一天磕三次是正常学习过程。
  it("顽固语法：累计忘 > 8 次且今天错 ≥ 3 次才上榜", () => {
    getGrammarQuizSession(LEVEL); // 建 grammar_progress 行
    const day = today();
    const ids = testDb.exec("SELECT id FROM grammar_points WHERE level='N5' ORDER BY sort_order LIMIT 3")[0]
      .values.map((v) => Number(v[0]));
    const [stubborn, onlyHistory, onlyToday] = ids;
    testDb.run("UPDATE grammar_progress SET forgot_count = 9 WHERE grammar_id IN (?, ?)", [stubborn, onlyHistory]);
    testDb.run("UPDATE grammar_progress SET forgot_count = 2 WHERE grammar_id = ?", [onlyToday]);
    const wrong = (id: number, times: number) => {
      for (let i = 0; i < times; i += 1) {
        testDb.run(
          "INSERT INTO grammar_reviews (grammar_id, answer, score_after, reviewed_on) VALUES (?, 'forgot', 0, ?)",
          [id, day]
        );
      }
    };
    wrong(stubborn, 3);
    wrong(onlyHistory, 2);   // 今天只错两次 —— 今天并不顽固
    wrong(onlyToday, 4);     // 今天错得多，但历史上不难

    expect(getStubbornGrammarToday().map((row) => row.id)).toEqual([stubborn]);
    expect(getStubbornGrammarToday()[0].wrongToday).toBe(3);
  });

  it("外部排序：错得最多的排最前，没答过的排最后", () => {
    getGrammarQuizSession(LEVEL); // 建 grammar_progress 行
    const ids = testDb.exec("SELECT id FROM grammar_points WHERE level='N5' ORDER BY sort_order LIMIT 3")[0]
      .values.map((v) => Number(v[0]));
    testDb.run("UPDATE grammar_progress SET forgot_count = 5, seen_count = 6 WHERE grammar_id = ?", [ids[2]]);
    testDb.run("UPDATE grammar_progress SET forgot_count = 2, seen_count = 4 WHERE grammar_id = ?", [ids[0]]);

    const ranked = grammarQuizRanking(LEVEL);
    expect(ranked[0].id).toBe(ids[2]);
    expect(ranked[1].id).toBe(ids[0]);
    expect(ranked[ranked.length - 1].seenCount).toBe(0);
    expect(ranked).toHaveLength(122);
  });
});
