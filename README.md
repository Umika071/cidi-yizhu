# 此地宜住 · 步行 15 分钟生活圈体检（线上版 v2.0）

> 2026 高德空间智能开发者大赛「探图者计划」V2 · 形式 B「使用高德 AI 能力的应用」参赛作品。
> 输入一个候选住址，以高德步行路径规划沿 12 个方位做二分探测，收敛出**真实路网等时圈**，统计圈内 5 类生活设施的 D/N/V 三指标并加权为便利度总分，再由 DeepSeek 调用**高德 MCP** 复核短板设施、生成居住诊断。

| 入口 | 地址 |
|---|---|
| 在线体验（提交用） | https://cidi-yizhu.netlify.app/ |
| 代码仓库 | https://github.com/Umika071/cidi-yizhu （生产分支 `main`，push 后 Netlify 自动部署） |
| 备查材料 | [`docs/`](docs/)：作品方案文档（docx）、等时圈实测图、作品简介、实测记录 |

---

## 1. 功能一览

| 模块 | 能力 |
|---|---|
| 地址输入 | 高德输入提示联想（防抖 260ms，↑↓/Enter/Esc/点击）；「定位」按钮（高德 Geolocation 优先，失败降级浏览器定位 + WGS84→GCJ-02 转换）；手动输入停顿 1.1s 自动地理编码校验；「地址确定即体检」开关（默认开） |
| 单址体检 | 12 方位 × 4 轮二分步行探测 → 等时圈 → 五类设施 D/N/V 评分 → 总分；阶段进度条 + 百分比 + 可取消；入口防重入；24h 本地缓存 |
| 总分卡 | 环形进度 + 四档评级（≥80 便利 / 65–79 较便利 / 50–64 一般 / <50 偏弱）+ 自动生成的一句话结论 + 五类权重构成条（点击定位到明细） |
| 五维明细 | 五类设施卡片（单维得分条、D/N/V 迷你条与口径悬停、最近设施与人性化步行时长），可一键切换为原 8 列精确表；附 D/N/V 计算公式折叠说明 |
| 地图 | 可到达等时圈多边形、12 个方位探测点、中心点、方位射线；探测点与中心点接入 `InfoWindow`（悬停预览、点击固定，显示方位角、边界距离与折算时长、降级/插值原因）；图例区「重置视野」；地图不可用时降级为静态摘要 |
| 双址对比 | 首页独立模式：地址 A、B 两个输入槽位（各自联想/定位/校验），一键依次体检（A 占进度 0–50%，B 占 50–100%），生成全宽并排报告：总分/评级/分差与结论、五类得分双色条与 `A − B` 差值、等时圈平均半径与边界区间、降级方位与精度；切换画像时 A/B 同步重算 |
| 人群画像 | 通用（单身/无特殊需求）/ 有娃（0–12 岁）/ 有老人（60+）/ 养宠物 / 通勤族，5 套权重；切换不重新探测，仅重算加权并自动重跑 AI 诊断（`aiSeq` 防竞态） |
| AI 诊断 | `POST /api/ai-diagnose`：短板类别 POI 预取 + 高德 MCP `maps_around_search` 实查 + DeepSeek 生成「结论标题 / 优势 / 短板 / 行动建议」；响应返回 `tools`（工具名、参数、耗时）与 `prefetched`，页面展示「AI 实查高德 MCP N 次」 |
| 异常与降级 | 单方位探测失败回退并红色标注；步行规划整体不可用时切 `v3/distance` 近似模式（1.2 m/s 折算、900s 反推，显著黄条提示）；网络/接口失败有明确文案与占位 |

所有界面均带 `aria-live` 状态区、`aria-busy`、`sr-only` 标签；配色为 B 版「暖杏」主题，颜色全部收敛为 CSS 变量（`--ok/--good/--warn/--bad/--map-*`）。

---

## 2. 文件结构

```
.
├── public/                         线上发布目录（Netlify publish）
│   ├── index.html                  页面结构、样式、交互、地图渲染、双址对比报告
│   └── api.js                      探测与评分引擎：高德能力封装、12 方位二分、D/N/V 评分、缓存
├── netlify/functions/              Netlify Functions v2 接口
│   ├── config.mjs                  GET  /api/config：下发 JS API Key / 安全密钥 / Web 服务 Key
│   └── ai-diagnose.mjs             POST /api/ai-diagnose：AI 居住诊断（6.5s 预算，超时回退本地规则）
├── lib/
│   ├── ai-agent.mjs                DeepSeek 编排 + 高德 MCP 工具调用 + 短板预取
│   └── amap-mcp-client.mjs         高德 MCP Server 客户端（maps_around_search 等）
├── docs/                           备查材料（见第 10 节）
├── netlify.toml                    构建配置、/api/* rewrite、no-store 头
├── server.mjs                      本地零依赖开发服务器（静态 + /api/config + /api/ai-diagnose）
├── package.json                    无第三方依赖，Node ≥ 20
└── README.md
```

线上形态：静态前端 `public/` + Netlify Functions v2（站点 ID `a0e0712a-da16-4369-b053-d42901133e6d`）。无构建步骤。

---

## 3. 本地运行

```bash
# 环境变量（PowerShell 用 $env:KEY="value"；bash 用 export）
DEEPSEEK_API_KEY=sk-xxx        # AI 诊断
AMAP_MCP_KEY=xxx               # 高德 MCP Key
AMAP_WEB_KEY=xxx               # 高德 Web 服务 Key（前端 REST v5）
AMAP_JS_KEY=xxx                # 高德 JS API Key（地图）
AMAP_JS_SECURITY_CODE=xxx      # JS API 安全密钥
node server.mjs                # 默认 http://127.0.0.1:8787
```

- 本地与线上路由一致：`GET /api/config`、`POST /api/ai-diagnose`、其余 GET 走 `public/`；另有 `GET /api/health`。
- 可选变量：`PORT`（默认 8787）、`AI_RATE_LIMIT_PER_MIN`（默认 5，单 IP 每分钟 AI 诊断次数）。
- 仅静态预览（不启 AI）也可 `npx serve public` 或 `python -m http.server -d public 5173`。
- Key 申请：高德开放平台需分别创建「Web端（JS API）」与「Web服务」两类 Key；JS API 2.0 必须配置安全密钥（代码在加载脚本前设置 `window._AMapSecurityConfig`）；Web 服务 Key 需开通地理编码、路径规划（步行）、搜索（周边搜索）；控制台域名白名单放行 `localhost`、`127.0.0.1`、实际部署域名。

---

## 4. 算法与数据口径

### 4.1 等时圈：12 方位 × 4 轮二分

| 参数 | 代码常量 | 取值 |
|---|---|---|
| 方位数 | `CONFIG.AZIMUTH_COUNT` | 12（每 30°） |
| 二分次数 | `CONFIG.BISECT_ITERATIONS` | 4 |
| 探测区间 | `CONFIG.R_MIN` ~ `CONFIG.R_MAX` | 50 ~ 2000 米 |
| 时长阈值 | `CONFIG.WALK_SECONDS_LIMIT` | 900 秒（15 分钟） |

单方位在 `[50, 2000]` 米取中点调步行路径规划（`v5/direction/walking`），时长 ≤900s 抬高下界、否则压低上界，迭代 4 轮；几何精度 `(2000−50)/2⁴ ≈ ±122 米`。12 方位串行执行（`CONCURRENCY=1`，请求间隔 ≥350ms，压到约 3 QPS 避免触发限流），结果按方位角连成闭合多边形。

### 4.2 五类设施 × D/N/V 三指标

```js
D = max(0, 1 - 最近设施步行时长(秒) / 900)
N = min(圈内该类设施数 / 参考数量, 1)
V = min(圈内该类子类覆盖数 / 子类参考数, 1)
Score_c = 100 * (0.5*D + 0.3*N + 0.2*V)
Total   = Σ(画像权重_c × Score_c)
```

- `N` 的设施数由 `v5/place/around` 翻页累加（每类 `page_size=25`、上限 6 页 / 150 条、按 POI id 去重），停止条件：本页不足 25 条 / 本页最远点超出搜索半径 / 翻满 6 页。
- `V` 子类参考与 `N` 参考数量见 `FACILITY_REF`（便民商业 130/3、医疗健康 60/4、教育文化 20/4、交通出行 65/2、休闲运动 50/4），按 6 个真实点位翻页实测高位分位标定。
- 最近设施步行时长：五类各取距中心最近的候选 POI 补 1 次步行路径规划，失败才用直线距离 ÷1.2 m/s 折算并标注「（估算）」。

### 4.3 五套画像权重（`PERSONA_WEIGHTS`，逐行和为 1，启动断言）

| 画像 | 便民商业 | 医疗健康 | 教育文化 | 交通出行 | 休闲运动 |
|---|---|---|---|---|---|
| 通用 | 0.25 | 0.20 | 0.15 | 0.25 | 0.15 |
| 有娃 | 0.15 | 0.15 | 0.40 | 0.15 | 0.15 |
| 有老人 | 0.20 | 0.40 | 0.10 | 0.15 | 0.15 |
| 养宠物 | 0.20 | 0.15 | 0.10 | 0.10 | 0.45 |
| 通勤族 | 0.20 | 0.10 | 0.05 | 0.55 | 0.10 |

切换画像只对同一份测量结果 `Yizhu.rescore()` 重算加权，不重复请求接口。

### 4.4 降级链路

| 情形 | 处理 | 界面表现 |
|---|---|---|
| 某次探测失败（无路线/超时/异常） | 收缩上界继续二分，取该方位最后一次可行点 | 该方位标记降级，红色虚线 + 弹窗写明原因 |
| 4 次探测全失败或全超 900s | 回退最小半径 50 米 | 弹窗「无可行步行路线」 |
| 2000 米内仍可达 | 上界截断 | `flag='clamped'` 提示 |
| walking 整体不可用（配额/服务异常 10019/10022/10044/10045） | 置 `walkUnavailable`，改走 `v3/distance`（type=0 直线距离）12 次，按 1.2m/s 折算 900s≈1080m 反推边界 | 全局近似模式黄条提示，缓存按 exact/approx 分键 |
| 最近设施步行失败 | 直线距离 ÷1.2 m/s 估算 | 时长后标注「（估算）」 |

### 4.5 请求量与缓存

- 单址完整体检：1 次地理编码 + 48 次二分探测 + 5 次最近设施步行 + 5–30 次 POI 翻页 = **59–84 次**（线上实测 70–71 次，约 30–38 秒；含 AI 诊断另约 7–10 秒）。
- 近似模式：1 次地理编码 + 最多 12 次距离测量 + 5–30 次 POI 翻页 = 18–43 次。
- 缓存：`localStorage` 键前缀 `cidi-yizhu:footprint:v2:`，键含中心点经纬度（5 位小数）+ 阈值 + 二分次数，TTL 24 小时；命中后仅发 1 次地理编码。「清除缓存」按钮可手动清空。

---

## 5. 高德能力清单

| 能力 | 接口 / 组件 | 用途 |
|---|---|---|
| JS API 2.0 | `AMap.Map`、`InfoWindow`、`Geolocation`、`Scale`、`ToolBar` | 地图渲染、等时圈多边形与探测点绘制、探测点详情弹窗、定位、比例尺与工具条 |
| 地理编码 | `GET /v3/geocode/geo` | 地址 → GCJ-02 中心点；手输地址有效性校验 |
| 输入提示 | `GET /v3/assistant/inputtips` | 地址联想下拉，选中即携带精确坐标，免二次地理编码 |
| 逆地理编码 | `GET /v3/geocode/regeo` | 定位坐标 → 格式化地址回填 |
| 步行路径规划 | `GET /v5/direction/walking` | 12 方位二分探测真实步行时长；最近设施步行时长 |
| 距离测量 | `GET /v3/distance` | 步行规划不可用时的近似降级链路 |
| 周边搜索 | `GET /v5/place/around` | 五类设施 POI 翻页统计（N / V） |
| 高德 MCP | `maps_around_search`（keywords / location / radius） | AI 诊断阶段复核短板类别真实设施，由服务端 `lib/amap-mcp-client.mjs` 调用 |

> 边界：等时圈与评分 100% 由高德 REST 接口 + 本地算法完成；AI 只做结论解释与短板复核，不参与数值生成，两类结果分别呈现。

---

## 6. AI 能力层

- `POST /api/ai-diagnose` 入参：体检结果 payload（`address`、`center`、`footprint`、`categories`、`scores`、`meta` 等），可选 `persona`。
- 流程：按短板类别用 `maps_around_search` 预取周边真实 POI → 将预取事实与工具说明交给 `deepseek-chat`（`DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` 可配）→ 必要时模型再发起工具调用 → 输出结构化 `diagnosis`（headline / summary / strengths / weaknesses / actions / personaFit）。
- 响应：`{ ok, diagnosis, tools[], prefetched[], usage, model, elapsedMs }`；`tools[]` 含工具名、参数、耗时、状态，页面据此展示「AI 实查高德 MCP N 次」。
- 约束：Netlify 免费同步函数 10s 上限，函数传 `deadlineMs=6500`（预留冷启动与回写），极端情况退回本地规则解读（`degraded: true`），不向前端抛 5xx；单实例单 IP 限流默认 5 次/分钟。

---

## 7. 线上实测（2026-12-23）

**单址｜上海市徐汇区漕溪北路 100 号（通用画像，非缓存）**

| 项目 | 实测值 |
|---|---|
| 中心点 | `121.437472, 31.191082`（门址级，规范化为漕溪北路 100-1 号） |
| 请求 / 耗时 | 70 次 / 29.2 秒（另一次线上复测 71 次 / 38.3 秒） |
| 精度 / 降级 | ±122 米（±121.875 米），12 方位全部可达，降级 0，未进近似模式 |
| 边界区间 | 415.6～903.1 米（西向 270° 最短，北向 0°、东北向 30° 最长） |
| 总分 | **74.4 / 100（较便利）** |
| 五类得分 | 便民商业 61.4 / 医疗健康 53.0 / 教育文化 77.4 / 交通出行 87.6 / 休闲运动 99.9 |
| AI 诊断 | 7.7 秒，标题「休闲交通双优，医疗商业偏弱」；MCP `maps_around_search` 实查 `keywords=社区卫生服务中心, radius=1000`，约 1.0 秒返回 4 家社区卫生服务站 |

典型样本：最近「1加便利店」直线仅 74 米、步行却需 416 秒（约 6 分 56 秒），说明入口位置与路网绕行会显著改变可达性；教育文化圈内仅 8 处（参考 20），但最近设施步行 82 秒、4 类子类全覆盖，D=0.91。

**双址｜漕溪北路 100 号 vs 南京西路 1000 号**

| 地址 | 总分 | 评级 |
|---|---|---|
| A：徐汇区漕溪北路 100 号 | 74.4 | 较便利 |
| B：静安区南京西路 1000 号 | 82.8 | 便利 |

平台结论「地址 B 总分领先 8.4 分；医疗健康差异最大（−29.9 分，B 更优）」；双址一键体检约 60.1 秒。更完整的实测表与复现步骤见 [`docs/实测案例与备查记录.md`](docs/实测案例与备查记录.md)。

---

## 8. 线上部署

| 项目 | 取值 |
|---|---|
| 托管 | Netlify：`publish = "public"`，`functions = "netlify/functions"`，`command = ""` |
| 路由 | `netlify.toml` 以 rewrite（status 200）把 `/api/config`、`/api/ai-diagnose` 映射到 `/.netlify/functions/*`；`/api/*` 统一 `Cache-Control: no-store` |
| 环境变量 | `AMAP_JS_KEY`、`AMAP_JS_SECURITY_CODE`、`AMAP_WEB_KEY`、`AMAP_MCP_KEY`、`DEEPSEEK_API_KEY`、`DEEPSEEK_BASE_URL`、`DEEPSEEK_MODEL`（均在 Netlify 后台配置，不进仓库） |
| 发布 | push 到 `main` 自动构建部署；回滚用 `git revert <commit>` 或旧部署一键回退 |

---

## 9. 合规与已知边界

**合规**

- 仓库内不含任何真实 Key（`public/` 前端从 `/api/config` 运行时获取；`api.js` 内保留占位符结构）；私密凭据 `AMAP_MCP_KEY`、`DEEPSEEK_API_KEY` 仅存在于服务端函数环境变量。
- 仅调用高德开放平台公开接口，不抓取、不存储第三方用户数据；缓存仅保存在浏览器 `localStorage`，不上传服务器。
- 页面与方案文档均署名「数据来源：高德地图」；AI 生成内容带 AIGC 标识（docx 自定义属性与页面署名）。
- 评分与 AI 诊断结论基于高德实时数据的估算，仅供参考，不构成房产投资或购房建议。

**已知边界**

1. 等时圈为 12 个离散方位连成的多边形，非连续等时线，方位之间存在折线误差（后续可升级 24 方位或等时线插值）。
2. 周边搜索单类上限 6 页 / 150 条，核心商圈极密点位会触发截断（`searchTruncated=true`），当前参考数量下不影响封顶。
3. 双址对比仅支持 2 个地址，未做 3 址以上批量对比。
4. Netlify 免费函数 10s 上限：AI 诊断在极端网络下会退回本地规则解读（页面会明确标注「未调用服务端 AI / 高德 MCP 复核」），不影响等时圈与评分。
5. 桌面优先，窄屏仅做基础响应式适配。

**常见报错**

| 现象 | 原因 | 处理 |
|---|---|---|
| 地图空白 / `INVALID_USER_KEY` | JS API Key 未配 | 检查 `AMAP_JS_KEY` |
| `INVALID_USER_SCODE` | 缺安全密钥 | 检查 `AMAP_JS_SECURITY_CODE`，确认加载脚本前赋值 |
| `USERKEY_PLAT_NOMATCH` | Web 服务接口用了 JS API Key | 检查 `AMAP_WEB_KEY` 类型为「Web服务」 |
| 地图 `INVALID_USER_DOMAIN` | 域名白名单未放行 | 控制台添加域名 |
| 所有方位降级 | Web 服务 Key 未勾选路径规划 | 控制台补勾“路径规划（步行）” |
| AI 卡提示「暂不可用」 | `DEEPSEEK_API_KEY` / `AMAP_MCP_KEY` 未配或超时 | 检查环境变量与额度 |

---

## 10. 参赛材料与备查索引

| 材料 | 位置 |
|---|---|
| 作品方案文档（形式 B，约 7500 字符，含流程图与实测案例） | [`docs/此地宜住-作品方案文档.docx`](docs/此地宜住-作品方案文档.docx) |
| 等时圈实测图（高德底图 + 12 方位实测边界） | [`docs/等时圈实测-漕溪北路100号.png`](docs/等时圈实测-漕溪北路100号.png) |
| 作品简介（188 字）与口径说明 | [`docs/作品简介.txt`](docs/作品简介.txt) |
| 实测案例、双址对比数据与复现步骤 | [`docs/实测案例与备查记录.md`](docs/实测案例与备查记录.md) |
| 可运行作品 | https://cidi-yizhu.netlify.app/ |
| 代码仓库 | https://github.com/Umika071/cidi-yizhu |

提交表单建议：可运行作品填在线地址 `https://cidi-yizhu.netlify.app/`；备查/附加链接填仓库地址；方案文档上传 `docs/此地宜住-作品方案文档.docx`（如需 PDF，用 Word/WPS 另存为 PDF 即可）。
