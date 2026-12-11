/**
 * server.js —— 零依赖原生 HTTP 服务。
 *
 * 开机即按固定规则现算万行流水；同时提供：
 *  - 分库概览 / 分页虚拟表数据 / 账本快照与升版 / 调拨核定
 *  - 管理态接口（封库、书车满载、复位），供自动化验收使用
 *  - 前端静态资源托管（含 MIME、目录穿越拦截）
 * 记录接口支持 delay 毫秒参数，用于在验收中制造“慢回包”竞态。
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { generateCatalog, STACKS } from './data.js';
import { CirculationService } from './circulation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../../web');
const PORT = Number(process.env.PORT || 8080);
const MAX_PAGE = 200;
const MAX_DELAY_MS = 2000;
const MAX_BODY_BYTES = 16 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const catalog = generateCatalog();
const service = new CirculationService(catalog, STACKS);

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === 'GET' && p === '/api/overview') {
    return sendJson(res, 200, {
      generation: service.ledger.generation,
      total: catalog.total,
      stacks: service.overview(),
    });
  }

  // GET /api/stacks/:id/records?offset=&limit=&delay=
  const recordsMatch = p.match(/^\/api\/stacks\/([^/]+)\/records$/);
  if (req.method === 'GET' && recordsMatch) {
    const stackId = recordsMatch[1];
    const delay = Math.min(Number(url.searchParams.get('delay') || 0) || 0, MAX_DELAY_MS);
    if (delay) await sleep(delay);

    if (stackId !== 'all' && !catalog.byStack[stackId]) {
      return sendJson(res, 404, { code: 'STACK_NOT_FOUND', message: '未知库房' });
    }
    const ids = stackId === 'all'
      ? catalog.records.map((r) => r.id)
      : catalog.byStack[stackId];
    const total = ids.length;
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
    const limit = Math.min(MAX_PAGE, Math.max(1, Number(url.searchParams.get('limit') || 60) || 60));
    const slice = ids.slice(offset, offset + limit).map((id) => catalog.records[id]);
    return sendJson(res, 200, {
      stackId,
      offset,
      limit,
      total,
      generation: service.ledger.generation,
      records: slice,
    });
  }

  if (req.method === 'GET' && p === '/api/ledger/snapshot') {
    return sendJson(res, 200, service.ledger.snapshot());
  }

  if (req.method === 'POST' && p === '/api/ledger/bump') {
    const generation = service.ledger.bumpGeneration();
    return sendJson(res, 200, { ok: true, generation });
  }

  if (req.method === 'POST' && p === '/api/transfers') {
    const body = await readBody(req);
    const result = service.requestTransfer(body);
    return sendJson(res, result.status, result);
  }

  const amendMatch = p.match(/^\/api\/orders\/(\d+)\/amend$/);
  if (req.method === 'POST' && amendMatch) {
    const orderId = Number(amendMatch[1]);
    const body = await readBody(req);
    const result = service.ledger.attemptAmend(orderId, body);
    return sendJson(res, result.status, result);
  }

  if (req.method === 'POST' && p === '/api/admin/reset') {
    service.resetRuntime(STACKS);
    return sendJson(res, 200, { ok: true, stacks: service.overview() });
  }

  const sealMatch = p.match(/^\/api\/admin\/stacks\/([^/]+)\/seal$/);
  if (req.method === 'POST' && sealMatch) {
    const body = await readBody(req);
    const result = service.setSealed(sealMatch[1], body.sealed);
    return sendJson(res, result.status || 200, result);
  }

  const drainMatch = p.match(/^\/api\/admin\/stacks\/([^/]+)\/drain$/);
  if (req.method === 'POST' && drainMatch) {
    const result = service.drainCart(drainMatch[1]);
    return sendJson(res, result.status || 200, result);
  }

  return sendJson(res, 404, { code: 'NOT_FOUND', message: '未知接口' });
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(WEB_ROOT, rel));
  // 目录穿越拦截：静态资源必须始终落在 WEB_ROOT 之内
  if (!filePath.startsWith(WEB_ROOT + path.sep) && filePath !== WEB_ROOT) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      // 入口资源 no-store，保证首次传输计量与验收一致
      'cache-control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      await serveStatic(req, res, url);
    }
  } catch (err) {
    const status = err.status || 500;
    sendJson(res, status, { code: 'INTERNAL_ERROR', message: err.message });
  }
});

// 仅当以主模块直接启动时才监听端口；被测试 import 时只导出实例
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  server.listen(PORT, () => {
    console.log(`省级总馆流通服务已启动：http://localhost:${PORT}`);
    console.log(`开机现算流水 ${catalog.total} 笔，覆盖 ${STACKS.length} 个分库`);
  });
}

export { server, catalog, service };
