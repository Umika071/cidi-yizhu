// 此地宜住 · AI 居住诊断（Netlify Functions v2）
//
// POST /api/ai-diagnose
// 由 netlify.toml 把 /api/ai-diagnose rewrite 到本函数，与 Vercel 版接口逐字段等价：
//   入参：体检结果 payload（address 可选，prefetched 可选）
//   成功：{ ok: true, diagnosis, tools, prefetched, usage, model, elapsedMs }
//   失败：{ ok: false, error, tools }
//
// 与 Vercel 版的关键差异：Netlify 免费计划的同步函数硬上限为 10s，
// 因此这里给 diagnose 传 deadlineMs = 6500（为冷启动与回写预留 3.5s），
// 内部采用「MCP 事实实查前置 + LLM 单轮收敛」，极端情况下退回本地规则解读，
// 而不是把超时错误抛给前端。
//
// 环境变量：
//   DEEPSEEK_API_KEY      必填，缺失时返回可读提示（200，不抛 5xx）
//   AMAP_MCP_KEY          高德 MCP Key，供 AI 侧工具调用
//   AI_RATE_LIMIT_PER_MIN 单实例单 IP 每分钟上限，默认 5

import { diagnose } from '../../lib/ai-agent.mjs';

const BODY_LIMIT = 512 * 1024;
const RATE_LIMIT = Number(process.env.AI_RATE_LIMIT_PER_MIN || 5);
const ADDRESS_MAX_LEN = 120;
// Netlify 免费同步函数 10s，预留 3.5s 给冷启动、回写与网络抖动
const DEADLINE_MS = 6500;

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

// 注意：Serverless 实例之间不共享内存，此限流是单实例级别的粗粒度保护，
// 仅用于挡住明显刷接口的行为，不等价于全局限流。
const hits = new Map();

function clientIp(req, context) {
  const header = req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || '';
  const ip = String(header).split(',')[0].trim();
  return ip || context?.ip || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  const fresh = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (fresh.length >= RATE_LIMIT) {
    hits.set(ip, fresh);
    return true;
  }
  fresh.push(now);
  hits.set(ip, fresh);
  return false;
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

/** 返回错误提示文案；合法时返回空字符串 */
function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return '请求体格式不正确：需要一个体检结果对象';
  }
  if (payload.address != null && typeof payload.address !== 'string') {
    return '地址格式不正确：address 应为字符串';
  }
  if (typeof payload.address === 'string' && payload.address.length > ADDRESS_MAX_LEN) {
    return `地址过长：请控制在 ${ADDRESS_MAX_LEN} 字以内`;
  }
  if (payload.prefetched != null && !Array.isArray(payload.prefetched)) {
    return '预取数据格式不正确：prefetched 应为数组';
  }
  if (Array.isArray(payload.prefetched) && payload.prefetched.length > 40) {
    return '预取数据过多：prefetched 最多 40 条';
  }
  return '';
}

export default async (req, context) => {
  if (req.method !== 'POST') {
    return json({ ok: false, error: '仅支持 POST' }, 405, { Allow: 'POST' });
  }

  if (rateLimited(clientIp(req, context))) {
    return json({ ok: false, error: '请求过于频繁，请稍后再试' }, 429);
  }

  let text = '';
  try {
    const declared = Number(req.headers.get('content-length') || 0);
    if (declared && declared > BODY_LIMIT) {
      return json({ ok: false, error: '请求体过大：上限 512KB' }, 413);
    }
    text = await req.text();
  } catch (err) {
    return json({ ok: false, error: `请求体读取失败：${err.message}` }, 400);
  }

  if (new TextEncoder().encode(text || '').length > BODY_LIMIT) {
    return json({ ok: false, error: '请求体过大：上限 512KB' }, 413);
  }
  if (!text) {
    return json({ ok: false, error: '请求体解析失败：请求体为空' }, 400);
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch (err) {
    return json({ ok: false, error: `请求体解析失败：请求体不是合法 JSON（${err.message}）` }, 400);
  }

  const invalid = validatePayload(payload);
  if (invalid) return json({ ok: false, error: invalid }, 400);

  if (!process.env.DEEPSEEK_API_KEY) {
    return json({ ok: false, error: 'AI 诊断未启用：服务端未配置 DEEPSEEK_API_KEY' }, 200);
  }

  const t0 = Date.now();
  try {
    const out = await diagnose(payload, {
      apiKey: process.env.DEEPSEEK_API_KEY,
      mcpKey: process.env.AMAP_MCP_KEY,
      deadlineMs: DEADLINE_MS,
    });
    console.log(
      `[ai-diagnose] ${payload.address || '-'} ok=${out.ok} budgetHit=${!!out.budgetHit} ${Date.now() - t0}ms tools=${(out.tools || []).length}`
    );
    if (!out.ok) {
      console.error('[ai-diagnose] 失败：', out.error);
      return json({ ok: false, error: out.error, tools: out.tools || [] }, 200);
    }
    return json(
      {
        ok: true,
        diagnosis: out.diagnosis,
        tools: out.tools,
        prefetched: out.prefetched || [],
        usage: out.usage,
        model: out.model,
        elapsedMs: out.elapsedMs,
        budgetHit: !!out.budgetHit,
        degraded: out.degraded || null,
      },
      200
    );
  } catch (err) {
    console.error('[ai-diagnose] 未捕获异常：', err);
    return json({ ok: false, error: `AI 诊断失败：${err.message || '未知错误'}，请稍后重试` }, 200);
  }
};
