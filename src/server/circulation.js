/**
 * circulation.js —— 跨库调拨流通域。
 *
 * 收到「索书号 + 账本代次」后自行核定两条硬性禁令：
 *   1. 恒湿封库：源库房处于封控期，一律挡回；
 *   2. 当日书车运力：书车满载即拒签。
 * 邻侧未封控且运力富余的社科开架库等照常审批。
 * 账本代次由服务端账本为准；旧代次提交会被显式判为陈旧，避免串单写入。
 */
import { Ledger } from './ledger.js';

export class CirculationService {
  constructor(catalog, stacks) {
    this.catalog = catalog;
    this.ledger = new Ledger();
    // 库房运行态：封控开关与当日书车剩余运力（开机默认全不封、按 capacity 给额度）
    this.runtime = new Map();
    for (const s of stacks) {
      this.runtime.set(s.id, {
        id: s.id,
        name: s.name,
        sealed: s.sealed,
        cartTotal: s.capacity,
        cartRemaining: s.capacity,
      });
    }
  }

  overview() {
    return [...this.runtime.values()].map((r) => ({
      id: r.id,
      name: r.name,
      sealed: r.sealed,
      cartTotal: r.cartTotal,
      cartRemaining: r.cartRemaining,
      recordCount: this.catalog.byStack[r.id].length,
    }));
  }

  /** 测试/管理接口：重置封控与运力，账本保持不动（封存单永不回滚）。 */
  resetRuntime(stacks) {
    for (const s of stacks) {
      const r = this.runtime.get(s.id);
      r.sealed = s.sealed;
      r.cartTotal = s.capacity;
      r.cartRemaining = s.capacity;
    }
  }

  setSealed(stackId, sealed) {
    const r = this.runtime.get(stackId);
    if (!r) return { ok: false, status: 404, code: 'STACK_NOT_FOUND' };
    r.sealed = Boolean(sealed);
    return { ok: true, stack: this.overview().find((x) => x.id === stackId) };
  }

  /** 管理接口：直接把书车剩余运力压到 0，制造“满载”场景。 */
  drainCart(stackId) {
    const r = this.runtime.get(stackId);
    if (!r) return { ok: false, status: 404, code: 'STACK_NOT_FOUND' };
    r.cartRemaining = 0;
    return { ok: true, stack: this.overview().find((x) => x.id === stackId) };
  }

  /**
   * 调拨核定主流程。
   * @param {{callNo:string, stackId:string, target?:string, generation:number}} input
   */
  requestTransfer(input) {
    const callNo = String(input.callNo || '').trim();
    const stackId = String(input.stackId || '').trim();
    const clientGeneration = Number(input.generation);

    const recordId = this.catalog.indexMap.get(callNo);
    if (recordId === undefined) {
      return { ok: false, status: 404, code: 'CALLNO_NOT_FOUND', message: `索书号 ${callNo} 不存在` };
    }
    const record = this.catalog.records[recordId];
    if (record.stackId !== stackId) {
      // 回车携带的库房与索书号实际归属不一致——典型的“串单”信号，必须拦下
      return {
        ok: false,
        status: 409,
        code: 'STACK_MISMATCH',
        message: `索书号 ${callNo} 归属 ${record.stackName}，与当前库房不一致，拒绝跨库串单`,
        actualStackId: record.stackId,
      };
    }
    if (!Number.isInteger(clientGeneration) || clientGeneration < 1) {
      return { ok: false, status: 400, code: 'BAD_GENERATION', message: '账本代次非法' };
    }
    if (clientGeneration !== this.ledger.generation) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_LEDGER',
        message: `账本已升至第 ${this.ledger.generation} 代，第 ${clientGeneration} 代请求为陈旧快照迟读`,
        currentGeneration: this.ledger.generation,
      };
    }

    const rt = this.runtime.get(stackId);

    // 禁令一：恒湿封库
    if (rt.sealed) {
      const rejection = { callNo, stackId, generation: clientGeneration, reason: 'HUMIDITY_SEALED' };
      this.ledger.appendRejection(rejection);
      return {
        ok: false,
        status: 423,
        code: 'HUMIDITY_SEALED',
        message: `${rt.name} 恒湿封库生效，调拨挡回`,
      };
    }

    // 禁令二：书车满载
    if (rt.cartRemaining <= 0) {
      const rejection = { callNo, stackId, generation: clientGeneration, reason: 'CART_FULL' };
      this.ledger.appendRejection(rejection);
      return {
        ok: false,
        status: 429,
        code: 'CART_FULL',
        message: `${rt.name} 当日书车满载，拒签`,
      };
    }

    const { duplicated, order } = this.ledger.appendApproved({
      callNo,
      stackId,
      target: input.target || '普通外借调拨口',
      generation: clientGeneration,
      reason: 'TRANSFER_APPROVED',
    });
    if (!duplicated) rt.cartRemaining -= 1;

    return {
      ok: true,
      status: 200,
      duplicated,
      order,
      cartRemaining: rt.cartRemaining,
      generation: this.ledger.generation,
      message: duplicated ? '同代次重复提交，幂等返回原封存单' : '调拨审批通过，单据已封存',
    };
  }
}
