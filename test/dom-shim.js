/**
 * dom-shim.js —— 零依赖极简 DOM/浏览器环境垫片。
 *
 * 仅实现 virtual-table.js 实际用到的浏览器 API，使其能在 Node 内被真实驱动；
 * 不引入 jsdom 等任何第三方依赖，符合“谢绝临时库”的约束。
 */

class ShimElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this._classes = new Set();
    this.attributes = {};
    this.style = {};
    this.hidden = false;
    this._textContent = '';
    this.dataset = {};
    this.parent = null;
    this._listeners = new Map();
    this.clientHeight = 0;
    this._scrollTop = 0;
  }

  /** 真实浏览器语义：写 scrollTop 会派发 scroll 事件（下一帧前异步派发）。 */
  get scrollTop() { return this._scrollTop; }
  set scrollTop(v) {
    const next = Math.max(0, v);
    if (next === this._scrollTop) return;
    this._scrollTop = next;
    queueMicrotask(() => this.dispatch('scroll'));
  }

  /** 极简 innerHTML 解析：仅支持嵌套 div/class 与文本，满足行模板构建需要。 */
  set innerHTML(markup) {
    this.children = [];
    this._innerHTML = markup;
    parseChildren(this, markup);
  }
  get innerHTML() { return this._innerHTML || ''; }

  set textContent(v) {
    this._textContent = String(v);
    // 文本写入叶子单元格；容器行不影响其子节点结构
    if (this.children.length === 0) this._leafText = String(v);
  }
  get textContent() {
    if (this.children.length) {
      return this.children.map((c) => c.textContent).join('');
    }
    return this._leafText ?? this._textContent;
  }

  get className() { return [...this._classes].join(' '); }
  set className(v) {
    this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  classList = {
    add: (c) => this._classes.add(c),
    toggle: (c, force) => {
      const on = force === undefined ? !this._classes.has(c) : force;
      on ? this._classes.add(c) : this._classes.delete(c);
    },
    contains: (c) => this._classes.has(c),
  };

  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }

  appendChild(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    for (const fn of this._listeners.get(type) || []) fn({ preventDefault() {}, ...event });
  }
  __emitScroll() { this.dispatch('scroll'); }

  /** 极简选择器：支持 .class、tag、[attr] 以及组合后代选择器。 */
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }

  querySelectorAll(sel) {
    const out = [];
    const compound = sel.trim().split(/\s+/).pop(); // 垫片内均为单层复合选择器
    const walk = (el) => {
      for (const c of el.children) {
        if (matchesCompound(c, compound)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  get focus() { return () => { this.__focused = true; }; }
}

/** 复合选择器：把 .vt-row:not([hidden]) 拆成若干段，逐段 AND 匹配。 */
function matchesCompound(el, selector) {
  const parts = selector.match(/(:not\([^)]*\)|[#.\w-]+(?:\[[^\]]+\])?|\[[^\]]+\])/g) || [selector];
  return parts.every((p) => matches(el, p));
}

function matches(el, selector) {
  const token = selector.trim();
  // 支持 :not(...) 伪类，内部可为 [attr] 或 .class
  const notM = token.match(/^:not\((.+)\)$/);
  if (notM) return !matches(el, notM[1]);
  // 支持 "#id"、".class"、"tag"、"tag.class"、"[attr='x']" 简单形态
  const idM = token.match(/^#([\w-]+)$/);
  if (idM) return el.attributes.id === idM[1];
  const attrM = token.match(/^[\w-]*\[([\w-]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/);
  if (attrM) {
    if (!(attrM[1] in el.attributes)) return false;
    return attrM[2] === undefined || el.attributes[attrM[1]] === attrM[2];
  }
  const parts = token.split('.').filter(Boolean);
  const tag = token.startsWith('.') ? null : (parts[0] || '').toUpperCase();
  const classes = token.startsWith('.') ? parts : parts.slice(1);
  if (tag && el.tagName !== tag) return false;
  return classes.every((c) => el._classes.has(c));
}

/** 解析简单嵌套 HTML 片段（div + class + 文本），构造垫片元素子树。 */
function parseChildren(parent, markup) {
  const tagRe = /<(\w+)(?:\s+class="([^"]*)")?\s*>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = tagRe.exec(markup)) !== null) {
    const el = new ShimElement(m[1]);
    if (m[2]) el.className = m[2];
    const inner = m[3];
    if (inner.includes('<')) {
      parseChildren(el, inner);
    } else {
      el._leafText = inner;
      el._textContent = inner;
    }
    parent.appendChild(el);
  }
}

class ShimDocument {
  constructor() {
    this.elementsById = new Map();
    this._docListeners = new Map();
    this.body = new ShimElement('body');
    this.documentElement = new ShimElement('html');
    this.__buildStaticTree();
  }

  __buildStaticTree() {
    const ids = [
      'topbar-meta', 'tile-grid', 'view-overview', 'view-table', 'stack-tabs',
      'vt-toolbar', 'vt-status', 'vt-viewport', 'vt-spacer', 'vt-header-row',
      'vt-body', 'vt-transfer',
    ];
    for (const id of ids) {
      const el = new ShimElement('div');
      el.setAttribute('id', id);
      this.elementsById.set(id, el);
    }
  }

  getElementById(id) { return this.elementsById.get(id) || null; }
  createElement(tag) { return new ShimElement(tag); }
  addEventListener(type, fn) {
    if (!this._docListeners.has(type)) this._docListeners.set(type, []);
    this._docListeners.get(type).push(fn);
  }
  dispatch(type, event) {
    for (const fn of this._docListeners.get(type) || []) fn({ ...event });
  }
}

/** 带 AbortSignal 中断能力的 fetch 垫片：相对地址补 base，signal abort 后 reject AbortError。 */
export function installFetch(base) {
  const nativeFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (url, opts = {}) => {
    const full = String(url).startsWith('http') ? url : base + url;
    return nativeFetch(full, opts);
  };
}

export function installDom() {
  const document = new ShimDocument();
  globalThis.document = document;
  globalThis.window = globalThis;
  // 保留 Node 原生 performance（fetch 资源计时依赖），仅兜底 now
  if (!globalThis.performance) {
    globalThis.performance = { now: () => Number(process.hrtime.bigint() / 1000n) / 1000 };
  }
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  // AbortController 为 Node 18+ 内置，直接使用
  return document;
}
