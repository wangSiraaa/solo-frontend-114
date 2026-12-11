/**
 * api.js —— 前端接口客户端。
 * 所有列表请求都接受外部 AbortSignal，切库瞬间即刻中断未竟旧请求（断流清屏法）。
 */
const jsonHeader = { 'content-type': 'application/json' };

export async function fetchOverview() {
  const res = await fetch('/api/overview');
  if (!res.ok) throw new Error(`overview ${res.status}`);
  return res.json();
}

export async function fetchRecords(stackId, offset, limit, signal, delay = 0) {
  const q = new URLSearchParams({ offset: String(offset), limit: String(limit) });
  if (delay) q.set('delay', String(delay));
  const res = await fetch(`/api/stacks/${encodeURIComponent(stackId)}/records?${q}`, { signal });
  if (!res.ok) throw new Error(`records ${res.status}`);
  return res.json();
}

export async function postTransfer(payload) {
  const res = await fetch('/api/transfers', {
    method: 'POST',
    headers: jsonHeader,
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

export async function bumpLedger() {
  const res = await fetch('/api/ledger/bump', { method: 'POST' });
  return res.json();
}

export async function fetchSnapshot() {
  const res = await fetch('/api/ledger/snapshot');
  return res.json();
}
