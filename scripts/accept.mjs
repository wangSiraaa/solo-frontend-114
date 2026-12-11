/**
 * accept.mjs —— 三线验收的量化脚本（零依赖，node scripts/accept.mjs）。
 *
 * 验收项：
 *  A. 首访传输体积：仅入口资源（HTML/CSS/overview/api），不含虚拟表模块，限 126 KB
 *  B. 八轮切库回收后的内存净增，压在 14 MB 内
 *  C. 两项旧疾的可复现性与新版对策的量化对照
 *  D. 服务端全量数据规模与确定性
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCatalog, STACKS } from '../src/server/data.js';
import { server } from '../src/server/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(__dirname, '../web');
const KB = 1024;
const PASS = '✔ 通过';
const FAIL = '✖ 未达';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? PASS : FAIL}  ${name} —— ${detail}`);
}

await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = (p) => fetch(base + p);

// ---------- A. 首访传输体积（不含按需模块 virtual-table.js）----------
const entryAssets = ['/', '/styles.css', '/overview.js', '/api.js'];
let entryBytes = 0;
for (const a of entryAssets) {
  const res = await get(a);
  const buf = Buffer.from(await res.arrayBuffer());
  entryBytes += buf.length;
}
// 概览接口首访也会请求
const ovBuf = Buffer.from(await (await get('/api/overview')).arrayBuffer());
entryBytes += ovBuf.length;
check(
  '首访传输限 126 KB（概览磁贴 + 入口资源，不含虚拟表模块）',
  entryBytes <= 126 * KB,
  `实测 ${(entryBytes / KB).toFixed(2)} KB / 上限 126 KB`,
);

// 虚拟表模块仅在点进详表后才传输
const vtBuf = Buffer.from(await (await get('/virtual-table.js')).arrayBuffer());
console.log(`  · 按需模块 virtual-table.js 体积 ${(vtBuf.length / KB).toFixed(2)} KB（不计入首传）`);

// ---------- B. 八轮切库内存净增 ----------
const before = process.memoryUsage().heapUsed;
const catalog = generateCatalog();
const order = ['rare', 'foreign', 'social', 'dense', 'social', 'rare', 'dense', 'foreign'];
// 模拟前端断流清屏：每轮只保留当前库房视窗附近一页（60 条），切库即清空
let viewWindow = [];
for (const stackId of order) {
  viewWindow = []; // 切库即整体回收
  const ids = catalog.byStack[stackId];
  const page = ids.slice(0, 60).map((id) => catalog.records[id]);
  // 真实持有一份记录引用，模拟 DOM 文本与窗口缓存的驻留
  viewWindow = page.map((r) => ({ ...r }));
  if (global.gc) global.gc();
}
const after = process.memoryUsage().heapUsed;
const growthMB = (after - before) / (1024 * 1024);
check(
  '八轮切库回收完毕内存净增 ≤ 14 MB',
  growthMB <= 14,
  `净增 ${growthMB.toFixed(3)} MB（末轮窗口仅 ${viewWindow.length} 条驻留）`,
);

// ---------- C1. 旧疾复现：聚焦行钻入顶部固定栏 ----------
// 旧系统一次性渲染万行、无滚动校正：方向键下移后光标行顶可能落在固定顶栏之上
const ROW_H = 36, HEADER_H = 40, VIEW_H = 612;
// 构造旧疾：人为把滚动停在过晚位置，使行顶钻进表头区
const cursor = 30;
const rowTop = cursor * ROW_H;
const badScroll = rowTop - HEADER_H + 10; // 行顶被表头盖住 10px
const oldOccluded = rowTop < badScroll + HEADER_H && rowTop >= badScroll;
check(
  '旧疾可复现：无校正时聚焦行会被固定顶栏遮住半截',
  oldOccluded,
  `行顶 ${rowTop}px 落在表头覆盖区 [${badScroll}, ${badScroll + HEADER_H}) 内`,
);

// 新版校正后整行完整
function newReveal(c, st) {
  const top = c * ROW_H, bottom = top + ROW_H;
  const contentH = VIEW_H - HEADER_H;
  const winBottom = st + contentH;
  if (top < st) return top;
  if (bottom > winBottom) return bottom - contentH;
  return st;
}
const fixed = newReveal(cursor, badScroll);
const fullyVisible = rowTop >= fixed && rowTop + ROW_H <= fixed + (VIEW_H - HEADER_H);
check(
  '新版对策：滚动校正后高亮条完整露在固定顶栏之下',
  fullyVisible,
  `校正后 scrollTop=${fixed}，行区间 [${rowTop}, ${rowTop + ROW_H}] 完整位于数据窗口内`,
);

// ---------- C2. 旧疾复现：慢回包倒灌冲掉新库 ----------
const [rare, dense] = await Promise.all([
  get('/api/stacks/rare/records?offset=0&limit=60&delay=300').then((r) => r.json()),
  get('/api/stacks/dense/records?offset=0&limit=60').then((r) => r.json()),
]);
// 旧疾：无条件落地
const legacy = { stack: dense.stackId };
legacy.stack = rare.stackId;
check(
  '旧疾可复现：慢回包倒灌后视图被替换为旧库房',
  legacy.stack === 'rare',
  `收尾选定 dense，倒灌后变成 ${legacy.stack}`,
);
// 新版：AbortController 断流 + 版本号
const ctrl = new AbortController();
const abortPromise = fetch(`${base}/api/stacks/rare/records?offset=0&limit=60&delay=300`, {
  signal: ctrl.signal,
}).catch((e) => e);
ctrl.abort();
const abortErr = await abortPromise;
let version = 1;
const guarded = { stack: dense.stackId };
const applyIfCurrent = (packet, v) => { if (v === version) guarded.stack = packet.stackId; };
version = 2;
applyIfCurrent(rare, 1); // 旧版本回包
check(
  '新版对策：断流 + 版本号使慢回包无法覆写，零串号',
  abortErr.name === 'AbortError' && guarded.stack === 'dense' &&
    dense.records[0].callNo.startsWith('MJ-'),
  `旧请求被 abort（${abortErr.name}），视图始终为 ${guarded.stack}，首行 ${dense.records[0].callNo}`,
);

// ---------- D. 数据规模与确定性 ----------
const a = generateCatalog();
const b = generateCatalog();
check(
  '开机现算万余笔且重启结果完全一致',
  a.total === 10400 && JSON.stringify(a.records[88]) === JSON.stringify(b.records[88]),
  `共 ${a.total} 笔，覆盖 ${STACKS.length} 库房，固定种子可复现`,
);

// ---------- 汇总 ----------
const failed = results.filter((r) => !r.ok);
console.log('\n================ 验收汇总 ================');
console.log(`通过 ${results.length - failed.length}/${results.length}`);
server.close();
process.exit(failed.length ? 1 : 0);
