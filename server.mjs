/**
 * 此地宜住 · 本地开发服务器（零依赖，仅供本地跑通与验收）
 *
 * 线上由 Vercel 托管：public/ 走静态资源，api/*.js 走 Serverless Function。
 * 本文件在本地复刻同样的三条路由，保证「本地版与线上版行为一致」：
 *   GET  /api/config       运行时下发高德 Key（线上由 api/config.js 提供）
 *   GET  /api/health       健康检查
 *   POST /api/ai-diagnose  AI 居住诊断（线上由 api/ai-diagnose.js 提供）
 *   其余 GET 路径          静态托管 public/ 目录
 *
 * 启动：
 *   set DEEPSEEK_API_KEY=sk-xxx
 *   set AMAP_MCP_KEY=xxx          （高德 Web 服务 Key，供 MCP 使用）
 *   set AMAP_WEB_KEY=xxx          （高德 Web 服务 Key，供前端 REST v5 使用）
 *   set AMAP_JS_KEY=xxx           （高德 JS API Key，用于地图渲染）
 *   set AMAP_JS_SECURITY_CODE=xxx （JS API 安全密钥）
 *   node server.mjs
 *
 * 环境变量：
 *   PORT                  默认 8787
 *   AI_RATE_LIMIT_PER_MIN 单 IP 每分钟 AI 诊断上限，默认 5
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnose } from './lib/ai-agent.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATIC_ROOT = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 8787);
const RATE_LIMIT = Number(process.env.AI_RATE_LIMIT_PER_MIN || 5);
const BODY_LIMIT = 512 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.md': 'text/plain; charset=utf-8',
};

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const win = hits.get(ip) || [];
  const fresh = win.filter((t) => now - t < 60000);
  if (fresh.length >= RATE_LIMIT) {
    hits.set(ip, fresh);
    return true;
  }
  fresh.push(now);
  hits.set(ip, fresh);
  return false;
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function serveStatic(req, res, urlPath) {
  const rel = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
  const target = path.resolve(STATIC_ROOT, '.' + rel);
  // 防目录穿越：解析后必须仍在 public/ 内
  if (!target.startsWith(STATIC_ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  const base = path.basename(target);
  if (base.endsWith('.key') || base.endsWith('.key.txt') || base.startsWith('.')) {
    res.writeHead(404).end('not found');
    return;
  }

  try {
    const ext = path.extname(target).toLowerCase();
    const buf = await fs.readFile(target);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch {
    res.writeHead(404).end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // 与线上 api/config.js 返回结构完全一致
  if (url.pathname === '/api/config') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJSON(res, 405, { ok: false, error: '仅支持 GET' });
      return;
    }
    sendJSON(res, 200, {
      jsKey: process.env.AMAP_JS_KEY || '',
      securityCode: process.env.AMAP_JS_SECURITY_CODE || '',
      webKey: process.env.AMAP_WEB_KEY || '',
    });
    return;
  }

  if (url.pathname === '/api/health') {
    sendJSON(res, 200, {
      ok: true,
      deepseek: Boolean(process.env.DEEPSEEK_API_KEY),
      amapMcp: Boolean(process.env.AMAP_MCP_KEY),
      amapWeb: Boolean(process.env.AMAP_WEB_KEY),
      amapJs: Boolean(process.env.AMAP_JS_KEY),
    });
    return;
  }

  if (url.pathname === '/api/ai-diagnose') {
    if (req.method !== 'POST') {
      sendJSON(res, 405, { ok: false, error: '仅支持 POST' });
      return;
    }
    const ip = req.socket.remoteAddress || 'unknown';
    if (rateLimited(ip)) {
      sendJSON(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (err) {
      sendJSON(res, 400, { ok: false, error: `请求体解析失败：${err.message}` });
      return;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJSON(res, 400, { ok: false, error: '请求体格式不正确：需要一个体检结果对象' });
      return;
    }

    const t0 = Date.now();
    const out = await diagnose(payload, {
      apiKey: process.env.DEEPSEEK_API_KEY,
      mcpKey: process.env.AMAP_MCP_KEY,
    });
    console.log(
      `[ai-diagnose] ${payload?.address || '-'} ok=${out.ok} ${Date.now() - t0}ms tools=${out.tools?.length || 0}`
    );
    if (!out.ok) {
      console.error('[ai-diagnose] 失败：', out.error);
      sendJSON(res, 200, { ok: false, error: out.error, tools: out.tools || [] });
      return;
    }
    sendJSON(res, 200, {
      ok: true,
      diagnosis: out.diagnosis,
      tools: out.tools,
      prefetched: out.prefetched || [],
      usage: out.usage,
      model: out.model,
      elapsedMs: out.elapsedMs,
    });
    return;
  }

  if (req.method !== 'GET') {
    res.writeHead(405).end('method not allowed');
    return;
  }
  await serveStatic(req, res, url.pathname);
});

server.listen(PORT, () => {
  console.log(`此地宜住 本地服务已启动：http://localhost:${PORT}`);
  console.log(
    `env -> deepseek:${Boolean(process.env.DEEPSEEK_API_KEY)} amapMcp:${Boolean(process.env.AMAP_MCP_KEY)} amapWeb:${Boolean(
      process.env.AMAP_WEB_KEY
    )} amapJs:${Boolean(process.env.AMAP_JS_KEY)} securityCode:${Boolean(process.env.AMAP_JS_SECURITY_CODE)}`
  );
});
