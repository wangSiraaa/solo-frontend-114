/**
 * 调拨核定测试：账本升版、陈旧快照迟读、恒湿封库挡回、书车满额拒签、邻区如常过审。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateCatalog, STACKS } from '../src/server/data.js';
import { CirculationService } from '../src/server/circulation.js';

function setup() {
  const catalog = generateCatalog();
  return new CirculationService(catalog, STACKS);
}

test('正常审批：社科开架区未封控且运力富余，通过并扣减书车', () => {
  const svc = setup();
  const before = svc.overview().find((s) => s.id === 'social').cartRemaining;
  const res = svc.requestTransfer({ callNo: 'SK-0042', stackId: 'social', generation: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.order.callNo, 'SK-0042');
  assert.equal(res.cartRemaining, before - 1);
});

test('账本升版：旧代次请求判为陈旧快照迟读；升版后同索书号可添签新单', () => {
  const svc = setup();
  const first = svc.requestTransfer({ callNo: 'SK-0100', stackId: 'social', generation: 1 });
  assert.equal(first.ok, true);
  const firstOrderSnapshot = JSON.stringify(first.order);

  svc.ledger.bumpGeneration();
  const stale = svc.requestTransfer({ callNo: 'SK-0101', stackId: 'social', generation: 1 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_LEDGER');
  assert.equal(stale.currentGeneration, 2);

  const next = svc.requestTransfer({ callNo: 'SK-0100', stackId: 'social', generation: 2 });
  assert.equal(next.ok, true);
  assert.equal(next.order.orderId, 1);
  assert.equal(next.order.generation, 2);

  // 旧首单回查一字未变
  assert.equal(JSON.stringify(svc.ledger.orders[0]), firstOrderSnapshot);
});

test('恒湿封库：封控库房一律挡回，邻区社科开架照常通过', () => {
  const svc = setup();
  svc.setSealed('rare', true);
  const blocked = svc.requestTransfer({ callNo: 'GUJI-0007', stackId: 'rare', generation: 1 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HUMIDITY_SEALED');
  assert.equal(blocked.status, 423);
  assert.ok(svc.ledger.audit.some((e) => e.reason === 'HUMIDITY_SEALED'));

  const neighbor = svc.requestTransfer({ callNo: 'SK-0200', stackId: 'social', generation: 1 });
  assert.equal(neighbor.ok, true);
});

test('书车满载：满额拒签，解封邻区不受影响', () => {
  const svc = setup();
  svc.drainCart('dense');
  const full = svc.requestTransfer({ callNo: 'MJ-0300', stackId: 'dense', generation: 1 });
  assert.equal(full.ok, false);
  assert.equal(full.code, 'CART_FULL');
  assert.equal(full.status, 429);

  const stillOk = svc.requestTransfer({ callNo: 'SK-0300', stackId: 'social', generation: 1 });
  assert.equal(stillOk.ok, true);
});

test('串单防护：回车携带库房与索书号实际归属不一致时拦截', () => {
  const svc = setup();
  // 模拟慢回包后视图仍是密集库，但光标数据其实是古籍善本索书号的串单情形
  const mismatch = svc.requestTransfer({ callNo: 'GUJI-0001', stackId: 'dense', generation: 1 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'STACK_MISMATCH');
  assert.equal(mismatch.actualStackId, 'rare');
});

test('同代次同索书号重复提交幂等，且不重复占用书车运力', () => {
  const svc = setup();
  const r1 = svc.requestTransfer({ callNo: 'WW-0010', stackId: 'foreign', generation: 1 });
  const remaining = r1.cartRemaining;
  const r2 = svc.requestTransfer({ callNo: 'WW-0010', stackId: 'foreign', generation: 1 });
  assert.equal(r2.duplicated, true);
  assert.equal(r2.cartRemaining, remaining);
  assert.equal(svc.ledger.orders.length, 1);
});

test('未知索书号与非法代次被拒', () => {
  const svc = setup();
  assert.equal(svc.requestTransfer({ callNo: 'NOPE-1', stackId: 'social', generation: 1 }).code,
    'CALLNO_NOT_FOUND');
  assert.equal(svc.requestTransfer({ callNo: 'SK-0001', stackId: 'social', generation: 0 }).code,
    'BAD_GENERATION');
});

test('封库后管理复位恢复审批，已封存单据不受复位影响', () => {
  const svc = setup();
  svc.requestTransfer({ callNo: 'SK-0500', stackId: 'social', generation: 1 });
  svc.setSealed('social', true);
  assert.equal(
    svc.requestTransfer({ callNo: 'SK-0501', stackId: 'social', generation: 1 }).code,
    'HUMIDITY_SEALED');
  svc.resetRuntime(STACKS);
  const ok = svc.requestTransfer({ callNo: 'SK-0501', stackId: 'social', generation: 1 });
  assert.equal(ok.ok, true);
  assert.equal(svc.ledger.orders[0].callNo, 'SK-0500');
});
