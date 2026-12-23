# Raman Denoise Lab · 协作与拼装说明

一个拉曼光谱去噪网页的**模块化骨架**（v0.2：新增虚拟仪器仿真采集 + AI 峰分析）。三个人各负责一块，最后合并成完整应用。

---

## 〇、仓库初始化清单（A 建仓库时照此核对）

建仓库时，根目录下应有这些文件/文件夹：

```
raman-denoise/
├── index.html              # 页面骨架（A）
├── README.md               # 本协作说明（A）
├── .gitignore              # 忽略 node_modules、编辑器临时文件（A）
├── css/
│   └── style.css           # 科技感样式（A）
└── js/
    ├── config.js           # 接口/事件/数据格式约定（A，三人共用）
    ├── main.js             # 主流程编排（A）
    ├── model-module.js     # 去噪算法（B）
    ├── param-module.js     # 模型参数（B）
    ├── input-module.js     # 输入解析（C）
    ├── output-module.js    # 结果输出与下载（C）
    ├── instrument-sim-module.js  # 虚拟仪器仿真采集（C 扩展）
    └── ai-analysis-module.js     # 峰检测 + LLM 分析（B 峰检测 / A·C 接口）
```

**分支架构**（只需 3 条）：
- `main` —— 存放骨架与最终成品，A 管理，其他人只读
- `feature/algorithm` —— B 的工作分支
- `feature/io` —— C 的工作分支

> 关键：**A 先把上面所有文件提交到 main 并 push**，B、C 才能克隆到完整骨架。文件已经分好工，三人改的是不同文件，合并时基本无冲突。

---

## 一、三人分工

| 成员       | 负责模块           | 对应文件                                                     | 核心职责                                    |
| -------- | -------------- | -------------------------------------------------------- | --------------------------------------- |
| **A（你）** | 整体结构 / 接口 / 集成 | `index.html`、`css/style.css`、`js/config.js`、`js/main.js` | 页面骨架、科技感样式、模块间数据格式与事件约定、主流程编排、LLM 接口配置、最终拼装 |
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
3. 最后一次 `main.js` 串联 + 联调 + 部署。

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
5. 点「本地解读」免 Key 查看规则库报告；或填 DeepSeek / OpenAI API Key 点「AI 深度分析」获取大模型解读。

**LLM 接入说明**：
- 支持 DeepSeek（`deepseek-chat`）、OpenAI（`gpt-4o-mini`）及任意 OpenAI 兼容 `/chat/completions` 接口；
- API Key 保存在浏览器 `localStorage`，只在本机使用，不写入仓库；
- **安全提醒**：前端直连会把 Key 暴露在浏览器请求中，适合本地演示或课程作业；若公开部署给多人使用，应由后端代理转发请求并保管 Key。

**B 的后续优化点**：`ai-analysis-module.js` 的 `detectPeaks()` 目前是分箱低分位数基线 + 局部极大 + 抛物线插值 + 半高宽，可继续改进为小波基线、洛伦兹/高斯峰拟合等。

---

## 五、本地预览

当前骨架**开箱即用**，可直接双击 `index.html`，或：

```bash
# 在 raman-denoise 目录下
python -m http.server 8000
# 浏览器打开 http://localhost:8000
```

点击「载入示例光谱」→ 选模型 → 调参数 → 执行去噪 → 下载结果，可跑通完整流程（当前算法为占位实现，逐步替换即可）。

## 六、让所有人都能打开这个网页（发布上线）

这是纯静态网页（只有 HTML/CSS/JS），发布很简单，两条路任选：

### 方式 A：GitHub Pages（免费，和 Git 仓库一体）
1. 代码合并到 `main` 后，进入 GitHub 仓库页面 → **Settings** → 左侧 **Pages**。
2. **Build and deployment** → Source 选 **Deploy from a branch**。
3. Branch 选 `main`、目录选 `/ (root)` → **Save**。
4. 等 1–2 分钟，页面会给出链接：`https://你的用户名.github.io/raman-denoise/`，把这个链接发给任何人都能打开。
> 注意：`index.html` 必须在仓库根目录（当前结构就是这样）。若用了子目录，链接末尾要加目录名。

### 方式 B：WorkBuddy 发布（更省事，国内访问快）
在 WorkBuddy 里说"把这个网页发布上线"，选 `raman-denoise` 目录，会自动生成一个在线链接。适合不想配置 GitHub Pages、或需要国内快速访问的情况。

> 提醒：如果后续要接后端模型（方式三），GitHub Pages 只能托管纯静态页面，那时需改用带后端的部署方式（如云服务器），WorkBuddy 发布也支持 Node/Python 服务。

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
