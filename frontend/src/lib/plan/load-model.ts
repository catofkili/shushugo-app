export type LoadKind = "words" | "grammar" | "kanji" | "confusion";
export type LoadTier = "light" | "steady" | "heavy" | "aggressive";

export interface LoadPrediction {
  perWeek: Array<{ week: number; minutes: number; answers: number }>;
  peakWeek: number;
  steadyMinutes: number;
  tier: LoadTier;
}

const SECONDS: Record<LoadKind, number> = { words: 12, grammar: 25, kanji: 10, confusion: 40 };
// 这是压力预览，不是 FSRS 的第二套调度器。每批新内容前四周出现得密，之后稀疏。
const ANSWERS_BY_AGE_WEEK = [3, 2, 1.5, 1.5, 0.5, 0.5, 0.5, 0.5];

export const tierOf = (minutes: number): LoadTier => minutes <= 30 ? "light" : minutes <= 60 ? "steady" : minutes <= 90 ? "heavy" : "aggressive";

export function predictLoad(input: {
  dailyNew: Record<LoadKind, number>;
  existingDuePerWeek?: Array<Partial<Record<LoadKind, number>>>;
  intakeDaysLeft?: number;
  /** 从第几天开始进新，窗口内的天数由 intakeDaysLeft 决定。 */
  intakeStartDay?: number;
  weeks?: number;
}): LoadPrediction {
  const weeks = Math.max(1, Math.min(12, input.weeks ?? 8));
  const intakeStart = Math.max(0, input.intakeStartDay ?? 0);
  const intakeEnd = intakeStart + Math.max(0, input.intakeDaysLeft ?? weeks * 7);
  let existingPeak = 0;
  const perWeek = Array.from({ length: weeks }, (_, weekIndex) => {
    let seconds = 0;
    let existingSeconds = 0;
    let answers = 0;
    for (const kind of Object.keys(SECONDS) as LoadKind[]) {
      let dailyAnswers = Number(input.existingDuePerWeek?.[weekIndex]?.[kind] ?? 0) / 7;
      existingSeconds += dailyAnswers * SECONDS[kind];
      for (let cohort = Math.floor(intakeStart / 7); cohort <= weekIndex && cohort * 7 < intakeEnd; cohort += 1) {
        const age = weekIndex - cohort;
        const days = Math.min((cohort + 1) * 7, intakeEnd) - Math.max(cohort * 7, intakeStart);
        dailyAnswers += input.dailyNew[kind] * (ANSWERS_BY_AGE_WEEK[age] ?? 0.5) * days / 7;
      }
      answers += dailyAnswers;
      seconds += dailyAnswers * SECONDS[kind];
    }
    existingPeak = Math.max(existingPeak, Math.round(existingSeconds / 60));
    return { week: weekIndex + 1, minutes: Math.round(seconds / 60), answers: Math.round(answers) };
  });
  const peak = perWeek.reduce((best, item) => item.minutes > best.minutes ? item : best, perWeek[0]);
  const steadyMinutes = perWeek[Math.min(3, perWeek.length - 1)].minutes;
  // 新内容的头几周按设计就密（ANSWERS_BY_AGE_WEEK），所以档位看第 4 周；但已有的到期 / 积压是真要做的量，
  // 它最重的那周也要算进档位。否则 2026-12-01 作者库：头两周每天约 50 分钟，第 4 周只剩 4 分钟，标题仍写「轻松」。
  return { perWeek, peakWeek: peak.week, steadyMinutes, tier: tierOf(Math.max(steadyMinutes, existingPeak)) };
}
