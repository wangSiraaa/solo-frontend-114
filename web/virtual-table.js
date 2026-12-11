/**
 * virtual-table.js —— 万行借还虚拟表（按需动态加载的模块）。
 *
 * 工程选型：断流清屏法（AbortController + 单调版本号）。
 *  - 切库刹那 abort 掉一切未竟旧请求，慢回包不可能再覆写新库视图；
 *  - 内存中只留当前库房视窗附近的一小段记录，切库即整体清空，占用最省、零脏数据。
 *
 * 渲染硬约束：
 *  - 真实挂载到文档树的行节点数永远不超过 RENDERED_ROW_CAP 常量（行对象池复用）；
 *  - 表头 sticky top、索书号列 sticky left 双轴锚定；
 *  - 键盘移动后主动校正 scrollTop，保证光标行完整落在固定顶栏之下，绝不半截被挡。
 *
 * 挂载模型：全模块单实例控制器，DOM 事件只绑定一次；重复进入详表时重建实例状态，
 * 旧实例先 abort 并回收，杜绝监听器与回调累积、旧键盘回调操作废弃视图。
 */
import { fetchRecords, postTransfer, fetchOverview } from './api.js';

const ROW_H = 36;            // 行高 px，与 CSS 变量一致
const HEADER_H = 40;         // 表头高 px
const PAGE_SIZE = 60;        // 单页拉取条数
const OVERSCAN = 4;          // 视窗上下各多渲染的行数
const RENDERED_ROW_CAP = 26; // 真实 DOM 行节点数恒定上限（可视 15 行 + 上下 overscan）

const STATUS_TEXT = {
  on_shelf: '在架可借', on_loan: '借出未还', returning: '还回待归',
  reserved: '预约锁定', repair: '送装修护',
};

/** 轻量耗时采样，供验收汇总 p90，不依赖任何第三方库。 */
const durations = { rowMove: [], switchStack: [] };
function sample(bucket, t0) {
  const cost = performance.now() - t0;
  bucket.push(cost);
  if (bucket.length > 400) bucket.shift();
}
function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

class VirtualTable {
  constructor({ stacks, initialStackId, generation, els }) {
    this.stacks = stacks;
    this.els = els;
    this.token = 0;                      // 单调版本号：切库 +1，回包过期即弃
    this.controller = new AbortController();
    this.activeStack = stacks.find((s) => s.id === initialStackId) || stacks[0];
    this.total = 0;
    this.cursor = 0;
    this.currentGeneration = generation;
    this.windowRecords = new Map();      // 仅当前库房视窗附近一小段：序号 -> record
    this.inflight = new Set();
    this.rafPending = false;
    this.lastRangeKey = '';
    this.disposed = false;
    this.buildPool();
    this.buildTabs();
  }

  buildPool() {
    const { body } = this.els;
    body.innerHTML = ''; // 重挂载先清空，节点数始终锁死在对象池容量
    this.pool = [];
    for (let i = 0; i < RENDERED_ROW_CAP; i++) {
      const row = document.createElement('div');
      row.className = 'vt-row';
      row.setAttribute('role', 'row');
      row.innerHTML = `
        <div class="vt-cell c-callno"></div><div class="vt-cell c-title"></div>
        <div class="vt-cell c-author"></div><div class="vt-cell c-stack"></div>
        <div class="vt-cell c-status"></div><div class="vt-cell c-time"></div>`;
      row.hidden = true;
      body.appendChild(row);
      this.pool.push(row);
    }
  }

  buildTabs() {
    const { tabsEl } = this.els;
    tabsEl.innerHTML = '';
    for (const s of this.stacks) {
      const tab = document.createElement('button');
      tab.className = 'stack-tab';
      tab.type = 'button';
      tab.role = 'tab';
      tab.textContent = s.name;
      tab.dataset.stackId = s.id;
      tab.setAttribute('aria-selected', String(s.id === this.activeStack.id));
      tab.addEventListener('click', () => this.switchStack(s.id));
      tabsEl.appendChild(tab);
    }
  }

  visibleRowCount() {
    return Math.floor((this.els.viewport.clientHeight - HEADER_H) / ROW_H);
  }

  visibleRange() {
    const { viewport } = this.els;
    const topIndex = Math.max(0, Math.floor(viewport.scrollTop / ROW_H) - OVERSCAN);
    const want = this.visibleRowCount() + OVERSCAN * 2;
    const count = Math.min(RENDERED_ROW_CAP, want, this.total - topIndex);
    return { topIndex, count };
  }

  pruneRecords(anchorIndex) {
    const anchorPage = Math.floor(anchorIndex / PAGE_SIZE) * PAGE_SIZE;
    for (const key of this.windowRecords.keys()) {
      const page = Math.floor(key / PAGE_SIZE) * PAGE_SIZE;
      if (Math.abs(page - anchorPage) > PAGE_SIZE) this.windowRecords.delete(key);
    }
  }

  async ensurePageFor(index, myToken) {
    const pageOffset = Math.floor(index / PAGE_SIZE) * PAGE_SIZE;
    if (this.inflight.has(pageOffset)) return;
    for (let k = pageOffset; k < pageOffset + PAGE_SIZE; k++) {
      if (this.windowRecords.has(k)) return;
    }
    this.inflight.add(pageOffset);
    try {
      const data = await fetchRecords(this.activeStack.id, pageOffset, PAGE_SIZE, this.controller.signal);
      if (myToken !== this.token || this.disposed) return; // 版本失效边界：过期回包一律丢弃
      data.records.forEach((r, i) => this.windowRecords.set(pageOffset + i, r));
      this.pruneRecords(index);
      this.render();
    } catch (err) {
      if (err.name === 'AbortError') return;
      this.els.statusEl.textContent = `数据加载失败：${err.message}`;
    } finally {
      this.inflight.delete(pageOffset);
    }
  }

  fmtTime(iso) {
    return iso.replace('T', ' ').slice(0, 19);
  }

  render() {
    const t0 = performance.now();
    const { topIndex, count } = this.visibleRange();
    for (let i = 0; i < this.pool.length; i++) {
      const row = this.pool[i];
      if (i >= count) {
        row.hidden = true;
        continue;
      }
      const index = topIndex + i;
      const r = this.windowRecords.get(index);
      row.hidden = false;
      row.style.transform = `translateY(${index * ROW_H}px)`;
      row.classList.toggle('is-cursor', index === this.cursor);
      row.setAttribute('aria-rowindex', String(index + 1));
      const cells = row.children;
      if (r) {
        cells[0].textContent = r.callNo;
        cells[1].textContent = r.title;
        cells[2].textContent = r.author;
        cells[3].textContent = r.stackName;
        cells[4].textContent = STATUS_TEXT[r.status] || r.statusLabel;
        cells[5].textContent = this.fmtTime(r.updatedAt);
      } else {
        cells[0].textContent = '…';
        for (let c = 1; c < cells.length; c++) cells[c].textContent = '';
      }
    }
    const { viewport, statusEl } = this.els;
    viewport.setAttribute('aria-rowcount', String(this.total));
    statusEl.textContent =
      `${this.activeStack.name} · 共 ${this.total.toLocaleString()} 行 · 光标第 ${this.cursor + 1} 行 · 账本第 ${this.currentGeneration} 代`;
    sample(durations.rowMove, t0);
  }

  /**
   * 滚动校正：数据可见窗口为 [scrollTop, scrollTop + clientHeight - HEADER_H]。
   * 光标行越界即把 scrollTop 贴到恰能整行露出的位置，高亮条永远完整位于固定顶栏之下。
   */
  revealCursor() {
    const { viewport } = this.els;
    const top = this.cursor * ROW_H;
    const bottom = top + ROW_H;
    const viewTop = viewport.scrollTop;
    const contentH = viewport.clientHeight - HEADER_H;
    const viewBottom = viewTop + contentH;
    if (top < viewTop) viewport.scrollTop = top;
    else if (bottom > viewBottom) viewport.scrollTop = bottom - contentH;
  }

  async moveCursor(next) {
    const t0 = performance.now();
    this.cursor = Math.max(0, Math.min(this.total - 1, next));
    await this.ensurePageFor(this.cursor, this.token);
    this.revealCursor();
    this.render();
    sample(durations.rowMove, t0);
  }

  async switchStack(stackId) {
    if (stackId === this.activeStack.id) return;
    const t0 = performance.now();
    // 断流清屏：即刻中断全部未竟请求，清空视窗内存与视图
    this.controller.abort();
    this.controller = new AbortController();
    this.token += 1;
    const myToken = this.token;
    this.inflight.clear();
    this.windowRecords.clear();
    this.lastRangeKey = '';
    const { body, viewport, tabsEl, statusEl, spacer } = this.els;
    body.querySelectorAll('.vt-row').forEach((r) => { r.hidden = true; });
    viewport.scrollTop = 0;
    this.cursor = 0;

    this.activeStack = this.stacks.find((s) => s.id === stackId);
    tabsEl.querySelectorAll('.stack-tab').forEach((t) => {
      t.setAttribute('aria-selected', String(t.dataset.stackId === stackId));
    });
    statusEl.textContent = `正在载入${this.activeStack.name}…`;

    const data = await fetchRecords(this.activeStack.id, 0, PAGE_SIZE, this.controller.signal)
      .catch((err) => {
        if (err.name === 'AbortError') return null;
        throw err;
      });
    if (!data || myToken !== this.token || this.disposed) return; // 只有收尾库房回包能落地
    this.total = data.total;
    this.currentGeneration = data.generation;
    spacer.style.height = `${HEADER_H + this.total * ROW_H}px`;
    data.records.forEach((r, i) => this.windowRecords.set(i, r));
    this.render();
    viewport.focus();
    sample(durations.switchStack, t0);
  }

  async onEnter() {
    const r = this.windowRecords.get(this.cursor);
    if (!r) return;
    const { transferEl } = this.els;
    transferEl.className = 'vt-transfer warn';
    transferEl.textContent = `正在按第 ${this.currentGeneration} 代账本提交 ${r.callNo}（${this.activeStack.name}）…`;
    const { data } = await postTransfer({
      callNo: r.callNo,
      stackId: this.activeStack.id, // 回车携带收尾选定库房，服务端再核归属防串单
      generation: this.currentGeneration,
    });
    if (data.ok) {
      transferEl.className = 'vt-transfer ok';
      transferEl.textContent =
        `✔ ${data.message}：单据 #${data.order.orderId}，${r.callNo} → ${data.order.target}，书车余量 ${data.cartRemaining}`;
    } else if (data.code === 'STALE_LEDGER') {
      transferEl.className = 'vt-transfer err';
      transferEl.textContent = `✖ ${data.message}`;
      const ov = await fetchOverview();
      this.currentGeneration = ov.generation;
      this.render();
    } else {
      transferEl.className = 'vt-transfer err';
      transferEl.textContent = `✖ 已拦下（${data.code}）：${data.message}`;
    }
  }

  onScroll() {
    if (this.rafPending) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      const { topIndex, count } = this.visibleRange();
      const rangeKey = `${topIndex}:${count}`;
      if (rangeKey === this.lastRangeKey) return; // 区间未变不重排
      this.lastRangeKey = rangeKey;
      this.ensurePageFor(topIndex, this.token);
      this.ensurePageFor(topIndex + count - 1, this.token);
      this.render();
    });
  }

  onKeydown(e) {
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); this.moveCursor(this.cursor + 1); break;
      case 'ArrowUp': e.preventDefault(); this.moveCursor(this.cursor - 1); break;
      case 'PageDown': e.preventDefault(); this.moveCursor(this.cursor + this.visibleRowCount() - 2); break;
      case 'PageUp': e.preventDefault(); this.moveCursor(this.cursor - this.visibleRowCount() + 2); break;
      case 'Home': e.preventDefault(); this.moveCursor(0); break;
      case 'End': e.preventDefault(); this.moveCursor(this.total - 1); break;
      case 'Enter': e.preventDefault(); this.onEnter(); break;
      default:
        if (/^[1-4]$/.test(e.key) && this.stacks[Number(e.key) - 1]) {
          e.preventDefault();
          this.switchStack(this.stacks[Number(e.key) - 1].id);
        }
    }
  }

  dispose() {
    this.disposed = true;
    this.controller.abort();
  }
}

// ---- 模块级单例与一次性事件绑定 ----
let active = null;
let eventsBound = false;

function bindEventsOnce() {
  if (eventsBound) return;
  eventsBound = true;
  const viewport = document.getElementById('vt-viewport');
  viewport.addEventListener('keydown', (e) => active && active.onKeydown(e));
  viewport.addEventListener('scroll', () => active && active.onScroll());
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('view-table').hidden) return;
    document.getElementById('view-table').hidden = true;
    document.getElementById('view-overview').hidden = false;
  });
}

export async function mountVirtualTable({ stacks, initialStackId, generation }) {
  bindEventsOnce();
  if (active) active.dispose(); // 回收旧实例：中断其在途请求，旧回调不再生效

  const els = {
    viewport: document.getElementById('vt-viewport'),
    spacer: document.getElementById('vt-spacer'),
    body: document.getElementById('vt-body'),
    tabsEl: document.getElementById('stack-tabs'),
    statusEl: document.getElementById('vt-status'),
    transferEl: document.getElementById('vt-transfer'),
  };
  const table = new VirtualTable({ stacks, initialStackId, generation, els });
  active = table;

  const first = await fetchRecords(table.activeStack.id, 0, PAGE_SIZE, table.controller.signal);
  table.total = first.total;
  table.currentGeneration = first.generation;
  els.spacer.style.height = `${HEADER_H + table.total * ROW_H}px`;
  first.records.forEach((r, i) => table.windowRecords.set(i, r));
  table.render();
  els.viewport.focus();

  // 自动化验收钩子（不影响业务功能）
  window.__VT = {
    switchStack: (id) => table.switchStack(id),
    moveCursor: (n) => table.moveCursor(n),
    getState: () => ({
      token: table.token,
      activeStackId: table.activeStack.id,
      total: table.total,
      cursor: table.cursor,
      mountedRows: els.body.querySelectorAll('.vt-row').length,
      visibleRows: els.body.querySelectorAll('.vt-row:not([hidden])').length,
      memoryRecords: table.windowRecords.size,
      generation: table.currentGeneration,
      cursorCallNo: table.windowRecords.get(table.cursor)?.callNo ?? null,
      metrics: {
        rowMoveP90: percentile(durations.rowMove, 90),
        switchStackP90: percentile(durations.switchStack, 90),
        rowMoveSamples: durations.rowMove.length,
        switchSamples: durations.switchStack.length,
      },
    }),
  };
}
