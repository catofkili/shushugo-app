import { openDatabase } from '../../../frontend/src/lib/database';
import { GRAMMAR_SEED_ROW_COUNT, GRAMMAR_SEED_VERSION, type GrammarSeedRow } from '../../../frontend/src/lib/study-core';

// 云端出厂库还没换成这一版时（发版先于上传出厂库），校验必然不过。不记一笔的话，每个老用户每次启动都白下
// 一遍出厂库（Brotli 1.3 MB，回退原库 11.5 MB）。所以同一个 App 版本一天只试一次。
// 记在 localStorage 而不是 app_state：这是本机状态，绝不能跟着快照同步到别的设备（同步那篇的「迁移标记不许同步」）。
// 下载失败不记：没花流量，下次启动照常重试。
const STALE_FACTORY_KEY = 'shushugo:grammar-seed-stale-factory';
const staleMark = () => {
  const d = new Date();
  return `${GRAMMAR_SEED_VERSION}|${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};
const markStale = (message: string): never => {
  try { localStorage.setItem(STALE_FACTORY_KEY, staleMark()); } catch { /* 记不住只是明天以前多下几次 */ }
  throw new Error(message);
};

// 出厂库只在这里作为第二个连接读取。按 id 取 13 列，重建时才补第 14 列 sort_order。
export async function loadFactoryGrammar(installedVersion: string, download: () => Promise<Uint8Array>) {
  // 旧包重开已升级的存档时，云库也可能一起回滚。能识别为较新的日期或同系列修订号时不降级。
  const date = /^\d{4}-\d{2}-\d{2}/;
  const revision = /-v(\d+)$/;
  if ((installedVersion.match(date)?.[0] ?? '') > GRAMMAR_SEED_VERSION.slice(0, 10)
    || (installedVersion.replace(revision, '') === GRAMMAR_SEED_VERSION.replace(revision, '')
      && Number(installedVersion.match(revision)?.[1]) > Number(GRAMMAR_SEED_VERSION.match(revision)?.[1]))) {
    throw new Error(`不降级较新的语法库：${installedVersion}`);
  }
  if (localStorage.getItem(STALE_FACTORY_KEY) === staleMark()) throw new Error('云端出厂库今天已确认还不是这一版，明天再试');
  const factory = await openDatabase(await download());
  try {
    const version = factory.exec("SELECT value FROM grammar_state WHERE key='dataset_version'")[0]?.values[0][0];
    if (version !== GRAMMAR_SEED_VERSION) markStale(`出厂库语法版本不符：${version}`);
    // 仅行数相等还不够：重新编号后的 id 必须和新装用户的 1..N 完全相同。
    const [count, first, last, aligned, patterns] = factory.exec(`
      SELECT COUNT(*), MIN(id), MAX(id), SUM(id = sort_order), COUNT(DISTINCT pattern) FROM grammar_points
    `)[0].values[0];
    if (count !== GRAMMAR_SEED_ROW_COUNT || first !== 1 || last !== count || aligned !== count || patterns !== count) {
      markStale(`出厂库语法行数或编号异常：${count} 行`);
    }
    const rows = factory.exec(`
      SELECT pattern, meaning, prompt, formation, example_jp, example_meaning,
             notes, confusions, level, importance, example_furigana, example_tokens, example_lemmas
      FROM grammar_points ORDER BY id
    `)[0].values as GrammarSeedRow[];
    const furiganaVersion = factory.exec("SELECT value FROM app_state WHERE key='furigana_version'")[0]?.values[0][0];
    return { version, rows, furiganaVersion };
  } finally {
    factory.close();
  }
}
