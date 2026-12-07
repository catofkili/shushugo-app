import { CONFUSION_NOT_MASTERED_SQL } from "../confusion-cards";
import { rowsFor, studyDayEnd, today } from "../database/db-utils";
import { GRAMMAR_FSRS, WORD_FSRS } from "../fsrs-store";
import type { JlptPlanStatus } from "../jlpt/status";
import { forecastPriorReleases, pendingPriorSql, PRIOR_ENTITIES } from "../prior-pacing";
import { dailyReviewCap, planReviewLimit } from "../review-budget";
import { getStudyPreferences, postExamChoice, postExamRecovery, postExamReviewCaps } from "../studyPreferences";
import { predictLoad, type LoadKind } from "./load-model";

// 只读已有的复习状态，预测时无需为汉字或辨析加载题面分包。
const REVIEW_ELIGIBILITY = {
  words: WORD_FSRS.eligible,
  grammar: GRAMMAR_FSRS.eligible,
  kanji: "known_forever = 0 AND seen_count > 0",
  confusion: `known_forever = 0 AND seen_count > 0 AND ${CONFUSION_NOT_MASTERED_SQL}`
};
const WEEKS = 8;
const DAYS = WEEKS * 7;

export function predictExamLoad({ status, isPro, proposed, now = new Date() }: {
  status: Pick<JlptPlanStatus, "finished" | "plan">;
  isPro: boolean;
  proposed?: { dailyNew: Record<LoadKind, number>; intakeDaysLeft: number };
  now?: Date;
}) {
  const saved = getStudyPreferences();
  const finished = status.finished || status.plan.phase === "past";
  const recovery = finished ? postExamRecovery(now, saved) : null;
  const lightDays = recovery && postExamChoice(recovery.key) !== "usual" ? recovery.daysLeft : 0;
  const lightCaps = postExamReviewCaps(saved);
  const day = today(now);
  const wordLimit = dailyReviewCap(saved.reviewCap, day);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const priorDayEnd = studyDayEnd(now);
  const bounds = Array.from({ length: DAYS + 1 }, (_, offset) => {
    const date = new Date(midnight);
    date.setDate(date.getDate() + offset);
    return date.toISOString();
  });
  const priorEnds = Array.from({ length: DAYS }, (_, offset) => {
    const end = new Date(priorDayEnd);
    end.setDate(end.getDate() + offset);
    return end;
  });
  const existingDuePerWeek: Array<Partial<Record<LoadKind, number>>> = Array.from({ length: WEEKS }, () => ({}));

  for (const kind of Object.keys(REVIEW_ELIGIBILITY) as LoadKind[]) {
    if (!isPro && kind !== "words") continue;
    const { table, idColumn } = PRIOR_ENTITIES[kind];
    const eligible = REVIEW_ELIGIBILITY[kind];
    const prior = forecastPriorReleases(kind, priorEnds, eligible);
    const scheduled = Array<number>(DAYS).fill(0);
    let backlog = 0;
    let offset = 0;
    // 先把午夜前的积压聚成一行，再按当地零点把未来到期卡分桶。
    for (const row of rowsFor(`
      SELECT CASE WHEN fsrs_due < ? THEN '' ELSE fsrs_due END AS due, COUNT(*) AS n
      FROM ${table} WHERE ${eligible} AND fsrs_due < ?
        AND NOT ${pendingPriorSql(kind, `${table}.${idColumn}`)}
      GROUP BY 1 ORDER BY 1
    `, [bounds[0], bounds[DAYS]])) {
      if (row.due === "") { backlog = Number(row.n); continue; }
      while (String(row.due) >= bounds[offset + 1]) offset += 1;
      scheduled[offset] += Number(row.n);
    }
    const limit = kind === "words" ? wordLimit : planReviewLimit(saved[`${kind}ReviewCap`], kind, day, wordLimit);
    const lightLimit = kind === "words" ? lightCaps.reviewCap : planReviewLimit(lightCaps[`${kind}ReviewCap`], kind, day, lightCaps.reviewCap);
    for (let index = 0; index < DAYS; index += 1) {
      // 考后旧债和当天到期共用复习上限，做不完的顺延。考前保留原有到期量，叠加每天摊还的旧债。
      if (finished) backlog += scheduled[index];
      const review = Math.min(backlog, index < lightDays ? lightLimit : limit);
      backlog -= review;
      const week = existingDuePerWeek[Math.floor(index / 7)];
      week[kind] = (week[kind] ?? 0) + review + prior[index] + (finished ? 0 : scheduled[index]);
    }
    // 图只画八周，最后一周也显示窗口外仍待消化的旧卡。
    const lastWeek = existingDuePerWeek[WEEKS - 1];
    lastWeek[kind] = (lastWeek[kind] ?? 0) + backlog;
  }

  const dailyNew = !finished && proposed ? proposed.dailyNew : {
    words: saved.dailyGoal, grammar: saved.grammarDailyGoal, kanji: saved.kanjiDailyGoal, confusion: saved.confusionDailyGoal
  };
  return predictLoad({
    dailyNew: isPro ? dailyNew : { words: dailyNew.words, grammar: 0, kanji: 0, confusion: 0 },
    existingDuePerWeek,
    intakeDaysLeft: finished ? undefined : proposed?.intakeDaysLeft ?? status.plan.intakeDaysLeft,
    intakeStartDay: lightDays,
    weeks: WEEKS
  });
}
