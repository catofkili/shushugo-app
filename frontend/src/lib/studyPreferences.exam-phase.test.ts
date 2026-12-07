import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultStudyPreferences, getEffectiveStudyPreferences, postExamRecovery, preExamNewPaused } from "./studyPreferences";

const saved = {
  ...defaultStudyPreferences,
  jlptTarget: "N3" as const, jlptExamDate: "2026-12-06", jlptPlanStartedOn: "2026-09-26",
  dailyGoal: 24, grammarDailyGoal: 3, kanjiDailyGoal: 8, confusionDailyGoal: 2,
  reviewCap: 80, grammarReviewCap: 25, kanjiReviewCap: 30, confusionReviewCap: 6
};

describe("JLPT 停新覆盖层", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([new Date(2026, 10, 19), new Date(2026, 11, 4), new Date(2026, 11, 6)])(
    "在 %s 暂停四类新学，并保留已保存的新学与复习额度", (now) => {
      const storage = { getItem: () => JSON.stringify(saved), setItem: vi.fn() };
      vi.stubGlobal("localStorage", storage);
      expect(getEffectiveStudyPreferences(now)).toEqual({
        ...saved, dailyGoal: 0, grammarDailyGoal: 0, kanjiDailyGoal: 0, confusionDailyGoal: 0
      });
      expect(storage.setItem).not.toHaveBeenCalled();
    }
  );

  it("推进期照常发卡", () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(saved) });
    expect(getEffectiveStudyPreferences(new Date(2026, 10, 18))).toEqual(saved);
  });

  it("手填考期的老计划没有起算日时，沿用 21 天巩固期", () => {
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify({ ...saved, jlptPlanStartedOn: "" }) });
    expect(getEffectiveStudyPreferences(new Date(2026, 10, 15)).dailyGoal).toBe(0);
    expect(getEffectiveStudyPreferences(new Date(2026, 10, 14)).dailyGoal).toBe(saved.dailyGoal);
  });

  it.each([{ jlptPlanEnabled: false }, { planExamKind: "eju" }])(
    "非有效 JLPT 计划 %j 照常发卡", (patch) => {
      const prefs = { ...saved, ...patch };
      vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(prefs) });
      expect(getEffectiveStudyPreferences(new Date(2026, 11, 6))).toEqual(prefs);
    }
  );

  it.each([
    { jlptExamDate: "2026-02-30", jlptPlanStartedOn: "" },
    { jlptExamDate: "2026-02-30", jlptPlanStartedOn: "2026-09-26" },
    { jlptExamDate: "2026/02/30", jlptPlanStartedOn: "2026-09-26" }
  ])("无效手填考期 %j 不停新，也不进入考后轻量期", (patch) => {
    const prefs = { ...saved, ...patch };
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(prefs) });
    const examDay = new Date(2026, 11, 6);
    expect(preExamNewPaused(examDay)).toBe(false);
    expect(getEffectiveStudyPreferences(examDay)).toEqual(prefs);
    expect(postExamRecovery(new Date(2026, 11, 7))).toBeNull();
  });
});
