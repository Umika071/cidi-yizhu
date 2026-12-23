/**
 * 此地宜住 · 12 方位步行探测与五维评分
 * ------------------------------------------------------------------
 * 依赖：高德开放平台
 *   1) Web端（JS API 2.0）      —— 地图渲染，Key 见 CONFIG.JS_API_KEY
 *   2) Web服务（地理编码 / 步行路径规划 / 周边搜索）—— CONFIG.WEB_API_KEY
 *
 * 算法口径（与《此地宜住-参赛作品方案文档》2.3 / 2.4 节完全一致）：
 *   D = max(0, 1 - 最近步行时长(秒) / 900)
 *   N = min(设施数量 / 该类参考数量, 1)
 *   V = min(子类覆盖数 / 该类子类参考数, 1)
 *   Score_c = 100 × (0.5×D + 0.3×N + 0.2×V)
 *   Total   = Σ(画像权重_i × Score_c_i)，画像权重逐行和为 1
 *
 * N 的分子口径：设施数量＝翻页累加出的圈内真实 POI 总量（按 id 去重，上限 6 页 / 150 条），
 *   而非单页 25 条。只取单页会让商圈型点位恒等于 25 条，N 被压成常数 1、彻底失去区分度。
 * N 的参考数量口径：按杭州 6 个真实点位（文三路 / 良渚 / 锦城 / 武林广场 / 转塘 / 滨江）
 *   翻页实测的圈内总量取高位分位标定，使普通点位 N 落在 0.2~0.8、配套顶级点位才接近 1。
 *
 * 等时圈口径：12 个方位（每 30°），单方位在 [50, 2000] 米区间做 4 次二分，
 * 以 900 秒为阈值逼近真实步行边界，精度约 ±122 米；探测失败自动回退到该方位
 * 最后一次成功的探测点，并标记为降级方位。
 *
 * 降级链路（文档 4.2）：步行路径规划不可用或配额耗尽时，全局转入 distance 近似模式——
 *   12 个方位各用 1 次高德距离测量（v3/distance, type=0 直线距离）取直线距离，
 *   按 1.2 米/秒折算步行时长，以 900 秒反推边界点，退化为按方位截断的星状近似，
 *   并在报告中显著标注「近似模式，仅供初筛」。
 * ------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  /* ============================ 1. 配置与常量 ============================ */

  var CONFIG = {
    // ——— Key：线上由 /api/config 运行时下发，静态文件内不保存任何真实 Key ———
    JS_API_KEY: '',        // Web端（JS API）Key，来自服务端环境变量 AMAP_JS_KEY
    JS_SECURITY_CODE: '',  // JS API 安全密钥（securityJsCode），来自 AMAP_JS_SECURITY_CODE
    WEB_API_KEY: '',       // Web服务 Key（地理编码/路径规划/周边搜索），来自 AMAP_WEB_KEY

    // ——— 探测参数 ———
    WALK_SECONDS_LIMIT: 900,   // 步行圈上限：900 秒 = 15 分钟
    AZIMUTH_COUNT: 12,         // 方位数，每 30°
    BISECT_ITERATIONS: 4,      // 单方位二分次数 → 精度 ±122 米
    R_MIN: 50,                 // 最小探测半径（米）
    R_MAX: 2000,               // 最大探测半径（米）
    CONCURRENCY: 1,            // 并发数：实测并发 >2 即触发高德 QPS 限流（10004/10021），
                               // 重试风暴会把单次体检的请求数从约 60 次推到 100+ 次，故串行执行
    MIN_INTERVAL_MS: 350,      // 全局最小请求间隔，配合 CONCURRENCY=1 把速率压在约 3 QPS
    TIME_LIMIT_RETRY: 2,       // 限流类失败的重试次数（walking 内部消化）
    RETRY_DELAY_MS: 350,       // 重试间隔
    TIMEOUT_MS: 8000,          // 单次请求超时
    WALK_SPEED_MPS: 1.2,       // 降级链路直线距离折算速度（米/秒），与方案文档 4.2 一致

    // ——— 降级 ———
    DISTANCE_FALLBACK: true,   // 步行规划不可用/配额耗尽时，启用高德 distance 近似降级

    // ——— 缓存 ———
    CACHE_KEY_PREFIX: 'cidi-yizhu:footprint:v2:', // v2：翻页口径上线，旧 v1 缓存（单页 25 条计分）自动失效
    CACHE_TTL_MS: 24 * 3600 * 1000, // 24 小时

    // ——— 周边搜索 ———
    PLACE_PAGE_SIZE: 25,   // page_size 实测上限为 25，传更大值无效
    PLACE_MAX_PAGES: 6,    // 翻页上限：实测 page_num=1..6 均有数据，第 7 页返回空
    NEAREST_WALK: true // true：最近设施步行时长走真实路径规划（每个类别 +1 次请求）
  };

  /* -------------------- 运行时配置下发（Vercel 部署形态） --------------------
   * 线上静态文件里不能放真实 Key，改为运行时向 GET /api/config 索取：
   *   1) 任意高德 REST 调用之前，ensureConfig() 拉取一次并写入 CONFIG；
   *   2) 加载 JS API 脚本之前同样先 ensureConfig()，保证 script.src 里的 key 已就绪；
   *   3) 拉取失败（网络异常 / 本地未配环境变量）时整体降级为空值并 resolve，
   *      不抛错、不阻塞体检主流程，由调用方按空 Key 给出可读提示。
   * ensureConfig() 返回的 Promise 被缓存，一次页面生命周期内只请求一次。
   * ------------------------------------------------------------------------ */
  var CONFIG_ENDPOINT = '/api/config';
  var CONFIG_TIMEOUT_MS = 6000;
  var configReady = null;

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    var filled = false;
    if (cfg.jsKey) { CONFIG.JS_API_KEY = cfg.jsKey; filled = true; }
    if (cfg.securityCode) { CONFIG.JS_SECURITY_CODE = cfg.securityCode; filled = true; }
    if (cfg.webKey) { CONFIG.WEB_API_KEY = cfg.webKey; filled = true; }
    return filled;
  }

  function ensureConfig() {
    if (configReady) return configReady;
    configReady = new Promise(function (resolve) {
      if (typeof fetch !== 'function') return resolve(CONFIG);
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        console.warn('[config] 配置下发超时，降级为空 Key 继续运行');
        resolve(CONFIG);
      }, CONFIG_TIMEOUT_MS);
      fetch(CONFIG_ENDPOINT, { cache: 'no-store' })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (cfg) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (!applyConfig(cfg)) console.warn('[config] 服务端未下发有效 Key，将按空 Key 降级运行');
          resolve(CONFIG);
        })
        .catch(function (err) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          console.warn('[config] 配置接口不可用（' + err.message + '），降级为空 Key 继续运行');
          resolve(CONFIG);
        });
    });
    return configReady;
  }

  /** Web 服务 Key 是否已就绪 */
  function hasWebKey() {
    return !!CONFIG.WEB_API_KEY;
  }

  function missingWebKeyError() {
    return new Error('Web 服务 Key 未下发：请确认服务端已配置环境变量 AMAP_WEB_KEY');
  }

  // 五类设施配置
  // ------------------------------------------------------------------
  // 检索方式：v5 place/around 的 types 参数直接传「中文类型名」，多子类用 | 组合，
  //   一次请求即可召回整类设施。实测结论（杭州文三路 90 号，半径 1000 米）：
  //   · keywords 模糊匹配会大量误召回（搜「地铁站|公交站」返回的是停车场和彩票点），
  //     故彻底弃用 keywords，改用 types 精确检索。
  //   · 停车场（同属交通设施服务）数量压倒性，一旦并入会占满 25 条配额、
  //     把地铁站和公交站挤掉，因此交通类只保留「地铁站 + 公交车站」。
  //   · 高德地名库无「绿道 / 步道 / 共享单车 / 社区文化中心」类型，已用等价类型替代。
  // 子类识别：以 POI 的 type 字段（如「科教文化服务;学校;幼儿园」）为准做三级匹配，
  //   因为幼儿园与小学的二级类型同为「学校」，必须下沉到三级才能区分。
  var FACILITY_REF = {
    daily: {
      name: '便民商业',
      types: '综合市场|超级市场|便利店',
      count: 130,
      subtypes: [
        { name: '菜市场', pattern: '综合市场' },
        { name: '综合超市', pattern: '超级市场' },
        { name: '便利店', pattern: '便民商店/便利店' }
      ]
    },
    medical: {
      name: '医疗健康',
      types: '卫生院|药房|综合医院|诊所',
      count: 60,
      subtypes: [
        { name: '社区卫生服务站', pattern: '卫生院' },
        { name: '药店', pattern: '医药保健销售店' },
        { name: '综合医院', pattern: '综合医院', exclude: '卫生院' },
        { name: '诊所', pattern: '诊所' }
      ]
    },
    education: {
      name: '教育文化',
      types: '幼儿园|小学|图书馆|文化宫',
      count: 20,
      subtypes: [
        { name: '幼儿园', pattern: '幼儿园' },
        { name: '小学', pattern: '小学' },
        { name: '图书馆', pattern: '图书馆' },
        { name: '社区文化中心', pattern: '文化宫' }
      ]
    },
    transport: {
      name: '交通出行',
      types: '地铁站|公交车站',
      count: 65,
      subtypes: [
        { name: '地铁站', pattern: '地铁站' },
        { name: '公交站', pattern: '公交车站' }
      ]
    },
    leisure: {
      name: '休闲运动',
      types: '公园|健身中心|篮球场馆|足球场',
      count: 50,
      subtypes: [
        { name: '公园', pattern: '公园广场' },
        { name: '健身点', pattern: '健身中心' },
        { name: '篮球场', pattern: '篮球场馆' },
        { name: '足球场', pattern: '足球场' }
      ]
    }
  };

  var CATEGORY_ORDER = ['daily', 'medical', 'education', 'transport', 'leisure'];

  // 五类画像权重矩阵（与文档表 2-3 一致，逐行和为 1）
  var PERSONA_WEIGHTS = {
    general: { name: '通用（单身/无特殊需求）', w: { daily: 0.25, medical: 0.20, education: 0.15, transport: 0.25, leisure: 0.15 } },
    family: { name: '有娃（0–12 岁儿童）', w: { daily: 0.15, medical: 0.15, education: 0.40, transport: 0.15, leisure: 0.15 } },
    elder: { name: '有老人（60 岁以上同住）', w: { daily: 0.20, medical: 0.40, education: 0.10, transport: 0.15, leisure: 0.15 } },
    pet: { name: '养宠物', w: { daily: 0.20, medical: 0.15, education: 0.10, transport: 0.10, leisure: 0.45 } },
    commuter: { name: '通勤族（每日跨区通勤）', w: { daily: 0.20, medical: 0.10, education: 0.05, transport: 0.55, leisure: 0.10 } }
  };

  // 启动即校验权重矩阵：任一行之和不为 1 直接抛错，避免静默算错分
  (function assertWeights() {
    Object.keys(PERSONA_WEIGHTS).forEach(function (k) {
      var w = PERSONA_WEIGHTS[k].w;
      var sum = CATEGORY_ORDER.reduce(function (a, c) { return a + (w[c] || 0); }, 0);
      if (Math.abs(sum - 1) > 1e-9) {
        throw new Error('画像权重之和必须为 1：' + k + ' = ' + sum);
      }
    });
  })();

  var REQ_COUNTER = { total: 0 };

  /* ============================ 2. 基础工具 ============================ */

  function round(v, n) {
    var p = Math.pow(10, n || 0);
    return Math.round(v * p) / p;
  }

  /** 球面正算：从中心点沿方位角前进 distance 米 */
  function destination(center, azimuthDeg, distanceMeters) {
    var R = 6378137;
    var brng = azimuthDeg * Math.PI / 180;
    var lat1 = center.lat * Math.PI / 180;
    var lng1 = center.lng * Math.PI / 180;
    var d = distanceMeters / R;
    var lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(brng));
    var lng2 = lng1 + Math.atan2(Math.sin(brng) * Math.sin(d) * Math.cos(lat1),
      Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
    return { lng: lng2 * 180 / Math.PI, lat: lat2 * 180 / Math.PI };
  }

  /** 两点直线距离（米），用于降级估算与排序 */
  function haversine(a, b) {
    var R = 6378137;
    var dLat = (b.lat - a.lat) * Math.PI / 180;
    var dLng = (b.lng - a.lng) * Math.PI / 180;
    var la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  /** 射线法：判断点是否在多边形内 */
  function pointInPolygon(pt, polygon) {
    var inside = false;
    for (var i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      var xi = polygon[i].lng, yi = polygon[i].lat;
      var xj = polygon[j].lng, yj = polygon[j].lat;
      var intersect = ((yi > pt.lat) !== (yj > pt.lat)) &&
        (pt.lng < (xj - xi) * (pt.lat - yi) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /** 并发池：同时最多 limit 个任务 */
  function pool(items, limit, worker) {
    return new Promise(function (resolve, reject) {
      var results = new Array(items.length);
      var next = 0, running = 0, finished = 0, failed = false;
      if (!items.length) return resolve(results);
      function launch() {
        while (running < limit && next < items.length) {
          (function (idx) {
            running++; next++;
            Promise.resolve()
              .then(function () { return worker(items[idx], idx); })
              .then(function (r) {
                results[idx] = r; running--; finished++;
                if (finished === items.length && !failed) resolve(results);
                else launch();
              })
              .catch(function (err) {
                if (failed) return;
                failed = true; reject(err);
              });
          })(next);
        }
      }
      launch();
    });
  }

  /** 带超时的 JSON GET */
  function getJSON(url) {
    REQ_COUNTER.total++;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, CONFIG.TIMEOUT_MS);
    var opt = ctrl ? { signal: ctrl.signal } : {};
    return fetch(url, opt)
      .then(function (res) { return res.json(); })
      .then(function (json) { clearTimeout(timer); return json; })
      .catch(function (err) { clearTimeout(timer); throw err; });
  }

  /* —— 全局请求节流 ——
   * 高德个人认证 Key 的 QPS 很低，并发请求会直接返回 10004/10021。
   * 这里用一条串行队列把所有请求排队，任意两次请求之间至少间隔 MIN_INTERVAL_MS，
   * 从根本上避免限流，比"失败后重试"更省配额。 */
  var _queue = Promise.resolve();
  var _lastRequestAt = 0;
  function schedule(fn) {
    var run = _queue.then(function () {
      var wait = Math.max(0, _lastRequestAt + CONFIG.MIN_INTERVAL_MS - Date.now());
      if (wait > 0) return new Promise(function (r) { setTimeout(r, wait); });
    }).then(function () {
      _lastRequestAt = Date.now();
      return fn();
    });
    _queue = run.then(function () {}, function () {});
    return run;
  }

  function qs(params) {
    return Object.keys(params)
      .filter(function (k) { return params[k] !== undefined && params[k] !== null && params[k] !== ''; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); })
      .join('&');
  }

  function coordStr(p) { return round(p.lng, 6) + ',' + round(p.lat, 6); }

  /* ============================ 3. 高德能力封装 ============================ */

  /** 3.1 加载 JS API 2.0（含安全密钥） */
  var amapPromise = null;

  /**
   * 加载高德 JS API 2.0。
   * Vercel 形态下 Key 由 /api/config 运行时下发，所以必须先 ensureConfig()
   * 再创建 script 标签，否则 script.src 里的 key 会是空值。
   */
  function loadAMap() {
    if (amapPromise) return amapPromise;
    amapPromise = ensureConfig().then(function () {
      return new Promise(function (resolve, reject) {
        if (global.AMap) return resolve(global.AMap);
        if (!CONFIG.JS_API_KEY) {
          return reject(new Error('地图 Key 未下发：请确认服务端已配置环境变量 AMAP_JS_KEY'));
        }
        global._AMapSecurityConfig = { securityJsCode: CONFIG.JS_SECURITY_CODE };
        var s = document.createElement('script');
        s.src = 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(CONFIG.JS_API_KEY) +
          '&plugin=AMap.Scale,AMap.ToolBar,AMap.Geolocation';
        s.async = true;
        s.onload = function () { global.AMap ? resolve(global.AMap) : reject(new Error('JS API 加载完成但 AMap 未就绪')); };
        s.onerror = function () { reject(new Error('JS API 脚本加载失败：请检查 Key、域名白名单与网络')); };
        document.head.appendChild(s);
      });
    });
    return amapPromise;
  }

  /** 3.2 地理编码：地址 → 经纬度 */
  function geocodeWithKey(address) {
    var url = 'https://restapi.amap.com/v3/geocode/geo?' + qs({
      key: CONFIG.WEB_API_KEY, address: address, output: 'JSON'
    });
    return schedule(function () { return getJSON(url); }).then(function (json) {
      if (json.status !== '1' || !json.geocodes || !json.geocodes.length) {
        throw new Error('地理编码失败（' + (json.info || '无结果') + '）：' + address);
      }
      var g = json.geocodes[0];
      var xy = g.location.split(',');
      return {
        lng: parseFloat(xy[0]),
        lat: parseFloat(xy[1]),
        formatted: g.formatted_address || address,
        level: g.level || ''
      };
    });
  }

  /** 3.3 步行路径规划 v5：返回 { ok, duration, distance, info } */
  var RATE_LIMIT_CODES = { '10004': 1, '10019': 1, '10021': 1, '10029': 1 };
  // 配额耗尽 / 服务不可用：重试无意义，直接触发 distance 降级
  var QUOTA_EXHAUSTED_CODES = { '10019': 1, '10044': 1, '10045': 1, '10022': 1 };
  // 全局降级标志：walking 判定不可用时置位，此后所有方位走 distance 近似
  var walkUnavailable = false;

  /**
   * 步行路径规划。限流类失败（10004 QPS超限 / 10021 并发超限 / 10019 请求超限）
   * 会自动退避重试——这类失败绝不能当作「超出步行范围」，否则等时圈会被系统性压小。
   */
  function walkingWithKey(origin, dest, retryLeft) {
    var left = retryLeft === undefined ? CONFIG.TIME_LIMIT_RETRY : retryLeft;
    var url = 'https://restapi.amap.com/v5/direction/walking?' + qs({
      key: CONFIG.WEB_API_KEY,
      origin: coordStr(origin),
      destination: coordStr(dest),
      isindoor: 0,
      show_fields: 'cost'
    });
    return schedule(function () { return getJSON(url); }).then(function (json) {
      var path = json.route && json.route.paths && json.route.paths[0];
      if (json.status !== '1' || !path) {
        var code = String(json.infocode || '');
        if (QUOTA_EXHAUSTED_CODES[code]) {
          walkUnavailable = true; // 配额耗尽/服务不可用：转入 distance 降级，不再重试
          return { ok: false, duration: null, distance: null,
                   info: json.info || '步行服务配额耗尽', fatal: true, rateLimited: false };
        }
        if (RATE_LIMIT_CODES[code] && left > 0) {
          return new Promise(function (res) { setTimeout(res, CONFIG.RETRY_DELAY_MS); })
            .then(function () { return walking(origin, dest, left - 1); });
        }
        return { ok: false, duration: null, distance: null,
                 info: json.info || '无可行步行路线', rateLimited: !!RATE_LIMIT_CODES[code] };
      }
      var cost = path.cost || {};
      var duration = cost.duration !== undefined ? Number(cost.duration) : Number(path.duration || 0);
      var distance = Number(path.distance || 0);
      if (!isFinite(duration) || duration <= 0) {
        return { ok: false, duration: null, distance: null, info: '未返回有效时长' };
      }
      return { ok: true, duration: duration, distance: distance, info: 'ok' };
    }).catch(function (err) {
      // 网络异常同样重试，避免抖动被误判为不可达
      if (left > 0) {
        return new Promise(function (res) { setTimeout(res, CONFIG.RETRY_DELAY_MS); })
          .then(function () { return walking(origin, dest, left - 1); });
      }
      return { ok: false, duration: null, distance: null, info: '请求异常：' + err.message };
    });
  }

  /** 3.3b 距离测量 v3/distance：返回两点直线距离（米），仅降级链路使用
   *  · type=0 直线距离（球面两点距离），与文档「忽略路网绕行」的近似口径一致
   *  · 走全局节流队列，避免与 walking / place 请求互相触发限流 */
  function distanceWithKey(origin, dest) {
    var url = 'https://restapi.amap.com/v3/distance?' + qs({
      key: CONFIG.WEB_API_KEY,
      origins: coordStr(origin),
      destination: coordStr(dest),
      type: 0
    });
    return schedule(function () { return getJSON(url); }).then(function (json) {
      var first = json.results && json.results[0];
      if (json.status !== '1' || !first || !isFinite(Number(first.distance))) {
        return { ok: false, distance: null, info: json.info || '距离测量无结果' };
      }
      return { ok: true, distance: Number(first.distance), info: 'ok' };
    }).catch(function (err) {
      return { ok: false, distance: null, info: '请求异常：' + err.message };
    });
  }

  /** 3.4 周边搜索单页：按 types（中文类型名，可 | 组合）拉取某类 POI 的一页
   *  · sortrule=distance 让近处设施优先占位，同时保证翻页按距离由近到远推进，
   *    一旦本页最远点超出搜索半径即可提前终止翻页
   *  · page_size 上限实测为 25，传更大值无效 */
  function searchPlacesPage(center, radius, types, pageNum) {
    var url = 'https://restapi.amap.com/v5/place/around?' + qs({
      key: CONFIG.WEB_API_KEY,
      location: coordStr(center),
      radius: Math.round(Math.min(radius, 30000)),
      types: types,
      sortrule: 'distance',
      page_size: CONFIG.PLACE_PAGE_SIZE,
      page_num: pageNum,
      show_fields: 'business'
    });
    return schedule(function () {
      return getJSON(url).then(function (json) {
        var pois = (json.status === '1' && json.pois) ? json.pois : [];
        return pois.map(function (p) {
          var xy = String(p.location || '').split(',');
          return {
            id: p.id || (String(p.name) + '@' + String(p.location)),
            name: p.name,
            type: p.type || '',
            address: p.address || '',
            lng: parseFloat(xy[0]),
            lat: parseFloat(xy[1])
          };
        }).filter(function (p) { return isFinite(p.lng) && isFinite(p.lat); });
      }).catch(function () { return []; });
    });
  }

  /** 3.5 周边搜索翻页：累加出该类的真实 POI 总量（N 指标的分子）
   *  已核实的接口行为（杭州多点实测）：
   *  · page_size 最大 25，page_num=1..6 均有数据、第 7 页返回空，故上限取 6 页 / 150 条
   *  · count 字段返回的是本页条数而非总数，不能直接当总量用，只能靠翻页累加
   *  · 第 5、6 页会与前页出现重复 POI，必须按 id 去重，否则总量虚增
   *  终止条件（任一满足）：空页 / 不足一页 / 本页最远点已超出搜索半径 / 达到页数上限
   *  返回 { pois, pages, truncated } */
  function searchPlacesWithKey(center, radius, types) {
    var byId = {};
    var ordered = [];
    var pages = 0;
    var truncated = false;

    function next(pageNum) {
      if (pageNum > CONFIG.PLACE_MAX_PAGES) {
        truncated = true;
        return Promise.resolve();
      }
      return searchPlacesPage(center, radius, types, pageNum).then(function (page) {
        pages = pageNum;
        if (!page.length) return;                            // 空页：已见底
        var far = 0;
        page.forEach(function (p) {
          var d = haversine(center, p);
          if (d > far) far = d;
          if (!byId[p.id]) {                                 // 跨页去重
            byId[p.id] = true;
            p.distance = d;
            ordered.push(p);
          }
        });
        if (page.length < CONFIG.PLACE_PAGE_SIZE) return;     // 不足一页：已见底
        if (far > radius) return;                            // 更远的页不可能再有圈内设施
        return next(pageNum + 1);
      });
    }

    return next(1).then(function () {
      return { pois: ordered, pages: pages, truncated: truncated };
    });
  }

  /* ============================ 4. 单方位二分探测 ============================ */

  /**
   * 单方位探测：在 [R_MIN, R_MAX] 内做 BISECT_ITERATIONS 次二分，逼近 900 秒终点。
   * 返回：{ azimuth, distance, point, duration, feasible, degraded, failures, flag, reason }
   *   - feasible=true 表示该方位至少有一个探测点在 900 秒内
   *   - degraded=true 表示探测过程出现过失败，并按最后一次可行探测点回退
   */
  function probeAzimuth(center, azimuth, options) {
    var opts = options || {};
    if (opts.approxMode || walkUnavailable) return probeAzimuthApprox(center, azimuth, opts);
    var lo = CONFIG.R_MIN, hi = CONFIG.R_MAX;
    var lastFeasible = null;      // 最后一次「900 秒内」的探测点
    var lastProbe = null;         // 最后一次成功的探测点（不论是否超时）
    var failures = 0;
    var failureInfo = '';
    var clampBeyond = false;

    function step(i) {
      if (i >= CONFIG.BISECT_ITERATIONS) return Promise.resolve(finish());
      var mid = (lo + hi) / 2;
      var pt = destination(center, azimuth, mid);
      return walking(center, pt).then(function (res) {
        if (walkUnavailable) return probeAzimuthApprox(center, azimuth, opts); // 探测途中触发降级
        if (!res.ok) {
          // 探测失败：收缩上界继续，同时记录失败，最终回退到最后一次可行点
          failures++;
          failureInfo = res.info;
          hi = mid;
          if (opts.onStep) opts.onStep({ azimuth: azimuth, attempt: i + 1, ok: false, message: res.info });
          return step(i + 1);
        }
        lastProbe = { distance: mid, point: pt, duration: res.duration };
        if (opts.onStep) opts.onStep({ azimuth: azimuth, attempt: i + 1, ok: true, distance: mid, duration: res.duration });
        if (res.duration <= CONFIG.WALK_SECONDS_LIMIT) {
          lastFeasible = { distance: mid, point: pt, duration: res.duration };
          lo = mid;
          if (mid >= CONFIG.R_MAX - 1) clampBeyond = true;
        } else {
          hi = mid;
        }
        return step(i + 1);
      });
    }

    function finish() {
      var boundary = lastFeasible ? lastFeasible.distance : CONFIG.R_MIN;
      var duration = lastFeasible ? lastFeasible.duration : null;
      var degraded = false, flag = 'ok', reason = '';

      if (!lastFeasible) {
        // 全部探测点都超时或失败：回退到最小探测半径并明确标注不可达
        degraded = true;
        flag = 'unreachable';
        reason = failures
          ? '该方位无可行步行路线（' + failureInfo + '），已回退至最小探测半径 ' + CONFIG.R_MIN + ' 米'
          : '该方位 ' + CONFIG.R_MIN + ' 米外即超出 ' + CONFIG.WALK_SECONDS_LIMIT + ' 秒步行范围，已回退至最小探测半径 ' + CONFIG.R_MIN + ' 米';
      } else if (failures > 0) {
        degraded = true;
        flag = 'fallback';
        reason = failures + ' 次探测失败，已回退至最后一次可行探测点 ' + Math.round(lastFeasible.distance) + ' 米';
      } else if (clampBeyond) {
        flag = 'clamped';
        reason = '最大探测半径 ' + CONFIG.R_MAX + ' 米内仍可步行到达，边界按上界截断';
      }

      var point = lastFeasible ? lastFeasible.point : destination(center, azimuth, CONFIG.R_MIN);
      return {
        azimuth: azimuth,
        distance: boundary,
        point: point,
        duration: duration,
        feasible: !!lastFeasible,
        degraded: degraded,
        failures: failures,
        flag: flag,
        reason: reason,
        lastProbe: lastProbe
      };
    }

    return step(0);
  }

  /**
   * 距离测量降级探测：walking 不可用/配额耗尽时，每个方位用 1 次高德 distance 取直线距离，
   * 按 WALK_SPEED_MPS(1.2 m/s) 折算步行时长，以 WALK_SECONDS_LIMIT(900s) 反推边界点
   * （方案文档 4.2 降级链路）。结果忽略路网绕行，按方位截断为星状近似，显式标注 approx。
   */
  function probeAzimuthApprox(center, azimuth, options) {
    var opts = options || {};
    var farPoint = destination(center, azimuth, CONFIG.R_MAX);
    return distance(center, farPoint).then(function (res) {
      if (opts.onStep) opts.onStep({ azimuth: azimuth, attempt: 1, ok: res.ok, approx: true, distance: res.distance });
      var straight, source;
      if (res.ok) { straight = res.distance; source = '高德距离测量'; }
      else { straight = haversine(center, farPoint); source = '本地直线距离（distance 请求失败）'; }
      var walkSec = straight / CONFIG.WALK_SPEED_MPS;
      var boundary = walkSec <= CONFIG.WALK_SECONDS_LIMIT
        ? straight
        : CONFIG.WALK_SECONDS_LIMIT * CONFIG.WALK_SPEED_MPS; // 900 秒反推边界
      boundary = Math.min(CONFIG.R_MAX, Math.max(CONFIG.R_MIN, boundary));
      return {
        azimuth: azimuth,
        distance: Math.round(boundary),
        point: destination(center, azimuth, boundary),
        duration: Math.round(Math.min(walkSec, CONFIG.WALK_SECONDS_LIMIT)),
        feasible: true,
        degraded: true,
        failures: 0,
        flag: 'approx',
        approx: true,
        reason: '近似模式，仅供初筛：' + source + ' ' + Math.round(straight) + ' 米，按 ' +
          CONFIG.WALK_SPEED_MPS + ' 米/秒折算 ' + Math.round(walkSec) + ' 秒，900 秒反推边界 ' +
          Math.round(boundary) + ' 米'
      };
    });
  }

  /* ============================ 5. 12 方位等时圈 ============================ */

  /**
   * 构造等时圈：12 个方位并发探测（并发上限 CONFIG.CONCURRENCY），
   * 返回按方位角升序排列的边界点，构成闭合多边形。
   */
  function buildFootprint(center, options) {
    var opts = options || {};
    var azimuths = [];
    for (var i = 0; i < CONFIG.AZIMUTH_COUNT; i++) azimuths.push(i * (360 / CONFIG.AZIMUTH_COUNT));
    return pool(azimuths, CONFIG.CONCURRENCY, function (az) {
      return probeAzimuth(center, az, opts);
    }).then(function (list) {
      list.sort(function (a, b) { return a.azimuth - b.azimuth; });

      // ——— 极径插值修正 ———
      // 若某方位 4 次探测全部失败（路网封闭 / 小区内部 / 水面等），直接回落 R_MIN=50 米
      // 会在多边形上抠出一个塌陷尖刺，与真实步行可达范围严重不符。
      // 这里改为用左右相邻「有效方位」的半径做线性插值，并标记 imputed，供上层提示。
      var n = list.length;
      var valid = list.map(function (r, i) { return r.feasible ? i : -1; }).filter(function (i) { return i >= 0; });
      var imputedAz = [];
      if (valid.length && valid.length < n) {
        list.forEach(function (r, i) {
          if (r.feasible) return;
          var prev = null, next = null;
          for (var k = 1; k <= n; k++) {
            var pi = (i - k + n * 2) % n;
            if (list[pi].feasible) { prev = list[pi]; break; }
          }
          for (var m = 1; m <= n; m++) {
            var ni = (i + m) % n;
            if (list[ni].feasible) { next = list[ni]; break; }
          }
          var interp = prev && next ? (prev.distance + next.distance) / 2
                     : (prev || next).distance;
          r.distance = Math.round(interp);
          r.point = destination(center, r.azimuth, r.distance);
          r.originalFlag = r.flag;
          r.imputed = true;
          r.flag = 'imputed';
          r.reason = '该方位探测全部失败（' + (r.reason || '无可行步行路线') +
                     '），半径按相邻方位插值为 ' + r.distance + ' 米';
          imputedAz.push(r.azimuth);
        });
      }

      var polygon = list.map(function (r) { return { lng: r.point.lng, lat: r.point.lat }; });
      var degraded = list.filter(function (r) { return r.degraded && !r.imputed; });
      var maxR = Math.max.apply(null, list.map(function (r) { return r.distance; }));
      var minR = Math.min.apply(null, list.map(function (r) { return r.distance; }));
      return {
        center: center,
        azimuths: list,
        polygon: polygon,
        degradedCount: degraded.length,
        degradedAzimuths: degraded.map(function (r) { return r.azimuth; }),
        imputedCount: imputedAz.length,
        imputedAzimuths: imputedAz,
        maxRadius: maxR,
        minRadius: minR,
        meanRadius: list.reduce(function (a, r) { return a + r.distance; }, 0) / list.length,
        precision: (CONFIG.R_MAX - CONFIG.R_MIN) / Math.pow(2, CONFIG.BISECT_ITERATIONS),
        approximate: !!(opts.approxMode || walkUnavailable)
      };
    });
  }

  /* ============================ 6. 五维评分 ============================ */

  /** 子类识别：只看 POI 的 type 字段（如「科教文化服务;学校;幼儿园」），不看名称。
   *  · 幼儿园与小学的二级类型同为「学校」，必须靠三级字符串区分；
   *  · exclude 用于互斥判定：卫生院的完整 type 里含「综合医院」，需先匹配卫生院。
   *  · 匹配顺序即 subtypeList 顺序，先命中先归属。 */
  function classify(poiType, subtypeList) {
    var hit = null;
    subtypeList.forEach(function (st) {
      if (hit) return;
      if (st.exclude && poiType.indexOf(st.exclude) >= 0) return;
      if (poiType.indexOf(st.pattern) >= 0) hit = st.name;
    });
    return hit;
  }

  /** 单类设施：翻页搜全 POI → 圈内过滤 → 最近设施步行时长 → D / N / V / Score */
  function scoreCategory(key, footprint) {
    var ref = FACILITY_REF[key];
    var searchRadius = Math.max(footprint.maxRadius, CONFIG.R_MIN);
    return searchPlaces(footprint.center, searchRadius, ref.types).then(function (found) {
      var pois = found.pois;
      var inside = [];
      var covered = {};
      pois.forEach(function (p) {
        if (!pointInPolygon(p, footprint.polygon)) return;
        p.distance = haversine(footprint.center, p);
        inside.push(p);
        var st = classify(p.type, ref.subtypes);
        if (st) covered[st] = true;
      });
      inside.sort(function (a, b) { return a.distance - b.distance; });
      var nearest = inside[0] || null;
      var coverage = Object.keys(covered).length;

      var pickNearest = function () {
        if (!nearest) return Promise.resolve({ duration: null, estimated: false });
        if (!CONFIG.NEAREST_WALK) {
          return Promise.resolve({ duration: nearest.distance / CONFIG.WALK_SPEED_MPS, estimated: true });
        }
        return walking(footprint.center, nearest).then(function (r) {
          if (r.ok) return { duration: r.duration, estimated: false };
          return { duration: nearest.distance / CONFIG.WALK_SPEED_MPS, estimated: true };
        });
      };

      return pickNearest().then(function (near) {
        // —— 三项指标（与文档公式逐项对应）——
        var D = near.duration === null ? 0 : Math.max(0, 1 - near.duration / CONFIG.WALK_SECONDS_LIMIT);
        var N = Math.min(inside.length / ref.count, 1);
        var V = Math.min(coverage / ref.subtypes.length, 1);
        var score = 100 * (0.5 * D + 0.3 * N + 0.2 * V);
        return {
          key: key,
          name: ref.name,
          D: round(D, 4),
          N: round(N, 4),
          V: round(V, 4),
          score: round(score, 1),
          count: inside.length,
          refCount: ref.count,
          covered: coverage,
          refSubTypes: ref.subtypes.length,
          searchPages: found.pages,
          searchTruncated: found.truncated,
          nearest: nearest ? {
            name: nearest.name,
            distance: Math.round(nearest.distance),
            duration: near.duration === null ? null : Math.round(near.duration),
            estimated: near.estimated
          } : null,
          pois: inside.slice(0, CONFIG.PLACE_PAGE_SIZE)
        };
      });
    });
  }

  /** 总分：Σ(画像权重 × 单维得分)，权重逐行和为 1 */
  function totalScore(categories, personaKey) {
    var persona = PERSONA_WEIGHTS[personaKey] || PERSONA_WEIGHTS.general;
    var total = 0, detail = [];
    CATEGORY_ORDER.forEach(function (k) {
      var c = categories[k];
      if (!c) return;
      var w = persona.w[k];
      total += w * c.score;
      detail.push({ key: k, name: c.name, weight: w, score: c.score, subtotal: round(w * c.score, 2) });
    });
    return { persona: persona.name, personaKey: personaKey, total: round(total, 1), detail: detail };
  }

  /* ============================ 7. 缓存 ============================ */

  function cacheKey(center, extra) {
    var mode = walkUnavailable ? 'approx' : 'exact'; // 近似结果与精确结果分键，避免互相污染
    return CONFIG.CACHE_KEY_PREFIX + [round(center.lng, 5), round(center.lat, 5),
      CONFIG.WALK_SECONDS_LIMIT, CONFIG.BISECT_ITERATIONS, mode, extra || ''].join('|');
  }

  function cacheGet(key) {
    try {
      var raw = global.localStorage.getItem(key);
      if (!raw) return null;
      var box = JSON.parse(raw);
      if (!box || !box.savedAt) return null;
      if (Date.now() - box.savedAt > CONFIG.CACHE_TTL_MS) {
        global.localStorage.removeItem(key);
        return null;
      }
      return box.data;
    } catch (e) { return null; }
  }

  function cacheSet(key, data) {
    try {
      global.localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data: data }));
    } catch (e) { /* 隐私模式或超配额时静默降级 */ }
  }

  /* ============================ 8. 主流程 ============================ */

  /**
   * 一次完整体检：地址 → 等时圈 → 五类评分 → 画像总分
   * @param {string} address 中文地址
   * @param {string} personaKey general/family/elder/pet/commuter
   * @param {object} options { useCache: true, onProgress(stage, payload) }
   */
  function analyze(address, personaKey, options) {
    var opts = options || {};
    var t0 = Date.now();
    REQ_COUNTER.total = 0;
    walkUnavailable = !!opts.approxMode; // 每次体检复位；显式 approxMode 强制走降级链路
    var fromCache = false;

    // 支持直接传入已确定的中心点（地址联想选中 / 浏览器定位），省去一次地理编码并保证坐标准确
    var centerTask = opts.center
      ? Promise.resolve({
          lng: Number(opts.center.lng),
          lat: Number(opts.center.lat),
          formatted: opts.center.formatted || address,
          level: opts.center.level || ''
        })
      : geocode(address);
    return centerTask.then(function (center) {
      var key = cacheKey(center, 'footprint+scores');
      var cached = opts.useCache === false ? null : cacheGet(key);
      if (cached) {
        fromCache = true;
        if (opts.onProgress) opts.onProgress('cache-hit', { key: key });
        return cached;
      }
      if (opts.onProgress) opts.onProgress('geocoded', center);

      return buildFootprint(center, {
        approxMode: !!opts.approxMode,
        onStep: function (s) { if (opts.onProgress) opts.onProgress('probe', s); }
      }).then(function (footprint) {
        if (opts.onProgress) opts.onProgress('footprint', footprint);
        var jobs = CATEGORY_ORDER.map(function (k) { return scoreCategory(k, footprint); });
        return Promise.all(jobs).then(function (arr) {
          var categories = {};
          arr.forEach(function (c) { categories[c.key] = c; });
          var payload = { center: center, footprint: footprint, categories: categories };
          cacheSet(cacheKey(center, 'footprint+scores'), payload); // 按实际模式(exact/approx)写入，避免污染
          return payload;
        });
      });
    }).then(function (payload) {
      var scores = totalScore(payload.categories, personaKey || 'general');
      return {
        address: address,
        center: payload.center,
        footprint: payload.footprint,
        categories: payload.categories,
        scores: scores,
        meta: {
          fromCache: fromCache,
          requests: REQ_COUNTER.total,
          elapsedMs: Date.now() - t0,
          precision: payload.footprint.precision,
          degradedCount: payload.footprint.degradedCount,
          iterations: CONFIG.BISECT_ITERATIONS,
          approximate: !!payload.footprint.approximate
        }
      };
    });
  }

  /** 仅切换画像：不重新请求，直接复用已测量的单维得分 */
  function rescore(result, personaKey) {
    if (!result) return null;
    result.scores = totalScore(result.categories, personaKey);
    return result.scores;
  }

  /* ============================ 9. 导出 ============================ */

  /* -------------------- 对外入口包装：先确保运行时配置就绪 --------------------
   * geocode / walking / searchPlaces 是全部高德 REST 流量的唯一出口，
   * 统一在此等待 ensureConfig()，保证 URL 拼装时 WEB_API_KEY 已下发。
   * -------------------------------------------------------------------------- */
  function geocode(address) {
    return ensureConfig().then(function () {
      if (!hasWebKey()) throw missingWebKeyError();
      return geocodeWithKey(address);
    });
  }

  function walking(origin, dest, retryLeft) {
    return ensureConfig().then(function () {
      if (!hasWebKey()) throw missingWebKeyError();
      return walkingWithKey(origin, dest, retryLeft);
    });
  }

  function distance(origin, dest) {
    return ensureConfig().then(function () {
      if (!hasWebKey()) throw missingWebKeyError();
      return distanceWithKey(origin, dest);
    });
  }

  function searchPlaces(center, radius, types) {
    return ensureConfig().then(function () {
      if (!hasWebKey()) throw missingWebKeyError();
      return searchPlacesWithKey(center, radius, types);
    });
  }

  /** 地址输入提示（与地理编码共用同一 Web Key 与限流调度） */
  function inputTips(keywords) {
    return ensureConfig().then(function () {
      if (!hasWebKey()) throw missingWebKeyError();
      var url = 'https://restapi.amap.com/v3/assistant/inputtips?' + qs({
        key: CONFIG.WEB_API_KEY, keywords: keywords, output: 'JSON', datatype: 'all'
      });
      return schedule(function () { return getJSON(url); });
    });
  }

  /** 逆地理编码：经纬度 → 格式化地址 */
  function regeo(lng, lat) {
    return ensureConfig().then(function () {
      if (!hasWebKey()) throw missingWebKeyError();
      var url = 'https://restapi.amap.com/v3/geocode/regeo?' + qs({
        key: CONFIG.WEB_API_KEY, location: lng + ',' + lat, output: 'JSON', extensions: 'base'
      });
      return schedule(function () { return getJSON(url); });
    });
  }

  global.Yizhu = {
    ensureConfig: ensureConfig,
    CONFIG: CONFIG,
    FACILITY_REF: FACILITY_REF,
    PERSONA_WEIGHTS: PERSONA_WEIGHTS,
    CATEGORY_ORDER: CATEGORY_ORDER,
    // 基础能力
    loadAMap: loadAMap,
    geocode: geocode,
    inputTips: inputTips,
    regeo: regeo,
    walking: walking,
    distance: distance,
    searchPlaces: searchPlaces,
    // 算法
    destination: destination,
    pointInPolygon: pointInPolygon,
    probeAzimuth: probeAzimuth,
    probeAzimuthApprox: probeAzimuthApprox,
    isApprox: function () { return walkUnavailable; },
    buildFootprint: buildFootprint,
    scoreCategory: scoreCategory,
    totalScore: totalScore,
    // 主流程
    analyze: analyze,
    rescore: rescore,
    cache: { key: cacheKey, get: cacheGet, set: cacheSet }
  };
})(window);
