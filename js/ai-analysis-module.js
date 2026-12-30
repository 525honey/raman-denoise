/* ============================================================
   ai-analysis-module.js · 光谱峰检测与大语言模型分析（B + A/C 协作）
   ------------------------------------------------------------
   B 负责：detectPeaks() 峰检测算法（基线扣除 / 局部极大 / 抛物线插值 / FWHM）
   A/C 负责：LLM 配置面板与 DeepSeek / OpenAI 兼容接口调用
   对外接口：Raman.AI.init()
   监听：RESULT_READY → 自动检测峰并渲染峰表
   ============================================================ */

(function (R) {
  'use strict';

  /* 常见拉曼特征峰参考库，用于本地演示归属与给 LLM 的先验提示 */
  const PEAK_LIBRARY = [
    { center: 300,  tol: 25,  label: 'Si 晶格 / 二阶声子区', material: '硅' },
    { center: 520,  tol: 20,  label: 'Si 一阶光学声子（单晶硅标志峰）', material: '单晶硅' },
    { center: 960,  tol: 25,  label: 'Si–O / PO₄³⁻ 对称伸缩', material: '硅酸盐 / 磷酸盐' },
    { center: 992,  tol: 22,  label: '苯环呼吸振动 ν₁', material: '苯系物' },
    { center: 1002, tol: 22,  label: '苯环呼吸振动 / 聚苯乙烯标志峰', material: '芳香族化合物' },
    { center: 1178, tol: 25,  label: 'C–H 面内弯曲 / 苯环环振动', material: '芳香族' },
    { center: 1350, tol: 30,  label: 'D 带（sp² 碳缺陷诱导振动）', material: '无序碳 / 石墨烯缺陷' },
    { center: 1583, tol: 30,  label: 'G 带（sp² 碳 E₂g 声子）/ 苯环 C=C 伸缩', material: '石墨 / 石墨烯 / 芳香族' },
    { center: 2700, tol: 45,  label: '2D 带（石墨烯双共振）', material: '石墨烯' },
    { center: 2930, tol: 45,  label: 'C–H 对称伸缩（CH₂ / CH₃）', material: '有机物 / 脂类' },
    { center: 3064, tol: 30,  label: '芳香族 C–H 伸缩', material: '苯系物' },
    { center: 3400, tol: 150, label: 'O–H 伸缩（宽峰）', material: '水 / 醇 / 羟基化合物' }
  ];

  /* 峰归属置信度：基于 峰位偏差 / 容差、峰宽合理性 与 峰显著度 综合打分（0-100） */
  function confidenceOf(center, fwhm, height, maxHeight) {
    let best = null, bestD = Infinity;
    PEAK_LIBRARY.forEach(item => {
      const d = Math.abs(center - item.center);
      if (d <= item.tol && d < bestD) { best = item; bestD = d; }
    });
    if (!best) return 28; // 未匹配任何已知特征峰 → 低置信度
    let conf = 100 * Math.exp(-Math.pow(bestD / (best.tol * 0.6), 2)); // 峰位越准越高
    if (fwhm > 120) conf *= 0.7;                                      // 过宽 → 可能受基线/噪声影响
    if (maxHeight > 0 && height < maxHeight * 0.12) conf *= 0.75;     // 弱峰降权
    return Math.round(R.Utils.clamp(conf, 30, 99));
  }

  const PROVIDERS = {
    deepseek: { name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
    openai:   { name: 'OpenAI',   url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
    custom:   { name: '自定义兼容接口', url: '', model: '' }
  };

  // 从服务端 /api/ai/status 读取「已就绪」状态，返回 { unlocked:[], readyFor: 当前服务商是否可用 }
  async function fetchProxyStatus() {
    const resp = await fetch('/api/ai/status', { cache: 'no-store' });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const data = await resp.json();
    if (!data.proxy) throw new Error('非代理模式');
    return data;
  }

  const AI = {
    init() {
      this.peakTable = document.getElementById('ai-peak-table');
      this.peakCount = document.getElementById('ai-peak-count');
      this.output = document.getElementById('ai-output');
      this.provider = document.getElementById('ai-provider');
      this.model = document.getElementById('ai-model');
      this.analyzeBtn = document.getElementById('ai-analyze-btn');
      this.localBtn = document.getElementById('ai-local-btn');
      this.proxyStatus = document.getElementById('ai-proxy-status');
      this.proxyStatusText = document.getElementById('ai-proxy-status-text');
      this.adminBox = document.getElementById('ai-admin-box');
      this.adminToken = document.getElementById('ai-admin-token');
      this.adminKey = document.getElementById('ai-admin-key');
      this.adminUrl = document.getElementById('ai-admin-url');
      this.adminUrlRow = document.getElementById('ai-admin-url-row');
      this.saveConfigBtn = document.getElementById('ai-save-config-btn');
      this.quickKey = document.getElementById('ai-quick-key');
      this.quickToken = document.getElementById('ai-quick-token');
      this.quickBtn = document.getElementById('ai-quick-btn');
      this.pingBtn = document.getElementById('ai-ping-btn');
      this.loadConfig();

      this.provider.addEventListener('change', () => { this.applyProvider(true); this.checkProxyStatus(); });
      this.analyzeBtn.addEventListener('click', () => this.analyzeWithLLM());
      this.localBtn.addEventListener('click', () => this.showLocalReport());
      this.model.addEventListener('change', () => this.saveConfig());
      document.getElementById('ai-admin-entry').addEventListener('click', () => {
        this.adminBox.style.display = this.adminBox.style.display === 'none' ? 'block' : 'none';
        if (this.adminBox.style.display === 'block') this.syncAdminForm();
      });
      document.getElementById('ai-admin-close').addEventListener('click', () => {
        this.adminBox.style.display = 'none';
      });
      this.saveConfigBtn.addEventListener('click', () => this.saveServerConfig());
      this.quickBtn.addEventListener('click', () => this.quickUnlock());
      this.pingBtn.addEventListener('click', () => this.pingProvider());
      const vBtn = document.getElementById('ai-vision-btn');
      if (vBtn) vBtn.addEventListener('click', () => this.analyzeVision());

      this.checkProxyStatus();
      R.Bus.on(R.EVENTS.RESULT_READY, payload => {
        const peaks = this.detectPeaks(payload.result);
        R.State.peaks = peaks;
        this.renderPeaks(peaks);
        // 峰标注同步到输出图表
        const outChart = R.Output && R.Output.chart;
        if (outChart) outChart.setPeaks(peaks);
        this.output.innerHTML = '<span class="ai-placeholder">去噪完成后，点击「本地解读」或「AI 深度分析」生成峰归属报告</span>';
        R.Bus.emit(R.EVENTS.PEAKS_READY, peaks);
      });

      // 峰表行 → 图上高亮；表/图双向联动
      this.peakTable.addEventListener('mouseover', e => {
        const tr = e.target.closest('tr[data-peak-x]');
        if (tr) R.Bus.emit('peaks:focus', Number(tr.dataset.peakX));
      });
      this.peakTable.addEventListener('mouseleave', () => R.Bus.emit('peaks:blur'));
      this.peakTable.addEventListener('click', e => {
        const tr = e.target.closest('tr[data-peak-x]');
        if (!tr) return;
        this.output.innerHTML = renderMarkdown(this.buildPeakDetail(Number(tr.dataset.peakX)));
      });
      R.Bus.on('peaks:focus', x => {
        if (!this.peakTable) return;
        this.peakTable.querySelectorAll('tr').forEach(tr => tr.classList.toggle('is-focus', tr.dataset.peakX === String(x)));
      });
    },

    /* 单个峰的详细信息（含候选归属与证据说明） */
    buildPeakDetail(pos) {
      const peaks = R.State.peaks || [];
      const p = peaks.find(pk => pk.x === pos);
      if (!p) return '';
      const cands = R.Library ? R.Library.assignPeak(p) : [];
      const L = ['### 峰位 ' + p.x + ' cm⁻¹ 详情', '',
        '- 强度：' + p.y + '（去基线后峰高 ' + p.height + '）',
        '- 半高宽 FWHM：' + p.fwhm + ' cm⁻¹',
        '- 归属置信度：**' + p.confidence + '%**（' + (p.confidence >= 75 ? '高' : p.confidence >= 50 ? '中' : '低') + '）', '',
        '**候选归属（谱库匹配）**：'];
      if (cands.length) {
        cands.forEach(c => L.push('- ' + c.lib + ' @ ' + c.center + ' cm⁻¹（匹配分 ' + Math.round(c.score * 100) + '）'));
      } else L.push('- 未在谱库中匹配到对应特征峰，可能为未知峰/杂质峰');
      L.push('', '> 说明：置信度综合了峰位与库峰偏差、峰宽合理性与峰显著度；仅作初筛参考。');
      return L.join('\n');
    },

    /* ---------- B 负责：峰检测算法 ---------- */
    detectPeaks(spec) {
      const x = spec.x, y = spec.y, n = y.length;
      if (n < 10) return [];

      // 1. 分箱低分位数拟合基线（能稳健扣除宽荧光背景）
      const bins = Math.min(40, Math.max(12, Math.floor(n / 15)));
      const anchors = [];
      for (let b = 0; b < bins; b++) {
        const start = Math.floor(b * n / bins);
        const end = Math.max(start + 1, Math.floor((b + 1) * n / bins));
        const seg = y.slice(start, end).slice().sort((a, c) => a - c);
        anchors.push(seg[Math.floor(seg.length * 0.12)]);
      }
      const base = new Array(n);
      for (let i = 0; i < n; i++) {
        const pos = i / (n - 1) * (bins - 1);
        const k = Math.min(bins - 2, Math.floor(pos));
        base[i] = anchors[k] * (1 - (pos - k)) + anchors[k + 1] * (pos - k);
      }
      // 2. 去基线 + 3 点平滑
      const s = new Array(n);
      for (let i = 0; i < n; i++) {
        const a = y[i] - base[i];
        const l = i > 0 ? y[i - 1] - base[i - 1] : a;
        const r = i < n - 1 ? y[i + 1] - base[i + 1] : a;
        s[i] = (l + 2 * a + r) / 4;
      }
      // 3. MAD 稳健估计噪声
      const sorted = s.slice().sort((a, b) => a - b);
      const med = sorted[Math.floor(n / 2)];
      const mad = sorted.map(v => Math.abs(v - med)).sort((a, b) => a - b)[Math.floor(n / 2)];
      const noise = mad / 0.6745;
      const maxS = Math.max.apply(null, s);
      const threshold = Math.max(maxS * 0.06, noise * 5, 1);

      // 4. 局部极大值 + 抛物线插值 + 半高宽
      const found = [];
      for (let i = 2; i < n - 2; i++) {
        if (s[i] > s[i - 1] && s[i] >= s[i + 1] && s[i] > threshold) {
          const denom = s[i - 1] - 2 * s[i] + s[i + 1];
          const delta = denom !== 0 ? R.Utils.clamp(0.5 * (s[i - 1] - s[i + 1]) / denom, -0.5, 0.5) : 0;
          const step = x[1] - x[0];
          const center = x[i] + delta * step;
          const half = s[i] / 2;
          let L = i, Rt = i;
          while (L > 0 && s[L] > half) L--;
          while (Rt < n - 1 && s[Rt] > half) Rt++;
          const fwhmL = x[L] + (half - s[L]) / ((s[L + 1] - s[L]) || 1) * (x[L + 1] - x[L]);
          const fwhmR = x[Rt - 1] + (half - s[Rt - 1]) / ((s[Rt] - s[Rt - 1]) || 1) * (x[Rt] - x[Rt - 1]);
          const fw = Number(R.Utils.clamp(fwhmR - fwhmL, 0, 300).toFixed(1));
          const assign = this.matchPeak(center);
          const libCands = R.Library ? R.Library.assignPeak({ x: center, fwhm: fw, height: s[i] }) : [];
          found.push({
            x: Number(center.toFixed(1)),
            y: Number(Math.max(0, y[i]).toFixed(1)),
            height: Number(s[i].toFixed(1)),
            fwhm: fw,
            assignment: assign,
            libMatch: libCands.length ? libCands[0].lib : null,
            confidence: 0
          });
        }
      }
      // 5. 合并间距过近的峰（同一宽峰经噪声起伏被劈成多个的情况）
      const merged = [];
      found.sort((a, b) => b.height - a.height).forEach(p => {
        const dup = merged.find(m => Math.abs(m.x - p.x) < Math.max(18, (m.fwhm + p.fwhm) * 0.4));
        if (!dup) merged.push(p);
      });
      const out = merged.slice(0, 12).sort((a, b) => a.x - b.x);
      // 6. 置信度（依赖最终峰列表的相对高度）
      const maxH = out.reduce((mx, p) => Math.max(mx, p.height), 0);
      out.forEach(p => { p.confidence = confidenceOf(p.x, p.fwhm, p.height, maxH); });
      return out;
    },

    matchPeak(pos) {
      let best = null, bestD = Infinity;
      PEAK_LIBRARY.forEach(item => {
        const d = Math.abs(pos - item.center);
        if (d <= item.tol && d < bestD) { best = item; bestD = d; }
      });
      return best ? best.label : '未匹配常见特征峰';
    },

    renderPeaks(peaks) {
      this.peakCount.textContent = peaks.length + ' 个峰';
      if (!peaks.length) {
        this.peakTable.innerHTML = '<tr><td colspan="5" class="ai-empty">未检测到明显峰，请先执行去噪</td></tr>';
        return;
      }
      this.peakTable.innerHTML = peaks.map(p => {
        const cls = p.confidence >= 75 ? 'conf high' : p.confidence >= 50 ? 'conf mid' : 'conf low';
        return '<tr data-peak-x="' + p.x + '"><td class="mono">' + p.x + '</td><td class="mono">' + p.y + '</td>' +
          '<td class="mono">' + p.fwhm + '</td>' +
          '<td><span class="' + cls + '">' + (p.confidence != null ? p.confidence + '%' : '—') + '</span></td>' +
          '<td>' + escapeHtml(p.assignment) + '</td></tr>';
      }).join('');
    },

    /* ---------- 本地演示报告（无需 API Key） ---------- */
    showLocalReport() {
      const peaks = R.State.peaks;
      if (!peaks || !peaks.length) {
        this.output.innerHTML = '<span class="ai-placeholder">请先载入信号并执行去噪</span>';
        return;
      }
      const lines = ['### 本地峰归属初判（谱库匹配 + 规则库）', ''];
      lines.push('共检测到 **' + peaks.length + '** 个显著峰，按拉曼位移排序：', '');
      peaks.forEach((p, i) => {
        lines.push((i + 1) + '. **' + p.x + ' cm⁻¹** · 相对强度 ' + p.height + ' · FWHM ≈ ' + p.fwhm + ' cm⁻¹ · 置信度 ' + p.confidence + '% → ' + p.assignment);
      });
      const materials = {};
      PEAK_LIBRARY.forEach(item => {
        if (peaks.some(p => Math.abs(p.x - item.center) <= item.tol)) {
          materials[item.material] = (materials[item.material] || 0) + 1;
        }
      });
      const guess = Object.entries(materials).sort((a, b) => b[1] - a[1]).slice(0, 3).map(e => e[0] + '（' + e[1] + ' 个特征峰）');
      lines.push('', '**可能样品/组分**：' + (guess.length ? guess.join('、') : '暂无法判断'));
      const top = R.State.match || [];
      if (top.length) {
        lines.push('', '**谱库匹配 Top-3（匹配度 / 特征峰覆盖）**：');
        top.slice(0, 3).forEach((m, i) => {
          lines.push((i + 1) + '. ' + m.name + '（' + m.formula + '）— 匹配度 **' + m.score + '** · 覆盖 ' + m.coverage + '% · 平均峰位误差 ' + (m.meanErr == null ? '—' : m.meanErr + ' cm⁻¹'));
        });
      }
      lines.push('', '> 这是基于内置谱库与特征峰表的本地规则判断。管理员在服务端配置 API Key 后，可让大语言模型结合峰强比、峰宽与仪器条件做更深入的物相与结构解读（密钥由后端代理保管，浏览器不接触）。');
      const md = lines.join('\n');
      R.State.lastReport = md;
      this.output.innerHTML = renderMarkdown(md);
    },

    /* ---------- A/C 负责：后端代理配置与调用（浏览器不持有 Key） ---------- */
    loadConfig() {
      // 本地只保存非敏感偏好（服务商、模型名），绝不保存 API Key
      try {
        const cfg = JSON.parse(localStorage.getItem('raman_ai_pref') || '{}');
        if (cfg.provider && PROVIDERS[cfg.provider]) this.provider.value = cfg.provider;
        if (cfg.model) this.model.value = cfg.model;
      } catch (e) { /* 忽略损坏的本地配置 */ }
      this.applyProvider(false);
    },

    saveConfig() {
      localStorage.setItem('raman_ai_pref', JSON.stringify({
        provider: this.provider.value,
        model: this.model.value.trim()
      }));
    },

    applyProvider(resetModel) {
      const p = PROVIDERS[this.provider.value];
      if (!p) return;
      if (resetModel) this.model.value = p.model;
      if (this.adminUrlRow) this.adminUrlRow.style.display = this.provider.value === 'custom' ? 'block' : 'none';
      this.saveConfig();
    },

    setProxyStatus(state, text) {
      this.proxyStatus.className = 'ai-proxy-status ' + state;
      this.proxyStatusText.textContent = text;
    },

    async checkProxyStatus() {
      const pv = this.provider.value;
      const pName = (PROVIDERS[pv] && PROVIDERS[pv].name) || pv;
      try {
        const data = await fetchProxyStatus();
        this.serverStatus = data;
        if (data.unlocked.includes(pv)) {
          this.setProxyStatus('ready', '后端代理已就绪 · ' + pName + ' 密钥由服务端保管');
        } else if (data.unlocked.length) {
          this.setProxyStatus('ready', '其他服务商已就绪（' + data.unlocked.join(' / ') + '）· 请切换服务商，或配置 ' + pName);
        } else if (data.hasStoredConfig) {
          this.setProxyStatus('warn', '服务端已保存密钥但服务已重启，请管理员输入口令解锁（或在 .env 中配置 DEEPSEEK_API_KEY）');
        } else {
          this.setProxyStatus('warn', '服务端尚未配置密钥：请在输入框填入 DeepSeek API Key 点「一键解锁」，或在 .env 配置 DEEPSEEK_API_KEY');
        }
      } catch (e) {
        this.setProxyStatus('error', '未检测到后端代理：请通过 Node 服务（npm start）访问，纯静态打开无法使用 AI 深度分析');
      }
    },

    /* 管理员配置区随服务商切换：自定义接口才显示地址行；非自定义提供「一键解锁」 */
    syncAdminForm() {
      const pv = this.provider.value;
      const quickRow = document.getElementById('ai-quick-row');
      if (quickRow) quickRow.style.display = pv === 'custom' ? 'none' : 'block';
      const saveRow = document.getElementById('ai-save-row');
      if (saveRow) saveRow.style.display = pv === 'custom' ? 'grid' : 'none';
      const saveRowActions = document.getElementById('ai-save-row-actions');
      if (saveRowActions) saveRowActions.style.display = pv === 'custom' ? 'flex' : 'none';
      if (this.adminUrlRow) this.adminUrlRow.style.display = pv === 'custom' ? 'block' : 'none';
      const hint = document.getElementById('ai-admin-hint');
      if (hint) {
        hint.textContent = pv === 'custom'
          ? '自定义接口：把管理员口令与接口地址保存到服务端，密钥加密存储、不进 Git、不下发浏览器。'
          : '密钥用管理员口令加密后保存在服务端，不进 Git、不下发浏览器；普通用户只需点「AI 深度分析」。首次设置只需填 Key，口令会自动生成。';
      }
    },

    /* 一键解锁 / 保存 DeepSeek（或 OpenAI）密钥：口令留空时自动生成一个（只显示一次） */
    async quickUnlock() {
      const pv = this.provider.value;
      const apiKey = this.quickKey.value.trim();
      if (!apiKey) {
        this.output.innerHTML = '<span class="ai-placeholder">请先在上方输入框粘贴 ' + escapeHtml((PROVIDERS[pv] || {}).name || pv) + ' 的 API Key</span>';
        return;
      }
      this.quickBtn.disabled = true;
      try {
        let adminToken = this.quickToken.value.trim();
        const autoToken = !adminToken;
        if (autoToken) adminToken = 'rk-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
        const resp = await fetch('/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ adminToken, provider: pv, apiKey, model: this.model.value.trim() })
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        this.quickKey.value = '';
        if (autoToken) {
          this.quickToken.value = adminToken;
          this.output.innerHTML = renderMarkdown(
            '### 已启用 ' + ((PROVIDERS[pv] || {}).name || pv) + ' 后端代理\n\n' +
            '密钥已用管理员口令加密后保存在服务端，浏览器不再接触 Key。\n\n' +
            '- 系统自动生成的管理员口令：**' + escapeHtml(adminToken) + '**（只显示这一次，请自行保存）\n' +
            '- 重启服务后想恢复密钥：在此处填入口令（Key 留空）点「一键解锁」即可。'
          );
        } else {
          this.output.innerHTML = '<span class="ai-placeholder">' + escapeHtml(data.message || '服务端密钥配置成功') + '</span>';
        }
        await this.checkProxyStatus();
      } catch (err) {
        this.output.innerHTML = '<span class="ai-error">配置失败：' + escapeHtml(err.message) + '</span>';
      } finally {
        this.quickBtn.disabled = false;
      }
    },

    /* 用服务端已保存的密钥发一条最小请求，验证 Key 是否真的可用 */
    async pingProvider() {
      this.pingBtn.disabled = true;
      this.output.innerHTML = '<span class="ai-placeholder">正在通过服务端测试连通性…</span>';
      try {
        const resp = await fetch('/api/ai/ping', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: this.provider.value, model: this.model.value.trim() })
        });
        const data = await resp.json();
        if (!data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        this.output.innerHTML = '<span class="ai-placeholder" style="color:#34d399">✓ ' + escapeHtml(PROVIDERS[this.provider.value].name) +
          ' 连接正常（模型 ' + escapeHtml(data.model) + '，耗时 ' + data.latency + ' ms）</span>';
      } catch (err) {
        this.output.innerHTML = '<span class="ai-error">测试失败：' + escapeHtml(err.message) + '</span>';
      } finally {
        this.pingBtn.disabled = false;
      }
    },

    async saveServerConfig() {
      const adminToken = this.adminToken.value.trim();
      const apiKey = this.adminKey.value.trim();
      const body = {
        adminToken,
        provider: this.provider.value,
        apiKey: apiKey || undefined,
        model: this.model.value.trim()
      };
      if (this.provider.value === 'custom' && this.adminUrl.value.trim()) {
        body.baseUrl = this.adminUrl.value.trim();
      }
      this.saveConfigBtn.disabled = true;
      try {
        const resp = await fetch('/api/ai/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        // 立即清空输入框，避免 Key 残留在页面上
        this.adminKey.value = '';
        this.adminToken.value = '';
        this.output.innerHTML = '<span class="ai-placeholder">' + escapeHtml(data.message || '服务端密钥配置成功') + '</span>';
        await this.checkProxyStatus();
      } catch (err) {
        this.output.innerHTML = '<span class="ai-error">配置失败：' + escapeHtml(err.message) + '</span>';
      } finally {
        this.saveConfigBtn.disabled = false;
      }
    },

    async analyzeWithLLM() {
      const peaks = R.State.peaks;
      if (!peaks || !peaks.length) {
        this.output.innerHTML = '<span class="ai-error">请先载入信号并执行去噪</span>';
        return;
      }
      const model = this.model.value.trim();
      if (!model) {
        this.output.innerHTML = '<span class="ai-error">请填写模型名称</span>';
        return;
      }

      const acq = R.State.acquisition || {};
      const mt = R.State.metrics || {};
      const curve = describeCurve(R.State.result || R.State.raw);
      const prompt = [
        '你是一位拉曼光谱分析专家。请基于以下从去噪后拉曼光谱中自动检测出的峰与整条曲线的形态描述，给出专业、简洁的中文分析报告。',
        '',
        '仪器与采集条件：激光波长 ' + (acq.laser || '未知') + ' nm，功率 ' + (acq.power || '未知') + '%，积分时间 ' + (acq.integration || '未知') + ' s，累加 ' + (acq.accumulations || '未知') + ' 次；去噪模型：' + (R.State.model || '未知') + '。',
        '',
        '去噪质量指标：SNR 提升 ' + (mt.snrGain == null ? '未知' : (mt.snrGain >= 0 ? '+' : '') + mt.snrGain.toFixed(1) + ' dB') +
          '，相关系数 ' + (mt.corr == null ? '未知' : mt.corr.toFixed(4)) +
          '，基线抑制率 ' + (mt.baselineSuppress == null ? '未知' : mt.baselineSuppress.toFixed(1) + '%') +
          (mt.hasReference ? '，RMSE(对真值) ' + (mt.rmseRef == null ? '未知' : mt.rmseRef.toFixed(1)) : '') + '。',
        '',
        '整条曲线形态（用于判断基线/荧光/宽包/肩峰/异常尖峰）：',
        curve.summary,
        '',
        '检测到的峰（峰位 cm⁻¹ / 原始强度 / 半高宽 cm⁻¹ / 置信度 / 规则库初判 / 谱库候选）：',
        JSON.stringify(peaks.map(p => ({ shift: p.x, intensity: p.y, fwhm: p.fwhm, confidence: p.confidence, hint: p.assignment, lib: p.libMatch || null })), null, 2),
        '',
        '谱库匹配 Top-5：',
        JSON.stringify((R.State.match || []).slice(0, 5).map(m => ({ name: m.name, formula: m.formula, score: m.score, coverage: m.coverage })), null, 2),
        '',
        '请按以下结构输出：',
        '1. 主要峰归属与可能的分子振动模式（逐条给出依据与置信度，引用上面"谱库候选"）',
        '2. 样品物相 / 组分推断及依据（含峰强比、D/G 比等，如适用；结合谱库匹配排名说明）',
        '3. 光谱质量评价（信噪比、峰宽、荧光背景、宽包与肩峰、可能的伪峰/宇宙射线残留）',
        '4. 进一步验证建议',
        '注意：如证据不足请明确说明不确定性，不要编造结论；引用峰库结果时请注明"来源：内置谱库"。'
      ].join('\n');

      this.analyzeBtn.disabled = true;
      this.output.innerHTML = '<span class="ai-placeholder">正在通过后端代理调用 ' + escapeHtml(this.provider.selectedOptions[0].textContent) + ' 分析，请稍候…</span>';

      try {
        // 请求只含峰数据与偏好，不含任何密钥；由服务端附加 Authorization 转发
        const resp = await fetch('/api/ai/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: this.provider.value,
            model: model,
            messages: [
              { role: 'system', content: '你是严谨的拉曼光谱分析专家，使用中文回答，不作无依据的断言。' },
              { role: 'user', content: prompt }
            ],
            temperature: 0.3
          })
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error && data.error.message ? data.error.message : ('HTTP ' + resp.status));
        }
        const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (!text) throw new Error('接口未返回分析内容');
        R.State.lastReport = text;
        this.output.innerHTML = renderMarkdown(text);
      } catch (err) {
        this.output.innerHTML = '<span class="ai-error">调用失败：' + escapeHtml(err.message) +
          '<br>请确认后端服务已启动且管理员已完成服务端密钥配置。</span>';
      } finally {
        this.analyzeBtn.disabled = false;
      }
    },

    /* ---------- 多模态：把光谱图渲染成 PNG，连同峰表交给视觉大模型 ---------- */
    async analyzeVision() {
      const peaks = R.State.peaks;
      if (!peaks || !peaks.length) {
        this.output.innerHTML = '<span class="ai-error">请先载入信号并执行去噪</span>';
        return;
      }
      const outChart = R.Output && R.Output.chart;
      const vBtn = document.getElementById('ai-vision-btn');
      if (!outChart || !outChart.toPngDataUrl) {
        this.output.innerHTML = '<span class="ai-error">当前结果图表不支持导出图片</span>';
        return;
      }
      vBtn.disabled = true;
      this.output.innerHTML = '<span class="ai-placeholder">正在渲染光谱图并交给视觉大模型…</span>';
      try {
        const dataUrl = await outChart.toPngDataUrl(2);
        if (!dataUrl) throw new Error('图表渲染失败（请确认结果图已显示）');
        const sel = document.getElementById('ai-vision-provider');
        let provider = sel ? sel.value : 'auto';
        if (provider === 'auto') {
          provider = (this.serverStatus && this.serverStatus.vision && this.serverStatus.vision[0]) || 'openai';
        }
        const acq = R.State.acquisition || {};
        const mt = R.State.metrics || {};
        const textPart = '这是一张去噪后的拉曼光谱图（横轴拉曼位移 cm⁻¹，纵轴强度），图中标注了自动检测到的峰位。' +
          '采集条件：激光 ' + (acq.laser || '未知') + ' nm，积分 ' + (acq.integration || '未知') + ' s；去噪模型 ' + (R.State.model || '未知') +
          '，SNR 提升 ' + (mt.snrGain == null ? '未知' : mt.snrGain.toFixed(1) + ' dB') + '。\n' +
          '检测到的峰（峰位/强度/FWHM/置信度/初判）：' + JSON.stringify(peaks.map(p => ({ x: p.x, y: p.y, fwhm: p.fwhm, conf: p.confidence, hint: p.assignment }))) + '\n' +
          '请结合图像形态（基线、噪声、峰形、肩峰、可能的伪峰）给出中文解读：1) 图中可见的主要峰及其归属；2) 人与机器检测结果是否一致；' +
          '3) 图谱质量评价；4) 若有宽包/荧光背景/异常尖峰请指出位置。';
        const resp = await fetch('/api/ai/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: provider,
            messages: [
              { role: 'system', content: '你是严谨的拉曼光谱分析专家，使用中文回答，看图时只描述确实可见的内容，不作无依据断言。' },
              { role: 'user', content: [
                { type: 'text', text: textPart },
                { type: 'image_url', image_url: { url: dataUrl } }
              ] }
            ],
            temperature: 0.2
          })
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error && data.error.message ? data.error.message : ('HTTP ' + resp.status));
        }
        const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (!text) throw new Error('接口未返回分析内容');
        R.State.lastReport = text;
        R.State.lastReportKind = 'vision';
        this.output.innerHTML = '<div class="ai-vision-tag">多模态看图分析 · ' + escapeHtml(provider) + '</div>' + renderMarkdown(text);
      } catch (err) {
        this.output.innerHTML = '<span class="ai-error">多模态调用失败：' + escapeHtml(err.message) +
          '<br>多模态需要视觉模型：请在管理员配置里选 OpenAI（gpt-4o-mini）或自定义视觉接口；DeepSeek 目前不支持图片输入。</span>';
      } finally {
        vBtn.disabled = false;
      }
    },

    /* 单条光谱的极简峰解读（批量 AI 用）：返回一段中文文本 */
    async quickAnalyze(spec, opts) {
      const peaks = this.detectPeaks(spec);
      if (!peaks.length) return '未检测到明显峰';
      const o = opts || {};
      const provider = (this.serverStatus && this.serverStatus.unlocked && this.serverStatus.unlocked[0]) || 'deepseek';
      const model = provider === 'deepseek' ? 'deepseek-chat' : '';
      const prompt = '这是从拉曼光谱中自动检测出的峰（峰位 cm⁻¹ / 强度 / 半高宽 / 置信度 / 初判），请用 2–4 句中文给出：主要归属、可能的样品物相、以及任何不确定性。\n' +
        JSON.stringify(peaks.map(p => ({ x: p.x, y: p.y, fwhm: p.fwhm, conf: p.confidence, hint: p.assignment })));
      const resp = await fetch('/api/ai/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider, model,
          messages: [
            { role: 'system', content: '你是严谨的拉曼光谱分析专家，使用中文回答，简明扼要，不作无依据断言。' },
            { role: 'user', content: prompt }
          ],
          temperature: 0.2,
          max_tokens: 300
        })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error && data.error.message ? data.error.message : ('HTTP ' + resp.status));
      const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (!text) throw new Error('接口未返回分析内容');
      return text.trim();
    }
  };

  /* 整条曲线形态描述：把 600+ 点的曲线压缩成可读的结构化描述，喂给大模型 */
  function describeCurve(spec) {
    const x = spec.x, y = spec.y, n = y.length;
    const base = R.Metrics ? R.Metrics.baseline(y) : new Array(n).fill(0);
    const residual = y.map((v, i) => v - base[i]);
    const residualMin = Math.min.apply(null, residual);
    const residualMax = Math.max.apply(null, residual);
    const meanAbs = residual.reduce((s, v) => s + Math.abs(v), 0) / n;
    // 分段基线与峰幅（把波数分 6 段）
    const segs = 6, segInfo = [];
    for (let k = 0; k < segs; k++) {
      const s = Math.floor(k * n / segs), e = Math.min(n, Math.floor((k + 1) * n / segs));
      let mx = -Infinity, mn = Infinity, bsum = 0;
      for (let i = s; i < e; i++) { mx = Math.max(mx, y[i]); mn = Math.min(mn, y[i]); bsum += residual[i]; }
      segInfo.push({
        range: [Math.round(x[s]), Math.round(x[e - 1])],
        base: Math.round(base[Math.floor((s + e) / 2)]),
        peak: Math.round(mx),
        surf: Math.round(mx - base[Math.floor((s + e) / 2)])
      });
    }
    // 斜率/基线形态：比较首尾基线高低
    const baseHead = base[Math.floor(n * 0.05)], baseTail = base[Math.floor(n * 0.95)];
    const slope = baseTail - baseHead;
    let baselineType = '平坦';
    if (slope > Math.abs(baseHead) * 0.25 + 150) baselineType = '随波数上升（可能荧光/强背景）';
    else if (slope < -(Math.abs(baseHead) * 0.25 + 150)) baselineType = '随波数下降';
    else {
      // 看中段是否隆起（宽包）
      const mid = base[Math.floor(n / 2)];
      if (mid > Math.max(baseHead, baseTail) + 200) baselineType = '中间隆起（宽荧光包或宽峰）';
    }
    // 是否有"超窄超高"异常脉冲（宇宙射线残留）
    const diffs = [];
    for (let i = 1; i < n; i++) diffs.push(Math.abs(y[i] - y[i - 1]));
    const sorted = diffs.slice().sort((a, b) => a - b);
    const p99 = sorted[Math.floor(sorted.length * 0.99)] || 0;
    const spikes = diffs.filter(d => d > p99 * 3.5 && d > 1500).length;
    // 粗略峰数（残差 > meanAbs*4 的连通区）
    let regions = 0, inRegion = false;
    for (let i = 0; i < n; i++) {
      const isPeak = residual[i] > meanAbs * 3.2;
      if (isPeak && !inRegion) { regions++; inRegion = true; }
      else if (!isPeak) inRegion = false;
    }
    const parts = [];
    parts.push('基线形态：' + baselineType + '（基线 ' + Math.round(baseHead) + ' → ' + Math.round(baseTail) + '，' + (slope >= 0 ? '+' : '') + Math.round(slope) + '）');
    parts.push('信号面幅：' + Math.round(residualMin) + ' ~ ' + Math.round(residualMax) + '（平均绝对残差 ' + Math.round(meanAbs) + '）');
    parts.push('分段概览（区间 cm⁻¹ | 基线 | 峰顶 | 超出基线）：' + segInfo.map(s =>
      s.range[0] + '-' + s.range[1] + ' | ' + s.base + ' | ' + s.peak + ' | ' + s.surf).join('；'));
    parts.push('疑似超窄尖峰脉冲（可能宇宙射线残留）：' + spikes + ' 处');
    parts.push('残差超阈值连通区（粗略宽包/峰个数）：' + regions);
    return { summary: parts.join('\n') };
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* 轻量 Markdown 渲染：标题 / 粗体 / 列表 / 引用 / 换行 */
  function renderMarkdown(text) {
    const lines = escapeHtml(text).split(/\r?\n/);
    let html = '', inList = false;
    lines.forEach(line => {
      const t = line.trim();
      if (/^#{1,4}\s/.test(t)) {
        if (inList) { html += '</ul>'; inList = false; }
        html += '<h4>' + t.replace(/^#{1,4}\s/, '') + '</h4>';
      } else if (/^>\s?/.test(t)) {
        if (inList) { html += '</ul>'; inList = false; }
        html += '<blockquote>' + t.replace(/^>\s?/, '') + '</blockquote>';
      } else if (/^[-*]\s/.test(t) || /^\d+\.\s/.test(t)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += '<li>' + t.replace(/^([-*]|\d+\.)\s/, '') + '</li>';
      } else if (t === '') {
        if (inList) { html += '</ul>'; inList = false; }
      } else {
        if (inList) { html += '</ul>'; inList = false; }
        html += '<p>' + t + '</p>';
      }
    });
    if (inList) html += '</ul>';
    return html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  }

  R.register('AI', AI);
})(window.Raman);
