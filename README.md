# Raman Denoise Lab · 协作与拼装说明

一个拉曼光谱去噪网页的**模块化应用**（v0.6：v0.5 的 DeepSeek 接入之上，新增登录账号密码访问控制、多模态看图分析、批量 AI 峰分析、历史持久化、云端谱库检索、后端去噪插槽）。三个人各负责一块，最后合并成完整应用。

---

## 〇、仓库初始化清单（A 建仓库时照此核对）

建仓库时，根目录下应有这些文件/文件夹：

```
raman-denoise/
├── index.html              # 页面骨架（A）
├── server.js               # 静态服务 + LLM 后端代理（A，v0.3 新增）
├── package.json            # npm start 启动脚本（A，v0.3 新增）
├── .env.example            # 服务端环境变量模板（DEEPSEEK_API_KEY 等，A，v0.5 新增）
├── README.md               # 本协作说明（A）
├── .gitignore              # 忽略 node_modules、data/ 密钥配置等（A）
├── css/
│   └── style.css           # 科技感样式（A）
└── js/
    ├── config.js           # 接口/事件/数据格式约定（A，三人共用）
    ├── metrics.js          # 去噪质量指标：SNR/噪声σ/基线抑制/R²/相关/峰位漂移（v0.4，A·C）
    ├── filter-lab.js       # 去噪算法核心：多级阈值小波/SG/中值/深度学习占位（v0.4，B）
    ├── spectral-chart.js   # 交互式 SVG 光谱图表：悬停十字线/滚轮缩放/峰标注/残差（v0.4，A）
    ├── spectral-library.js # 18 种常见物质拉曼谱库 + 匹配度评分（v0.4，B）
    ├── main.js             # 主流程编排 + 预设链接/自动重跑/实验记录（A）
    ├── model-module.js     # 模型清单与调度（B）
    ├── param-module.js     # 模型参数（B）
    ├── input-module.js     # 输入解析、多文件批量导入（C）
    ├── output-module.js    # 结果输出与下载（C）
    ├── instrument-sim-module.js  # 虚拟仪器仿真采集 + 合成数据增强（C 扩展）
    ├── ai-analysis-module.js     # 峰检测 + 置信度 + 曲线描述 + 代理调用 + 多模态看图（B 峰检测 / A·C 接口）
    ├── report-module.js    # 指标面板/谱库匹配表/对比/报告导出/历史持久化（v0.4，A）
    ├── batch-module.js     # 多样品批量处理与 CSV 汇总 + 批量 AI 峰分析（v0.4 / v0.6，C）
    ├── auth-module.js      # 登录状态 / 用户菜单 / 修改密码（v0.6，A）
    └── library-cloud.js    # 云端谱库检索（v0.6，A）
```

`data/server-config.json`（管理员配置密钥时自动生成）已被 `.gitignore` 忽略，**绝不入库**。

**分支架构**（只需 3 条）：
- `main` —— 存放骨架与最终成品，A 管理，其他人只读
- `feature/algorithm` —— B 的工作分支
- `feature/io` —— C 的工作分支

> 关键：**A 先把上面所有文件提交到 main 并 push**，B、C 才能克隆到完整骨架。文件已经分好工，三人改的是不同文件，合并时基本无冲突。

---

## 一、三人分工

| 成员       | 负责模块           | 对应文件                                                     | 核心职责                                    |
| -------- | -------------- | -------------------------------------------------------- | --------------------------------------- |
| **A（你）** | 整体结构 / 接口 / 集成 | `index.html`、`css/style.css`、`js/config.js`、`js/main.js`、`server.js`、`package.json` | 页面骨架、科技感样式、模块间数据格式与事件约定、主流程编排、LLM 后端代理与密钥管理、最终拼装 |
| **B**    | 算法模型           | `js/model-module.js`、`js/param-module.js`、`js/ai-analysis-module.js`（峰检测部分） | 实现真实去噪模型（小波/SG/中值/深度学习）、不同模型对应参数、峰检测算法（基线/局部极大/FWHM） |
| **C**    | 数据 I/O         | `js/input-module.js`、`js/output-module.js`、`js/instrument-sim-module.js` | 文件上传/粘贴解析、示例数据、信号预览、结果曲线、指标计算、文件下载、虚拟仪器仿真采集 |

**为什么这样分**：B 只关心"给一条 y 数组，返回去噪后的 y 数组"，不碰页面；C 只关心"数据怎么进来、怎么出去"，不碰算法；A 定好接口后把两边接起来。三人几乎无交叉冲突。

---

## 二、模块间接口约定（关键）

所有模块通过 `js/config.js` 里的 `window.Raman` 通信，这个对象由 A 定义，三人共用。

### 1. 统一数据格式

```js
{
  x:    [520.1, 520.3, ...],   // 拉曼位移 cm^-1
  y:    [1842, 1901, ...],     // 强度
  meta: { source: 'demo', points: 400, unit: 'cm^-1' }
}
```

构造方式：`Raman.makeSpectrum(x, y, meta)`

### 2. 事件总线（解耦的关键）

| 事件               | 谁发出   | 谁监听  | 含义            |
| ---------------- | ----- | ---- | ------------- |
| `SIGNAL_READY`   | C 输入端 | A    | 用户已给出有效信号     |
| `MODEL_CHANGED`  | B 模型  | B 参数 | 切换模型，参数面板随之变化 |
| `PARAMS_CHANGED` | B 参数  | （可选） | 参数变化          |
| `RESULT_READY`   | A 主流程 | C 输出、B/A 峰分析 | 去噪完成，渲染结果并触发峰检测 |
| `SIM_ACQUIRED`   | C 虚拟仪器 | C 输入端 | 仿真采集完成，自动载入输入端 |
| `PEAKS_READY`    | B 峰检测 | A 状态栏 | 峰检测完成，产出峰列表 |

`State` 扩展字段：`State.acquisition`（采集参数）、`State.peaks`（峰列表）。

### 3. 各模块对外接口

- `Raman.Simulator.init()` / `Raman.Simulator.generate(params)` — C 实现
- `Raman.Input.init()` — C 实现
- `Raman.Model.init()` / `Raman.Model.run(spec, modelId, params)` — B 实现
- `Raman.Params.init()` — B 实现
- `Raman.Output.init()` — C 实现
- `Raman.AI.init()` / `Raman.AI.detectPeaks(spec)` / `Raman.AI.analyzeWithLLM()` — B（峰检测）+ A/C（LLM 接口）

> 只要各自遵守上面的格式与函数名，三个人可以完全独立开发，互不阻塞。

---

## 三、各自要做的具体改动

### B（算法）

1. 打开 `js/model-module.js`，把 `Algorithms` 里的占位实现换成真实模型：
   - `wavelet` → 小波阈值去噪（可用 Pyodide 调 scipy，或移植 JS 版小波变换）
   - `savgol` → Savitzky-Golay 滤波
   - `median` → 中值滤波
   - `deep` → 你的深度学习模型（前端用 ONNX Runtime Web，或走后端 API）
2. 在 `PARAM_DEFS`（`js/param-module.js`）里为每个模型增减参数。
3. 如需后端推理，在 `run()` 里改成 `fetch('/api/denoise', ...)`，其余不用动。

### C（数据 I/O）

1. `js/input-module.js`：扩展文件解析格式（如 `.spc`、`.txt` 带表头），完善错误提示。
2. `js/output-module.js`：把预览 SVG 换成 ECharts/Chart.js 以获得缩放、悬停等交互；完善 SNR/MSE/SER 等指标；增加更多导出格式。

### A（你）

1. 维护 `index.html` 与 `style.css` 的整体风格与响应式。
2. 在 `config.js` 登记新增字段或事件，并同步给 B、C。
3. 维护 `server.js`（后端代理、`.env` 读取、密钥加密）与 `ai-analysis-module.js` 的 LLM 调用部分。
4. 最后一次 `main.js` 串联 + 联调 + 部署。

---

## 四、如何拼装（三种方式，从简单到规范）

### 方式一：直接合文件（最快，适合课程作业）

三人把各自改好的文件放进同一个目录，保持上面的文件结构，双击 `index.html` 即可运行——因为大家改的是不同文件，不会冲突。

### 方式二：Git 分支协作（推荐）

**第 0 步：A 在 GitHub 建空仓库**
在 github.com 点 New repository，名称如 `raman-denoise`，设为 Public，**不要**勾选 README/.gitignore（本地已有），创建后复制仓库地址。

**第 1 步：A 把骨架推到 main（定架构，只需做一次）**
```bash
cd raman-denoise
git init
git add .
git commit -m "feat: 初始化拉曼去噪网站骨架"
git branch -M main
git remote add origin https://github.com/你的用户名/raman-denoise.git
git push -u origin main
```
> 这一步做完，基本架构就固定在 main 分支了，B 和 C 都从这个版本出发。

**第 2 步：B 和 C 各自克隆并建分支**
```bash
git clone https://github.com/你的用户名/raman-denoise.git
cd raman-denoise
git checkout -b feature/algorithm   # B 用这个
git checkout -b feature/io          # C 用这个
```
然后各自只改自己负责的文件，改完提交：
```bash
git add .
git commit -m "feat: B 实现小波阈值去噪算法"   # C 改成自己的说明
git push origin feature/algorithm              # C 改成 feature/io
```

**第 3 步：合并**
B、C 在 GitHub 网页上点 **Compare & pull request**，base 选 `main`，A 审查后点 **Merge pull request**。因为三人改的是不同文件，基本不会冲突。

**后续同步（A 改了骨架后，B/C 拉取最新 main）**
```bash
git checkout main
git pull origin main
git checkout feature/algorithm   # 或自己的分支
git merge main
```

### 方式三：后端分离（模型较重时）

若去噪模型用 Python 实现：B 单独起一个 Flask/FastAPI 服务提供 `/api/denoise`，A 在 `main.js` 里让 `Model.run()` 通过 `fetch` 调用它，前端只做展示。此时 C 的输出模块完全不用改。

---

## 四·五、v0.2 新增功能：虚拟仪器仿真 + AI 峰分析

**完整演示流程**：
1. 在「00 虚拟拉曼光谱仪」选样品、激光波长、功率、积分时间、累加次数、噪声强度，可开关荧光背景与宇宙尖峰；
2. 点「开始采集并读入数据」→ 模拟仪器预热/扫描/累加/读数的过程 → 生成含噪光谱，自动送入「01 信号输入」；
3. 选模型、调参数、点「执行去噪」→ 得到干净光谱；
4. 「05 AI 峰分析」自动检测峰位、强度、半高宽（FWHM）并匹配常见拉曼特征峰；
5. 点「本地解读」免 Key 查看规则库报告；或由管理员配置服务端密钥后，点「AI 深度分析」获取大模型解读。

**B 的后续优化点**：`ai-analysis-module.js` 的 `detectPeaks()` 目前是分箱低分位数基线 + 局部极大 + 抛物线插值 + 半高宽，可继续改进为小波基线、洛伦兹/高斯峰拟合等。

---

## 四·六、v0.3 后端代理与密钥安全（重要）

**为什么需要代理**：v0.2 是浏览器直连大模型，API Key 会出现在浏览器请求里，公开分享链接时任何人都能通过开发者工具拿到 Key。v0.3 改为同源后端代理，浏览器**全程不接触密钥**。

**请求链路**：
```
浏览器（只发送峰数据 + 服务商/模型偏好）
   ↓ POST /api/ai/analyze
server.js（从内存读取已解密的 API Key，附加 Authorization）
   ↓ HTTPS 转发
DeepSeek / OpenAI / 自定义兼容接口
   ↓ 原样返回分析结果
浏览器渲染报告
```

**管理员配置步骤**：
1. 启动服务后打开页面，在「05 AI 峰分析」点「管理员配置」；
2. 设置**管理员口令**（至少 6 位，只存 SHA-256 哈希，不存明文）+ 对应服务商的 **API Key**，保存；
3. 服务端用管理员口令经 scrypt 派生 AES-256-GCM 密钥加密 Key，写入 `data/server-config.json`（已加入 `.gitignore`，不会进 Git）；
4. 普通用户无需任何 Key，直接点「AI 深度分析」即可。

**安全设计要点**：
- 页面与网络请求中不含任何 Key，`/api/ai/status` 只返回"是否已配置 / 已解锁"，不回显密钥；
- 目标接口地址由服务端固定（DeepSeek / OpenAI）或管理员配置（custom），普通用户不能自定义 URL，避免 SSRF；
- 服务重启后内存密钥清空，管理员只需输入原口令点「保存服务端密钥」（Key 留空）即可解密恢复，无需重新输入 Key；
- 也支持通过环境变量 `LLM_API_KEY` / `OPENAI_API_KEY` / `AI_ADMIN_TOKEN` 预置密钥（适合正式部署平台注入）。

---

## 四·七、v0.4 新增：定量分析 · 谱库 · 对比 · 批量 · 报告 · 交互

**一条完整工作流现在是**：
虚拟仪器采集 → 去噪（+交互图表）→ 定量指标 → 峰检测（带置信度）→ 谱库匹配 → AI/本地解读 → 导出可复现报告；并可把整组光谱批量处理、四模型同台对比。

| 新能力 | 位置 | 说明 |
| --- | --- | --- |
| 交互式光谱图 | 01 输入预览 / 04 结果 / 07 对比 | 纯 SVG 自绘：悬停十字线显示各曲线数值（吸附最近点）、滚轮以光标为中心缩放、双击或「重置缩放」还原、峰位竖线标注（悬停峰表行 / 点击曲线反向高亮）、可叠加「残差」曲线（原始−去噪） |
| 六项定量指标 | 04 结果输出 | 去噪后 SNR、SNR 提升、相关系数 r、R²、MSE、基线抑制率；噪声 σ 用差分 MAD 稳健估计（不受峰和背景干扰）；模拟数据带「干净真值」时额外给出 RMSE(真值) 与真值相关系数 |
| 峰置信度 | 05 峰检测表 | 每个峰给出 0-100% 置信度（峰位偏差 × 峰宽合理性 × 峰显著度），点击行查看该峰候选归属证据 |
| 谱库匹配 Top-5 | 05 峰检测下方 | 内置 18 种常见物质（硅/石墨烯/苯/聚苯乙烯/乙醇/氧化钛/碳酸钙/石英…）拉曼特征峰；评分 = 特征峰覆盖 × 峰位精确 × 强度相关 × 排他性加权，列出覆盖度与平均峰位误差；低分候选不会因共用峰（如 1582）虚高 |
| 整条曲线描述喂给大模型 | 05 AI 深度分析 | 不再只发峰表：把 600+ 点曲线压缩成结构化形态描述（基线走向/分段峰幅/疑似宇宙射线脉冲/宽包连通区）+ 指标 + 谱库 Top-5 一起送入提示词，并要求逐条引用「来源：内置谱库」|
| 四模型对比 | 04 「四模型对比」按钮 → 07 面板 | 小波 / SG / 中值 / 深度学习在同一信号上同台跑，表格对比 + 多曲线叠加图，自动标记「推荐」模型（综合 SNR 提升/相关系数/R²/RMSE） |
| 批量处理 | 08 面板 | 多选/拖入多个文件或「加入当前光谱」，用当前模型参数批量去噪，汇总平均 SNR 提升 / 平均相关 / 最低得分；点击行号回填该光谱；一键导出指标 CSV |
| 数据增强 | 00 面板下方 | 批量合成不同噪声水平（可设范围）的含噪光谱，每条带「干净真值参考」，可一键载入验证算法，也可当训练集导出 |
| 可复现报告 | 06 面板 | 一键导出 Markdown / HTML（离线可看）/ JSON：输入与采集参数、去噪设置、全部指标、峰表含置信度、谱库 Top-5、AI/本地解读文本、处理历史 |
| 参数预设链接 | 06 面板 | 把「模型 + 参数」编码进 URL `#hash`，复制链接发给别人，打开即自动应用同一处理方案 |
| 自动重跑 | 04 面板开关 | 切换模型或拖动参数后自动重新去噪（默认开，可关掉） |
| 处理历史 | 09 面板 | 本次会话每次去噪的时间、来源、模型、SNR 提升、峰数 |

**算法层同步升级（B 的 `filter-lab.js`）**：
- 小波：真正的多级「细节分离 + 软阈值 + 重构」框架，σ 由第一级细节 MAD 估计，逐层阈值按 `0.78^层` 衰减（避免高细节层把峰斜坡一刀切掉），并输出每一级细节与「被剔除量」供可解释可视化；
- Savitzky-Golay：按 (窗口, 阶数) 现场解最小二乘生成卷积核（任意 3–41 窗口 / 1–5 阶），不再是固定 9 点；
- 中值：任意奇数核；深度学习：占位实现（对去噪残差自适应缩放），接口不变可替换为 ONNX；
- `Raman.Filters.waveletDecompose(y, params)` 返回 `{ y, levels[], sigma, threshold }`，做「小波去噪可解释」页面时直接可用。

---

## 四·八、DeepSeek 嵌入指南（三步启用，v0.5）

**为什么之前"看起来没嵌入"**：v0.3 已经把 LLM 调用改成了后端代理（`server.js` 的 `/api/ai/analyze`），但服务端**从未配置过 API Key**，所以点「AI 深度分析」只会提示"服务端尚未配置密钥"。代码是通的，缺的是那把 Key。

现在提供**两种**启用方式，任选其一（推荐方式 A，重启后自动生效）：

### 方式 A：在 `.env` 里配置（最简单）
```bash
cd raman-denoise
cp .env.example .env            # Windows: copy .env.example .env
# 编辑 .env，填入：
# DEEPSEEK_API_KEY=sk-你的DeepSeek密钥
npm start
```
启动日志出现 `已解锁服务商: deepseek` 即表示 DeepSeek 已接入。打开页面，「05 AI 峰分析」右上角状态灯显示 **"后端代理已就绪 · DeepSeek 密钥由服务端保管"**，此时选 DeepSeek 点「AI 深度分析」就会真正调用大模型出报告。
> `.env` 已在 `.gitignore` 中，密钥不会进 Git；示例模板见 `.env.example`。

### 方式 B：页面上一键解锁（无需碰命令行）
1. 打开页面 → 「05 AI 峰分析」→ 点「管理员配置」；
2. 服务商选 **DeepSeek**，在「API Key」粘贴密钥（口令留空，系统自动生成管理员口令并显示一次，请自行保存）；
3. 点 **「一键解锁并保存密钥」** → 状态灯变绿 → 点 **「测试当前服务商连接」** 确认可用（会真实发一条最小请求，显示耗时）。
密钥用管理员口令派生 AES-256-GCM 加密后存在 `data/server-config.json`（已 `.gitignore`），**不进 Git、不下发浏览器**。

### 可选模型
- 默认 `deepseek-chat`（V3，性价比高）；也可改成 `deepseek-reasoner`（R1，推理更强但更慢）。
- 还支持 OpenAI（`OPENAI_API_KEY` / `gpt-4o-mini`）与任意 OpenAI 兼容接口（选"自定义兼容接口"，管理员填地址）。

### 已就绪的验证接口
- `GET  /api/ai/status` → `{proxy:true, unlocked:["deepseek"], ...}`（不含密钥）；
- `POST /api/ai/ping` → `{ok:true, latency: ms}`（用服务端密钥发最小请求测试连通性）；
- `POST /api/ai/analyze` → 代理转发 `/chat/completions`，服务端附加 `Authorization: Bearer <Key>`。

---

## 四·九、v0.6 新增：登录访问控制 + 多模态看图 + 批量 AI + 历史持久化 + 云端谱库 + 后端去噪插槽

### 1. 登录账号密码（访问门槛）
- **默认账号**：`admin` / `admin123`（首次启动自动创建，账号存 `data/users.json`，密码 scrypt 加盐哈希，不进 Git）。
- **改初始账号**：在 `.env` 里设 `AUTH_USER` / `AUTH_PASS`（首次启动生效）；或登录后在页面右上角「改密」。
- **登录后**才能看到页面和调用任何 `/api/*`；未登录访问页面会返回登录页、访问 API 返回 401。
- 会话用服务端签名的 HttpOnly Cookie（`rdl_sid`，7 天有效），密钥存 `data/session-secret`；连续 5 次输错锁定 1 分钟。
- 相关接口：`POST /api/auth/login`、`POST /api/auth/logout`、`GET /api/auth/status`、`POST /api/auth/change-password`。
- 临时关闭登录：`.env` 设 `AUTH_ENABLED=0`（仅本地演示用）。
- 部署到线上后**请务必先改掉默认密码**：页面右上角「改密」，或在 `.env` 里改 `AUTH_PASS` 后重启（改了密码后 `data/users.json` 才是权威，`.env` 的 `AUTH_PASS` 只在首次创建时生效）。

### 2. 多模态看图分析
- 「05 AI 峰分析」底部新增 **「上传光谱图让 AI 看图分析」**：把当前去噪结果图渲染成 PNG（前端 Canvas 合成），连同峰表一起发给视觉大模型。
- 需要视觉模型：在「管理员配置」里选 OpenAI（`gpt-4o-mini`）或自定义视觉接口；DeepSeek 文本模型不支持图片。
- 服务端 `/api/ai/analyze` 已支持 OpenAI 兼容的 `content: [{type:'text'},{type:'image_url'}]` 结构，并校验 data URL。

### 3. 批量 AI 峰分析
- 「08 批量处理」新增 **「AI 批量峰分析」**：对批量去噪结果逐条调用大模型给出 2–4 句峰解读，汇总成表格；结果会随「导出指标 CSV」写入 `ai_summary` 列。

### 4. 处理历史持久化
- 历史记录现在写入浏览器 `localStorage`（`raman_history`，最多 30 条），刷新/重开浏览器仍在；每行有「回填」按钮可恢复该记录的模型与参数；面板右上角可「清空历史」。

### 5. 云端谱库检索（可选）
- 服务端配置 `LIBRARY_API_URL` 后，页面「云端谱库检索」按钮会将峰表发到该地址（`{peaks, limit}` → `{results:[{name,formula,score,coverage,meanErr}]}`），结果表格显示来源列为「云端」；未配置或失败时自动回退内置 18 种谱库。
- 本地可自建一个简单的 RRUFF 镜像服务，把 `LIBRARY_API_URL` 指过去即可。

### 6. 后端去噪插槽（可选）
- 服务端配置 `DENOISE_API_URL` 后，模型选「深度学习模型」时 `Model.explainAsync()` 会先 POST `{model, y, params}` 到该地址（期望返回 `{y:[去噪后强度]}`），1.5 秒内无响应/失败则自动回退本地占位算法，页面不卡死。
- 用于对接 B 的 Python（PyTorch/ONNX）推理服务，接口为一进一出数组，零耦合。

### 本次新增/修改的文件
```
js/auth-module.js       # 新增：用户菜单 / 改密 / 退出
js/library-cloud.js     # 新增：云端谱库检索
server.js               # 登录鉴权、/api/library/search、/api/denoise、多模态 content 校验
js/ai-analysis-module.js# 多模态分析 analyzeVision、批量 quickAnalyze
js/batch-module.js      # 批量 AI 峰分析 runAI
js/report-module.js     # 历史持久化 + 回填 + 谱库来源列
js/model-module.js      # explainAsync 后端插槽 + 回退
js/spectral-chart.js    # toPngDataUrl 图表导出
js/main.js              # 异步去噪管线、Auth 初始化、历史保存
index.html / css/style.css / .env.example / package.json(0.6.0)
```

---

## 五、本地预览

现在项目是「静态前端 + Node 后端代理」的单端口应用，**请用 Node 启动**（零第三方依赖，无需 npm install）：

```bash
cd raman-denoise
npm start          # 等价于 node server.js，默认监听 3000，支持 PORT 环境变量
# 浏览器打开 http://localhost:3000
```

> 直接双击 `index.html`（file://）仍可体验输入、仿真、去噪、峰检测与本地解读，但无法使用需要后端代理的「AI 深度分析」。从 v0.6 起通过 `npm start` 启动时需先登录（默认 `admin` / `admin123`，见「四·九」）。

点击「载入示例光谱」→ 选模型 → 调参数 → 执行去噪 → 下载结果，可跑通完整流程（当前算法为占位实现，逐步替换即可）。

## 六、让所有人都能打开这个网页（发布上线）

因为 v0.3 包含 Node 后端代理，需要支持 HTTP 服务的部署方式：

### 方式 A：WorkBuddy 发布（推荐，自动识别为 Node 服务）
在 WorkBuddy 里说"把这个网页发布上线"，选 `raman-denoise` 目录，会自动运行 `npm start` 并生成在线链接，密钥通过页面「管理员配置」保存到服务端，不进代码仓库。

### 方式 B：自己的服务器 / 云主机
把仓库代码放上服务器，执行 `npm start`（建议用 systemd / pm2 守护，并配置 HTTPS 反向代理），并可通过环境变量 `AI_ADMIN_TOKEN`、`LLM_API_KEY` 注入密钥。

> 提醒：GitHub Pages 只能托管纯静态页面，**无法运行 server.js 代理**。若坚持用 GitHub Pages，只能退回 v0.2 的前端直连方式（不推荐公开分享）。

---

## 七、组员任务说明（可直接转发给 B、C）

## 项目一句话
三人合作做一个网页：用户上传含噪拉曼信号 → 选去噪模型 → 调参数 → 看结果 → 下载去噪后数据。科技感风格。整体骨架已经由 A 做好并放在 main 分支，我们各自在此基础上完善自己负责的模块。

## 分工（每人只改自己的文件，不要动别人的）

- **A（组长）**：`index.html`、`css/style.css`、`js/config.js`、`js/main.js` —— 整体结构、样式、接口约定、主流程。
- **B（算法）**：`js/model-module.js`、`js/param-module.js` —— 把占位算法换成真实的去噪模型，定义每个模型的可调参数。
- **C（数据 I/O）**：`js/input-module.js`、`js/output-module.js` —— 文件/粘贴输入解析、示例数据、结果曲线绘制、指标计算、文件下载。

## 开工步骤（B、C 照做）

1. 安装 Git，配置身份（只需一次）：
   ```bash
   git config --global user.name "你的名字"
   git config --global user.email "你的邮箱"
   ```
2. 克隆仓库并建自己的分支：
   ```bash
   git clone https://github.com/你的用户名/raman-denoise.git
   cd raman-denoise
   git checkout -b feature/algorithm    # B 用这个分支名
   git checkout -b feature/io           # C 用这个分支名
   ```
3. 打开 `README.md` 第二节看"接口约定"，**务必遵守**：
   - 光谱数据统一格式 `{ x: [位移], y: [强度], meta: {} }`，用 `Raman.makeSpectrum(x, y, meta)` 构造。
   - B 的 `Raman.Model.run(spec, modelId, params)` 输入一条光谱、返回去噪后的光谱。
   - C 通过 `Raman.Bus.on(Raman.EVENTS.SIGNAL_READY, ...)` 接收输入，通过 `RESULT_READY` 触发结果渲染。
   - 不要改 `config.js` 里的事件名和字段名，需要新增先跟 A 说。
4. 只改自己负责的文件，本地双击 `index.html` 就能测试。
5. 改完提交推送：
   ```bash
   git add .
   git commit -m "feat: 简要说明你做了什么"
   git push origin feature/algorithm    # C 改成 feature/io
   ```
6. 到 GitHub 网页点 **Compare & pull request**，base 选 `main`，提交后等 A 合并。

## 注意事项
- 不要直接在 main 分支上写代码，一定先建自己的分支。
- 每次开始干活前先同步最新代码：
  ```bash
  git checkout main && git pull origin main
  git checkout feature/algorithm   # 或自己的分支
  git merge main
  ```
- 遇到接口不清楚的先看 `README.md`，再问 A。
- 截止前把代码都 push 上去并发 PR，A 负责合并和最终发布。
