/**
 * 数据现算确定性与账本封存测试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateCatalog, STACKS, mulberry32 } from '../src/server/data.js';
import { Ledger } from '../src/server/ledger.js';

test('开机现算：固定种子确定性、总数万余、索书号全局唯一', () => {
  const a = generateCatalog();
  const b = generateCatalog();
  assert.equal(a.total, 10400);
  assert.deepEqual(a.records.map((r) => r.callNo), b.records.map((r) => r.callNo));
  assert.deepEqual(a.records[512], b.records[512]);

  const callNos = new Set(a.records.map((r) => r.callNo));
  assert.equal(callNos.size, a.total, '索书号必须全局唯一');

  let sum = 0;
  for (const s of STACKS) {
    const ids = a.byStack[s.id];
    sum += ids.length;
    assert.ok(ids.every((id) => a.records[id].stackId === s.id));
  }
  assert.equal(sum, a.total);
});

test('mulberry32 同种子序列一致', () => {
  const r1 = mulberry32(7);
  const r2 = mulberry32(7);
  const s1 = Array.from({ length: 100 }, r1);
  const s2 = Array.from({ length: 100 }, r2);
  assert.deepEqual(s1, s2);
});

test('账本：升版后同索书号可添新单，历史单据封存禁止篡改', () => {
  const ledger = new Ledger();
  assert.equal(ledger.generation, 1);

  const first = ledger.appendApproved({
    callNo: 'SK-0001', stackId: 'social', target: '普通外借调拨口', generation: 1,
  });
  assert.equal(first.duplicated, false);
  assert.equal(first.order.orderId, 0);

  // 同代次重复提交：幂等返回原单，不新增
  const dup = ledger.appendApproved({
    callNo: 'SK-0001', stackId: 'social', target: 'x', generation: 1,
  });
  assert.equal(dup.duplicated, true);
  assert.equal(dup.order.orderId, 0);
  assert.equal(ledger.orders.length, 1);

  ledger.bumpGeneration();
  assert.equal(ledger.generation, 2);
  const second = ledger.appendApproved({
    callNo: 'SK-0001', stackId: 'social', target: '特藏周转口', generation: 2,
  });
  assert.equal(second.duplicated, false);
  assert.equal(second.order.orderId, 1);
  assert.equal(ledger.orders.length, 2);

  // 篡改首单：封存拒绝，且原单内容一字未变
  const snapshotBefore = JSON.stringify(ledger.orders[0]);
  const amend = ledger.attemptAmend(0, { target: '被篡改的去向' });
  assert.equal(amend.ok, false);
  assert.equal(amend.status, 403);
  assert.equal(amend.code, 'ORDER_SEALED');
  assert.equal(JSON.stringify(ledger.orders[0]), snapshotBefore);
  assert.deepEqual(ledger.orders[0], first.order);
  assert.ok(ledger.audit.some((e) => e.type === 'amend_blocked' && e.orderId === 0));
});

test('账本快照：同状态哈希一致，升版后哈希变化', () => {
  const ledger = new Ledger();
  ledger.appendApproved({ callNo: 'MJ-0001', stackId: 'dense', target: 't', generation: 1 });
  const s1 = ledger.snapshot();
  const s2 = ledger.snapshot();
  assert.equal(s1.hash, s2.hash);
  ledger.bumpGeneration();
  const s3 = ledger.snapshot();
  assert.notEqual(s1.hash, s3.hash);
});
