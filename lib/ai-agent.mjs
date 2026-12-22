/**
 * 此地宜住 · AI 居住诊断代理（服务端模块）
 *
 * 设计原则：
 * 1. 空间计算（等时圈、POI 翻页、五维评分）全部由前端 REST v5 链路完成，本模块不重算、不改口径。
 * 2. 本模块只承担「理解 + 归因 + 建议」：把已经测得的结构化体检数据交给 LLM，
 *    并允许 LLM 通过高德 MCP 工具补充事实（查具体设施、验证距离），
 *    让建议里出现的设施名、地址、距离都来自真实工具返回，而不是模型凭记忆编造。
 * 3. 密钥只在服务端：DEEPSEEK_API_KEY / AMAP_MCP_KEY 从环境变量读取，任何情况下不返回给前端。
 *
 * 零第三方依赖：仅使用 Node 原生 fetch（Node 18+）与 AmapMcpClient。
 */

import { AmapMcpClient } from './amap-mcp-client.mjs';

const DEEPSEEK_BASE = process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com';
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';

export const CATEGORY_LABEL = {
  daily: '便民商业',
  medical: '医疗健康',
  education: '教育',
  transport: '公共交通',
  leisure: '休闲绿地',
};

/* ------------------------------------------------------------------ */
/* 工具定义：把高德 MCP 的四个能力包装成 LLM 可调用的 function          */
/* ------------------------------------------------------------------ */

export const TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'maps_geo',
      description: '地理编码：把中文地址解析为经纬度坐标。当需要确认某个设施或地址的真实位置时使用。',
      parameters: {
        type: 'object',
        properties: {
          address: { type: 'string', description: '结构化地址，例如「上海市徐汇区漕溪北路100号」' },
          city: { type: 'string', description: '城市名，可选，用于提高命中率' },
        },
        required: ['address'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'maps_direction_walking',
      description: '步行路径规划：返回两点间真实路网步行距离（米）与耗时（秒）。用于验证某个设施到底走多久。',
      parameters: {
        type: 'object',
        properties: {
          origin: { type: 'string', description: '起点经纬度，格式「经度,纬度」，最多 6 位小数' },
          destination: { type: 'string', description: '终点经纬度，格式「经度,纬度」' },
        },
        required: ['origin', 'destination'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'maps_around_search',
      description:
        '周边搜索：以某坐标为中心按关键词检索真实 POI。用于给短板维度找出具体的替代设施（例如医疗短板时搜「社区卫生服务中心」）。',
      parameters: {
        type: 'object',
        properties: {
          keywords: { type: 'string', description: '检索关键词，例如「社区卫生服务中心」「地铁站」「菜市场」' },
          location: { type: 'string', description: '中心点经纬度，格式「经度,纬度」' },
          radius: { type: 'integer', description: '检索半径（米），范围 100-3000，建议 900-1200 对应 15 分钟步行' },
        },
        required: ['keywords', 'location'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'maps_search_detail',
      description: 'POI 详情：根据周边搜索返回的 id 查询该设施的详细地址、电话与分类。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'POI 的唯一 id，来自 maps_around_search 的返回' },
        },
        required: ['id'],
      },
    },
  },
];

/* ------------------------------------------------------------------ */
/* 工具执行层                                                          */
/* ------------------------------------------------------------------ */

/** 把工具原始结果裁剪成小体积结构化数据，避免 token 爆炸，同时保证事实可追溯 */
function shrink(toolName, raw) {
  if (toolName === 'maps_geo') {
    return {
      location: raw.location,
      formattedAddress: raw.formattedAddress,
      district: raw.district,
      level: raw.level,
    };
  }
  if (toolName === 'maps_direction_walking') {
    return { distanceMeters: raw.distance, durationSeconds: raw.duration };
  }
  if (toolName === 'maps_around_search') {
    return {
      count: raw.count,
      top: (raw.pois || []).slice(0, 5).map((p) => ({
        id: p.id,
        name: p.name,
        address: p.address,
        typecode: p.typecode,
        lnglat: Number.isFinite(p.lng) && Number.isFinite(p.lat) ? `${p.lng},${p.lat}` : '',
      })),
    };
  }
  if (toolName === 'maps_search_detail') {
    return { name: raw.name, address: raw.address, tel: raw.tel, typecode: raw.typecode };
  }
  return raw;
}

class ToolRunner {
  constructor(mcp) {
    this.mcp = mcp;
    this.calls = [];
  }

  async run(name, args) {
    const started = Date.now();
    let result;
    let ok = true;
    try {
      if (name === 'maps_geo') {
        result = shrink(name, await this.mcp.geocode(args.address, args.city));
      } else if (name === 'maps_direction_walking') {
        result = shrink(name, await this.mcp.walking(args.origin, args.destination));
      } else if (name === 'maps_around_search') {
        const radius = Math.min(Math.max(parseInt(args.radius, 10) || 1000, 100), 3000);
        result = shrink(name, await this.mcp.aroundSearch(args.keywords, { location: args.location, radius }));
      } else if (name === 'maps_search_detail') {
        result = shrink(name, await this.mcp.searchDetail(args.id));
      } else {
        ok = false;
        result = { error: `未注册的工具：${name}` };
      }
    } catch (err) {
      ok = false;
      result = { error: err.message, code: err.code || 'TOOL_ERROR' };
    }
    const record = { name, args, ok, elapsedMs: Date.now() - started };
    this.calls.push(record);
    return { ok, result, record };
  }
}

/* ------------------------------------------------------------------ */
/* 提示词                                                              */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = `你是「此地宜住」的居住便利度诊断专家，负责把一份已经测好的空间体检数据解读成人能看懂的居住建议。

铁律（违反即失败）：
1. 数值只能来自用户提供给你的体检数据，或来自你调用工具后拿到的真实返回。禁止改动、估算、四舍五入臆造任何数字。
2. 建议里点名的具体设施，必须是工具真实返回过的；没查到的不要写名字，只能说「该方向缺少此类设施」。
3. 只做归因与解读，不重新计算评分，不评判测评方法本身。
4. 如果某个维度已经很好，就明确说好，不要为凑字数硬挑毛病。

可用的调查手段：
- 想确认某设施真实步行时长 → maps_direction_walking
- 想为短板维度找替代方案 → maps_around_search（用具体关键词，半径 900-1200 米）
- 想核实某个 POI 的地址电话 → maps_search_detail

调查纪律（必须遵守）：
1. 系统已在【工具实查】段落给出短板类别的真实周边设施，这些是工具返回的事实，你要直接采用，不许改名、不许补充未出现的设施。
2. 你必须至少调用一次 maps_direction_walking，核实【工具实查】中某个设施到你住址的真实步行时长，并用这个实测秒数说话（不要沿用体检数据里的旧值）。
3. 如果某个短板类别在【工具实查】里为空，你要自己用 maps_around_search 换一个更贴近生活的中文关键词再搜一次，仍为空则如实说"周边 1 公里内未检索到该类设施"。
4. 总工具调用不超过 8 次；同一意图不要重复搜索。
5. actions 里 source 字段必须写你实际用过的工具名（maps_around_search / maps_direction_walking / maps_search_detail）。

最终输出：只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。结构如下：
{
  "headline": "一句话结论，20 字以内，点出这个地址最强和最弱的地方",
  "summary": "80-140 字总体评价，说明住在这里的日常体验",
  "strengths": [{"category": "daily", "text": "30 字以内，说明强在哪、证据是什么"}],
  "gaps": [{"category": "medical", "text": "40 字以内，说明短板具体表现和影响"}],
  "personaFit": "60 字以内，说明该地址与所选家庭画像的匹配程度",
  "actions": [{"title": "行动建议标题，15 字以内", "detail": "50 字以内，说明去哪里、做什么", "source": "maps_around_search"}],
  "confidence": 0.85
}
约束：strengths 最多 3 条、gaps 最多 3 条、actions 2-3 条；category 只能取 daily/medical/education/transport/leisure；confidence 是 0-1 的小数，表示你对这份解读的把握。`;

/** 把前端体检结果压成给 LLM 的事实清单 */
export function buildFactSheet(payload, prefetched = [], walkCheck = null) {
  const { address, persona, result } = payload;
  const s = result.scores;
  const lines = [];

  const center = result.center || {};
  lines.push(`【被测地址】${address}`);
  lines.push(`【解析位置】${center.formatted || address}`);
  lines.push(`【家庭画像】${s.persona}`);
  lines.push(`【居住便利度总分】${s.total} / 100`);
  lines.push(`【等时圈】以住址为中心，15 分钟步行可达边界由 12 个方位实测；降级方位 ${result.footprint.degradedCount} 个/共 12 个；精度 ±${Math.round(result.meta.precision)} 米`);
  lines.push('');
  lines.push('【五维明细】格式：类别 | 权重 | 最近设施步行 | D 可达性 | 圈内数量/参考 | N 数量 | 子类覆盖/参考 | V 多样性 | 单维得分');
  for (const d of s.detail) {
    const c = result.categories[d.key];
    const walk = c.nearest
      ? c.nearest.duration === null
        ? '未知'
        : `${c.nearest.duration} 秒${c.nearest.estimated ? '(估算)' : ''}`
      : '圈内无设施';
    lines.push(
      `${c.name} | 权重${d.weight.toFixed(2)} | ${walk} | D=${c.D.toFixed(2)} | ${c.count}/${c.refCount} | N=${c.N.toFixed(2)} | ${c.covered}/${c.refSubTypes} | V=${c.V.toFixed(2)} | 得分 ${c.score.toFixed(1)}`
    );
  }

  const deg = (result.footprint.azimuths || []).filter((a) => a.degraded || !a.feasible);
  if (deg.length) {
    lines.push('');
    lines.push('【降级方位】' + deg.map((a) => `${a.azimuth}°(${a.reason || '探测失败'})`).join('；'));
  }

  lines.push('');
  lines.push(`【住址坐标】${Number(center.lng).toFixed(6)},${Number(center.lat).toFixed(6)}`);
  lines.push('【提示】住址坐标可用于 maps_around_search 的中心点；D 值 = max(0, 1 - 最近步行时长/900秒)，已由前端算好，你不需要重算。');

  if (prefetched.length) {
    lines.push('');
    lines.push('【工具实查】（以下为高德 MCP maps_around_search 的真实返回，可直接采用）');
    for (const item of prefetched) {
      const pois = item.result.top || [];
      if (!pois.length) {
        lines.push(`- ${item.label}：以住址为中心 ${item.radius} 米内检索「${item.keyword}」，无结果`);
        continue;
      }
      lines.push(`- ${item.label}：以住址为中心 ${item.radius} 米内检索「${item.keyword}」，命中 ${item.result.count} 条`);
      for (const p of pois) {
        lines.push(`  · ${p.name}｜${p.address || '地址未提供'}｜坐标 ${p.lnglat || '未提供'}｜typecode ${p.typecode || '-'}`);
      }
    }
  }
  if (walkCheck) {
    lines.push('');
    lines.push(
      `【步行时长实查】高德 MCP maps_direction_walking 实测「${walkCheck.poiName}」至住址步行 ${walkCheck.durationSeconds} 秒（${walkCheck.distanceMeters} 米）；请直接使用该实测秒数。`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

/** 明显的噪声 POI：停车场、出入口、公厕等，不适合作为生活配套建议 */
const POI_NOISE = /停车场|停车库|出入口|收费站|公共厕所|垃圾|门卫|岗亭|地下车库/;

/**
 * 类别级的名称校验：高德的周边搜索会把"地址里带关键词"的商户也返回
 * （搜社区卫生服务中心却返回旁边的眼镜店），因此名称必须命中本类核心词，
 * 否则视为该类别周边确实没有这类设施，交给模型自己换词再查。
 */
const GAP_MATCH = {
  daily: /超市|菜场|菜市场|生鲜|便利|集市|市场/,
  medical: /卫生|医院|诊所|药房|药店|医疗|保健/,
  education: /幼儿园|小学|学校|中学|托儿|学前/,
  transport: /地铁|公交|车站|枢纽/,
  leisure: /公园|绿地|广场|景区|体育|健身|步道/,
};

/** 短板类别的生活化检索词，按优先级排列 */
const GAP_KEYWORDS = {
  daily: ['菜市场', '综合超市', '便利店'],
  medical: ['社区卫生服务中心', '药店', '综合医院'],
  education: ['幼儿园', '小学'],
  transport: ['地铁站', '公交站'],
  leisure: ['公园', '绿地'],
};

/** 挑出需要实查的短板类别：优先分数低于 80 的，最多两个；全优则只查最低一项 */
function pickGapKeys(result, limit = 2) {
  const detail = [...(result.scores?.detail || [])].sort((a, b) => a.score - b.score);
  if (!detail.length) return [];
  const weak = detail.filter((d) => d.score < 80);
  return (weak.length ? weak : detail).slice(0, limit).map((d) => d.key);
}

/**
 * 预取：主动用 maps_around_search 把短板类别周边的真实设施拉出来。
 * 目的有二：一是让诊断建议有可核查的真实设施名，二是在工具轨迹里留下
 * 可展示的 MCP 调用证据（形式 B 要求的 AI 能力兑现）。
 */
async function prefetchGapPois(runner, payload, opts = {}) {
  const limit = opts.limit ?? 2;
  const maxKeywords = Number(opts.maxKeywords) > 0 ? Number(opts.maxKeywords) : Infinity;
  const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
  const center = payload.result.center || {};
  if (center.lng === undefined || center.lat === undefined) return [];
  const location = `${Number(center.lng).toFixed(6)},${Number(center.lat).toFixed(6)}`;
  const radius = 1000;
  const out = [];

  for (const key of pickGapKeys(payload.result, limit)) {
    if (shouldStop()) break; // 时间预算不足时不再继续预取，留给模型收敛
    const keywords = GAP_KEYWORDS[key] || [];
    for (const keyword of keywords.slice(0, maxKeywords)) {
      const { ok, result } = await runner.run('maps_around_search', { keywords: keyword, location, radius });
      if (!ok) break; // 工具异常（网络/限流）时不再追加尝试，交给模型自己查
      const match = GAP_MATCH[key];
      const usable = (result.top || []).filter((p) => {
        if (!p.name || POI_NOISE.test(p.name)) return false;
        // 括号里常是地址描述（如"申耀日杂商店(陈家镇社区卫生服务中心东南)"），
        // 只用店铺本体名做类别校验，避免地址串里的关键词蒙混过关
        const bareName = p.name.replace(/[（(][^）)]*[）)]/g, '');
        return !match || match.test(bareName);
      });
      if (usable.length) {
        out.push({ key, label: CATEGORY_LABEL[key], keyword, radius, result: { ...result, top: usable, count: usable.length } });
        break;
      }
    }
  }
  return out;
}

/**
 * 预算模式下的确定性步行实测：用 maps_geo + maps_direction_walking 核一个短板设施的真实步行时长。
 * 这样既保留「必须有一次实测步行秒数」的证据链，又不必让 LLM 多跑一轮工具选择 + 一轮收敛，
 * 异常或地理编码落到外地导致时长明显失真时静默跳过，绝不把假数据喂给模型。
 */
async function verifyWalkingUnderBudget(runner, payload, prefetched, shouldStop) {
  if (!prefetched.length || shouldStop()) return null;
  const poi = (prefetched[0].result?.top || [])[0];
  const center = payload.result.center || {};
  if (!poi || center.lng === undefined || center.lat === undefined) return null;
  const origin = `${Number(center.lng).toFixed(6)},${Number(center.lat).toFixed(6)}`;
  // 高德 POI 地址常带「(XX地铁站步行480米)」这类方位括号，直接地理编码会报 ENGINE_RESPONSE_DATA_ERROR
  const address = String(poi.address || poi.name || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  if (!address) return null;
  const city = String(center.formatted || '').match(/([\u4e00-\u9fff]{2}市)/)?.[1];

  const geo = await runner.run('maps_geo', city ? { address, city } : { address });
  if (!geo.ok || !geo.result?.location || shouldStop()) return null;
  const walk = await runner.run('maps_direction_walking', { origin, destination: geo.result.location });
  if (!walk.ok) return null;
  const durationSeconds = Number(walk.result?.durationSeconds);
  const distanceMeters = Number(walk.result?.distanceMeters);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 1800) return null;
  if (!Number.isFinite(distanceMeters) || distanceMeters <= 0 || distanceMeters > 3000) return null;
  return { poiName: poi.name, durationSeconds, distanceMeters };
}

/**
 * 执行一次 AI 诊断
 * @param {object} payload { address, persona, result }
 * @param {object} options { apiKey, mcpKey, maxRounds, timeoutMs, deadlineMs, debug }
 * @returns {Promise<{ok:boolean, diagnosis?:object, tools?:Array, usage?:object, error?:string}>}
 */
export async function diagnose(payload, options = {}) {
  const apiKey = options.apiKey || process.env.DEEPSEEK_API_KEY;
  const mcpKey = options.mcpKey || process.env.AMAP_MCP_KEY;
  // deadlineMs：整体时间预算（毫秒）。缺省 0 表示不限，本地/常驻服务行为完全不变；
  // Netlify 免费同步函数硬上限 10s，线上调用传 8000 以保证留出回写与网络余量。
  const deadlineMs = Number(options.deadlineMs) > 0 ? Number(options.deadlineMs) : 0;
  // 预算模式：MCP 事实实查前置完成，LLM 只跑 1 轮收敛输出 JSON，避免多轮工具往返
  const maxRounds = options.maxRounds ?? (deadlineMs ? 1 : 5);
  const timeoutMs = options.timeoutMs ?? 120000;

  if (!apiKey) return { ok: false, error: '服务端未配置 DEEPSEEK_API_KEY' };
  if (!mcpKey) return { ok: false, error: '服务端未配置 AMAP_MCP_KEY' };
  if (!payload?.result?.scores) return { ok: false, error: '缺少体检数据 scores' };

  const mcp = new AmapMcpClient({ key: mcpKey, minInterval: deadlineMs ? 200 : 400 });
  const runner = new ToolRunner(mcp);

  const startedAll = Date.now();
  const deadlineAt = deadlineMs ? startedAll + deadlineMs : 0;
  const remaining = () => (deadlineAt ? deadlineAt - Date.now() : Infinity);
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let prefetched = [];

  try {
    await mcp.init();

    // 阶段一：先用 MCP 把短板类别的真实设施拉出来，作为可核查事实
    // 预算模式下只预取一个短板类别、最多 2 个检索词，剩余不足 4.5s 立即放弃预取
    prefetched = await prefetchGapPois(runner, payload, {
      limit: deadlineMs ? 1 : 2,
      maxKeywords: deadlineMs ? 2 : undefined,
      shouldStop: () => (deadlineAt ? remaining() < 4500 : false),
    });

    // 预算模式下把「至少一次步行时长实查」也前置完成，省去模型选工具与二次收敛的时间
    const walkCheck = deadlineAt
      ? await verifyWalkingUnderBudget(runner, payload, prefetched, () => remaining() < 3800)
      : null;

    // 阶段二：LLM 基于体检数据 + 实查事实做诊断，并自行补充验证
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content:
          '这是刚测完的居住体检数据，请据此给出诊断。如关键判断缺少事实，可调用工具核实：\n\n' +
          buildFactSheet(payload, prefetched, walkCheck) +
          (deadlineAt
            ? '\n\n【收敛指令】高德 MCP 事实实查已完成（见【工具实查】与【步行时长实查】）。本轮请直接仅输出最终诊断 JSON，不要再调用任何工具；actions.source 只能填写已实际调用过的工具名。'
            : ''),
      },
    ];

    for (let round = 0; round < maxRounds; round++) {
      if (Date.now() - startedAll > timeoutMs) {
        return { ok: false, error: `AI 诊断超时（>${timeoutMs}ms）`, tools: runner.calls };
      }
      // 预算模式：剩余时间不足以再跑一轮工具调用时，直接跳出去收敛，避免撞函数超时
      if (deadlineAt && remaining() < 2400) break;

      // 最后一轮收回工具权限，逼模型收敛成结论，避免陷入无限调查
      // 预算模式下剩余不足 4.2s 也提前进入收敛轮
      const lastRound = round === maxRounds - 1 || (deadlineAt > 0 && remaining() < 4200);
      if (lastRound) {
        messages.push({
          role: 'user',
          content: '调查到此为止。请停止调用工具，立即仅输出最终的诊断 JSON。',
        });
      }

      // 预算模式下收紧单次请求的 max_tokens 与超时，保证在剩余时间内返回
      const callOpts = deadlineAt
        ? { maxTokens: lastRound ? 1300 : 600, timeoutMs: Math.max(1200, remaining() - 450) }
        : {};
      const resp = await callDeepSeek(messages, lastRound ? [] : TOOL_SPECS, apiKey, callOpts);
      if (!resp.ok) return { ok: false, error: resp.error, tools: runner.calls };
      usage = addUsage(usage, resp.json.usage);

      const msg = resp.json.choices[0].message;
      const toolCalls = msg.tool_calls || [];
      messages.push(msg);

      if (!toolCalls.length) {
        const diagnosis = parseDiagnosis(msg.content, payload);
        if (!diagnosis) {
          // 预算模式下解析失败也不能空手而归，退回本地规则合成结论
          if (deadlineAt) {
            return {
              ok: true,
              diagnosis: fallbackDiagnosis(payload, prefetched),
              tools: runner.calls,
              prefetched: shapePrefetched(prefetched),
              usage,
              model: DEEPSEEK_MODEL,
              elapsedMs: Date.now() - startedAll,
              budgetHit: true,
            };
          }
          return { ok: false, error: 'AI 返回内容无法解析为诊断 JSON', raw: String(msg.content).slice(0, 500), tools: runner.calls };
        }
        return {
          ok: true,
          diagnosis,
          tools: runner.calls,
          prefetched: prefetched.map((p) => ({
            category: p.key,
            label: p.label,
            keyword: p.keyword,
            count: p.result.count,
            pois: (p.result.top || []).slice(0, 3),
          })),
          usage,
          model: DEEPSEEK_MODEL,
          elapsedMs: Date.now() - startedAll,
        };
      }

      // 串行执行工具调用，避免高德 QPS 限流
      for (const call of toolCalls) {
        let args = {};
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          args = {};
        }
        const { ok, result } = await runner.run(call.function.name, args);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(ok ? result : { error: result.error }),
        });
      }
    }

    // 预算模式：轮次或预算用尽后不再报错，立刻用已有工具结果与体检数据收敛出结论
    if (deadlineAt) {
      const converged = await convergeUnderBudget({
        messages,
        apiKey,
        payload,
        prefetched,
        usage,
        remainingMs: remaining(),
      });
      return {
        ok: true,
        diagnosis: converged.diagnosis,
        tools: runner.calls,
        prefetched: shapePrefetched(prefetched),
        usage: converged.usage,
        model: DEEPSEEK_MODEL,
        elapsedMs: Date.now() - startedAll,
        budgetHit: true,
      };
    }

    return { ok: false, error: `工具调用轮次超过上限 ${maxRounds}`, tools: runner.calls };
  } catch (err) {
    // 预算模式下任何异常都退回本地规则结论：Netlify 免费同步函数硬上限 10s，
    // 宁可交付一份基于真实体检数据的确定性解读，也不能让前端空手而归
    if (deadlineAt) {
      return {
        ok: true,
        diagnosis: fallbackDiagnosis(payload, prefetched),
        tools: runner.calls,
        prefetched: shapePrefetched(prefetched),
        usage,
        model: DEEPSEEK_MODEL,
        elapsedMs: Date.now() - startedAll,
        budgetHit: true,
        degraded: `AI 调用异常，已降级为规则解读：${err.message}`,
      };
    }
    return { ok: false, error: `AI 诊断异常：${err.message}`, tools: runner.calls };
  } finally {
    await mcp.close().catch(() => {});
  }
}

/* ------------------------------------------------------------------ */

async function callDeepSeek(messages, tools, apiKey, opts = {}) {
  // 预算模式下由调用方收紧输出长度与单次超时，保证整体不越过函数硬上限
  const maxTokens = Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 1600;
  const budgetMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 60000;
  const attempts = Number(opts.timeoutMs) > 0 ? 1 : 3; // 预算紧张时不做重试，避免叠加耗时
  const body = {
    model: DEEPSEEK_MODEL,
    messages,
    temperature: 0.3,
    max_tokens: maxTokens,
  };
  // tools 为空时不下发工具声明，模型只能直接作答（用于收敛轮次）
  if (Array.isArray(tools) && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  let lastErr = '';
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), budgetMs);
      const res = await fetch(`${DEEPSEEK_BASE}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const text = await res.text();
      if (!res.ok) {
        // 402 欠费 / 401 鉴权失败属于确定性错误，不重试
        if (res.status === 401 || res.status === 402) {
          return { ok: false, error: `DeepSeek 拒绝请求（HTTP ${res.status}）：${text.slice(0, 200)}` };
        }
        lastErr = `HTTP ${res.status}: ${text.slice(0, 200)}`;
        if (res.status !== 429 && res.status < 500) return { ok: false, error: lastErr };
        await sleep(800 * (attempt + 1));
        continue;
      }
      return { ok: true, json: JSON.parse(text) };
    } catch (err) {
      lastErr = err.message;
      await sleep(800 * (attempt + 1));
    }
  }
  return { ok: false, error: `DeepSeek 调用失败：${lastErr}` };
}

/** 容错解析：模型偶发会在 JSON 外包一层 ```json ```
 * 但只接受合法结构，避免把散文当诊断结果返回前端 */
export function parseDiagnosis(content, payload) {
  if (!content) return null;
  let text = String(content).trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    if (!obj.summary && !obj.headline) return null;
    return normalizeDiagnosis(obj, payload);
  } catch {
    return null;
  }
}

const VALID_CATEGORIES = new Set(['daily', 'medical', 'education', 'transport', 'leisure']);

function normalizeDiagnosis(obj, payload) {
  const pick = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .filter((x) => x && typeof x.text === 'string')
      .slice(0, 3)
      .map((x) => ({
        category: VALID_CATEGORIES.has(x.category) ? x.category : null,
        label: VALID_CATEGORIES.has(x.category) ? CATEGORY_LABEL[x.category] : null,
        text: String(x.text).slice(0, 200),
      }));

  const actions = (Array.isArray(obj.actions) ? obj.actions : [])
    .filter((x) => x && x.title)
    .slice(0, 3)
    .map((x) => ({
      title: String(x.title).slice(0, 40),
      detail: String(x.detail || '').slice(0, 200),
      source: x.source ? String(x.source).slice(0, 40) : null,
    }));

  return {
    headline: obj.headline ? String(obj.headline).slice(0, 60) : '',
    summary: String(obj.summary || '').slice(0, 400),
    strengths: pick(obj.strengths),
    gaps: pick(obj.gaps),
    personaFit: String(obj.personaFit || '').slice(0, 300),
    actions,
    confidence: typeof obj.confidence === 'number' ? Math.max(0, Math.min(1, obj.confidence)) : null,
    persona: payload?.result?.scores?.persona || null,
  };
}

function addUsage(a, b = {}) {
  return {
    prompt_tokens: a.prompt_tokens + (b.prompt_tokens || 0),
    completion_tokens: a.completion_tokens + (b.completion_tokens || 0),
    total_tokens: a.total_tokens + (b.total_tokens || 0),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* 预算收敛：Netlify 同步函数 10s 上限下的确定性兜底                    */
/* ------------------------------------------------------------------ */

/** 把预取结果压成可回传前端的轻量结构（只留证据，不带高德原始全量字段） */
function shapePrefetched(prefetched = []) {
  return prefetched.map((item) => ({
    key: item.key,
    label: item.label,
    keyword: item.keyword,
    radius: item.radius,
    count: item.result?.count || 0,
    top: (item.result?.top || []).slice(0, 3).map((p) => ({
      name: p.name,
      address: p.address || '',
      lnglat: p.lnglat || '',
    })),
  }));
}

/**
 * 预算用尽后的收敛：时间还够就发一轮"不许调工具、只出 JSON"的请求；
 * 不够或失败则直接走本地规则合成，保证函数必然在硬上限内返回。
 */
async function convergeUnderBudget({ messages, apiKey, payload, prefetched, usage, remainingMs }) {
  const left = Number(remainingMs);
  if (left > 2600) {
    const conv = [
      ...messages,
      { role: 'user', content: '时间已到。请停止调用工具，立即仅输出最终的诊断 JSON。' },
    ];
    const resp = await callDeepSeek(conv, [], apiKey, {
      maxTokens: 1100,
      timeoutMs: Math.max(1200, left - 450),
    });
    if (resp.ok) {
      const diagnosis = parseDiagnosis(resp.json?.choices?.[0]?.message?.content, payload);
      if (diagnosis) return { diagnosis, usage: addUsage(usage, resp.json.usage) };
    }
  }
  return { diagnosis: fallbackDiagnosis(payload, prefetched), usage };
}

/** 纯本地的确定性解读：只用体检数据里已经算好的数字，不新增任何臆造信息 */
function fallbackDiagnosis(payload, prefetched = []) {
  const result = payload?.result || {};
  const scores = result.scores || {};
  const detail = [...(scores.detail || [])].sort((a, b) => b.score - a.score);
  const cats = result.categories || {};
  const fmtWalk = (key) => {
    const c = cats[key];
    if (!c || !c.nearest) return '圈内暂无该类设施';
    if (c.nearest.duration === null || c.nearest.duration === undefined) return `最近设施为「${c.nearest.name || '未知'}」，步行时长未测出`;
    return `最近设施「${c.nearest.name || '未知'}」步行约 ${Math.round(c.nearest.duration / 60)} 分钟${c.nearest.estimated ? '（估算）' : '（实测）'}`;
  };

  const best = detail[0];
  const worst = detail[detail.length - 1];
  const nameOf = (d) => cats[d.key]?.name || CATEGORY_LABEL[d.key] || d.key;

  const strengths = detail
    .slice(0, 2)
    .map((d) => ({
      category: VALID_CATEGORIES.has(d.key) ? d.key : null,
      label: VALID_CATEGORIES.has(d.key) ? nameOf(d) : null,
      text: `${nameOf(d)} ${d.score.toFixed(1)} 分，${fmtWalk(d.key)}`.slice(0, 200),
    }));

  const gaps = detail
    .slice(-2)
    .reverse()
    .map((d) => ({
      category: VALID_CATEGORIES.has(d.key) ? d.key : null,
      label: VALID_CATEGORIES.has(d.key) ? nameOf(d) : null,
      text: `${nameOf(d)} ${d.score.toFixed(1)} 分，${fmtWalk(d.key)}；1 公里内命中 ${cats[d.key]?.count ?? '—'} 处（参考 ${cats[d.key]?.refCount ?? '—'} 处）`.slice(0, 200),
    }));

  const actions = [];
  for (const item of prefetched.slice(0, 3)) {
    const poi = (item.result?.top || [])[0];
    if (!poi) continue;
    actions.push({
      title: `就近补充${item.label}`,
      detail: `1 公里内可到「${poi.name}」${poi.address ? `（${poi.address}）` : ''}，用于弥补该类设施不足。`.slice(0, 200),
      source: 'maps_around_search',
    });
  }
  if (!actions.length && worst) {
    actions.push({
      title: `重点补齐${nameOf(worst)}`,
      detail: `该地址在${nameOf(worst)}上得分 ${worst.score.toFixed(1)}，建议优先围绕这一项做实地考察或调整住址选择。`.slice(0, 200),
      source: null,
    });
  }

  const persona = scores.persona || '未指定';
  const total = Number(scores.total);
  const totalText = Number.isFinite(total) ? total.toFixed(1) : '未知';

  return {
    headline: `${nameOf(best)}较强，${nameOf(worst)}偏弱`,
    summary:
      `该地址（${payload?.address || ''}）居住便利度总分 ${totalText} 分，按「${persona}」画像加权。` +
      `五维中${nameOf(best)}最好（${best.score.toFixed(1)} 分），${nameOf(worst)}最弱（${worst.score.toFixed(1)} 分）。` +
      `以上为基于本次实测数据的规则化解读，结论未经过模型二次研判。`.slice(0, 400),
    strengths,
    gaps,
    personaFit: `按「${persona}」画像计算，五维加权得分 ${totalText} 分；${nameOf(best)}较贴合需求，${nameOf(worst)}需要权衡。`.slice(0, 300),
    actions: actions.slice(0, 3),
    confidence: 0.5,
    persona: scores.persona || null,
  };
}
