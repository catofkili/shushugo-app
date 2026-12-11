import { useEffect, useRef, useState } from "react";
import { DailyPlanRing, type RingValue } from "./DailyPlanRing";
import { RING_COLORS } from "./daily-plan-ring-geometry";
import {
  arrangedPlan, dailyPlanView, hasPendingPlanTotal, saveDailyPlan, stampPlanCaps, PLAN_KINDS, PLAN_LABELS, SECONDS_PER_CARD,
  type DailyPlanView, type PlanKind
} from "../lib/daily-plan";
import { GRAMMAR_INTENSITY_MAX, INTENSITY_MAX, MAX_DAILY_REVIEW, PREFERENCES_EVENT } from "../lib/studyPreferences";
import { refreshTodayWordPlan } from "../lib/api";
import { notifyProgressUpdated } from "../lib/progress-events";
import { useProgressUpdates } from "../lib/use-progress-updates";
import { refreshMixedCardTasks } from "../lib/mixed-cards";
import { getDatabase } from "../lib/database";
import { useEntitlements } from "../hooks/useEntitlements";
import { DailyPlanSlider } from "./DailyPlanSlider";

/**
 * 每日学习量的三个入口放在一起：圆环（随手拖）、数字表单（朴实无华，八个框）、备考一键。
 * 三者改的是同一份 studyPreferences（daily-plan.saveDailyPlan），改完重排今天的计划。
 * 主页和设置页都渲染这一个组件，`compact` 只影响布局。
 */
interface Props {
  compact?: boolean;
}

type Plan = Record<PlanKind, RingValue>;
const FRESH_MAX: Record<PlanKind, number> = { words: INTENSITY_MAX, grammar: GRAMMAR_INTENSITY_MAX, kanji: 50, confusion: 20 };

/**
 * 每个学习模式会出圆环上的哪几段。用户问「总量 406 为什么大卡只有三百多」——因为经典模式只出单词那段；
 * 圆环中间的数和「今天总量」只算当前模式会出的段，不出的段画淡。
 * 错题本 / 反向 / 汉字读音各有自己的题池，不按这个圆环排。
 */
const toPlan = (view: DailyPlanView): Plan => Object.fromEntries(
  view.segments.map((segment) => [segment.kind, { fresh: segment.fresh, review: segment.review }])
) as Plan;

const minutesFor = (plan: Plan, active: PlanKind[]) => Math.round(active.reduce((sum, kind) => sum + (plan[kind].fresh + plan[kind].review) * SECONDS_PER_CARD[kind], 0) / 60);

export const DailyPlanPanel = ({ compact = false }: Props) => {
  const entitlements = useEntitlements();
  const [view, setView] = useState<DailyPlanView | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [totalDraft, setTotalDraft] = useState<string | null>(null);
  const planRef = useRef<Plan | null>(null);
  planRef.current = plan;
  const [focus, setFocus] = useState<PlanKind | null>("words");
  const [showForm, setShowForm] = useState(false);
  // 撤回栈：会话内每次改动前的快照。退出页面就没了 —— 它是「手滑了退一步」，不是历史记录。
  const [history, setHistory] = useState<Plan[]>([]);
  const dragStartRef = useRef<Plan | null>(null);
  const active: PlanKind[] = entitlements.isPro ? PLAN_KINDS : ["words"];

  const reload = () => {
    try {
      const next = dailyPlanView();
      setView(next);
      setPlan(toPlan(next));
    } catch {
      // 词库还没就绪：面板先空着，PROGRESS/PREFERENCES 事件到了再算
    }
  };
  useEffect(() => {
    reload();
    window.addEventListener(PREFERENCES_EVENT, reload);
    return () => {
      window.removeEventListener(PREFERENCES_EVENT, reload);
    };
  }, []);
  useProgressUpdates(reload);

  if (!view || !plan) return null;

  /**
   * 落盘 + 重排今天的计划。⚠️ 这一步很重（refreshTodayWordPlan 是几十条 SQL，重排清单要删表重建），
   * 拖圆环时**每帧只能改状态**（preview），松手那一下再 persist —— 第一版每帧都 persist，掉帧严重。
   */
  const persist = (next: Plan, standing = false) => {
    saveDailyPlan(next, standing, view);
    try { refreshTodayWordPlan(); refreshMixedCardTasks(getDatabase()); } catch { /* 词库没就绪，下次进页面自然会排 */ }
    notifyProgressUpdated();
  };
  /** 拖动中：只改本地状态，不写盘。第一帧记下起点，松手时压进撤回栈。 */
  const preview = (next: Plan) => {
    if (!dragStartRef.current) dragStartRef.current = plan;
    // 小程序 onChange 会在同一事件里紧接着 commit，不能等 React 下一帧才更新 ref。
    // 圆环把量拖进原本空的一段时默认算新学，停新时只能挪复习量。
    const visible = view.freshPaused ? Object.fromEntries(PLAN_KINDS.map((kind) => [kind, {
      fresh: 0, review: next[kind].review + next[kind].fresh
    }])) as Plan : next;
    planRef.current = visible;
    setPlan(visible);
  };
  const commitDrag = () => {
    const start = dragStartRef.current;
    dragStartRef.current = null;
    if (!start || !planRef.current) return;
    // 快照要在落盘之前带上当时的 cap，撤回才还原得了上限（stampPlanCaps）
    const snapshot = stampPlanCaps(start);
    setHistory((stack) => [...stack, snapshot].slice(-30));
    persist(planRef.current);
  };
  /** 一次性改动（表单、总量、补建议、一键安排）：立刻落盘。表单填的数字是「平时额度」（standing）。 */
  const commit = (next: Plan, standing = false) => {
    const snapshot = stampPlanCaps(plan);
    setHistory((stack) => [...stack, snapshot].slice(-30));
    setPlan(next);
    persist(next, standing);
  };

  // 「今天总量」= 当前模式会出的段之和；改总量也只在这几段之间等比缩放
  const total = active.reduce((sum, kind) => sum + plan[kind].fresh + plan[kind].review, 0);

  const undo = () => {
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory((stack) => stack.slice(0, -1));
    setPlan(previous);
    persist(previous);
  };

  /** 一键安排：复习回到自动档，新学 = 平时的额度（daily-plan.arrangedPlan）。 */
  const arrange = () => commit(arrangedPlan(view));

  /** 改总量：四段等比缩放，四舍五入后的差额记到单词上。 */
  const setTotal = (nextTotal: number) => {
    const clean = Math.max(0, Math.min(2000, Math.floor(nextTotal) || 0));
    if (!active.length) return;
    if (total === 0) {
      commit({ ...plan, [active[0]]: view.freshPaused ? { fresh: 0, review: clean } : { fresh: clean, review: 0 } });
      return;
    }
    const ratio = clean / total;
    const next = { ...plan };
    active.forEach((kind) => { next[kind] = { fresh: Math.round(plan[kind].fresh * ratio), review: Math.round(plan[kind].review * ratio) }; });
    const drift = clean - active.reduce((sum, kind) => sum + next[kind].fresh + next[kind].review, 0);
    const first = active[0];
    next[first] = { ...next[first], review: Math.max(0, next[first].review + drift) };
    commit(next);
  };
  const saveTotalDraft = () => {
    if (totalDraft === null) return;
    if (hasPendingPlanTotal(totalDraft, total)) setTotal(Number(totalDraft) || 0);
    setTotalDraft(null);
  };

  const focused = focus ? view.segments.find((segment) => segment.kind === focus)! : null;
  const focusedCount = focus ? plan[focus].fresh + plan[focus].review : 0;
  const reviewExtras = focus ? (view.priorExtras?.[focus] ?? 0) + (focus === "words" ? view.wordExtras : 0) : 0;
  // 先验/压轴不由普通复习 cap 控制；单词 cap 至少为 1，不能给出保存后会反弹的滑杆值。
  const reviewMin = reviewExtras + (focus === "words" && focused!.pool.due > reviewExtras ? 1 : 0);

  return (
    <div className={`zoo-plan ${compact ? "zoo-plan-compact" : ""}`}>
      <div className="zoo-plan-main">
        <DailyPlanRing value={plan} onChange={preview} onCommit={commitDrag} active={active} focus={focus} onFocus={setFocus} size={compact ? 200 : 240} />
        <div className="zoo-plan-side">
          {/* 「今天总量」是一个可以直接改的大数；用时收成一枚胶囊。
              用时按 SECONDS_PER_CARD 的标准节奏算、不看个人历史（见 CLAUDE.md）。这句解释原先放在 title 里，
              2026-12-11 作者要求删掉界面上所有「按…估算、不代表…」式的防御性说明，title 一并删了，别再加回来。 */}
          <div className="zoo-plan-headline">
            <label>
              今天
              <input
                type="number"
                min={0}
                max={2000}
                value={totalDraft ?? total}
                disabled={!active.length}
                onFocus={() => { if (totalDraft === null) setTotalDraft(String(total)); }}
                onChange={(event) => setTotalDraft(event.target.value)}
                onBlur={saveTotalDraft}
                aria-label="今天总量"
              />
              项
            </label>
            {hasPendingPlanTotal(totalDraft, total) && (
              <button
                type="button"
                className="ds-btn zoo-plan-save"
                onMouseDown={(event) => event.preventDefault()}
                onTouchStart={(event) => event.preventDefault()}
                onTouchEnd={(event) => { event.preventDefault(); saveTotalDraft(); }}
                onClick={saveTotalDraft}
              >保存</button>
            )}
            <span className="ds-pill">约 {minutesFor(plan, active)} 分钟</span>
          </div>
          <ul className="zoo-plan-legend">
            {view.segments.map((segment) => {
              const count = plan[segment.kind].fresh + plan[segment.kind].review;
              // 说清是哪一项低（和「低于建议」同样四个字，窄屏不多占一行）：只写「低于建议」时，
              // 作者 09-26 一键安排完看见它，猜不出是新学还是复习。
              const lowFresh = plan[segment.kind].fresh < segment.suggest.fresh;
              const lowReview = plan[segment.kind].review < segment.suggest.review;
              const below = lowFresh && lowReview ? " · 低于建议" : lowFresh ? " · 新学偏少" : lowReview ? " · 复习偏少" : "";
              return (
                <li key={segment.kind} className={`${focus === segment.kind ? "on" : ""} ${active.includes(segment.kind) ? "" : "off"}`} onClick={() => setFocus(focus === segment.kind ? null : segment.kind)}>
                  <i style={{ background: RING_COLORS[segment.kind] }} />
                  <span>{segment.label}</span>
                  <b>{count}</b>
                  <small>新 {plan[segment.kind].fresh} · 复 {plan[segment.kind].review}{below}</small>
                </li>
              );
            })}
          </ul>
        </div>
      </div>

      {focus && focused && (
        <div className="zoo-plan-zoom" style={{ borderColor: RING_COLORS[focus] }}>
          <p className="zoo-plan-zoom-title">
            {PLAN_LABELS[focus]} · {focusedCount} 项
          </p>
          <p className="zoo-plan-zoom-meta">
            新学 <b>{plan[focus].fresh}</b>（建议 ≥ {focused.suggest.fresh}，剩 {focused.pool.unseen} 没学）
          </p>
          <DailyPlanSlider
            value={plan[focus].fresh}
            max={FRESH_MAX[focus]}
            disabled={view.freshPaused}
            label={`${PLAN_LABELS[focus]}新学数量`}
            color={RING_COLORS[focus]}
            onChange={(fresh) => {
              preview({ ...plan, [focus]: { ...plan[focus], fresh } });
            }}
            onCommit={commitDrag}
          />
          <p className="zoo-plan-zoom-meta">
            复习 <b>{plan[focus].review}</b>（建议 ≥ {focused.suggest.review}，今天到期 {focused.pool.due}）
          </p>
          <DailyPlanSlider
            value={plan[focus].review}
            min={reviewMin}
            max={Math.max(reviewMin + 1, plan[focus].review, Math.min(focused.pool.due, MAX_DAILY_REVIEW + reviewExtras))}
            disabled={focused.pool.due <= reviewMin}
            label={`${PLAN_LABELS[focus]}复习数量`}
            color={RING_COLORS[focus]}
            onChange={(review) => preview({ ...plan, [focus]: { ...plan[focus], review } })}
            onCommit={commitDrag}
          />
          {(plan[focus].review < focused.suggest.review || plan[focus].fresh < focused.suggest.fresh) && (
            <button
              className="zoo-plan-suggest"
              onClick={() => commit({ ...plan, [focus]: { fresh: Math.max(plan[focus].fresh, focused.suggest.fresh), review: Math.max(plan[focus].review, focused.suggest.review) } })}
            >
              补到建议值 →
            </button>
          )}
        </div>
      )}

      <div className="zoo-plan-row">
        <span className="zoo-plan-actions">
          <button className="zoo-plan-link" onClick={() => setShowForm((open) => !open)}>{showForm ? "收起数字" : "直接改数字"}</button>
          <button className="zoo-plan-link" disabled={history.length === 0} onClick={undo}>撤回</button>
          <button className="zoo-plan-link" onClick={arrange}>一键安排</button>
        </span>
        <span className="zoo-plan-dim">{view.freshPaused ? "暂停新学" : view.daysLeft < 0 ? "已考完" : `距下次 JLPT ${view.daysLeft} 天`}</span>
      </div>
      {showForm && (
        <table className="zoo-plan-form">
          <thead><tr><th /><th>新学</th><th>复习</th></tr></thead>
          <tbody>
            {PLAN_KINDS.map((kind) => (
              <tr key={kind}>
                <th><i style={{ background: RING_COLORS[kind] }} />{PLAN_LABELS[kind]}</th>
                <td><input type="number" min={0} value={plan[kind].fresh} disabled={view.freshPaused} onChange={(event) => commit({ ...plan, [kind]: { ...plan[kind], fresh: Math.max(0, Number(event.target.value) || 0) } }, true)} /></td>
                <td><input type="number" min={0} value={plan[kind].review} onChange={(event) => commit({ ...plan, [kind]: { ...plan[kind], review: Math.max(0, Number(event.target.value) || 0) } })} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

    </div>
  );
};
