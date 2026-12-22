/**
 * amap-mcp-client.mjs —— 高德官方 MCP（千舆 / Model Context Protocol）Node 客户端
 *
 * 走 HTTP POST + JSON-RPC 2.0，仅使用 Node 18+ 原生 fetch / AbortController / crypto，
 * 零第三方依赖。
 *
 * 设计要点（与高德 MCP 服务端的实际约束对齐）：
 *   1. 端点：https://mcp.amap.com/mcp?key=<AMAP_KEY>
 *   2. 请求头必须同时接受 JSON 与 SSE：
 *        Accept: application/json, text/event-stream
 *      服务端常以 text/event-stream 返回，需要按 "data: <json>" 行解析。
 *   3. 握手：先 initialize，再发 notifications/initialized；若服务端下发
 *      Mcp-Session-Id 响应头，则后续请求原样回传。
 *   4. 串行队列 + 最小调用间隔（默认 400ms）：高德 MCP 有 CUQPS 限制，
 *      并发请求会直接返回 CUQPS_HAS_EXCEEDED_THE_LIMIT，因此所有请求串行化。
 *   5. 超时 30s；失败重试 2 次，指数退避（800ms / 1600ms），限流类错误同样重试。
 *
 * 用法：
 *   import { AmapMcpClient } from './amap-mcp-client.mjs';
 *   const amap = new AmapMcpClient({ key: process.env.AMAP_MCP_KEY });
 *   const geo = await amap.geocode('浙江省杭州市西湖区文三路90号');
 *   const walk = await amap.walking(geo.location, '120.155000,30.285000');
 *   const pois = await amap.aroundSearch('便利店', { location: geo.location, radius: 1000 });
 *   const detail = await amap.searchDetail(pois.pois[0].id);
 *   await amap.close();
 *
 * 便捷方法（均已封装工具参数名与结果解包）：
 *   geocode(address, city?)            -> { location, formattedAddress, province, city, district, level, raw }
 *   walking(origin, destination)       -> { distance, duration, steps, raw }
 *   aroundSearch(keywords, opts)       -> { count, pois: [{id,name,address,typecode,lng,lat}], raw }
 *   searchDetail(id)                   -> { id, name, address, typecode, lng, lat, raw }
 */

const DEFAULT_ENDPOINT = 'https://mcp.amap.com/mcp';
const PROTOCOL_VERSION = '2025-03-26';

/** 高德 MCP 返回体/JSON-RPC 错误里出现这些关键字时视为「限流」，值得退避重试 */
const RATE_LIMIT_PATTERN = /CUQPS|QPS|TOO_MANY|RATE_LIMIT|频繁|限流/i;

export class AmapMcpError extends Error {
  constructor(message, { code = 'AMAP_MCP_ERROR', kind = 'unknown', payload = null } = {}) {
    super(message);
    this.name = 'AmapMcpError';
    this.code = code;
    this.kind = kind; // rate_limit | timeout | network | http | rpc | tool | parse
    this.payload = payload;
  }
  get isRetryable() {
    return ['rate_limit', 'timeout', 'network', 'http'].includes(this.kind);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 把 "120.14,30.27" / [120.14, 30.27] / {lng,lat} 统一成高德要求的 "lon,lat" 字符串 */
export function toLngLat(v) {
  if (Array.isArray(v) && v.length >= 2) return `${Number(v[0])},${Number(v[1])}`;
  if (v && typeof v === 'object') {
    const lng = v.lng ?? v.lon ?? v.longitude;
    const lat = v.lat ?? v.latitude;
    if (lng != null && lat != null) return `${Number(lng)},${Number(lat)}`;
    throw new AmapMcpError('坐标对象缺少 lng/lat 字段', { code: 'BAD_COORD', kind: 'parse' });
  }
  if (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(v)) {
    return v.replace(/\s+/g, '');
  }
  throw new AmapMcpError(`无法识别的坐标：${JSON.stringify(v)}`, { code: 'BAD_COORD', kind: 'parse' });
}

export class AmapMcpClient {
  constructor({
    key,
    endpoint = DEFAULT_ENDPOINT,
    minInterval = 400, // 串行队列最小间隔，规避 CUQPS
    timeout = 30000, // 单次请求超时
    retries = 2, // 失败重试次数
    backoffBase = 800, // 指数退避基数：800ms、1600ms
    debug = false,
  } = {}) {
    if (!key) throw new AmapMcpError('缺少高德 Key（请传 key 或设置 AMAP_MCP_KEY）', { code: 'NO_KEY', kind: 'parse' });
    this.key = key;
    this.endpoint = endpoint;
    this.minInterval = minInterval;
    this.timeout = timeout;
    this.retries = retries;
    this.backoffBase = backoffBase;
    this.debug = debug;

    this._queue = Promise.resolve();
    this._lastCallAt = 0;
    this._nextId = 1;
    this._sessionId = null;
    this._initPromise = null;
    this.stats = { calls: 0, retries: 0, failures: 0, lastTimestamps: [] };
  }

  get url() {
    const sep = this.endpoint.includes('?') ? '&' : '?';
    return `${this.endpoint}${sep}key=${encodeURIComponent(this.key)}`;
  }

  _log(...args) {
    if (this.debug) console.error('[amap-mcp]', ...args);
  }

  /** 所有网络请求都排进单条 Promise 链，天然串行；出队时保证距上次调用 ≥ minInterval */
  _enqueue(task) {
    const run = this._queue.then(async () => {
      const gap = Date.now() - this._lastCallAt;
      const wait = this.minInterval - gap;
      if (wait > 0) await sleep(wait);
      this._lastCallAt = Date.now();
      this.stats.lastTimestamps.push(this._lastCallAt);
      if (this.stats.lastTimestamps.length > 32) this.stats.lastTimestamps.shift();
      return task();
    });
    // 吞掉异常以保证队列不中断，调用方仍能拿到自己的 Promise 结果
    this._queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** 单次 HTTP 往返（超时、SSE 解析、会话头回传），不含重试逻辑 */
  async _postOnce(bodyObj) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this._sessionId) headers['Mcp-Session-Id'] = this._sessionId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    let res;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err.name === 'AbortError') {
        throw new AmapMcpError(`请求超时（${this.timeout}ms）`, { code: 'TIMEOUT', kind: 'timeout' });
      }
      throw new AmapMcpError(`网络错误：${err.message}`, { code: 'NETWORK', kind: 'network' });
    }
    clearTimeout(timer);

    const sid = res.headers.get('mcp-session-id');
    if (sid) this._sessionId = sid;

    const text = await res.text();

    if (!res.ok) {
      const kind = res.status === 429 || RATE_LIMIT_PATTERN.test(text) ? 'rate_limit' : 'http';
      throw new AmapMcpError(`HTTP ${res.status}：${text.slice(0, 300)}`, {
        code: `HTTP_${res.status}`,
        kind,
        payload: text.slice(0, 2000),
      });
    }
    if (!text.trim()) {
      // 通知类请求（notifications/initialized）返回 202 空体，属正常
      return null;
    }

    const rpc = this._parseBody(text, res.headers.get('content-type') || '');
    if (rpc && rpc.error) {
      const msg = rpc.error.message || JSON.stringify(rpc.error);
      throw new AmapMcpError(`JSON-RPC 错误 ${rpc.error.code}：${msg}`, {
        code: `RPC_${rpc.error.code}`,
        kind: RATE_LIMIT_PATTERN.test(msg) ? 'rate_limit' : 'rpc',
        payload: rpc.error,
      });
    }
    return rpc;
  }

  /** 响应可能是纯 JSON，也可能是 SSE（data: 行），两种都吃下 */
  _parseBody(text, contentType) {
    const looksSse = /text\/event-stream/i.test(contentType) || /^\s*(data|event|id):/m.test(text);
    if (looksSse) {
      const msgs = [];
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const payload = t.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          msgs.push(JSON.parse(payload));
        } catch {
          /* 忽略非 JSON 的心跳/注释帧 */
        }
      }
      if (!msgs.length) {
        throw new AmapMcpError(`SSE 响应中没有可解析的 data 帧：${text.slice(0, 200)}`, {
          code: 'SSE_EMPTY',
          kind: 'parse',
        });
      }
      // 取最后一帧带 result/error 的消息
      const hit = [...msgs].reverse().find((m) => m && (m.result !== undefined || m.error !== undefined));
      return hit || msgs[msgs.length - 1];
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new AmapMcpError(`响应不是合法 JSON：${text.slice(0, 200)}`, { code: 'BAD_JSON', kind: 'parse' });
    }
  }

  /** 带重试与指数退避的 RPC 调用 */
  async _rpc(method, params) {
    const id = this._nextId++;
    const body = { jsonrpc: '2.0', id, method, params };
    let attempt = 0;
    for (;;) {
      try {
        this.stats.calls += 1;
        return await this._enqueue(() => this._postOnce(body));
      } catch (err) {
        const retryable = err instanceof AmapMcpError && err.isRetryable;
        if (!retryable || attempt >= this.retries) {
          this.stats.failures += 1;
          throw err;
        }
        const delay = this.backoffBase * 2 ** attempt;
        attempt += 1;
        this.stats.retries += 1;
        this._log(`${method} 第 ${attempt} 次重试（${err.kind}），等待 ${delay}ms`);
        await sleep(delay);
      }
    }
  }

  /**
   * 发送 JSON-RPC 通知（无 id、无重试）。高德 MCP 未实现 notifications/initialized
   * 时会回 -32601 Method not found，属协议宽容范围，静默忽略且不计入失败统计。
   */
  async _notify(method, params) {
    try {
      return await this._enqueue(() => this._postOnce({ jsonrpc: '2.0', method, params }));
    } catch (err) {
      this._log(`通知 ${method} 被忽略：${err?.message}`);
      return null;
    }
  }

  /** 惰性握手：initialize + notifications/initialized，只做一次 */
  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      const rpc = await this._rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'amap-mcp-client', version: '1.0.0' },
      });
      try {
        await this._notify('notifications/initialized', {});
      } catch {
        /* 通知失败不影响后续 tools/call */
      }
      return rpc?.result ?? null;
    })();
    try {
      return await this._initPromise;
    } catch (err) {
      this._initPromise = null; // 允许下次重新握手
      throw err;
    }
  }

  /** 列出服务端工具（自检用） */
  async listTools() {
    await this.init();
    const rpc = await this._rpc('tools/list', {});
    return rpc?.result?.tools ?? [];
  }

  /**
   * 调用工具：tools/call
   * @returns {Promise<{data:any, text:string|null}>} data 为解析后的结构化结果（若返回文本是 JSON）
   */
  async callTool(name, args = {}) {
    await this.init();
    const rpc = await this._rpc('tools/call', { name, arguments: args });
    const result = rpc?.result ?? {};
    const parts = Array.isArray(result.content) ? result.content : [];
    const text = parts
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim() || null;

    if (result.isError) {
      throw new AmapMcpError(`工具 ${name} 返回错误：${text || JSON.stringify(result)}`, {
        code: 'TOOL_ERROR',
        kind: RATE_LIMIT_PATTERN.test(text || '') ? 'rate_limit' : 'tool',
        payload: result,
      });
    }
    // 高德 MCP 的业务错误常以「文本」形式返回，例如：API 调用失败：CUQPS_HAS_EXCEEDED_THE_LIMIT
    if (text && /^(API 调用失败|调用失败)/.test(text)) {
      throw new AmapMcpError(text, {
        code: 'TOOL_API_FAILED',
        kind: RATE_LIMIT_PATTERN.test(text) ? 'rate_limit' : 'tool',
        payload: text,
      });
    }

    let data = text;
    if (text && /^[[{]/.test(text)) {
      try {
        data = JSON.parse(text);
      } catch {
        /* 保留原文本 */
      }
    }
    return { data: data ?? result, text };
  }

  // ───────────────────────── 四个便捷方法 ─────────────────────────

  /** 地理编码：地址 → 坐标 */
  async geocode(address, city) {
    if (!address) throw new AmapMcpError('geocode 需要 address', { code: 'BAD_ARGS', kind: 'parse' });
    const args = { address };
    if (city) args.city = city;
    const { data, text } = await this.callTool('maps_geo', args);
    const list = data?.results;
    if (!Array.isArray(list) || !list.length) {
      throw new AmapMcpError(`地理编码无结果：${text || address}`, { code: 'GEO_EMPTY', kind: 'tool', payload: data });
    }
    const first = list[0];
    return {
      location: first.location,
      formattedAddress: first.formatted_address || null,
      province: first.province,
      city: first.city,
      district: first.district,
      street: first.street,
      number: first.number,
      adcode: first.adcode,
      level: first.level,
      candidates: list,
      raw: data,
    };
  }

  /** 步行路径规划：两点 → 距离 / 时长 / 分步导航 */
  async walking(origin, destination) {
    const { data, text } = await this.callTool('maps_direction_walking', {
      origin: toLngLat(origin),
      destination: toLngLat(destination),
    });
    const path = data?.route?.paths?.[0];
    if (!path) {
      throw new AmapMcpError(`步行路径规划无结果：${text || ''}`, { code: 'WALK_EMPTY', kind: 'tool', payload: data });
    }
    return {
      distance: path.distance, // 米
      duration: path.duration, // 秒
      steps: (path.steps || []).map((s) => ({
        instruction: s.instruction,
        road: s.road || null,
        distance: s.distance,
        duration: s.duration,
        orientation: s.orientation || null,
      })),
      raw: data,
    };
  }

  /** 周边搜索：中心点 + 半径 → POI 列表（默认半径 1000m） */
  async aroundSearch(keywords, { location, radius = 1000, strategy = 0 } = {}) {
    if (!keywords) throw new AmapMcpError('aroundSearch 需要 keywords', { code: 'BAD_ARGS', kind: 'parse' });
    const args = { keywords, location: toLngLat(location), radius, strategy };
    const { data, text } = await this.callTool('maps_around_search', args);
    const pois = Array.isArray(data?.pois) ? data.pois : [];
    if (!pois.length && !data) {
      throw new AmapMcpError(`周边搜索无结果：${text || ''}`, { code: 'AROUND_EMPTY', kind: 'tool', payload: data });
    }
    return {
      count: pois.length,
      pois: pois.map((p) => {
        let lng = null;
        let lat = null;
        const parts = typeof p.location === 'string' ? p.location.split(',') : [];
        if (parts.length >= 2) {
          const a = Number(parts[0]);
          const b = Number(parts[1]);
          if (Number.isFinite(a) && Number.isFinite(b)) { lng = a; lat = b; }
        }
        return { id: p.id, name: p.name, address: p.address ?? null, typecode: p.typecode ?? null, lng, lat };
      }),
      raw: data,
    };
  }

  /** POI 详情：id → 名称 / 地址 / 坐标 / 分类 */
  async searchDetail(id) {
    if (!id) throw new AmapMcpError('searchDetail 需要 id', { code: 'BAD_ARGS', kind: 'parse' });
    const { data, text } = await this.callTool('maps_search_detail', { id });
    const poi = data?.pois?.[0] || (Array.isArray(data?.results) ? data.results[0] : data);
    if (!poi || typeof poi !== 'object') {
      throw new AmapMcpError(`POI 详情无结果：${text || id}`, { code: 'DETAIL_EMPTY', kind: 'tool', payload: data });
    }
    const [lng, lat] = String(poi.location || '').split(',').map(Number);
    return {
      id: poi.id ?? id,
      name: poi.name ?? null,
      address: poi.address ?? null,
      typecode: poi.typecode ?? null,
      tel: poi.tel ?? null,
      lng,
      lat,
      raw: data,
    };
  }

  /** 关闭客户端（串行队列为纯 Promise 链，无句柄需释放，保留接口以备扩展） */
  async close() {
    this._sessionId = null;
    this._initPromise = null;
  }
}

export default AmapMcpClient;
