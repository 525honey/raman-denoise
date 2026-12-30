/* ============================================================
   report-module.js · 定量指标面板 / 谱库匹配 / 对比 / 报告 / 历史
   ------------------------------------------------------------
   A 负责的「集成与展示层」：把各模块产出汇聚成可读的定量结论
   并支持一键导出可复现实验报告（Markdown / HTML / JSON）。
   ============================================================ */

(function (R) {
  'use strict';

  const Report = {
    init() {
      this.el = {
        matchBody: document.getElementById('match-table-body'),
        matchSummary: document.getElementById('match-summary'),
        compareBody: document.getElementById('compare-body'),
        compareChart: document.getElementById('compare-chart'),
        historyBody: document.getElementById('history-body'),
        historyCount: document.getElementById('history-count'),
        reportHint: document.getElementById('report-hint')
      };
      this.compareChart = this.el.compareChart ? new window.SpectralChart('compare-chart', { height: 200 }) : null;
      this.compareVisible = false;

      // 谱库匹配：等峰检测结果
      R.Bus.on(R.EVENTS.PEAKS_READY, peaks => {
        const top = R.Library.match(peaks, 5);
        R.State.match = top;
        this.renderMatch(top, peaks);
        R.Bus.emit(R.EVENTS.MATCH_READY, top);
      });

      // 指标更新
      R.Bus.on(R.EVENTS.METRICS_READY, m => this.renderMetrics(m));

      // 历史：启动时先恢复上次保存的记录并渲染（只恢复一次，避免重复 init 叠加）
      if (!Report._loaded) {
        loadHistory();
        Report._loaded = true;
      }
      this.renderHistory(R.State.history || []);
      R.Bus.on('history:updated', list => this.renderHistory(list));
      const hClear = document.getElementById('history-clear-btn');
      if (hClear) hClear.addEventListener('click', () => {
        R.State.history.length = 0;
        saveHistory();
        R.Bus.emit('history:updated', R.State.history);
      });
      if (this.el.historyBody) {
        this.el.historyBody.addEventListener('click', e => {
          const btn = e.target.closest('[data-history-model]');
          if (!btn) return;
          // 回填：切到该记录的模型与参数
          try {
            const rec = JSON.parse(btn.dataset.historyJson || '{}');
            if (rec.model && R.Model.getModels()[rec.model]) {
              const radio = document.querySelector('input[name="denoise-model"][value="' + rec.model + '"]');
              if (radio && !radio.checked) {
                radio.checked = true;
                R.State.model = rec.model;
                R.Bus.emit(R.EVENTS.MODEL_CHANGED, { id: rec.model, name: R.Model.getModels()[rec.model].name, params: R.Model.getModels()[rec.model].params });
              }
              if (R.Params && R.Params.apply) R.Params.apply(rec.model, rec.params || {});
              R.Bus.emit(R.EVENTS.PARAMS_CHANGED, rec.params || {});
            }
          } catch (err) { /* 忽略损坏记录 */ }
        });
      }

      // 多模型对比按钮
      const cmpBtn = document.getElementById('compare-btn');
      if (cmpBtn) cmpBtn.addEventListener('click', () => this.runCompare());
      const cmpHide = document.getElementById('compare-hide-btn');
      if (cmpHide) cmpHide.addEventListener('click', () => {
        const panel = document.getElementById('compare-panel');
        if (panel) panel.style.display = 'none';
        this.compareVisible = false;
      });

      // 报告导出
      const bind = (id, fn) => { const b = document.getElementById(id); if (b) b.addEventListener('click', fn); };
      bind('report-md-btn', () => this.exportReport('md'));
      bind('report-html-btn', () => this.exportReport('html'));
      bind('report-json-btn', () => this.exportReport('json'));
    },

    /* ---------- 指标区（六格指标卡 + 提示） ---------- */
    renderMetrics(m) {
      const el = document.getElementById('report-hint');
      if (!el) return;
      const refNote = m.hasReference
        ? '已检测到模拟真值参考：RMSE(参考) = ' + (m.rmseRef != null ? m.rmseRef.toFixed(1) : '—') +
          '，相关系数 = ' + (m.corrRef != null ? m.corrRef.toFixed(4) : '—')
        : '以原始信号为参考；去噪前后噪声 σ 由差分 MAD 稳健估计';
      el.textContent = refNote;
    },

    /* ---------- 谱库匹配表 ---------- */
    renderMatch(top, peaks) {
      const body = this.el.matchBody;
      if (!body) return;
      if (!top || !top.length) {
        body.innerHTML = '<tr><td colspan="6" class="ai-empty">暂无峰数据，执行去噪后自动匹配</td></tr>';
      } else {
        body.innerHTML = top.map((m, i) => {
          const bar = '<span class="match-bar"><i style="width:' + m.score + '%"></i></span>';
          return '<tr>' +
            '<td class="mono">' + (i + 1) + '</td>' +
            '<td><strong>' + R.Utils.escapeHtml(m.name) + '</strong><small class="mono"> ' + R.Utils.escapeHtml(m.formula) + '</small></td>' +
            '<td class="mono">' + m.score + bar + '</td>' +
            '<td class="mono">' + m.coverage + '%</td>' +
            '<td class="mono">' + (m.meanErr == null ? '—' : m.meanErr + ' cm⁻¹') + '</td>' +
            '<td class="mono">' + (m.source === 'cloud' ? '云端' : '内置') + '</td>' +
            '</tr>';
        }).join('');
      }
      const sum = this.el.matchSummary;
      if (sum) {
        if (!top || !top.length) {
          sum.innerHTML = '<span class="hint">等待峰检测结果…</span>';
        } else {
          const best = top[0];
          const others = top.slice(1, 3).map(m => m.name + ' ' + m.score + ' 分').join('、');
          sum.innerHTML = '<strong>' + R.Utils.escapeHtml(best.name) + '</strong> 匹配度 <b class="mono">' + best.score +
            '</b> 分（命中 ' + best.coverage + '% 特征峰）' +
            (others ? '<span class="hint"> · 次选：' + R.Utils.escapeHtml(others) + '</span>' : '');
        }
      }
    },

    /* ---------- 多模型对比 ---------- */
    runCompare() {
      if (!R.State.raw) {
        if (this.el.compareBody) this.el.compareBody.innerHTML = '<tr><td colspan="6" class="ai-empty">请先载入信号</td></tr>';
        return;
      }
      const panel = document.getElementById('compare-panel');
      if (panel) { panel.style.display = 'block'; panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
      this.compareVisible = true;

      const results = R.Model.compareAll(R.State.raw, R.State.model, null);
      R.State.compare = results;

      // 排序：给定"自动推荐"综合指标 —— 优先参考 RMSE（若有真值），否则信噪比提升 + 相关
      const rank = (r) => {
        const m = r.metrics || {};
        if (m.hasReference) return -(m.rmseRef || 1e9) / 1000 + (m.corrRef || 0);
        return (m.snrGain || 0) / 20 + (m.corr || 0) * 0.5 + (m.r2 || 0) * 0.5;
      };
      let best = null; results.forEach(r => { if (!best || rank(r) > rank(best)) best = r; });

      const body = this.el.compareBody;
      if (body) {
        body.innerHTML = results.map(r => {
          const m = r.metrics || {};
          const mark = r === best ? '<span class="badge-best">推荐</span>' : '';
          const isCur = r.id === R.State.model ? ' class="is-current"' : '';
          return '<tr' + isCur + '>' +
            '<td>' + r.name + mark + '</td>' +
            '<td class="mono">' + (m.snrGain >= 0 ? '+' : '') + (m.snrGain == null ? '—' : m.snrGain.toFixed(1)) + ' dB</td>' +
            '<td class="mono">' + (m.corr == null ? '—' : m.corr.toFixed(4)) + '</td>' +
            '<td class="mono">' + (m.r2 == null ? '—' : m.r2.toFixed(4)) + '</td>' +
            '<td class="mono">' + (m.rmseRef == null ? '—' : m.rmseRef.toFixed(1)) + '</td>' +
            '<td class="mono">' + (m.baselineSuppress == null ? '—' : m.baselineSuppress.toFixed(1) + '%') + '</td>' +
            '</tr>';
        }).join('');
      }
      if (this.compareChart) {
        const colors = ['#22d3ee', '#fbbf24', '#8b5cf6', '#34d399', '#f472b6'];
        const series = [{ name: '原始', x: R.State.raw.x, y: R.State.raw.y, color: '#3b4a5c', width: 1 }];
        results.forEach((r, i) => series.push({ name: r.name, x: r.spectrum.x, y: r.spectrum.y, color: colors[i % colors.length], width: 1.4 }));
        if (best) series.forEach(s => { if (s.name === best.name) s.width = 2.2; });
        this.compareChart.setSeries(series);
      }
      const note = document.getElementById('compare-note');
      if (note) {
        note.textContent = best ? ('自动推荐：' + best.name + '（综合信噪比提升 / 相关系数 / R²' +
          (best.metrics && best.metrics.hasReference ? ' / RMSE(真值)' : '') + ' 选出）') : '';
      }
      R.Bus.emit(R.EVENTS.COMPARE_READY, { results, best });
    },

    /* ---------- 历史记录 ---------- */
    renderHistory(list) {
      const body = this.el.historyBody;
      if (!body) return;
      if (this.el.historyCount) this.el.historyCount.textContent = list.length + ' 条';
      if (!list.length) {
        body.innerHTML = '<tr><td colspan="6" class="ai-empty">暂无记录</td></tr>';
        return;
      }
      body.innerHTML = list.map(h => {
        const m = h.metrics || {};
        const payload = JSON.stringify({ model: h.model, params: h.params || {} }).replace(/"/g, '&quot;');
        return '<tr>' +
          '<td class="mono">' + h.time.slice(11) + '</td>' +
          '<td class="mono">' + R.Utils.escapeHtml(h.source) + '</td>' +
          '<td>' + R.Utils.escapeHtml(h.modelName) + '</td>' +
          '<td class="mono">' + (m.snrGain >= 0 ? '+' : '') + (m.snrGain == null ? '—' : m.snrGain.toFixed(1)) + ' dB</td>' +
          '<td class="mono">' + h.peaks + ' 峰</td>' +
          '<td><button type="button" class="link-btn" data-history-model="' + R.Utils.escapeHtml(h.model || '') + '" data-history-json="' + payload + '" title="回填该记录的模型与参数">回填</button></td>' +
          '</tr>';
      }).join('');
    },

    /* ---------- 实验报告导出 ---------- */
    buildReportData() {
      const raw = R.State.raw, res = R.State.result;
      if (!raw || !res) return null;
      const acq = R.State.acquisition || {};
      const m = R.State.metrics || {};
      const peaks = R.State.peaks || [];
      const top = R.State.match || [];
      return {
        title: '拉曼光谱去噪实验记录',
        generated: R.Utils.now(),
        input: {
          source: (raw.meta && raw.meta.source) || 'unknown',
          points: raw.x.length,
          range: [raw.x[0], raw.x[raw.x.length - 1]],
          acquisition: acq,
          simulated: !!(raw.meta && raw.meta.simulated),
          sample: raw.meta && raw.meta.sample || null
        },
        denoise: {
          model: R.State.model,
          modelName: (R.Model.getModels()[R.State.model] || {}).name || R.State.model,
          params: Object.assign({}, R.State.params)
        },
        metrics: m,
        peaks: peaks,
        matching: top.slice(0, 5),
        aiReport: R.State.lastReport || null,
        history: R.State.history || []
      };
    },

    toMarkdown(d) {
      const L = [];
      L.push('# ' + d.title, '', '生成时间：' + d.generated, '');
      L.push('## 1. 输入数据');
      L.push('- 来源：' + d.input.source + (d.input.sample ? '（样品：' + d.input.sample + '）' : ''));
      L.push('- 点数：' + d.input.points + '，波数范围：' + d.input.range[0].toFixed(1) + ' – ' + d.input.range[1].toFixed(1) + ' cm⁻¹');
      if (d.input.acquisition && d.input.acquisition.laser) {
        const a = d.input.acquisition;
        L.push('- 采集条件：激光 ' + a.laser + ' nm / ' + a.power + '% 功率 / 积分 ' + a.integration + ' s / 累加 ' + a.accumulations + ' 次 / 噪声设置 ' + a.noise + '%');
      }
      L.push('', '## 2. 去噪设置');
      L.push('- 模型：' + d.denoise.modelName + '（' + d.denoise.model + '）');
      L.push('- 参数：' + JSON.stringify(d.denoise.params));
      L.push('', '## 3. 质量指标');
      const m = d.metrics;
      L.push('| 指标 | 数值 |', '| --- | --- |');
      L.push('| 原始 SNR | ' + fmt(m.snrRaw, 1) + ' dB |');
      L.push('| 去噪后 SNR | ' + fmt(m.snrDen, 1) + ' dB |');
      L.push('| SNR 提升 | ' + (m.snrGain >= 0 ? '+' : '') + fmt(m.snrGain, 1) + ' dB |');
      L.push('| 噪声 σ（原始→去噪） | ' + fmt(m.noiseRaw, 1) + ' → ' + fmt(m.noiseDen, 1) + ' |');
      L.push('| 均方误差 MSE | ' + fmt(m.mse, 1) + ' |');
      L.push('| 相关系数 r | ' + fmt(m.corr, 4) + ' |');
      L.push('| R² | ' + fmt(m.r2, 4) + ' |');
      L.push('| 基线抑制率 | ' + fmt(m.baselineSuppress, 1) + '% |');
      if (m.hasReference) L.push('| RMSE（对真值） | ' + fmt(m.rmseRef, 1) + ' |');
      L.push('', '## 4. 检测到的峰（' + d.peaks.length + ' 个）');
      if (d.peaks.length) {
        L.push('| # | 峰位 cm⁻¹ | 强度 | FWHM | 置信度 | 归属（谱库候选） |', '| --- | --- | --- | --- | --- | --- |');
        d.peaks.forEach((p, i) => {
          L.push('| ' + (i + 1) + ' | ' + p.x + ' | ' + p.y + ' | ' + p.fwhm + ' | ' +
            (p.confidence != null ? p.confidence + '%' : '—') + ' | ' + (p.assignment || '') + ' |');
        });
      } else L.push('未检测到明显峰。');
      L.push('', '## 5. 谱库匹配 Top-' + d.matching.length);
      if (d.matching.length) {
        L.push('| 排名 | 候选物相 | 匹配度 | 特征峰覆盖 | 平均峰位误差 |', '| --- | --- | --- | --- | --- |');
        d.matching.forEach((x, i) => {
          L.push('| ' + (i + 1) + ' | ' + x.name + '（' + x.formula + '） | ' + x.score + ' | ' + x.coverage + '% | ' +
            (x.meanErr == null ? '—' : x.meanErr + ' cm⁻¹') + ' |');
        });
      } else L.push('无匹配结果。');
      if (d.aiReport) {
        L.push('', '## 6. AI 分析 / 本地解读');
        L.push(d.aiReport);
      }
      L.push('', '---', '由 Raman Denoise Lab v' + R.version + ' 生成。');
      return L.join('\n');
    },

    toHtml(d) {
      const md = this.toMarkdown(d);
      // 极简 Markdown → HTML（标题/表格/列表/粗体），用于离线报告
      const esc = R.Utils.escapeHtml(md);
      const lines = esc.split(/\r?\n/);
      let out = '', inTable = false, inList = false;
      lines.forEach(line => {
        let t = line.trim();
        if (/^\|/.test(t)) {
          const cells = t.split('|').slice(1, -1).map(c => c.trim());
          if (/^\|[\s\-:|]+\|?$/.test(t)) { return; }
          if (!inTable) { out += '<table>'; inTable = true; out += '<tr>' + cells.map(c => '<th>' + c + '</th>').join('') + '</tr>'; }
          else out += '<tr>' + cells.map(c => '<td>' + c + '</td>').join('') + '</tr>';
          return;
        }
        if (inTable) { out += '</table>'; inTable = false; }
        if (/^#{1,3}\s/.test(t)) {
          const lvl = (t.match(/^#+/) || [''])[0].length;
          out += '<h' + (lvl + 1) + '>' + t.replace(/^#+\s/, '') + '</h' + (lvl + 1) + '>';
        } else if (/^[-*]\s/.test(t)) {
          if (!inList) { out += '<ul>'; inList = true; }
          out += '<li>' + t.replace(/^[-*]\s/, '') + '</li>';
        } else if (t === '' || t === '---') {
          if (inList) { out += '</ul>'; inList = false; }
        } else {
          if (inList) { out += '</ul>'; inList = false; }
          out += '<p>' + t + '</p>';
        }
      });
      if (inList) out += '</ul>';
      if (inTable) out += '</table>';
      out = out.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>' + esc2(d.title) +
        '</title><style>body{font-family:"Segoe UI","Microsoft YaHei",sans-serif;max-width:860px;margin:32px auto;padding:0 20px;line-height:1.7;color:#1a2733;background:#f7fafc}' +
        'h1{border-bottom:2px solid #22a8c9;padding-bottom:8px;color:#0b4a5c}h2{color:#0e6f86;margin-top:28px}table{border-collapse:collapse;width:100%;margin:10px 0;font-size:14px}' +
        'th,td{border:1px solid #cbd5e1;padding:7px 10px;text-align:left}th{background:#e6f4f8}code{background:#eef6f9;padding:1px 5px;border-radius:3px}' +
        'p{font-size:14px}li{font-size:14px}</style></head><body>' + out + '</body></html>';
    },

    exportReport(kind) {
      const d = this.buildReportData();
      if (!d) { setHint('请先执行去噪，再导出报告'); return; }
      const stamp = d.generated.replace(/[-: ]/g, '').replace(/^(\d{8})(\d{6})$/, '$1_$2');
      if (kind === 'json') {
        R.Utils.download(JSON.stringify(d, null, 2), 'raman_report_' + stamp + '.json', 'application/json');
      } else if (kind === 'html') {
        R.Utils.download(this.toHtml(d), 'raman_report_' + stamp + '.html', 'text/html;charset=utf-8');
      } else {
        R.Utils.download(this.toMarkdown(d), 'raman_report_' + stamp + '.md', 'text/markdown;charset=utf-8');
      }
      setHint('报告已导出（' + kind.toUpperCase() + '，含指标/峰表/谱库匹配/AI 解读）');
    }
  };

  function fmt(v, d) { return v == null ? '—' : Number(v).toFixed(d == null ? 1 : d); }
  function esc2(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  /* 处理历史持久化：保存到 localStorage，刷新/重开浏览器后仍保留（最多 30 条） */
  function saveHistory() {
    try {
      const list = (R.State.history || []).slice(0, 30);
      localStorage.setItem('raman_history', JSON.stringify(list));
    } catch (e) { /* 隐私模式或超限时忽略 */ }
  }
  function loadHistory() {
    try {
      const raw = localStorage.getItem('raman_history');
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length) {
        R.State.history = arr.concat(R.State.history || []).slice(0, 30);
      }
    } catch (e) { /* 损坏记录忽略 */ }
  }
  Report._saveHistory = saveHistory;
  Report._loadHistory = loadHistory;
  function setHint(text) {
    const el = document.getElementById('report-hint');
    if (el) el.textContent = text;
  }

  R.register('Report', Report);
})(window.Raman);
