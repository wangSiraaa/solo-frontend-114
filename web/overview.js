/**
 * overview.js —— 首访入口（体积刻意保持极小）。
 * 只拉取分库概览并渲染磁贴；虚拟表模块在用户点进详表时才动态 import。
 */
import { fetchOverview } from './api.js';

const grid = document.getElementById('tile-grid');
const meta = document.getElementById('topbar-meta');
const viewOverview = document.getElementById('view-overview');
const viewTable = document.getElementById('view-table');

let overview = null;

function renderTiles(data) {
  meta.textContent = `全馆现算流水 ${data.total.toLocaleString()} 笔 · 账本第 ${data.generation} 代`;
  grid.innerHTML = '';
  for (const s of data.stacks) {
    const tile = document.createElement('button');
    tile.className = 'tile';
    tile.type = 'button';
    tile.dataset.stackId = s.id;
    tile.innerHTML = `
      <h2>${s.name}</h2>
      <dl>
        <dt>典藏条数</dt><dd>${s.recordCount.toLocaleString()}</dd>
        <dt>书车余量</dt><dd>${s.cartRemaining} / ${s.cartTotal}</dd>
        <dt>恒湿封库</dt>
        <dd class="${s.sealed ? 'badge-sealed' : 'badge-ok'}">${s.sealed ? '封控中' : '正常开放'}</dd>
      </dl>`;
    tile.addEventListener('click', () => openTable(s.id));
    grid.appendChild(tile);
  }
}

async function openTable(stackId) {
  // 按需拉取虚拟表模块，首访传输不包含该模块
  const { mountVirtualTable } = await import('./virtual-table.js');
  viewOverview.hidden = true;
  viewTable.hidden = false;
  await mountVirtualTable({
    stacks: overview.stacks,
    initialStackId: stackId,
    generation: overview.generation,
  });
}

async function boot() {
  try {
    overview = await fetchOverview();
    renderTiles(overview);
  } catch (err) {
    meta.textContent = `概览加载失败：${err.message}`;
  }
}

boot();
