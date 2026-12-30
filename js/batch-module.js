/* ============================================================
   batch-module.js · 多样品批量处理与对比（负责人 C / A）
   ------------------------------------------------------------
   使用当前模型与参数，对一组光谱逐条去噪，输出批量指标表，
   并可把结果汇总导出 CSV / JSON；点击某行可回填该光谱。
   ============================================================ */

(function (R) {
  'use strict';

  const Batch = {
    init() {
      this.el = {
        count: document.getElementById('batch-count'),
        runBtn: document.getElementById('batch-run-btn'),
        addBtn: document.getElementById('batch-add-current-btn'),
        clearBtn: document.getElementById('batch-clear-btn'),
        exportBtn: document.getElementById('batch-export-btn'),
        body: document.getElementById('batch-body'),
        summary: document.getElementById('batch-summary')
      };
      this.items = []; // { name, spec }
      this.aiOut = document.getElementById('batch-ai-output');
      this.aiBtn = document.getElementById('batch-ai-btn');
      if (this.el.runBtn) this.el.runBtn.addEventListener('click', () => this.run());
      if (this.el.clearBtn) this.el.clearBtn.addEventListener('click', () => { this.items = []; this.results = []; this.aiResults = null; if (this.aiOut) { this.aiOut.hidden = true; this.aiOut.innerHTML = ''; } this.render(); });
      if (this.el.exportBtn) this.el.exportBtn.addEventListener('click', () => this.exportCSV());
      if (this.aiBtn) this.aiBtn.addEventListener('click', () => this.runAI());
      if (this.el.addBtn) this.el.addBtn.addEventListener('click', () => {
        if (!R.State.raw) return this.status('请先载入一条光谱');
        const name = (R.State.raw.meta && R.State.raw.meta.source) || ('spectrum_' + (this.items.length + 1));
        this.items.push({ name, spec: R.State.raw });
        this.render();
      });

      // 批量结果回填
      if (this.el.body) {
        this.el.body.addEventListener('click', e => {
          const btn = e.target.closest('[data-batch-load]');
          if (!btn) return;
          const item = this.items[Number(btn.dataset.batchLoad)];
          if (item) R.Bus.emit(R.EVENTS.SIM_ACQUIRED, item.spec);
        });
      }
      this.render();
    },

    status(text) {
      const s = document.getElementById('batch-status');
      if (s) s.textContent = text;
    },

    addSpectrum(spec, name) {
      this.items.push({ name: name || (spec.meta && spec.meta.source) || ('spectrum_' + (this.items.length + 1)), spec });
      this.render();
    },

    run() {
      if (!this.items.length) { this.status('请导入多条光谱（拖拽多文件或点「加入当前光谱」）'); return; }
      const model = R.State.model, params = R.State.params;
      const results = [];
      this.items.forEach(it => {
        const den = R.Model.run(it.spec, model, Object.assign({}, params));
        const m = R.Metrics.compute(it.spec, den);
        results.push({ name: it.name, spec: it.spec, den, metrics: m });
      });
      this.results = results;
      this.renderResults(results);
      this.status('已批量处理 ' + results.length + ' 条 · 模型：' + ((R.Model.getModels()[model] || {}).name || model));
      R.Bus.emit(R.EVENTS.BATCH_READY, results);
    },

    render() {
      if (this.el.count) this.el.count.textContent = this.items.length + ' 条';
      if (this.el.body && !this.results) {
        this.el.body.innerHTML = this.items.length ? this.items.map((it, i) =>
          '<tr><td class="mono">' + (i + 1) + '</td><td>' + R.Utils.escapeHtml(it.name) + '</td><td class="mono">' + it.spec.x.length + '</td><td class="mono">—</td><td class="mono">—</td></tr>'
        ).join('') : '<tr><td colspan="5" class="ai-empty">尚未加入光谱</td></tr>';
      }
      if (!this.items.length) {
        this.results = null;
        if (this.el.summary) this.el.summary.innerHTML = '';
      }
    },

    renderResults(results) {
      const body = this.el.body;
      if (!body) return;
      if (!results.length) {
        body.innerHTML = '<tr><td colspan="5" class="ai-empty">尚未加入光谱</td></tr>';
        return;
      }
      body.innerHTML = results.map((r, i) => {
        const m = r.metrics || {};
        return '<tr>' +
          '<td><button type="button" class="link-btn" data-batch-load="' + i + '">' + (i + 1) + '</button></td>' +
          '<td>' + R.Utils.escapeHtml(r.name) + '</td>' +
          '<td class="mono">' + (m.snrGain >= 0 ? '+' : '') + (m.snrGain == null ? '—' : m.snrGain.toFixed(1)) + ' dB</td>' +
          '<td class="mono">' + (m.corr == null ? '—' : m.corr.toFixed(4)) + '</td>' +
          '<td class="mono">' + (m.rmseRef == null ? '—' : m.rmseRef.toFixed(1)) + '</td>' +
          '</tr>';
      }).join('');

      const arr = results.map(r => r.metrics || {});
      const avg = k => arr.reduce((s, m) => s + (m[k] == null ? 0 : m[k]), 0) / Math.max(1, arr.length);
      const g = avg('snrGain'), c = avg('corr'), n = arr.length;
      if (this.el.summary) {
        this.el.summary.innerHTML =
          '<div class="metric"><span>样品数</span><strong>' + n + '</strong></div>' +
          '<div class="metric"><span>平均 SNR 提升</span><strong>' + (g >= 0 ? '+' : '') + g.toFixed(1) + ' dB</strong></div>' +
          '<div class="metric"><span>平均相关系数</span><strong>' + c.toFixed(4) + '</strong></div>' +
          '<div class="metric"><span>最低 SNR 提升</span><strong>' + Math.min.apply(null, arr.map(m => m.snrGain == null ? 0 : m.snrGain)).toFixed(1) + ' dB</strong></div>';
      }
    },

    exportCSV() {
      const results = this.results || [];
      if (!results.length) { this.status('请先执行批量处理'); return; }
      const rows = [['name', 'points', 'snr_raw_db', 'snr_den_db', 'snr_gain_db', 'corr', 'r2', 'mse', 'rmse_ref', 'baseline_suppress_pct', 'ai_summary']];
      results.forEach(r => {
        const m = r.metrics || {};
        const ai = (this.aiResults && this.aiResults[r.name]) || '';
        rows.push([r.name, m.points, f(m.snrRaw), f(m.snrDen), f(m.snrGain), f(m.corr, 4), f(m.r2, 4), f(m.mse), f(m.rmseRef), f(m.baselineSuppress), csvCell(ai)]);
      });
      R.Utils.download(rows.map(r => r.join(',')).join('\n'), 'raman_batch_metrics.csv', 'text/csv;charset=utf-8');
      this.status('批量指标已导出 CSV');
    },

    /* 批量 AI：逐条让大模型给出峰解读，汇总成表格（失败的行标红） */
    async runAI() {
      if (!this.results || !this.results.length) { this.status('请先点「批量处理」生成去噪结果'); return; }
      if (!R.AI || !R.AI.quickAnalyze) { this.status('AI 模块不可用'); return; }
      this.aiResults = this.aiResults || {};
      this.aiBtn.disabled = true;
      if (this.aiOut) {
        this.aiOut.hidden = false;
        this.aiOut.innerHTML = '<div class="ai-subhead"><span>批量 AI 峰分析</span><span class="hint" id="batch-ai-status">0 / ' + this.results.length + '</span></div><p class="hint">正在逐条调用大模型…</p>';
      }
      let done = 0;
      for (const r of this.results) {
        try {
          const text = await R.AI.quickAnalyze(r.den);
          this.aiResults[r.name] = text;
        } catch (e) {
          this.aiResults[r.name] = 'AI 分析失败：' + e.message;
        }
        done++;
        const st = document.getElementById('batch-ai-status');
        if (st) st.textContent = done + ' / ' + this.results.length;
        this.renderAI();
      }
      this.aiBtn.disabled = false;
      this.status('批量 AI 峰分析完成：' + done + ' 条');
    },

    renderAI() {
      if (!this.aiOut || !this.results) return;
      const rows = this.results.map(r => {
        const text = (this.aiResults && this.aiResults[r.name]) || '（等待分析）';
        const failed = /^AI 分析失败/.test(text);
        const safe = (R.Utils.escapeHtml ? R.Utils.escapeHtml(text) : text).replace(/\n/g, '<br>');
        return '<tr' + (failed ? ' class="batch-ai-fail"' : '') + '><td>' + R.Utils.escapeHtml(r.name) + '</td><td>' + safe + '</td></tr>';
      }).join('');
      this.aiOut.innerHTML =
        '<div class="ai-subhead"><span>批量 AI 峰分析</span><span class="hint" id="batch-ai-status">已完成</span></div>' +
        '<div class="table-wrap"><table class="data-table"><thead><tr><th>样品</th><th>AI 峰解读</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
        '<p class="hint">提示：结果会随「导出指标 CSV」一并导出到 ai_summary 列。</p>';
    }
  };

  function f(v, d) { return v == null ? '' : Number(v).toFixed(d == null ? 1 : d); }
  function csvCell(s) { return '"' + String(s == null ? '' : s).replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"'; }

  R.register('Batch', Batch);
})(window.Raman);
