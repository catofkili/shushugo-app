import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const maxBytes = 1_900_000;
const maxUnapprovedPageComponentBytes = 100_000;
const coreModule = (source) => /(?:^frontend\/src\/lib\/|\/node_modules\/ts-fsrs\/)/.test(source);
const pageComponent = (source) => /^frontend\/src\/(?:components|pages)\//.test(source);
const allowedCoreDuplicates = {
  'frontend/src/lib/referral-copy.weapp.ts': 'Invite and shop routes share only immutable platform copy and a link capability flag; this module stores no session, throttle, claim or database state.',
  // W1: 异步外壳与独立页面共享以下无用户缓存的模块；反馈、支付运行态、词性缓存仍固定在主包。
  'frontend/src/lib/word-list-import.ts': 'The account import page and lazy sync replay use the same deterministic parser/materializer; all writes and cache invalidation go through the shared database and main-package word-library singleton, with no module-local user state.',
  'frontend/src/lib/profile-sync.ts': 'The lazy post-login callback and independent account routes read account-keyed pending flags and avatar signatures from shared Preferences on every call; this module retains no session, profile or retry queue in memory.',
  'frontend/src/lib/daily-plan.ts': 'The lazy setup panel and account/study plan pages calculate from the shared database and persisted preferences on every call; baseline values live in localStorage, not a module cache.',
  'frontend/src/lib/jlpt/status.ts': 'The lazy setup panel and study plan route query current database progress and persisted preferences; this module retains no user data.',
  'frontend/src/lib/plan/content-matrix.ts': 'Setup previews and plan routes share deterministic matrices over bundled content counts; user input and preview results are passed to each call and never cached.',
  'frontend/src/lib/plan/exam-load.ts': 'The plan page and preset read the shared database and preferences for each forecast. The module retains no user data or scheduler state.',
  'frontend/src/lib/plan/load-model.ts': 'Plan load estimates are pure calculations over supplied quotas and fixed age coefficients, with no module-local user state.',
  'frontend/src/lib/level-setup-flow.ts': 'Setup completion uses shared database, preferences and progress events on each call; the module owns no session state.',
  'frontend/src/lib/grammar-events.ts': 'Only immutable event-name constants are duplicated; event dispatch/listeners belong to the shared TaroWindow.',
  'frontend/src/lib/privacy-policy-content.ts': 'The lazy auth dialog and account legal pages read the same immutable bundled policy text; consent-version constants remain shared in legal-versions.ts and no consent state is stored here.',
  'frontend/src/lib/user-agreement-content.ts': 'The lazy auth dialog and account legal pages read immutable agreement text; consent records and version constants are not cached in this content module.',
  'frontend/src/lib/vocab-test.ts': 'Question selection and scoring are calculated on demand; active sessions live in the shared database, not a module cache.',
  'frontend/src/lib/grammar-meaning.ts': 'Splits a grammar meaning string into paragraphs and table rows; pure functions over the argument, no module-local state.',
  'frontend/src/lib/conjugation-explanation.ts': 'Conjugation explanations are derived from static verb-pair hints; the module keeps no user-data cache.',
  'frontend/src/lib/analytics/weekly.ts': 'Weekly metrics are calculated from query results on demand; no user records are cached in the module.',
  'frontend/src/lib/analytics/weekly-reports.ts': 'Reports are read from and written to the shared database on each call; the module keeps no report snapshot.',
  'frontend/src/lib/audio-pack-format.ts': 'SAP1 encoding/catalog validation are pure functions; there is no module-level cache.',
  'frontend/src/lib/speech-audio.ts': 'Reading normalization and audio hashes are pure functions with no user state.',
  'frontend/src/lib/audio-pack-cache.ts': 'The class definition can be duplicated; audio-pack-platform.weapp stores its sole live instance on globalThis for all route bundles.',
  'frontend/src/lib/audio-pack-platform.weapp.ts': 'globalThis.__shushugoAudioPackClient is shared by every subpackage; only that instance owns the wx file ledger and transfer queue.',
  'frontend/src/lib/speech-packs.ts': 'All catalog/cache/transfer state belongs to the process-wide client. Preferences and voice ownership are read live; plan arrays are not retained.',
  'frontend/src/lib/speech.weapp.ts': 'Only public voice-index content and package-local audio handles are cached; user preferences are read live and no study data is cached.',
  'frontend/src/lib/share-canvas.weapp.ts': 'The canvas and file sequence are temporary rendering state scoped to a page bundle, not persisted user data.',
  'frontend/src/lib/token-dictionary.ts': 'Dictionary matches are computed from the supplied database rows; results are not retained in a module cache.',
  'frontend/src/lib/page-share.weapp.ts': 'Share cards are stored on the native page instance, not in module state, so the main-package and lazy copies see the same card.',
  'frontend/src/lib/share-image.weapp.ts': 'Share and save operations use the image passed to each call and retain no mutable user state.',
  'frontend/src/lib/distinction-quiz.ts': 'Question groups and results are derived from the shared database on demand; there is no module-level user-data cache.',
  'frontend/src/lib/grammarProgressPreferences.ts': 'The WeakSet records only an idempotent legacy-migration marker per DB object; position values remain in the shared database.',
  'frontend/src/lib/study-clock.ts': 'Timer state is passed immutably between calls and belongs to the mounted page, not a module singleton.',
  'frontend/src/lib/useStudyTimer.ts': 'Timer state and intervals belong to each mounted React hook instance; no shared module state is retained.',
  'frontend/src/lib/grammar-form-target.ts': 'Grammar form matching is a pure calculation over the supplied grammar point.',
  'frontend/src/lib/grammar-title-furigana.ts': 'Memoized values are deterministic lookups over bundled title-furigana content, not user data.',
  'frontend/src/lib/grammar-key-points.ts': 'The module reads bundled grammar key-point content and retains no mutable user state.',
  'frontend/src/lib/study-totals.ts': 'Study totals are queried from the shared database on demand; query results are not cached.',
  'frontend/src/lib/grammar-numbering.ts': 'Ordinal maps are derived only from bundled grammar records and are safe package-local content caches.',
  'frontend/src/lib/yield-to-paint.ts': 'The helper schedules a paint yield and retains no state.',
  'frontend/src/lib/grammarNotes.ts': 'Notes are read from and written to app-wide localStorage on every call; this module has no in-memory note cache.',
  'frontend/src/lib/study-focus.ts': 'Each isolated route package mounts only its own study source; partial baseline windows are persisted on page exit, countdown state is deliberately discarded, and rewards are guarded by unique database ledger keys.',
  'frontend/src/lib/team-activity.ts': 'Study rows and account-keyed caches are read from SQLite/localStorage on each call; only request coalescing is module-local, and duplicate route requests merge activity idempotently on the Worker.',
  'frontend/src/lib/team-rules.ts': 'Team periods, check-in eligibility, and duel scores are pure calculations over supplied values; the module keeps no mutable state.',
  'frontend/src/lib/haptics.weapp.ts': 'Haptics call the Mini Program vibration API per invocation and keep no module state.'
};
// Route components can appear in lazy tabs and route subpackages after splitting;
// accept only this reviewed file set and fail on new or stale duplicate entries.
// 2026-10-12 拼写并入单词标签页后，DailyPlanSlider.weapp.tsx 已进入主包、不再重复；
// 24 个核心重复模块未变。改清单仍须对照本次构建，不能按旧 reports 把滑杆加回去。
const allowedPageComponentDuplicates = {
  // W1: 全局外壳预加载到 lazy/tabs，登录 / 计划页仍可独立进入；以下控件只保有挂载实例内的 UI 状态。
  'frontend/src/components/LevelSetup.tsx': 'The lazy global setup dialog and account plan page each mount their own React state; persisted settings and onboarding completion use the shared database and preferences.',
  'frontend/src/components/AuthDialog.weapp.tsx': 'The lazy global auth dialog and standalone account login route have separate mounted form state; authentication and payment runtimes remain pinned in main.',
  'frontend/src/components/ExamDatePicker.tsx': 'The lazy setup panel and account plan route each own their mounted calendar selection; the picker retains no module-level state.',
  'frontend/src/components/ScrollArea.weapp.tsx': 'The lazy overlays and independent account routes render native ScrollViews; scroll state belongs to the mounted control.',
  'frontend/src/components/GrammarMeaning.tsx': 'The grammar card, library and detail pages render this stateless presentational block from a meaning string passed as a prop; it keeps no module-level state.',
  'frontend/src/components/MascotSay.tsx': 'The lazy overlays and account setup page render this stateless presentational wrapper using the shared mascot adapter.',
  'frontend/src/components/SelectField.weapp.tsx': 'The lazy setup panel and independent account forms render native Pickers using values/callbacks passed as props; no module cache exists.',
  'frontend/src/components/DailyPlanSlider.weapp.tsx': 'The lazy setup panel and account/study plan pages render native Sliders; values and commit callbacks are owned by each mounted parent, not this stateless adapter.',
  'frontend/src/pages/Library.tsx': 'The grammar tab and grammar library subpackage each render this route from their isolated package graphs.',
  'frontend/src/pages/ConfusionPage.tsx': 'The study quiz and grammar subpackage include this route in separate package entry graphs.',
  'frontend/src/components/GrammarTermHint.weapp.tsx': 'Grammar term hints are rendered by both the lazy tab chunk and grammar/content routes (W6 weapp variant).',
  'frontend/src/components/grammar-term-hint-data.ts': 'Shared data for the GrammarTermHint weapp variant; duplicated alongside it.',
  'frontend/src/pages/ImmersiveGrammar.tsx': 'The tab bundle and grammar subpackage each contain this independently reachable route.',
  'frontend/src/components/DailyPlanPanel.tsx': 'The study tab and account routes render this panel from isolated package graphs.',
  'frontend/src/pages/GrammarFoundationPage.tsx': 'Grammar foundation navigation reaches this page from both content and grammar entry graphs.',
  'frontend/src/pages/FavoritesPage.tsx': 'Favorites is reachable from both the content and grammar package entry graphs.',
  'frontend/src/components/GrammarHighlightProvider.tsx': 'Each package needs a provider for its local React tree; its user-data cache is pinned once in main.',
  'frontend/src/components/DailyPlanRing.weapp.tsx': 'The study and account routes each render the Canvas ring (W6 weapp variant) in separate package entry graphs.',
  'frontend/src/components/daily-plan-ring-geometry.ts': 'Ring geometry shared by the Canvas ring; duplicated alongside it.',
  'frontend/src/components/JapaneseRuby.tsx': 'Ruby rendering is shared by the lazy tab chunk and independently loaded content/grammar routes.',
  'frontend/src/components/TokenDictionaryPopover.weapp.tsx': 'The dictionary popover is used by lazy tabs and independently loaded grammar/content routes.',
  'frontend/src/components/FloatingDoodlePen.weapp.tsx': 'The annotation control is used by the grammar subpackage and lazy grammar interface.',
  'frontend/src/pages/GrammarDetail.tsx': 'Grammar detail is reachable through both content and grammar route packages.',
  'frontend/src/components/FavoriteFolderPicker.tsx': 'The folder picker is shared by study, content, grammar, and lazy tab routes.',
  'frontend/src/components/ShareImageSheet.weapp.tsx': 'The share sheet is rendered by study, content, and lazy tab routes in their own package graphs.',
  'frontend/src/components/GrammarPointPopover.tsx': 'Grammar point previews are used by lazy tabs and content/grammar routes.',
  'frontend/src/components/ProReadingPreview.tsx': 'The study and lazy tab routes each render the reading preview.',
  'frontend/src/components/ExampleSentence.tsx': 'Example sentences are rendered from both content and grammar route packages.',
  'frontend/src/components/JapaneseWordRuby.tsx': 'Word ruby rendering is used in the study, grammar, and lazy tab routes.',
  'frontend/src/components/ReviewButton.tsx': 'Review controls appear in the content and grammar route packages.',
  'frontend/src/components/Disclosure.weapp.tsx': 'Zoo, grammar, account, and study pages render this small disclosure in isolated package graphs; open state belongs to each mounted control and no user data is cached.',
  'frontend/src/components/JapaneseRubyText.weapp.tsx': 'Ruby text is used by lazy tabs and independently loaded content/grammar routes.',
  'frontend/src/components/CrossPlatformImage.weapp.tsx': 'Brand images are used by the account, content shop, and lazy route graphs; this small adapter enables WebP and sets native image dimensions.',
  'frontend/src/components/ZooConfetti.tsx': 'Confetti state and its timer are scoped to each mounted celebration; it is a visual effect with no shared or persisted user state.',
  // 2026-10-14 连胜（docs/STREAK_SPEC.md）：主页 / 单词标签页在 lazy，语法考题、JLPT、开口、辨析、快速复习在 study，详情页在 content-pages。
  'frontend/src/components/ComboBadge.tsx': 'The grammar/JLPT/vocabulary/distinction study routes and mixed-study lazy tab render the same badge; only transient display state belongs to each mounted instance.',
  'frontend/src/components/streak/StreakFlame.tsx': 'The streak flame is drawn by the home chip (lazy tabs), study celebrations and the streak detail page (content-pages); pure CSS markup with no state.',
  'frontend/src/components/streak/StreakMoments.tsx': 'Streak celebration gate and spark are mounted by lazy tab pages and study-package pages; the once-per-day flags live in storage, not in module state.',
  'frontend/src/components/streak/StreakCelebration.tsx': 'The full-screen streak celebration is rendered by the gate in lazy tab pages and study-package finish screens; component-local state only.',
  'frontend/src/components/streak/streak.css': 'Flame and celebration styles: the lazy tab copy is merged into app.wxss by split-route-css (no runtime link for lazy wxss), so stats list both; page styles live in StreakPageView.css.',
  // 2026-10-18 疑难辨析分小组：学习页辨析气泡 / 辨析卡在 lazy、study，疑难辨析页和练一练在 grammar-pages。
  'frontend/src/components/SubgroupedMembers.tsx': 'Distinction subgroup frames are rendered by the study sheet and confusion card (lazy, study) and by the confusion page and distinction quiz (grammar-pages); pure markup with no state.'
};
const packages = JSON.parse(fs.readFileSync(path.join(root, 'reports/package-sizes.json'), 'utf8'));
const stats = JSON.parse(fs.readFileSync(path.join(root, 'reports/webpack-stats.json'), 'utf8'));
const roots = Object.keys(packages.packages).filter((name) => name !== 'main');
const owner = (filename) => roots.find((name) => filename === name || filename.startsWith(`${name}/`)) ?? 'main';
const modulePackages = new Map();
const moduleSizes = new Map();
const webModules = new Set();

// reports/webpack-stats.json 是提交进 git 的构建产物，里面是「构建那台 checkout」的绝对路径，
// 而且一份里就混着两个前缀（2026-10-08 那份：源码在 shushugo-wt/integrate，node_modules 解析到主目录）。
// npm test 不重新构建，所以不能拿当前 checkout 做 path.relative 的基准（会得到 ../integrate/...，
// 允许清单全部对不上）；也不能拿构建根目录。按仓库顶层目录名截成仓库相对路径。
function sourceName(module) {
  return typeof module.nameForCondition === 'string'
    ? module.nameForCondition.replaceAll('\\', '/').replace(/\?.*$/, '')
      .replace(/^.*?\/(?=(?:frontend|taro-spike-2|wechat-miniprogram)\/)/, '')
    : null;
}

function collectModules(module, packageName) {
  const source = sourceName(module);
  if (source) {
    if (!modulePackages.has(source)) modulePackages.set(source, new Set());
    modulePackages.get(source).add(packageName);
    moduleSizes.set(source, Math.max(moduleSizes.get(source) ?? 0, module.size ?? 0));
    if (/wechat-miniprogram\/src\/shared\/web\.js$/.test(source)) webModules.add(source);
  }
  for (const key of ['modules', 'filteredChildren']) {
    if (Array.isArray(module[key])) for (const child of module[key]) collectModules(child, packageName);
  }
}

function collectWebModules(module) {
  if (!module || typeof module !== 'object') return;
  const source = sourceName(module);
  if (source && /wechat-miniprogram\/src\/shared\/web\.js$/.test(source)) webModules.add(source);
  for (const value of Object.values(module)) {
    if (Array.isArray(value)) value.forEach(collectWebModules);
    else if (value && typeof value === 'object') collectWebModules(value);
  }
}

collectWebModules(stats.modules);

for (const chunk of stats.chunks ?? []) {
  const jsFiles = (chunk.files ?? []).filter((file) => file.endsWith('.js'));
  const chunkPackages = new Set();
  for (const filename of jsFiles) {
    const matches = packages.files
      .filter((file) => file.path === filename || file.path.endsWith(`/${filename}`))
      .map((file) => file.package);
    if (matches.length) matches.forEach((name) => chunkPackages.add(name));
    else chunkPackages.add(owner(filename));
  }
  if (!chunkPackages.size) chunkPackages.add(owner(chunk.names?.[0] ?? 'main'));
  for (const module of chunk.modules ?? []) {
    for (const packageName of chunkPackages) collectModules(module, packageName);
  }
}

const overBudget = Object.entries(packages.packages)
  .filter(([, item]) => item.bytes > maxBytes)
  .map(([name, item]) => ({ name, bytes: item.bytes, overBytes: item.bytes - maxBytes }));
const duplicatedModules = [...modulePackages]
  .filter(([, moduleOwners]) => moduleOwners.size > 1)
  .map(([source, moduleOwners]) => ({ source, bytes: moduleSizes.get(source) ?? 0, packages: [...moduleOwners].sort() }))
  .sort((a, b) => b.bytes - a.bytes);
const duplicatedCoreModules = duplicatedModules.filter(({ source }) => coreModule(source));
const duplicatedPageComponents = duplicatedModules.filter(({ source }) => pageComponent(source));
const duplicatedPageComponentBytes = duplicatedPageComponents.reduce((sum, item) => sum + item.bytes, 0);
const currentCorePaths = new Set(duplicatedCoreModules.map(({ source }) => source));
const currentPagePaths = new Set(duplicatedPageComponents.map(({ source }) => source));
const unapprovedCoreDuplicates = duplicatedCoreModules.filter(({ source }) => !allowedCoreDuplicates[source]);
const staleCoreAllowlist = Object.keys(allowedCoreDuplicates).filter((source) => !currentCorePaths.has(source));
const unapprovedPageComponents = duplicatedPageComponents.filter(({ source }) => !allowedPageComponentDuplicates[source]);
// 新路由会改变 Taro 提取结果；组件已合成主包唯一实例时，重复已消除，不能为过闸门再强行复制。
// 保留许可兼容已有 reports；彻底消失或只剩一个分包实例的旧条目仍须报过期。
const stalePageComponentAllowlist = Object.keys(allowedPageComponentDuplicates).filter((source) =>
  !currentPagePaths.has(source) && !(modulePackages.get(source)?.size === 1 && modulePackages.get(source).has('main')));
const unapprovedPageComponentBytes = unapprovedPageComponents.reduce((sum, item) => sum + item.bytes, 0);
const grammarHighlights = [...modulePackages].find(([source]) => /^frontend\/src\/lib\/grammarHighlights\.ts$/.test(source));
const grammarHighlightsPackages = grammarHighlights ? [...grammarHighlights[1]].sort() : [];
const grammarHighlightsPinned = grammarHighlightsPackages.length === 1 && grammarHighlightsPackages[0] === 'main';
const coreDuplicateReasons = Object.fromEntries(duplicatedCoreModules.map((item) => [
  item.source, allowedCoreDuplicates[item.source] ?? 'UNAPPROVED: add a source-specific reason only after verifying its module state.'
]));
const pageComponentDuplicateReasons = Object.fromEntries(duplicatedPageComponents.map((item) => [
  item.source, allowedPageComponentDuplicates[item.source] ?? 'UNAPPROVED: add a source-specific reason only after verifying its package use.'
]));
const mainTopModules = [...modulePackages]
  .filter(([, moduleOwners]) => moduleOwners.has('main'))
  .map(([source]) => ({ source, bytes: moduleSizes.get(source) ?? 0 }))
  .sort((a, b) => b.bytes - a.bytes)
  .slice(0, 10);
const gate = {
  maxBytes,
  packages: Object.fromEntries(Object.entries(packages.packages).map(([name, item]) => [name, {
    bytes: item.bytes,
    passes: item.bytes <= maxBytes
  }])),
  maxUnapprovedPageComponentBytes,
  duplicateSourceModuleCount: duplicatedModules.length,
  duplicatedModules,
  duplicatedCoreModuleCount: duplicatedCoreModules.length,
  duplicatedCoreModules: duplicatedCoreModules.map((item) => ({ ...item, source: item.source, reason: coreDuplicateReasons[item.source] })),
  coreDuplicateReasons,
  unapprovedCoreDuplicates: unapprovedCoreDuplicates.map((item) => item.source),
  staleCoreAllowlist,
  grammarHighlightsPackages,
  grammarHighlightsPinned,
  duplicatedPageComponents: duplicatedPageComponents.map((item) => ({ ...item, source: item.source, reason: pageComponentDuplicateReasons[item.source] })),
  pageComponentDuplicateReasons,
  duplicatedPageComponentBytes,
  unapprovedPageComponents: unapprovedPageComponents.map((item) => item.source),
  stalePageComponentAllowlist,
  unapprovedPageComponentBytes,
  pageComponentAllowlistPasses: !unapprovedPageComponents.length && !stalePageComponentAllowlist.length
    && unapprovedPageComponentBytes <= maxUnapprovedPageComponentBytes,
  webModuleCount: webModules.size,
  webModules: [...webModules],
  webModulePolicy: 'error',
  mainTopModules,
  passes: overBudget.length === 0 && !unapprovedCoreDuplicates.length && !staleCoreAllowlist.length
    && grammarHighlightsPinned && !unapprovedPageComponents.length && !stalePageComponentAllowlist.length
    && unapprovedPageComponentBytes <= maxUnapprovedPageComponentBytes && webModules.size === 0
};
const reportPath = path.join(root, 'reports/package-gates.json');
fs.writeFileSync(reportPath, `${JSON.stringify(gate, null, 2)}\n`);
console.log(JSON.stringify({
  maxBytes,
  overBudget,
  duplicateSourceModuleCount: duplicatedModules.length,
  duplicatedCoreModuleCount: duplicatedCoreModules.length,
  unapprovedCoreDuplicateCount: unapprovedCoreDuplicates.length,
  staleCoreAllowlistCount: staleCoreAllowlist.length,
  grammarHighlightsPinned,
  duplicatedPageComponentBytes,
  unapprovedPageComponentCount: unapprovedPageComponents.length,
  stalePageComponentAllowlistCount: stalePageComponentAllowlist.length,
  maxUnapprovedPageComponentBytes,
  maxUnapprovedPageComponentBytes,
  webModuleCount: webModules.size,
  webModulePolicy: gate.webModulePolicy,
  passes: gate.passes,
  report: path.relative(root, reportPath)
}, null, 2));

const reportOnly = process.argv.includes('--report-only');
if (!reportOnly && overBudget.length) throw new Error(`分包超出 ${maxBytes} B 上限：${JSON.stringify(overBudget)}`);
if (!reportOnly && (unapprovedCoreDuplicates.length || staleCoreAllowlist.length)) throw new Error(`核心模块重复允许清单不匹配：未允许 ${JSON.stringify(unapprovedCoreDuplicates.map(({ source }) => source))}；已过期 ${JSON.stringify(staleCoreAllowlist)}`);
if (!reportOnly && !grammarHighlightsPinned) throw new Error(`grammarHighlights 必须只存在于主包，当前包：${JSON.stringify(grammarHighlightsPackages)}`);
if (!reportOnly && (unapprovedPageComponents.length || stalePageComponentAllowlist.length || unapprovedPageComponentBytes > maxUnapprovedPageComponentBytes)) throw new Error(`页面组件重复清单不匹配：未允许 ${JSON.stringify(unapprovedPageComponents.map(({ source }) => source))}；已过期 ${JSON.stringify(stalePageComponentAllowlist)}；未允许重复 ${unapprovedPageComponentBytes} B / ${maxUnapprovedPageComponentBytes} B`);
if (!reportOnly && webModules.size) throw new Error(`产物包含禁止的 shared/web.js：${[...webModules].join(', ')}`);
