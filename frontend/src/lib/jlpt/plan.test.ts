import { describe, expect, it } from "vitest";
import {
  BACKLOG_SPREAD_DAYS,
  availableShortfall,
  CONSOLIDATION_DAYS,
  consolidationDays,
  MAX_DAILY_NEW_WORDS,
  computeDailyMinimum,
  daysBetween,
  levelsInScope,
  planCalendar,
  shortfallOf,
  shortfallText,
  type PlanInputs
} from "./plan";
import { firstSundayOf, nextExamDate, parseExamDate, upcomingExamDates } from "./exam-dates";

const inputs = (overrides: Partial<PlanInputs> = {}): PlanInputs => ({
  today: new Date(2026, 7, 14),      // 2026-08-14
  examDate: new Date(2026, 11, 6),   // 2026-12-06,114 天后
  unseenWords: 0,
  unseenGrammar: 0,
  freshDueWords: 0,
  overdueWords: 0,
  freshDueGrammar: 0,
  overdueGrammar: 0,
  ...overrides
});

describe("levelsInScope", () => {
  it("covers the target level and everything below it", () => {
    // JLPT 考累计内容:N3 的卷子里 N4/N5 照样出
    expect(levelsInScope("N3")).toEqual(["N5", "N4", "N3"]);
    expect(levelsInScope("N5")).toEqual(["N5"]);
    expect(levelsInScope("N1")).toEqual(["N5", "N4", "N3", "N2", "N1"]);
  });
});

describe("exam dates", () => {
  it("finds the first Sunday of July and December", () => {
    expect(firstSundayOf(2026, 12)).toEqual(new Date(2026, 11, 6));
    expect(firstSundayOf(2026, 7)).toEqual(new Date(2026, 6, 5));
  });

  it("treats exam day itself as still upcoming", () => {
    expect(nextExamDate(new Date(2026, 11, 6, 9))).toEqual(new Date(2026, 11, 6));
  });

  it("rolls over to next July after December", () => {
    expect(nextExamDate(new Date(2026, 11, 7))).toEqual(new Date(2027, 6, 4));
  });

  it("offers the next four exam sessions across years", () => {
    expect(upcomingExamDates(new Date(2026, 8, 23))).toEqual([
      new Date(2026, 11, 6), new Date(2027, 6, 4),
      new Date(2027, 11, 5), new Date(2028, 6, 2)
    ]);
  });

  it("rejects malformed and non-existent dates", () => {
    expect(parseExamDate("2026-12-06")).toEqual(new Date(2026, 11, 6));
    expect(parseExamDate("2026/12/06")).toBeNull();
    expect(parseExamDate("2026-02-30")).toBeNull();
  });
});

describe("consolidationDays", () => {
  it("短计划按窗口的 1/4 缩，长计划封在 21，没锚退回 21", () => {
    expect(consolidationDays(75)).toBe(18);
    expect(consolidationDays(180)).toBe(21);
    expect(consolidationDays(null)).toBe(CONSOLIDATION_DAYS);
  });

  it("有锚时按锚算：75 天的计划进新 57 天，剩 18 天进巩固期；锚是计划定下那天，不随剩余天数漂", () => {
    const exam = new Date(2026, 11, 6);
    const started = new Date(2026, 8, 22);   // 距考试 75 天
    const day1 = computeDailyMinimum(inputs({ today: started, examDate: exam, planStartedOn: started, unseenWords: 2144 }));
    expect(day1.consolidationDays).toBe(18);
    expect(day1.intakeDaysLeft).toBe(57);
    expect(day1.newWords).toBe(Math.ceil(2144 / 57));
    const late = computeDailyMinimum(inputs({ today: new Date(2026, 10, 20), examDate: exam, planStartedOn: started }));
    expect(late.daysLeft).toBe(16);
    expect(late.phase).toBe("consolidate");
  });
});

describe("planCalendar", () => {
  const exam = new Date(2026, 11, 6);
  const started = new Date(2026, 8, 26);

  it("starts consolidation on the first day of the anchored window", () => {
    expect(planCalendar(new Date(2026, 10, 18), exam, started).phase).toBe("intake");
    expect(planCalendar(new Date(2026, 10, 19), exam, started)).toEqual({ daysLeft: 17, consolidation: 17, phase: "consolidate" });
  });

  it("uses the 21-day fallback for a plan without an anchor", () => {
    expect(planCalendar(new Date(2026, 10, 14), exam).phase).toBe("intake");
    expect(planCalendar(new Date(2026, 10, 15), exam).phase).toBe("consolidate");
  });

  it("gives exam day a distinct phase at any time of day", () => {
    expect(planCalendar(new Date(2026, 11, 5, 23), exam, started).phase).toBe("exam-week");
    expect(planCalendar(new Date(2026, 11, 6, 1), exam, started).phase).toBe("exam-day");
    expect(planCalendar(new Date(2026, 11, 6, 23), exam, started).phase).toBe("exam-day");
  });

  it("switches to past at local midnight the next day", () => {
    expect(planCalendar(new Date(2026, 11, 7), exam, started).phase).toBe("past");
  });
});

describe("computeDailyMinimum", () => {
  it("spreads unseen content over the intake window, not the whole countdown", () => {
    const plan = computeDailyMinimum(inputs({ unseenWords: 1898, unseenGrammar: 390 }));
    // 114 天里最后 21 天不进新内容 → 93 天摊完
    expect(plan.daysLeft).toBe(114);
    expect(plan.intakeDaysLeft).toBe(114 - CONSOLIDATION_DAYS);
    expect(plan.newWords).toBe(Math.ceil(1898 / 93));
    expect(plan.newGrammar).toBe(Math.ceil(390 / 93));
    expect(plan.phase).toBe("intake");
    expect(plan.feasible).toBe(true);
  });

  it("stops introducing new content inside the consolidation window", () => {
    const plan = computeDailyMinimum(inputs({
      today: new Date(2026, 10, 25),   // 距考试 11 天
      unseenWords: 500,
      unseenGrammar: 100,
      freshDueWords: 40
    }));
    expect(plan.phase).toBe("consolidate");
    expect(plan.newWords).toBe(0);
    expect(plan.newGrammar).toBe(0);
    // 复习照做
    expect(plan.reviewWords).toBe(40);
    expect(plan.feasible).toBe(false);
  });

  it("does not call unfinished content feasible after intake has closed", () => {
    const plan = computeDailyMinimum(inputs({
      today: new Date(2026, 10, 26),
      examDate: new Date(2026, 11, 6),
      planStartedOn: new Date(2026, 8, 22),
      unseenWords: 1000,
      unseenGrammar: 100
    }));
    expect(plan.intakeDaysLeft).toBe(0);
    expect(plan.newWords).toBe(0);
    expect(plan.feasible).toBe(false);
    expect(plan.daysNeeded).toBeGreaterThan(plan.daysLeft);
  });

  it("amortises the overdue backlog instead of demanding it all today", () => {
    const plan = computeDailyMinimum(inputs({ freshDueWords: 94, overdueWords: 669 }));
    expect(plan.reviewWords).toBe(94 + Math.ceil(669 / BACKLOG_SPREAD_DAYS));
    // 关键:不是 763
    expect(plan.reviewWords).toBeLessThan(763);
  });

  it("keeps seven days of backlog spacing even with two days to the exam", () => {
    const plan = computeDailyMinimum(inputs({
      today: new Date(2026, 11, 4),
      freshDueWords: 10,
      overdueWords: 60,
      freshDueGrammar: 3,
      overdueGrammar: 18
    }));
    expect(plan).toMatchObject({ phase: "exam-week", daysLeft: 2, reviewWords: 19, reviewGrammar: 6 });
  });

  it("reserves the final seven days even when the plan window is shorter", () => {
    const plan = computeDailyMinimum(inputs({ today: new Date(2026, 10, 29), planStartedOn: new Date(2026, 10, 28), unseenWords: 10 }));
    expect(plan).toMatchObject({ phase: "exam-week", intakeDaysLeft: 0, newWords: 0 });
  });

  it("flags an impossible plan instead of demanding an absurd daily quota", () => {
    const plan = computeDailyMinimum(inputs({
      today: new Date(2026, 10, 1),   // 距考试 35 天,只剩 14 天能进新词
      unseenWords: 3000
    }));
    expect(plan.feasible).toBe(false);
    expect(plan.newWords).toBe(MAX_DAILY_NEW_WORDS);
    // 按上限也要 60 天 + 21 天巩固期
    expect(plan.daysNeeded).toBe(Math.ceil(3000 / MAX_DAILY_NEW_WORDS) + CONSOLIDATION_DAYS);
  });

  it("sets every exam-day minimum and shortfall to zero even with overdue cards", () => {
    const plan = computeDailyMinimum(inputs({
      today: new Date(2026, 11, 6),
      unseenWords: 200,
      unseenGrammar: 100,
      freshDueWords: 5,
      overdueWords: 2727,
      freshDueGrammar: 6,
      overdueGrammar: 301
    }));
    expect(plan).toMatchObject({ daysLeft: 0, phase: "exam-day", newWords: 0, reviewWords: 0, newGrammar: 0, reviewGrammar: 0 });
    expect(shortfallOf(plan, { newWordsDone: 0, reviewWordsDone: 0, newGrammarDone: 0, reviewGrammarDone: 0 }))
      .toEqual({ newWords: 0, reviewWords: 0, newGrammar: 0, reviewGrammar: 0, clear: true });
  });

  it("reports a past exam without producing negative work", () => {
    const plan = computeDailyMinimum(inputs({ today: new Date(2026, 11, 7), unseenWords: 500 }));
    expect(plan.phase).toBe("past");
    expect(plan.newWords).toBe(0);
    expect(plan.reviewWords).toBe(0);
    expect(plan.reviewGrammar).toBe(0);
    expect(plan.intakeDaysLeft).toBe(0);
  });
});

describe("daysBetween", () => {
  it("ignores the time of day", () => {
    expect(daysBetween(new Date(2026, 7, 14, 23, 59), new Date(2026, 7, 15, 0, 1))).toBe(1);
  });
});

describe("shortfallOf", () => {
  const plan = computeDailyMinimum(inputs({ unseenWords: 1898, freshDueWords: 60 }));

  it("never reports negative shortfall when you overshoot", () => {
    const gap = shortfallOf(plan, {
      newWordsDone: 999,
      reviewWordsDone: 999,
      newGrammarDone: 999,
      reviewGrammarDone: 999
    });
    expect(gap.newWords).toBe(0);
    expect(gap.clear).toBe(true);
    expect(shortfallText(gap)).toBe("今天的最低量已经做完了");
  });

  it("lists review before new words — clearing due matters more than intake", () => {
    const gap = shortfallOf(plan, {
      newWordsDone: 0,
      reviewWordsDone: 0,
      newGrammarDone: 0,
      reviewGrammarDone: 0
    });
    expect(shortfallText(gap)).toMatch(/^还差 复习 60 · 新词 \d+/);
  });

  it("only counts content currently available to the learner", () => {
    const gap = { newWords: 5, reviewWords: 2, newGrammar: 3, reviewGrammar: 4, clear: false };
    expect(shortfallText(availableShortfall(gap, false))).toBe("还差 复习 2 · 新词 5");
    expect(availableShortfall(gap, false, true)).toEqual({
      newWords: 0, reviewWords: 2, newGrammar: 0, reviewGrammar: 0, clear: false
    });
  });
});
