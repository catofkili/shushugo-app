import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  cursor: 0, values: [] as unknown[], runEffects: false, cleanups: [] as (() => void)[],
  page: "home", navigate: vi.fn(), tabBar: vi.fn()
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const slot = h.cursor++;
    const values = h.values;
    if (!(slot in values)) values[slot] = typeof initial === "function" ? initial() : initial;
    return [values[slot], (next: unknown) => { values[slot] = next; }];
  },
  useRef: (initial: unknown) => h.values[h.cursor++] ??= { current: initial },
  useEffect: (effect: () => void | (() => void)) => {
    const slot = h.cursor++;
    if (!h.runEffects || slot in h.values) return;
    h.values[slot] = true;
    const cleanup = effect();
    if (cleanup) h.cleanups.push(cleanup);
  }
}));
vi.mock("../hooks/useStudyActivity", () => ({ useStudyBreakTabBar: h.tabBar }));
vi.mock("../hooks/useEntitlements", () => ({ useEntitlements: () => ({ isPro: false }) }));
vi.mock("../app/AppContext", () => ({
  AppContextProvider: () => null,
  useApp: () => ({ state: { page: h.page }, navigate: h.navigate, cloudSession: {}, feedbackComposerOpen: false })
}));
vi.mock("../lib/sync-api", () => ({ postFeedbackReport: vi.fn() }));
vi.mock("../lib/storage", () => ({}));
vi.mock("./AuthDialog", () => ({ AuthDialog: () => null }));
vi.mock("./CapybaraMascot", () => ({ CapybaraMascot: () => null, MascotSay: () => null }));
vi.mock("./LevelSetup", () => ({ LevelSetup: () => null }));
vi.mock("./Paywall", () => ({ Paywall: () => null }));
vi.mock("./StudyFocusDock", () => ({ StudyFocusDock: () => null }));
vi.mock("./ReportPrompt", () => ({ ReportPrompt: () => null }));
vi.mock("./FeedbackComposer", () => ({ FeedbackComposer: () => null }));
vi.mock("./DailyPlanPanel", () => ({ DailyPlanPanel: () => null }));
vi.mock("./KanjiUnitPlanSettings", () => ({ KanjiUnitPlanSettings: () => null }));
vi.mock("./MascotSay", () => ({ MascotSay: () => null }));

import { IntegrityReportConsent } from "./IntegrityReportConsent";
import { AppShell } from "../app/AppShell";
import { SettingsPage } from "../pages/SettingsPage";
import { getAutoSendErrors, getIntegrityReportChoice, setIntegrityReportChoice } from "../lib/feedback";

const find = (tree: ReactNode, match: (element: ReactElement<any>) => boolean): ReactElement<any> => {
  let found: ReactElement<any> | undefined;
  const visit = (node: ReactNode) => {
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if (match(node)) found = node;
    Children.forEach(node.props.children, visit);
  };
  visit(tree);
  if (!found) throw new Error("未找到控件");
  return found;
};
const consent = (blocked = false) => {
  h.cursor = 0;
  h.runEffects = true;
  try { return IntegrityReportConsent({ blocked, onOpenPrivacy: h.navigate }); }
  finally { h.runEffects = false; }
};
const click = (tree: ReactNode, label: string) => find(tree, node => node.type === "button" && node.props.children === label).props.onClick();
const remount = () => { h.cursor = 0; h.values = []; };

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }
  });
  vi.stubGlobal("window", new EventTarget());
  vi.clearAllMocks();
  remount();
  h.page = "home";
});
afterEach(() => {
  h.cleanups.splice(0).forEach(cleanup => cleanup());
  vi.unstubAllGlobals();
});

it.each([true, false])("未选择时出现，选择 %s 后立即关闭，重新挂载也不再出现", on => {
  expect(consent()).not.toBeNull();
  expect(h.tabBar).toHaveBeenLastCalledWith(true);
  click(consent(), on ? "同意并开启" : "不开启");
  expect(getIntegrityReportChoice()).toBe(on ? "on" : "off");
  expect(consent()).toBeNull();
  expect(h.tabBar).toHaveBeenLastCalledWith(false);
  remount();
  expect(consent()).toBeNull();
  expect(getAutoSendErrors()).toBe(false);
});

it.each(["on", "off"] as const)("已有 %s 选择时不弹", choice => {
  setIntegrityReportChoice(choice === "on");
  expect(consent()).toBeNull();
});

it.each([true, false])("备考页选择 %s 后，首次设定期间已挂载的首页不再弹窗", on => {
  const home = h.values;
  expect(consent(true)).toBeNull();
  remount();
  const plan = h.values;
  click(consent(), on ? "同意并开启" : "不开启");
  expect(consent()).toBeNull();
  h.values = home;
  expect(consent()).toBeNull();
  expect(h.tabBar).toHaveBeenLastCalledWith(false);
  h.values = plan;
  expect(consent()).toBeNull();
});

it.each([true, false])("设置改为 %s 后，其他已挂载页面也不再询问", on => {
  const home = h.values;
  expect(consent()).not.toBeNull();
  remount();
  const settings = SettingsPage({ onBack: vi.fn(), onRequireAuth: vi.fn() });
  find(settings, node => node.props.label === "学习记录故障自动上报").props.onChange(on);
  h.values = home;
  expect(consent()).toBeNull();
  expect(getIntegrityReportChoice()).toBe(on ? "on" : "off");
});

it.each(["levelSetupOpen", "authOpen", "paywallTarget"])("AppShell 的 %s 打开时等待，关闭后才显示", blocker => {
  const props = { context: {}, className: "", children: null, achievementPop: null, notice: "",
    authOpen: false, levelSetupOpen: false, trialEndedOpen: false };
  const overlay = (extra = {}) => {
    const shell = AppShell({ ...props, ...extra } as Parameters<typeof AppShell>[0]);
    const global = find(shell, node => typeof node.type === "function" && node.type.name === "GlobalOverlays");
    const renderOverlays = global.type as (props: typeof global.props) => ReactNode;
    const tree = renderOverlays(global.props);
    return find(tree, node => node.type === IntegrityReportConsent);
  };
  let modal = overlay({ [blocker]: blocker === "paywallTarget" ? "general" : true });
  h.cursor = 0;
  expect(IntegrityReportConsent(modal.props)).toBeNull();
  expect(h.tabBar).toHaveBeenLastCalledWith(false);
  modal = overlay();
  h.cursor = 0;
  expect(IntegrityReportConsent(modal.props)).not.toBeNull();
  modal.props.onOpenPrivacy();
  expect(h.navigate).toHaveBeenCalledWith("privacy-policy");
  h.page = "privacy-policy";
  expect(overlay().props.blocked).toBe(true);
  expect(getIntegrityReportChoice()).toBeNull();
});

it("查看政策不代替同意，返回后仍需选择", () => {
  click(consent(), "查看隐私政策");
  expect(h.navigate).toHaveBeenCalledOnce();
  expect(getIntegrityReportChoice()).toBeNull();
  expect(consent(true)).toBeNull();
  expect(consent()).not.toBeNull();
});

it.each([null, "on", "off"] as const)("设置开关读取 %s，修改的就是弹窗使用的本地键", choice => {
  if (choice) setIntegrityReportChoice(choice === "on");
  const render = () => {
    h.cursor = 0;
    return SettingsPage({ onBack: vi.fn(), onRequireAuth: vi.fn() });
  };
  const toggle = () => find(render(), node => node.props.label === "学习记录故障自动上报");
  expect(toggle().props.checked).toBe(choice === "on");
  toggle().props.onChange(true);
  expect(toggle().props.checked).toBe(true);
  expect(localStorage.getItem("shushugo:integrity-report")).toBe("on");
  toggle().props.onChange(false);
  expect(getIntegrityReportChoice()).toBe("off");
  remount();
  expect(consent()).toBeNull();
});
