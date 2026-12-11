/**
 * ledger.js —— 跨库调拨账本。
 *
 * 账本按“代次（generation）”管理：每次业务升版 generation +1；
 * 已生效的调拨单以追加（append-only）方式长期封存，任何修改/删除尝试一律拒绝。
 * 同代次内同一索书号只允许一张生效单；账本升版后同一索书号可再添签新单。
 */
import { createHash } from 'node:crypto';

export class Ledger {
  constructor() {
    this.generation = 1;
    /** 已生效调拨单，仅追加，绝不重写。 */
    this.orders = [];
    /** 被拒绝/被拦截事件也只追加，构成完整审计轨迹。 */
    this.audit = [];
    /** 代次内去重键：generation:callNo -> orderId。 */
    this.activeKey = new Map();
  }

  bumpGeneration() {
    this.generation += 1;
    this.audit.push({
      at: new Date().toISOString(),
      type: 'generation_bump',
      generation: this.generation,
    });
    return this.generation;
  }

  /** 追加一张已生效单；同代次同索书号重复提交按幂等返回原单。 */
  appendApproved(order) {
    const key = `${order.generation}:${order.callNo}`;
    const existing = this.activeKey.get(key);
    if (existing !== undefined) {
      return { duplicated: true, order: this.orders[existing] };
    }
    const orderId = this.orders.length;
    const sealed = {
      orderId,
      callNo: order.callNo,
      stackId: order.stackId,
      target: order.target,
      generation: order.generation,
      reason: order.reason,
      createdAt: new Date().toISOString(),
    };
    this.orders.push(sealed);
    this.activeKey.set(key, orderId);
    this.audit.push({
      at: sealed.createdAt,
      type: 'approved',
      orderId,
      callNo: sealed.callNo,
      generation: sealed.generation,
    });
    return { duplicated: false, order: sealed };
  }

  /** 拦截事件只做追加审计。 */
  appendRejection(entry) {
    this.audit.push({ at: new Date().toISOString(), type: 'rejected', ...entry });
  }

  /** 任何对历史生效单的写操作都被拒绝——封存不可篡改。 */
  attemptAmend(orderId, patch) {
    const target = this.orders[orderId];
    if (!target) return { ok: false, status: 404, code: 'ORDER_NOT_FOUND' };
    this.audit.push({
      at: new Date().toISOString(),
      type: 'amend_blocked',
      orderId,
      attemptedPatch: patch,
    });
    return {
      ok: false,
      status: 403,
      code: 'ORDER_SEALED',
      message: `调拨单 #${orderId} 已随第 ${target.generation} 代账本封存，禁止篡改`,
      sealed: target,
    };
  }

  /**
   * 账本快照：对生效单做内容哈希并返回全量只读副本。
   * 同一账本状态下多次快照字节级一致，可用于“陈旧快照迟读”对照。
   */
  snapshot() {
    const orders = this.orders.map((o) => ({ ...o }));
    const canonical = JSON.stringify({ generation: this.generation, orders });
    const hash = createHash('sha256').update(canonical).digest('hex');
    return { generation: this.generation, orderCount: orders.length, orders, hash };
  }
}
