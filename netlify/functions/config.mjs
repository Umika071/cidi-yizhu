// 此地宜住 · 前端配置下发（Netlify Functions v2）
//
// GET /api/config  →  { jsKey, securityCode, webKey }
// 由 netlify.toml 把 /api/config rewrite 到本函数，前端代码无需改动。
//
// 设计约束：
// 1. 密钥只从 Netlify 环境变量读取，仓库内不落任何真实 Key；
// 2. 前端需要在首屏就拿到 Key 才能画地图，因此缺失时也返回 200 + 空字符串，
//    绝不用 5xx 把首页拖垮；
// 3. 三项均为公开的前端 Key（JS API 用的 jsKey/securityCode 与 Web 服务 Key），
//    真正的私密凭据 AMAP_MCP_KEY、DEEPSEEK_API_KEY 只在 ai-diagnose 函数内使用。

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function readEnv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export default async (req) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response(JSON.stringify({ ok: false, error: '仅支持 GET' }), {
      status: 405,
      headers: { ...JSON_HEADERS, Allow: 'GET, HEAD' },
    });
  }

  const jsKey = readEnv('AMAP_JS_KEY', 'VITE_AMAP_JS_KEY');
  const securityCode = readEnv('AMAP_JS_SECURITY_CODE', 'VITE_AMAP_JS_SECURITY_CODE');
  const webKey = readEnv('AMAP_WEB_KEY', 'VITE_AMAP_WEB_KEY');

  const missing = [];
  if (!jsKey) missing.push('AMAP_JS_KEY');
  if (!securityCode) missing.push('AMAP_JS_SECURITY_CODE');
  if (!webKey) missing.push('AMAP_WEB_KEY');
  if (missing.length) {
    console.warn(`[config] 缺少环境变量：${missing.join(', ')}，已按空值下发`);
  }

  return new Response(JSON.stringify({ jsKey, securityCode, webKey }), {
    status: 200,
    headers: JSON_HEADERS,
  });
};
