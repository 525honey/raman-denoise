# 拉曼光谱去噪网站 · 组员任务说明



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

