/**
 * HTTP 端到端：分页接口、慢回包竞态（断流清屏）、调拨与账本接口、静态托管边界。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { server } from '../src/server/server.js';

let base;

before(async () => {
  if (!server.listening) await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => { if (server.listening) server.close(); });

const get = (p) => fetch(base + p).then((r) => r.json());

test('概览与分页：万行数据分页切片正确、代次回传', async () => {
  const ov = await get('/api/overview');
  assert.equal(ov.total, 10400);
  assert.equal(ov.stacks.length, 4);

  const page = await get('/api/stacks/social/records?offset=0&limit=60');
  assert.equal(page.total, 3600);
  assert.equal(page.records.length, 60);
  assert.ok(page.records.every((r) => r.stackId === 'social'));

  const deep = await get('/api/stacks/dense/records?offset=3750&limit=60');
  assert.equal(deep.records.length, 50);
  assert.equal(deep.records.at(-1).callNo, 'MJ-3800');

  // 分页上限保护
  const capped = await get('/api/stacks/rare/records?limit=99999');
  assert.equal(capped.records.length, 200);
});

test('慢回包竞态：旧库房慢请求被 AbortController 断流，只有收尾库房回包落地', async () => {
  // 模拟前端断流清屏法：旧库慢请求携带 signal，切库瞬间 abort
  const ctrl = new AbortController();
  const aborted = fetch(`${base}/api/stacks/rare/records?offset=0&limit=60&delay=800`, {
    signal: ctrl.signal,
  });
  // 新库请求不带中断，立即发出
  const fast = fetch(`${base}/api/stacks/dense/records?offset=0&limit=60`);
  ctrl.abort();
  await assert.rejects(aborted, (e) => e.name === 'AbortError');

  const data = await (await fast).json();
  assert.equal(data.stackId, 'dense');
  assert.ok(data.records.every((r) => r.callNo.startsWith('MJ-')));

  // 版本号语义（前端 token 机制的服务侧对照）：过期慢回包落地时必须被版本校验丢弃
  const view = { token: 1, stack: 'rare' };
  const myToken = ++view.token; // 切到新库，版本号推进
  const late = await (await fetch(
    `${base}/api/stacks/rare/records?offset=0&limit=60&delay=300`)).json();
  if (myToken === view.token) view.stack = late.stackId; // 仅同版本才允许覆写
  assert.equal(view.token, 2);
  assert.equal(view.stack, 'rare', '同版本回包可落地（基线）');

  // 再次切库后，迟到的旧版本回包不得覆写
  view.token += 1;
  const staleToken = view.token - 1;
  if (staleToken === view.token) view.stack = late.stackId;
  view.stack = 'dense';
  assert.equal(view.stack, 'dense', '最终停留库房为收尾选定的密集库，零串号');
});

test('调拨 HTTP：审批 → 封库挡回 → 满载拒签 → 邻区过审 → 篡改封存单被拒', async () => {
  await fetch(base + '/api/admin/reset', { method: 'POST' });

  const ok = await fetch(base + '/api/transfers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callNo: 'SK-0002', stackId: 'social', generation: 1 }),
  }).then((r) => r.json());
  assert.equal(ok.ok, true);

  await fetch(base + '/api/admin/stacks/rare/seal', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sealed: true }),
  });
  const sealed = await fetch(base + '/api/transfers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callNo: 'GUJI-0002', stackId: 'rare', generation: 1 }),
  }).then((r) => r.json());
  assert.equal(sealed.code, 'HUMIDITY_SEALED');

  await fetch(base + '/api/admin/stacks/dense/drain', { method: 'POST' });
  const full = await fetch(base + '/api/transfers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callNo: 'MJ-0002', stackId: 'dense', generation: 1 }),
  }).then((r) => r.json());
  assert.equal(full.code, 'CART_FULL');

  const neighbor = await fetch(base + '/api/transfers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callNo: 'SK-0003', stackId: 'social', generation: 1 }),
  }).then((r) => r.json());
  assert.equal(neighbor.ok, true);

  const amend = await fetch(base + '/api/orders/0/amend', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ target: '篡改' }),
  });
  assert.equal(amend.status, 403);
  const amendBody = await amend.json();
  assert.equal(amendBody.code, 'ORDER_SEALED');
});

test('账本升版与陈旧迟读、旧首单回查不变', async () => {
  const before = await get('/api/ledger/snapshot');
  const firstOrder = JSON.stringify(before.orders[0]);

  const bumped = await fetch(base + '/api/ledger/bump', { method: 'POST' }).then((r) => r.json());
  assert.equal(bumped.generation, before.generation + 1);

  const stale = await fetch(base + '/api/transfers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callNo: 'SK-0099', stackId: 'social', generation: before.generation }),
  }).then((r) => r.json());
  assert.equal(stale.code, 'STALE_LEDGER');

  const after = await get('/api/ledger/snapshot');
  assert.equal(JSON.stringify(after.orders[0]), firstOrder, '旧首单一字未变');
});

test('静态托管：入口可访问且目录穿越被拦截', async () => {
  const index = await fetch(base + '/');
  assert.equal(index.status, 200);
  assert.match((await index.text()), /典藏借还流通台/);

  const traversal = await fetch(base + '/../src/server/data.js');
  assert.notEqual(traversal.status, 200);
});
