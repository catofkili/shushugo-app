import { JLPT_TARGETS, planCalendar, type JlptTarget, type PlanPhase } from "./jlpt/plan";
import { defaultExamDate, formatExamDate, isExamKind, parseExamDate, type ExamKind } from "./jlpt/exam-dates";
import { firstValue, getState, setState } from "./database/db-utils";
import { collocationWordSql, newWordEligibleSql } from "./word-learning-scope";

export type ThemePreference = "system" | "light" | "dark";

/**
 * 动效强度。
 *   full    全开
 *   reduced 只留「按一下的即时反馈」,关掉常驻循环动画(呼吸/跳/蒸汽) —— 也最省电
 *   off     全关
 * 系统开了「减少动态效果」时不管这里选什么都按 off 处理(见 app.css 的媒体查询)。
 */
export type MotionLevel = "full" | "reduced" | "off";

export interface StudyPreferences {
  theme: ThemePreference;
  autoPlay: boolean;
  showRomaji: boolean;
  /** 题目面上那枚「N4」等级标。默认关：起点当先验写进 FSRS 后，N4 词会当复习露面，标着等级等于把「在过一遍你的 N4」说出来 */
  showJlptLevel: boolean;
  /** 正向单词今天最后一次见面改用拼写；设备偏好，默认关闭。 */
  spellingEnabled: boolean;
  /** 未学的选学固定表达是否进入新词与计划量；默认关，已学卡不受影响。设备偏好，与 spellingEnabled 同存。 */
  includeOptionalExpressions: boolean;
  /** 学习强度 = 每日新词数(复习量由算法定) */
  dailyGoal: number;
  /**
   * 每日新语法条数。**和 dailyGoal 分开存**:一个等级只有一百来条,
   * 按每日新词数(15)排等于八天过完一级,而语法一条要记接续 + 用法。
   * 0 = 今天不学新语法,只复习已经学过的。
   */
  grammarDailyGoal: number;
  /** 每日复习上限,0 = 自动(近期节奏 × 1.5 夹 [60, 150]),REVIEW_CAP_UNLIMITED = 不限(全部到期词) */
  reviewCap: number;
  /**
   * 混合学习里另外两种卡的每日新学数（docs/MIXED_STUDY_PLAN.md）。复习不设上限：到期的全出。
   * 圆环 / 数字表单 / 备考一键改的都是这几个字段 —— 它们就是「一份状态」。
   */
  kanjiDailyGoal: number;
  confusionDailyGoal: number;
  /** 语法 / 汉字 / 辨析的每日复习上限：0 = 该类自动档（随近 14 天学习量，封顶语法 60 / 汉字 40 / 辨析 20，且不超过单词上限，见 review-budget.ts 的 autoPlanReviewCap），PLAN_REVIEW_DISABLED = 不出复习（单词那个仍是 reviewCap） */
  grammarReviewCap: number;
  kanjiReviewCap: number;
  confusionReviewCap: number;
  /** 答题音效(评分/翻卡/完成的木质提示音)。键名沿用 zooSounds,改了用户存的开关就丢了 */
  zooSounds: boolean;
  studyBuddy: boolean;
  /**
   * 每周学习回顾（二楼）总开关。关掉之后主页入口、站内提醒、通知排期和
   * 云归档都停下；**已保存的历史不删除、不锁回**，重新打开还能读。
   * 这是发布期的回滚手段，不是用户内容管理功能。
   */
  weeklyReportEnabled: boolean;
  /** 动效强度三档 */
  motionLevel: MotionLevel;
  /**
   * 读音用哪个声音。空 = 用音频库的默认声音;"system" = 不用预生成音频,交给设备合成。
   * 其余是生成脚本产出的声音 id(如 voicevox-3),设置页只列磁盘上真实存在的。
   */
  voiceId: string;
  /** 备考计划开着没有。关掉之后首页卡片和考期提醒都不出现,学习本身不受影响。 */
  jlptPlanEnabled: boolean;
  /** 备考目标级别 */
  jlptTarget: JlptTarget;
  /** 考试类型；N 级仍只代表本站学习素材范围。 */
  planExamKind: ExamKind;
  /**
   * 考试日期,"" = 自动取下一场(7 月/12 月的第一个周日)。
   * 留手填的口子是因为考期毕竟是外部安排,报名到了别的场次时不该改代码。
   */
  jlptExamDate: string;
  /** 计划锚点：目标 / 考期最后一次改动的日期（YYYY-MM-DD）。巩固期按「锚点 → 考期」这个窗口的 1/4 缩 */
  jlptPlanStartedOn: string;
}

export const PREFERENCES_EVENT = "shushugo-preferences";

const KEY = "mn-study-preferences";

/** 学习强度档位(锚点),滑杆范围 [5, 50] */
export const INTENSITY_ANCHORS = [
  { value: 5, label: "轻松" },
  { value: 15, label: "日常" },
  { value: 30, label: "认真" },
  { value: 50, label: "冲刺" }
] as const;
export const INTENSITY_MIN = 5;
export const INTENSITY_MAX = 50;

/** 语法强度档位,滑杆范围 [0, 30];0 = 只复习不进新条目 */
export const GRAMMAR_INTENSITY_ANCHORS = [
  { value: 0, label: "只复习" },
  { value: 3, label: "轻松" },
  { value: 5, label: "日常" },
  { value: 10, label: "认真" }
] as const;
export const GRAMMAR_INTENSITY_MIN = 0;
export const GRAMMAR_INTENSITY_MAX = 30;

// 2026-10-14 作者：陪伴水豚先搁置（docs/STUDY_BUDDY_SPEC.md 末节）。背词页不画它、设置里不出开关；
// 偏好字段、状态机和作答事件都留着，重新启用时把这里改成 false 即可。
export const STUDY_BUDDY_SHELVED = true;

export const defaultStudyPreferences: StudyPreferences = {
  theme: "system",
  autoPlay: true,
  showRomaji: false,
  showJlptLevel: false,
  spellingEnabled: false,
  includeOptionalExpressions: false,
  dailyGoal: 15,
  grammarDailyGoal: 5,
  reviewCap: 0,
  kanjiDailyGoal: 5,
  confusionDailyGoal: 5,
  grammarReviewCap: 0,
  kanjiReviewCap: 0,
  confusionReviewCap: 0,
  zooSounds: true,
  studyBuddy: true,
  weeklyReportEnabled: true,
  motionLevel: "full",
  voiceId: "",
  jlptPlanEnabled: true,
  jlptTarget: "N3",
  planExamKind: "jlpt",
  jlptExamDate: "",
  jlptPlanStartedOn: ""
};

const MOTION_LEVELS: MotionLevel[] = ["full", "reduced", "off"];

const clampDailyGoal = (value: number) => {
  const normalized = Number.isFinite(value) ? Math.floor(value) : defaultStudyPreferences.dailyGoal;
  // 下限 0 不是 INTENSITY_MIN：圆环允许把某一段拖成 0（今天不学新词只复习）；设置页滑杆仍从 5 起
  return Math.min(INTENSITY_MAX, Math.max(0, normalized));
};

const clampGrammarGoal = (value: number) => {
  const normalized = Number.isFinite(value) ? Math.floor(value) : defaultStudyPreferences.grammarDailyGoal;
  return Math.min(GRAMMAR_INTENSITY_MAX, Math.max(GRAMMAR_INTENSITY_MIN, normalized));
};

/** 汉字 / 辨析的每日新学：0 = 今天不学新的只复习 */
const clampSmallGoal = (value: number, max: number) => {
  const normalized = Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.min(max, Math.max(0, normalized));
};

/** 复习上限「不限」：当天所有到期的词一次全给，不截断、不顺延 */
export const REVIEW_CAP_UNLIMITED = -1;
/** 分类复习额度的专用哨兵；区别于 0（该类默认上限），用于用户明确把该类计划调到 0。 */
export const PLAN_REVIEW_DISABLED = -1;
/**
 * 复习上限能存的最大数 = 圆环「今天总量」输入框的上限（DailyPlanPanel）。
 * ⚠️ 原来是 500（8 月滑杆时代的滑杆最大值）。圆环能填、「一键安排」会写更大的数，存下去却被截成 500：
 * 作者 09-26 到期五百多个，一键安排完单词那段显示「复 511（500 + 减负压轴 11）· 低于建议」——
 * 自己安排的结果被自己判成不够。存、调度（review-budget.dailyReviewCap）、四段都用这一个数。
 */
export const MAX_DAILY_REVIEW = 2000;

const clampReviewCap = (value: number) => {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return REVIEW_CAP_UNLIMITED;
  if (value === 0) return 0;
  // 下限 1 不是 30：圆环可以把单词复习拖到很小，0 在这里是「自动」所以存 1
  return Math.min(MAX_DAILY_REVIEW, Math.max(1, Math.floor(value)));
};

const clampPlanReviewCap = (value: number) => {
  const normalized = Number.isFinite(value) ? Math.floor(value) : 0;
  return normalized === PLAN_REVIEW_DISABLED ? PLAN_REVIEW_DISABLED : Math.min(MAX_DAILY_REVIEW, Math.max(0, normalized));
};

export const normalizeStudyPreferences = (value: Partial<StudyPreferences> = {}): StudyPreferences => ({
  theme: value.theme === "light" || value.theme === "dark" || value.theme === "system" ? value.theme : "system",
  autoPlay: value.autoPlay ?? defaultStudyPreferences.autoPlay,
  showRomaji: value.showRomaji ?? defaultStudyPreferences.showRomaji,
  showJlptLevel: value.showJlptLevel ?? defaultStudyPreferences.showJlptLevel,
  spellingEnabled: value.spellingEnabled === true,
  includeOptionalExpressions: value.includeOptionalExpressions === true,
  dailyGoal: clampDailyGoal(Number(value.dailyGoal ?? defaultStudyPreferences.dailyGoal)),
  grammarDailyGoal: clampGrammarGoal(Number(value.grammarDailyGoal ?? defaultStudyPreferences.grammarDailyGoal)),
  kanjiDailyGoal: clampSmallGoal(Number(value.kanjiDailyGoal ?? defaultStudyPreferences.kanjiDailyGoal), 50),
  confusionDailyGoal: clampSmallGoal(Number(value.confusionDailyGoal ?? defaultStudyPreferences.confusionDailyGoal), 20),
  grammarReviewCap: clampPlanReviewCap(Number(value.grammarReviewCap ?? 0)),
  kanjiReviewCap: clampPlanReviewCap(Number(value.kanjiReviewCap ?? 0)),
  confusionReviewCap: clampPlanReviewCap(Number(value.confusionReviewCap ?? 0)),
  reviewCap: clampReviewCap(Number(value.reviewCap ?? defaultStudyPreferences.reviewCap)),
  zooSounds: value.zooSounds ?? defaultStudyPreferences.zooSounds,
  studyBuddy: value.studyBuddy ?? defaultStudyPreferences.studyBuddy,
  weeklyReportEnabled: value.weeklyReportEnabled ?? defaultStudyPreferences.weeklyReportEnabled,
  motionLevel: MOTION_LEVELS.includes(value.motionLevel as MotionLevel)
    ? (value.motionLevel as MotionLevel)
    : defaultStudyPreferences.motionLevel,
  // 不校验具体取值:声音是磁盘上有什么就有什么,选了个已删掉的由播放层自动回退
  voiceId: typeof value.voiceId === "string" ? value.voiceId : defaultStudyPreferences.voiceId,
  jlptPlanEnabled: value.jlptPlanEnabled ?? defaultStudyPreferences.jlptPlanEnabled,
  jlptTarget: JLPT_TARGETS.includes(value.jlptTarget as JlptTarget)
    ? (value.jlptTarget as JlptTarget)
    : defaultStudyPreferences.jlptTarget,
  planExamKind: isExamKind(value.planExamKind) ? value.planExamKind : "jlpt",
  // 格式不合法就当没填,由 jlpt/status.ts 回落到自动算下一场
  jlptExamDate: /^\d{4}-\d{2}-\d{2}$/.test(String(value.jlptExamDate ?? ""))
    ? String(value.jlptExamDate)
    : defaultStudyPreferences.jlptExamDate,
  jlptPlanStartedOn: /^\d{4}-\d{2}-\d{2}$/.test(String(value.jlptPlanStartedOn ?? ""))
    ? String(value.jlptPlanStartedOn)
    : defaultStudyPreferences.jlptPlanStartedOn
});

export const getStudyPreferences = (): StudyPreferences => {
  try {
    const raw = localStorage.getItem(KEY);
    return normalizeStudyPreferences(raw ? JSON.parse(raw) : {});
  } catch {
    return defaultStudyPreferences;
  }
};

const localIsoDate = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export const PLAN_QUOTA_KEYS = [
  "dailyGoal", "reviewCap", "grammarDailyGoal", "grammarReviewCap",
  "kanjiDailyGoal", "kanjiReviewCap", "confusionDailyGoal", "confusionReviewCap"
] as const;

export const saveStudyPreferences = (preferences: StudyPreferences, options: { keepPlanAnchor?: boolean; fromLevelPlanSync?: boolean } = {}) => {
  const normalized = normalizeStudyPreferences(preferences);
  // 目标或考期变了才重开计划。旧的手填考期缺锚时，保留 21 天巩固期的回退。
  const previous = getStudyPreferences();
  if (!options.keepPlanAnchor && ((!normalized.jlptPlanStartedOn && !normalized.jlptExamDate)
    || previous.jlptTarget !== normalized.jlptTarget || previous.planExamKind !== normalized.planExamKind || previous.jlptExamDate !== normalized.jlptExamDate)) {
    normalized.jlptPlanStartedOn = localIsoDate();
  }
  if (!options.fromLevelPlanSync) {
    let hasPlan = false;
    try {
      hasPlan = Boolean(getState("starting_level", ""));
    } catch { /* 词库尚未打开时本机偏好照常保存；计划创建时会补齐同步状态。 */ }
    if (hasPlan) {
        if (previous.jlptPlanEnabled !== normalized.jlptPlanEnabled) setState("jlpt_plan_enabled", normalized.jlptPlanEnabled ? "1" : "0");
        if (previous.jlptTarget !== normalized.jlptTarget) setState("jlpt_plan_target", normalized.jlptTarget);
        if (previous.planExamKind !== normalized.planExamKind) setState("jlpt_plan_exam_kind", normalized.planExamKind);
        if (previous.jlptExamDate !== normalized.jlptExamDate) setState("jlpt_plan_exam_date", normalized.jlptExamDate);
        if (previous.jlptPlanStartedOn !== normalized.jlptPlanStartedOn) setState("jlpt_plan_started_on", normalized.jlptPlanStartedOn);
        if (PLAN_QUOTA_KEYS.some((key) => previous[key] !== normalized[key])) {
          setState("level_plan_quotas", JSON.stringify(Object.fromEntries(PLAN_QUOTA_KEYS.map((key) => [key, normalized[key]]))));
        }
    }
  }
  localStorage.setItem(KEY, JSON.stringify(normalized));
  window.dispatchEvent(new CustomEvent(PREFERENCES_EVENT, { detail: normalized }));
  return normalized;
};

export const kanaGatePending = () => {
  try {
    return getState("starting_level", "") === "kana-none" && getState("kana_completed", "0") !== "1";
  } catch { return false; }
};

export const POST_EXAM_LIGHT_DAYS = 7;
const POST_EXAM_CHOICE_KEY = "post_exam_choice";

/** 只对已设 JLPT 计划的那一场考试生效；自动考期也要有计划锚点。 */
const activeJlptCalendar = (now: Date, prefs: StudyPreferences) => {
  if (!prefs.jlptPlanEnabled || prefs.planExamKind !== "jlpt") return null;
  const started = parseExamDate(prefs.jlptPlanStartedOn);
  const exam = parseExamDate(prefs.jlptExamDate) ?? (started ? defaultExamDate("jlpt", started) : null);
  if (!exam || (started && started > exam)) return null;
  try {
    if (!prefs.jlptExamDate && !getState("starting_level", "")) return null;
  } catch { return null; }
  return { exam, ...planCalendar(now, exam, started) };
};

const pausesNew = (phase?: PlanPhase) => phase === "consolidate" || phase === "exam-week" || phase === "exam-day";
export const preExamNewPaused = (now = new Date(), prefs = getStudyPreferences()) =>
  pausesNew(activeJlptCalendar(now, prefs)?.phase);

const recoveryFor = (plan: ReturnType<typeof activeJlptCalendar>, target: JlptTarget) => {
  if (!plan || plan.daysLeft >= 0 || plan.daysLeft < -POST_EXAM_LIGHT_DAYS) return null;
  return { key: formatExamDate(plan.exam), target, daysLeft: POST_EXAM_LIGHT_DAYS + plan.daysLeft + 1 };
};

export const postExamRecovery = (now = new Date(), prefs = getStudyPreferences()) =>
  recoveryFor(activeJlptCalendar(now, prefs), prefs.jlptTarget);

export const postExamChoice = (key: string): "light" | "usual" | null => {
  try {
    const [savedKey, choice] = getState(POST_EXAM_CHOICE_KEY, "").split("|");
    return savedKey === key && (choice === "light" || choice === "usual") ? choice : null;
  } catch { return null; }
};

export const choosePostExamIntensity = (key: string, choice: "light" | "usual") =>
  setState(POST_EXAM_CHOICE_KEY, `${key}|${choice}`);

export const isPostExamLightActive = (now = new Date()) => {
  const recovery = postExamRecovery(now);
  return Boolean(recovery && postExamChoice(recovery.key) !== "usual");
};

/**
 * 单词 / 语法各自保存「往上 / 回补 / 先不加」的回答（level-advance.ts 出题）。
 * 选「先不加」= 先把这一级剩下的新内容学完（每日量封顶在剩余数，不溢出到下一级），
 * 学到 100% 之后才停：覆盖层把该类每日量压成 0，停满一周自动恢复并再问一次。一周从「学到 100%」那刻起算
 * （stoppedAt，由 levelAdvancePrompt 在主页刷新时记），不从点按钮起算。和考后轻量期同一套办法：不改用户存的每日新词数。
 * 状态进 app_state（跟账号同步，和 post_exam_choice 一样），不能放 localStorage。
 */
export const LEVEL_ADVANCE_KEY = "level_advance";
export const LEVEL_ADVANCE_PAUSE_MS = 7 * 24 * 60 * 60 * 1000;
export type LevelAdvanceKind = "words" | "grammar";
export interface LevelAdvanceKindState {
  /** 已回答过「往上 / 回补」的级别 */
  answered: string[];
  /** 点了「先不加」的时刻（ms），0 = 没暂停过 */
  pausedAt: number;
  /** 那一级学到 100%、新内容真正停下的时刻（ms），0 = 还没学完 */
  stoppedAt: number;
  pausedLevel: string;
  upTo: JlptTarget | "";
  backfill: JlptTarget | "";
}
export type LevelAdvanceState = Record<LevelAdvanceKind, LevelAdvanceKindState>;
export const readLevelAdvance = (): LevelAdvanceState => {
  const readKind = (value: Partial<LevelAdvanceKindState> | null | undefined): LevelAdvanceKindState => ({
    answered: Array.isArray(value?.answered) ? value.answered.filter((level) => JLPT_TARGETS.includes(level as JlptTarget)) : [],
    pausedAt: Number.isFinite(value?.pausedAt) && Number(value?.pausedAt) > 0 ? Number(value?.pausedAt) : 0,
    stoppedAt: Number.isFinite(value?.stoppedAt) && Number(value?.stoppedAt) > 0 ? Number(value?.stoppedAt) : 0,
    pausedLevel: value?.pausedLevel && JLPT_TARGETS.includes(value.pausedLevel as JlptTarget) ? value.pausedLevel : "",
    upTo: value?.upTo && JLPT_TARGETS.includes(value.upTo) ? value.upTo : "",
    backfill: value?.backfill && JLPT_TARGETS.includes(value.backfill) ? value.backfill : ""
  });
  try {
    const parsed = JSON.parse(getState(LEVEL_ADVANCE_KEY, "") || "null");
    // 未发布的旧扁平格式只属于单词；语法从空状态开始。
    return { words: readKind(parsed?.words ?? parsed), grammar: readKind(parsed?.grammar) };
  } catch { return { words: readKind(null), grammar: readKind(null) }; }
};
export const writeLevelAdvance = (state: LevelAdvanceState) => setState(LEVEL_ADVANCE_KEY, JSON.stringify(state));
/** 学习前沿只扩学习范围，不能改绑定考期与推荐量的 jlptTarget。 */
export const levelAdvanceTarget = (kind: LevelAdvanceKind): JlptTarget => JLPT_TARGETS[Math.max(
  JLPT_TARGETS.indexOf(getStudyPreferences().jlptTarget),
  JLPT_TARGETS.indexOf(readLevelAdvance()[kind].upTo as JlptTarget)
)];
export const levelUnseenContent = (kind: LevelAdvanceKind, level: string): number => firstValue<number>(
  kind === "words"
    ? `SELECT COUNT(*) FROM words w LEFT JOIN progress p ON p.word_id = w.id
       WHERE w.jlpt_level = ? AND NOT ${collocationWordSql()} AND ${newWordEligibleSql()}`
    : `SELECT COUNT(*) FROM grammar_points g LEFT JOIN grammar_progress p ON p.grammar_id = g.id
       WHERE g.level = ? AND COALESCE(p.seen_count, 0) = 0 AND COALESCE(p.known_forever, 0) = 0`, [level], 0);
/** 暂停对该类新内容的封顶；null = 不封顶。没学完 100% 时封在剩余数，学完后一周内是 0。 */
export const levelAdvanceNewCap = (kind: LevelAdvanceKind, now = new Date()): number | null => {
  const { pausedAt, stoppedAt, pausedLevel } = readLevelAdvance()[kind];
  if (pausedAt <= 0 || pausedLevel !== levelAdvanceTarget(kind)) return null;
  if (stoppedAt > 0) return now.getTime() - stoppedAt < LEVEL_ADVANCE_PAUSE_MS ? 0 : null;
  try { return levelUnseenContent(kind, pausedLevel); } catch { return null; }
};

const NO_NEW = { dailyGoal: 0, grammarDailyGoal: 0, kanjiDailyGoal: 0, confusionDailyGoal: 0 };

/** 压力预测和实际排题共用轻量期复习上限。 */
export const postExamReviewCaps = (prefs: StudyPreferences) => {
  const capAt = (cap: number, maximum: number) => cap > 0 ? Math.min(cap, maximum) : maximum;
  const planCapAt = (cap: number, maximum: number) => cap === PLAN_REVIEW_DISABLED ? cap : capAt(cap, maximum);
  return {
    reviewCap: capAt(prefs.reviewCap, 60),
    grammarReviewCap: planCapAt(prefs.grammarReviewCap, 10),
    kanjiReviewCap: planCapAt(prefs.kanjiReviewCap, 10),
    confusionReviewCap: planCapAt(prefs.confusionReviewCap, 5)
  };
};

/** 各阶段只覆盖实际排题额度；平时的额度由用户保存。 */
export const getEffectiveStudyPreferences = (now = new Date()): StudyPreferences => {
  const saved = getStudyPreferences();
  const exam = activeJlptCalendar(now, saved);
  if (pausesNew(exam?.phase)) return { ...saved, ...NO_NEW };
  const recovery = recoveryFor(exam, saved.jlptTarget);
  if (recovery && postExamChoice(recovery.key) !== "usual") return { ...saved, ...NO_NEW, ...postExamReviewCaps(saved) };
  const wordCap = levelAdvanceNewCap("words", now);
  const grammarCap = levelAdvanceNewCap("grammar", now);
  return {
    ...saved,
    dailyGoal: wordCap === null ? saved.dailyGoal : Math.min(saved.dailyGoal, wordCap),
    grammarDailyGoal: grammarCap === null ? saved.grammarDailyGoal : Math.min(saved.grammarDailyGoal, grammarCap)
  };
};

export const getDailyWordGoal = () => kanaGatePending() ? 0 : getEffectiveStudyPreferences().dailyGoal;
export const getDailyGrammarGoal = () => getEffectiveStudyPreferences().grammarDailyGoal;
export const getReviewCapPreference = () => getEffectiveStudyPreferences().reviewCap;

/** 自动考期需要锚点来固定场次；手填考期无需在启动时重开计划。 */
export const ensureJlptPlanAnchor = () => {
  const prefs = getStudyPreferences();
  if (!prefs.jlptPlanStartedOn && !prefs.jlptExamDate) saveStudyPreferences(prefs);
};

export const getJlptPlanPreferences = () => {
  const prefs = getStudyPreferences();
  return {
    enabled: prefs.jlptPlanEnabled,
    target: prefs.jlptTarget,
    examKind: prefs.planExamKind,
    examDate: prefs.jlptExamDate,
    startedOn: prefs.jlptPlanStartedOn
  };
};

// 获取实际应用的主题；system 会跟随 iOS / 浏览器的外观设置。
export const getResolvedTheme = (): "light" | "dark" => {
  const prefs = getStudyPreferences();

  if (prefs.theme === "light" || prefs.theme === "dark") return prefs.theme;

  if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }

  return "light";
};

// 应用主题到 DOM
export const applyTheme = () => {
  const resolved = getResolvedTheme();
  document.documentElement.setAttribute("data-theme", resolved);
  console.log('✅ Theme applied:', resolved);
};

/**
 * 把动效档位写到 <html data-motion>,CSS 按属性降级。
 * 放 DOM 属性而不是 React state:动画写在 CSS 里,组件不需要知道当前档位。
 */
export const applyMotionLevel = (level: MotionLevel = getStudyPreferences().motionLevel) => {
  document.documentElement.setAttribute("data-motion", level);
};

/**
 * JS 驱动的动效(rAF 数字滚动这类)能不能跑。
 *
 * CSS 那套 `data-motion` 降级管不到它们 —— 属性选择器改不了 requestAnimationFrame,
 * 所以这类动效必须自己问一次。口径跟着 CSS 走:
 *   full     → 跑;
 *   reduced  → 不跑(这一档的定义就是「掐掉入场」,数字滚动正属于入场);
 *   off / 系统「减少动态效果」→ 不跑。
 * 不跑不等于不更新:调用方该显示什么数字还是什么数字,只是一步到位不滚。
 */
export const jsMotionAllowed = (): boolean => {
  if (typeof window === "undefined") return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  return getStudyPreferences().motionLevel === "full";
};

// 偏好一变就同步到 DOM,设置页改完立刻生效,不用刷新
if (typeof window !== "undefined") {
  window.addEventListener(PREFERENCES_EVENT, (event) => {
    const detail = (event as CustomEvent<StudyPreferences>).detail;
    applyTheme();
    applyMotionLevel(detail?.motionLevel ?? getStudyPreferences().motionLevel);
  });
}
