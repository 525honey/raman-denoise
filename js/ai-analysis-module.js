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

  const PROVIDERS = {
    deepseek: { name: 'DeepSeek', url: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat' },
    openai:   { name: 'OpenAI',   url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-4o-mini' },
    custom:   { name: '自定义兼容接口', url: '', model: '' }
  };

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
      this.loadConfig();

      this.provider.addEventListener('change', () => this.applyProvider(true));
      this.analyzeBtn.addEventListener('click', () => this.analyzeWithLLM());
      this.localBtn.addEventListener('click', () => this.showLocalReport());
      this.model.addEventListener('change', () => this.saveConfig());
      document.getElementById('ai-admin-entry').addEventListener('click', () => {
        this.adminBox.style.display = this.adminBox.style.display === 'none' ? 'block' : 'none';
      });
      document.getElementById('ai-admin-close').addEventListener('click', () => {
        this.adminBox.style.display = 'none';
      });
      this.saveConfigBtn.addEventListener('click', () => this.saveServerConfig());

      this.checkProxyStatus();
      R.Bus.on(R.EVENTS.RESULT_READY, payload => {
        const peaks = this.detectPeaks(payload.result);
        R.State.peaks = peaks;
        this.renderPeaks(peaks);
        this.output.innerHTML = '<span class="ai-placeholder">去噪完成后，点击「本地解读」或「AI 深度分析」生成峰归属报告</span>';
        R.Bus.emit(R.EVENTS.PEAKS_READY, peaks);
      });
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
          found.push({
            x: Number(center.toFixed(1)),
            y: Number(Math.max(0, y[i]).toFixed(1)),
            height: Number(s[i].toFixed(1)),
            fwhm: Number(R.Utils.clamp(fwhmR - fwhmL, 0, 300).toFixed(1)),
            assignment: this.matchPeak(center)
          });
        }
      }
      // 5. 合并间距过近的峰（同一宽峰经噪声起伏被劈成多个的情况）
      const merged = [];
      found.sort((a, b) => b.height - a.height).forEach(p => {
        const dup = merged.find(m => Math.abs(m.x - p.x) < Math.max(18, (m.fwhm + p.fwhm) * 0.4));
        if (!dup) merged.push(p);
      });
      return merged.slice(0, 12).sort((a, b) => a.x - b.x);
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
        this.peakTable.innerHTML = '<tr><td colspan="4" class="ai-empty">未检测到明显峰，请先执行去噪</td></tr>';
        return;
      }
      this.peakTable.innerHTML = peaks.map(p =>
        '<tr><td class="mono">' + p.x + '</td><td class="mono">' + p.y + '</td>' +
        '<td class="mono">' + p.fwhm + '</td><td>' + escapeHtml(p.assignment) + '</td></tr>'
      ).join('');
    },

    /* ---------- 本地演示报告（无需 API Key） ---------- */
    showLocalReport() {
      const peaks = R.State.peaks;
      if (!peaks || !peaks.length) {
        this.output.innerHTML = '<span class="ai-placeholder">请先载入信号并执行去噪</span>';
        return;
      }
      const lines = ['### 本地峰归属初判（规则库匹配）', ''];
      lines.push('共检测到 **' + peaks.length + '** 个显著峰，按拉曼位移排序：', '');
      peaks.forEach((p, i) => {
        lines.push((i + 1) + '. **' + p.x + ' cm⁻¹** · 相对强度 ' + p.height + ' · FWHM ≈ ' + p.fwhm + ' cm⁻¹ → ' + p.assignment);
      });
      const materials = {};
      PEAK_LIBRARY.forEach(item => {
        if (peaks.some(p => Math.abs(p.x - item.center) <= item.tol)) {
          materials[item.material] = (materials[item.material] || 0) + 1;
        }
      });
      const guess = Object.entries(materials).sort((a, b) => b[1] - a[1]).slice(0, 3).map(e => e[0] + '（' + e[1] + ' 个特征峰）');
      lines.push('', '**可能样品/组分**：' + (guess.length ? guess.join('、') : '暂无法判断'));
      lines.push('', '> 这是基于内置特征峰表的本地规则判断。管理员在服务端配置 API Key 后，可让大语言模型结合峰强比、峰宽与仪器条件做更深入的物相与结构解读（密钥由后端代理保管，浏览器不接触）。');
      this.output.innerHTML = renderMarkdown(lines.join('\n'));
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
      try {
        const resp = await fetch('/api/ai/status', { cache: 'no-store' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        if (!data.proxy) throw new Error('非代理模式');
        if (data.unlocked.includes(this.provider.value)) {
          this.setProxyStatus('ready', '后端代理已就绪 · ' + PROVIDERS[this.provider.value].name + ' 密钥由服务端保管');
        } else if (data.hasStoredConfig) {
          this.setProxyStatus('warn', '服务端已保存密钥但服务已重启，请管理员输入口令解锁');
        } else {
          this.setProxyStatus('warn', '服务端尚未配置密钥，请点「管理员配置」设置');
        }
      } catch (e) {
        this.setProxyStatus('error', '未检测到后端代理：请通过 Node 服务（npm start）访问，纯静态打开无法使用 AI 深度分析');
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
      const prompt = [
        '你是一位拉曼光谱分析专家。请基于以下从去噪后拉曼光谱中自动检测出的峰，给出专业、简洁的中文分析报告。',
        '',
        '仪器与采集条件：激光波长 ' + (acq.laser || '未知') + ' nm，功率 ' + (acq.power || '未知') + '%，积分时间 ' + (acq.integration || '未知') + ' s，累加 ' + (acq.accumulations || '未知') + ' 次；去噪模型：' + (R.State.model || '未知') + '。',
        '',
        '检测到的峰（峰位 cm⁻¹ / 原始强度 / 半高宽 cm⁻¹ / 规则库初判）：',
        JSON.stringify(peaks.map(p => ({ shift: p.x, intensity: p.y, fwhm: p.fwhm, hint: p.assignment })), null, 2),
        '',
        '请按以下结构输出：',
        '1. 主要峰归属与可能的分子振动模式',
        '2. 样品物相 / 组分推断及依据（含峰强比、D/G 比等，如适用）',
        '3. 光谱质量评价（信噪比、峰宽、荧光背景、可能的伪峰）',
        '4. 进一步验证建议',
        '注意：如证据不足请明确说明不确定性，不要编造结论。'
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
        this.output.innerHTML = renderMarkdown(text);
      } catch (err) {
        this.output.innerHTML = '<span class="ai-error">调用失败：' + escapeHtml(err.message) +
          '<br>请确认后端服务已启动且管理员已完成服务端密钥配置。</span>';
      } finally {
        this.analyzeBtn.disabled = false;
      }
    }
  };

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
