import { Capacitor } from '@capacitor/core';

const reportedDeltaIssues = new Set<string>();

/** 反馈引用由主包传入；在异步块导入反馈模块会复制订阅/候选队列。 */
export async function sendIntegrityReport(prefix: string, rows: number, error: string | undefined,
  feedback: typeof import('./feedback'), postFeedbackReport: typeof import('./sync-api').postFeedbackReport): Promise<void> {
  // 去重也留在异步块；首次 await 前认领，多个页面并发上报时仍只发一条。
  if (reportedDeltaIssues.has(prefix)) return;
  reportedDeltaIssues.add(prefix);
  // 只传固定错误类别及行数，不转发可能带 SQL 绑定值/学习内容的原始 Error。
  const message = error === undefined ? `${prefix} rows=${rows}` : `${prefix} bytes=${rows} error=${error}`;
  const diagnostics = {
    appVersion: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '',
    platform: Capacitor.getPlatform?.() === 'wechat' ? 'wechat' as const : Capacitor.isNativePlatform() ? 'ios' as const : 'web' as const,
    system: { name: '', version: '' }, route: '', recentErrors: [], perfMarks: [], recentRoutes: [], lastOperation: ''
  };
  if (feedback.getAutoSendErrors() || feedback.getIntegrityReportChoice() === 'on') {
    await postFeedbackReport({ kind: 'error', message,
      platform: diagnostics.platform, app_version: diagnostics.appVersion, route: '' });
  } else feedback.emitReportCandidate({ kind: 'error', message, diagnostics });
}
