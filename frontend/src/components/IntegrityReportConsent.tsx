import { useEffect, useState } from "react";
import { useStudyBreakTabBar } from "../hooks/useStudyActivity";
import { getIntegrityReportChoice, setIntegrityReportChoice } from "../lib/feedback";

const INTEGRITY_REPORT_EVENT = "shushugo:integrity-report";

export function IntegrityReportConsent({ blocked, onOpenPrivacy }: {
  blocked: boolean;
  onOpenPrivacy(): void;
}) {
  const [choice, setChoice] = useState(getIntegrityReportChoice);
  useEffect(() => {
    // 小程序切页后首页仍挂载，其他页面的选择也必须立即关闭它的弹窗。
    const refresh = () => setChoice(getIntegrityReportChoice());
    window.addEventListener(INTEGRITY_REPORT_EVENT, refresh);
    refresh();
    return () => window.removeEventListener(INTEGRITY_REPORT_EVENT, refresh);
  }, []);
  const open = choice === null && !blocked;
  useStudyBreakTabBar(open);
  if (!open) return null;

  const choose = (on: boolean) => {
    setIntegrityReportChoice(on);
    setChoice(on ? "on" : "off");
  };

  return (
    <div className="fixed inset-0 z-[10001] grid place-items-center bg-black/45 p-4" role="presentation">
      <section className="ds-card w-full max-w-sm p-5" role="dialog" aria-modal="true" aria-label="隐私政策更新">
        <h2 className="text-xl font-black">隐私政策更新</h2>
        <p className="mt-3 text-sm leading-6" style={{ color: "var(--ds-ink-2)" }}>学习记录读不出、存不下时，自动告诉开发者是哪类问题、涉及几条。不含学习内容。</p>
        <button type="button" className="ds-btn-soft focus-ring mt-3 text-sm" onClick={onOpenPrivacy}>查看隐私政策</button>
        <div className="mt-5 grid grid-cols-2 gap-2">
          <button type="button" className="ds-btn focus-ring" onClick={() => choose(true)}>同意并开启</button>
          <button type="button" className="ds-btn-soft focus-ring" onClick={() => choose(false)}>不开启</button>
        </div>
      </section>
    </div>
  );
}
