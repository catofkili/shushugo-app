import initSqlJs, { type Database } from "sql.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeDailyMinimum } from "../jlpt/plan";
import { predictExamLoad } from "./exam-load";
import { predictLoad, tierOf } from "./load-model";

let db: Database;
vi.mock("../database", () => ({ getDatabase: () => db }));
const noNew = { words: 0, grammar: 0, kanji: 0, confusion: 0 };

describe("plan load preview", () => {
  it("keeps units consistent and computes the peak instead of assuming week four", () => {
    const result = predictLoad({ dailyNew: { words: 38, grammar: 3, kanji: 0, confusion: 0 }, weeks: 8 });
    expect(result.perWeek).toHaveLength(8);
    expect(result.perWeek[0].minutes).toBeGreaterThan(0);
    expect(result.peakWeek).toBe(8);
    expect(result.steadyMinutes).toBeGreaterThan(60);
  });

  it("stops adding cohorts after the intake window", () => {
    const result = predictLoad({ dailyNew: { words: 20, grammar: 0, kanji: 0, confusion: 0 }, intakeDaysLeft: 7, weeks: 8 });
    expect(result.perWeek[7].minutes).toBeLessThan(result.perWeek[0].minutes);
  });

  it("starts new intake on the requested day, including within a partial week", () => {
    const dailyNew = { ...noNew, words: 7 };
    const delayed = predictLoad({ dailyNew, intakeStartDay: 7, intakeDaysLeft: 7 });
    const partial = predictLoad({ dailyNew, intakeStartDay: 3, intakeDaysLeft: 7 });
    expect(delayed.perWeek.slice(0, 3).map((week) => week.answers)).toEqual([0, 21, 14]);
    expect(partial.perWeek.slice(0, 2).map((week) => week.answers)).toEqual([12, 17]);
  });

  it("考前积压集中在头两周时，档位跟着积压最重那周走，不按第 4 周说「轻松」", () => {
    const load = predictLoad({
      dailyNew: { words: 0, grammar: 0, kanji: 0, confusion: 0 },
      existingDuePerWeek: [{ words: 1200, kanji: 150 }, { words: 1200 }, {}, {}, {}, {}, {}, {}],
      intakeDaysLeft: 0
    });
    expect(load.steadyMinutes).toBe(0);
    expect(load.perWeek[0].minutes).toBeGreaterThan(30);
    expect(load.tier).toBe("steady");
  });

  it("uses the agreed coarse tiers", () => {
    expect([tierOf(30), tierOf(60), tierOf(90), tierOf(91)]).toEqual(["light", "steady", "heavy", "aggressive"]);
  });
});

describe("exam forecast", () => {
  const exam = new Date(2026, 11, 6);
  const statusAt = (now: Date) => ({ finished: now >= new Date(2026, 11, 7), plan: computeDailyMinimum({
    today: now, examDate: exam, unseenWords: 0, unseenGrammar: 0,
    freshDueWords: 0, freshDueGrammar: 0, overdueWords: 0, overdueGrammar: 0
  }) });

  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(`
      CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE progress (word_id INTEGER PRIMARY KEY, fsrs_due TEXT, known_forever INT DEFAULT 0, seen_count INT DEFAULT 1,
        fsrs_state INT, fsrs_stability REAL, fsrs_last_review TEXT);
      CREATE TABLE reviews (word_id INT, reviewed_on TEXT);
      CREATE TABLE moji_migrated_reviews (word_id INTEGER PRIMARY KEY, activated_on TEXT);
      CREATE TABLE level_prior_baselines (entity TEXT, entity_key TEXT);
      CREATE TABLE grammar_progress (grammar_id INTEGER PRIMARY KEY, fsrs_due TEXT, known_forever INT DEFAULT 0, seen_count INT DEFAULT 1);
      CREATE TABLE grammar_reviews (grammar_id INTEGER, reviewed_on TEXT);
      CREATE TABLE kanji_char_memory (char TEXT, fsrs_due TEXT, known_forever INT DEFAULT 0, seen_count INT DEFAULT 1);
      CREATE TABLE kanji_char_reviews (char TEXT, reviewed_on TEXT);
      CREATE TABLE confusion_progress (group_key TEXT, fsrs_due TEXT, known_forever INT DEFAULT 0, seen_count INT DEFAULT 1);
      CREATE TABLE confusion_reviews (group_key TEXT, reviewed_on TEXT);
      CREATE TABLE confusion_mastered (group_key TEXT PRIMARY KEY);
    `);
  });
  afterEach(() => { db.close(); vi.unstubAllGlobals(); });

  const setPrefs = (quota: object) => vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({
    jlptExamDate: "2026-12-06", jlptPlanStartedOn: "2026-09-26", dailyGoal: 7,
    reviewCap: 1, grammarReviewCap: 2, kanjiReviewCap: 3, confusionReviewCap: 4, ...quota
  }) });

  it("spreads ordinary overdue cards from week one and keeps overflow in week eight", () => {
    setPrefs({});
    const now = new Date(2026, 11, 6, 9);
    const midnight = new Date(2026, 11, 6).toISOString();
    const overdue = new Date(Date.parse(midnight) - 1).toISOString();
    for (let id = 1; id <= 135; id += 1) {
      db.run("INSERT INTO progress (word_id, fsrs_due, known_forever) VALUES (?, ?, ?)", [id, id <= 7 ? midnight : overdue, id > 121 ? 1 : 0]);
    }
    db.run("INSERT INTO level_prior_baselines SELECT 'words', CAST(word_id AS TEXT) FROM progress WHERE word_id BETWEEN 108 AND 121");
    db.run("INSERT INTO grammar_progress (fsrs_due) SELECT ? FROM progress WHERE word_id <= 21", [overdue]);
    const status = statusAt(now);
    const free = predictExamLoad({ status, now, isPro: false });
    const pro = predictExamLoad({ status, now, isPro: true });
    expect(free.perWeek.map((week) => week.answers)).toEqual([4, 1, 1, 1, 1, 1, 1, 7]);
    expect(pro.perWeek.map((week) => week.answers)).toEqual([6, 2, 1, 1, 1, 1, 1, 7]);
  });

  it.each([
    { when: "过期", due: new Date(2026, 11, 5), week: 0 },
    { when: "未来到期", due: new Date(2026, 11, 14), week: 1 }
  ])("$when：压力图排除尚未激活的 MOJi 词和已掌握的辨析组，含待验证先验", ({ due, week }) => {
    setPrefs({ reviewCap: 100, confusionReviewCap: 100 });
    const now = new Date(2026, 11, 6, 9);
    db.run(`WITH RECURSIVE cards(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM cards WHERE id < 21)
      INSERT INTO progress (word_id, fsrs_due) SELECT id, ? FROM cards`, [due.toISOString()]);
    db.run(`
      INSERT INTO moji_migrated_reviews SELECT word_id, CASE WHEN word_id <= 7 THEN '2026-11-13' END FROM progress;
      INSERT INTO confusion_progress (group_key, fsrs_due) SELECT CAST(word_id AS TEXT), fsrs_due FROM progress;
      INSERT INTO confusion_mastered SELECT group_key FROM confusion_progress WHERE CAST(group_key AS INTEGER) > 7;
      INSERT INTO level_prior_baselines SELECT 'words', CAST(word_id AS TEXT) FROM progress WHERE word_id > 14;
      INSERT INTO level_prior_baselines SELECT 'confusion', group_key FROM confusion_progress WHERE CAST(group_key AS INTEGER) > 14;
    `);
    const status = statusAt(now);
    const answers = (isPro: boolean) => predictExamLoad({ status, now, isPro }).perWeek.map((item) => item.answers);
    expect(answers(false)).toEqual(Array.from({ length: 8 }, (_, index) => index === week ? 1 : 0));
    expect(answers(true)).toEqual(Array.from({ length: 8 }, (_, index) => index === week ? 2 : 0));
  });

  it("caps all ordinary reviews and delays saved new intake during the remaining light days", () => {
    setPrefs({ reviewCap: 100 });
    const now = new Date(2026, 11, 10, 9);
    const due = new Date(2026, 11, 10).toISOString();
    db.run(`WITH RECURSIVE cards(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM cards WHERE id < 1000)
      INSERT INTO progress (word_id, fsrs_due) SELECT id, ? FROM cards`, [due]);
    const status = statusAt(now);
    const proposal = { dailyNew: { ...noNew, words: 50 }, intakeDaysLeft: 0 };
    const preview = predictExamLoad({ status, now, isPro: false });
    expect(preview.perWeek[0].answers).toBe(86); // (4 × 60 + 3 × 100) / 7 + 3 × 3
    expect(predictExamLoad({ status, now, isPro: false, proposed: proposal })).toEqual(preview);
    db.run("INSERT INTO app_state VALUES ('post_exam_choice', '2026-12-06|usual')");
    expect(predictExamLoad({ status, now, isPro: false }).perWeek[0].answers).toBe(121);
  });
});
