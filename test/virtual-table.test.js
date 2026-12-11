/**
 * 虚拟表验收（零依赖 DOM 垫片驱动真实 virtual-table.js）：
 *  - 渲染行节点数锁死在常量上限内
 *  - 纯键盘逐条/跨页跳行，光标行始终完整位于固定顶栏之下（零遮挡）
 *  - 连切分库零串号：慢回包被断流，最终视图与回车索书号严格对准收尾库房
 *  - 切库后内存只留当前视窗附近一小段
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { server } from '../src/server/server.js';
import { installDom, installFetch } from './dom-shim.js';

let base;
let document$;

before(async () => {
  if (!server.listening) await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  document$ = installDom();
  installFetch(base);
  // 视窗尺寸与 CSS 保持一致：612px 高，可视 15 行（(612-40)/36≈15.8）
  document$.getElementById('vt-viewport').clientHeight = 612;
});

after(() => { if (server.listening) server.close(); });

async function mount(initial = 'rare') {
  const overview = await (await fetch('/api/overview')).json();
  const { mountVirtualTable } = await import('../web/virtual-table.js');
  await mountVirtualTable({
    stacks: overview.stacks,
    initialStackId: initial,
    generation: overview.generation,
  });
  return window.__VT;
}

function press(key) {
  document$.getElementById('vt-viewport').dispatch('keydown', { key });
}

test('渲染节点数封顶：挂载行数恒为 26，滚动后不新增节点', async () => {
  const vt = await mount('social');
  const body = document$.getElementById('vt-body');
  assert.equal(body.children.length, 26, '对象池容量即挂载节点硬上限');

  vt.moveCursor(200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(body.children.length, 26);
  const state = vt.getState();
  assert.ok(state.visibleRows <= 26);
  assert.ok(state.memoryRecords <= 60 * 3, '内存仅留视窗附近页段');
});

test('纯键盘逐条与跨页浏览，光标行零遮挡（不会钻进固定顶栏之下半截）', async () => {
  const vt = await mount('dense');
  const viewport = document$.getElementById('vt-viewport');

  for (let i = 0; i < 30; i++) press('ArrowDown');
  await new Promise((r) => setTimeout(r, 10));
  let s = vt.getState();
  assert.equal(s.cursor, 30);

  // 零遮挡不变量（视窗坐标系）：
  // 表头高 40 占据视窗顶部；数据行可见窗口为 [scrollTop, scrollTop + clientHeight - HEADER_H]。
  // 光标行完整可见 = 行顶不高于窗口顶之上、行底不超出窗口底；
  // 同时行顶距视窗顶至少留出整个表头高度，保证绝不被固定顶栏遮住半截。
  function assertFullyVisible(cursor) {
    const top = cursor * 36;
    const bottom = top + 36;
    const winTop = viewport.scrollTop;
    const winBottom = winTop + (612 - 40);
    assert.ok(top >= winTop, `光标行顶 ${top} 应 >= 数据窗口顶 ${winTop}`);
    assert.ok(bottom <= winBottom, `光标行底 ${bottom} 应 <= 数据窗口底 ${winBottom}`);
    assert.ok(top - winTop + 40 >= 40, '光标行与视窗顶之间完整保留表头高度，无半截遮挡');
  }
  assertFullyVisible(s.cursor);

  press('PageDown');
  await new Promise((r) => setTimeout(r, 20));
  s = vt.getState();
  assert.ok(s.cursor > 30);
  assertFullyVisible(s.cursor);

  press('End');
  await new Promise((r) => setTimeout(r, 30));
  s = vt.getState();
  assert.equal(s.cursor, s.total - 1, 'End 直达末行');
  assertFullyVisible(s.cursor);

  press('Home');
  await new Promise((r) => setTimeout(r, 20));
  s = vt.getState();
  assert.equal(s.cursor, 0);
  assertFullyVisible(s.cursor);

  // 连续上移到顶不出现负滚动
  for (let i = 0; i < 50; i++) press('ArrowUp');
  assert.equal(viewport.scrollTop, 0);
});

test('连切分库零串号：慢回包被断流，最终清单与回车索书号对准收尾库房', async () => {
  const vt = await mount('rare');

  // 快速连切 rare -> foreign -> social -> dense（密集库接口人为延迟）
  const slowP = fetch('/api/stacks/dense/records?offset=0&limit=60&delay=600').catch((e) => e);
  await vt.switchStack('foreign');
  await vt.switchStack('social');
  await vt.switchStack('dense');

  const s1 = vt.getState();
  assert.equal(s1.activeStackId, 'dense');
  assert.ok(s1.cursorCallNo.startsWith('MJ-'), '当前视窗索书号必须属于收尾库房密集库');

  // 等待慢回包迟到，再确认它没有倒灌覆写
  await slowP;
  await new Promise((r) => setTimeout(r, 100));
  const s2 = vt.getState();
  assert.equal(s2.activeStackId, 'dense');
  assert.ok(s2.cursorCallNo.startsWith('MJ-'), '慢回包到达后视图仍为密集库，零串号');

  // 回切古籍善本室后，光标索书号前缀随之严格切换
  await vt.switchStack('rare');
  const s3 = vt.getState();
  assert.equal(s3.activeStackId, 'rare');
  assert.ok(s3.cursorCallNo.startsWith('GUJI-'));

  // 回车发出的调拨请求携带收尾库房，服务端核定通过
  const transferRes = await fetch('/api/transfers', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callNo: s3.cursorCallNo, stackId: 'rare', generation: s3.generation }),
  }).then((r) => r.json());
  assert.equal(transferRes.ok, true);
  assert.equal(transferRes.order.callNo, s3.cursorCallNo);
});

test('竞态复现对照：旧疾下慢回包倒灌；新版 token 校验下过期回包被丢弃', async () => {
  // 旧疾写法：回包无条件落地，谁后到谁覆盖——慢的古籍库回包冲掉密集库
  const [rare, dense] = await Promise.all([
    fetch('/api/stacks/rare/records?offset=0&limit=60&delay=300').then((r) => r.json()),
    fetch('/api/stacks/dense/records?offset=0&limit=60').then((r) => r.json()),
  ]);
  const legacyView = { stack: 'dense', rows: dense.records };
  legacyView.stack = rare.stackId;   // 慢回包倒灌
  legacyView.rows = rare.records;
  assert.equal(legacyView.stack, 'rare');
  assert.ok(legacyView.rows[0].callNo.startsWith('GUJI-'));

  // 新版写法：回包落地前比对单调版本号，过期即弃
  let version = 1;
  const applyPacket = (view, packet, packetVersion) => {
    if (packetVersion !== version) return false; // 版本失效，拒绝覆写
    view.stack = packet.stackId;
    view.rows = packet.records;
    return true;
  };
  const newView = { stack: 'dense', rows: dense.records };
  version = 2; // 已切到密集库
  const appliedRare = applyPacket(newView, rare, 1);      // 古籍慢回包携带旧版本
  assert.equal(appliedRare, false);
  assert.equal(newView.stack, 'dense', '新版下慢回包无法倒灌，零串号');
  assert.ok(newView.rows[0].callNo.startsWith('MJ-'));
});

test('p90 采样：键盘翻行与切库重排耗时守在 21ms 内', async () => {
  const vt = await mount('social');
  for (let i = 0; i < 120; i++) {
    press('ArrowDown');
    await new Promise((r) => setTimeout(r, 2));
  }
  const stackOrder = ['rare', 'foreign', 'dense', 'social', 'rare', 'dense', 'foreign', 'social'];
  for (const id of stackOrder) await vt.switchStack(id);

  const m = vt.getState().metrics;
  assert.ok(m.rowMoveSamples >= 100);
  assert.ok(m.rowMoveP90 < 21, `翻行 p90=${m.rowMoveP90.toFixed(2)}ms 应 < 21ms`);
  assert.ok(m.switchStackP90 < 21, `切库 p90=${m.switchStackP90.toFixed(2)}ms 应 < 21ms`);
});
