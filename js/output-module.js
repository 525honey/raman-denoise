/* ============================================================
   output-module.js · 结果输出端（负责人 C 负责填充）
   ------------------------------------------------------------
   职责：绘制交互式去噪前后对比图（悬停/缩放/峰标注/残差）、
         计算评价指标、导出结果文件
   对外接口：Raman.Output.init()
   监听：RESULT_READY → 渲染曲线与指标

   v0.5 接口稳定化改造（C 角色）：
     1) 指标口径统一交给 Metrics.compute（不再自算，避免与 metrics.js 冲突）
     2) 导出兼容：默认仍是 raman_shift,intensity 两列（与 v0.4 完全一致）
     3) 导出增强：可勾选原始信号 / 残差 / 真值列，可附指标与参数注释头
     4) 导出完整性：CSV / TXT / JSON 三格式字段闭环，
        JSON 附 model / params / metrics / meta（真值、告警、轴信息）
     5) 文件名带时间戳，避免多次下载互相覆盖
     6) 大数组分块拼接，200 万点量级不至于卡死
   不改 index.html / config.js / metrics.js / main.js。
   ============================================================ */

(function (R) {
  'use strict';

  /* ============================================================
     一、纯函数区（不依赖 DOM，便于单元测试）
     ============================================================ */

  function finite(v) { return typeof v === 'number' && isFinite(v); }

  function fmtNum(v, d) {
    if (!finite(v)) return '';
    return v.toFixed(d == null ? 3 : d);
  }

  function stamp(d) {
    d = d || new Date();
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  /* 从原始光谱 meta 中读取真值（模拟数据 / 带参考的数据才有） */
  function readTruth(raw) {
    if (!raw || !raw.meta) return null;
    const v = raw.meta.cleanY;
    if (Array.isArray(v) && v.length === raw.y.length) return v;
    return null;
  }

  /* 残差：优先用算法解释里的 residual，否则 raw - result */
  function readResidual(raw, result, explain) {
    if (explain && Array.isArray(explain.residual) && explain.residual.length === result.y.length) return explain.residual;
    const out = new Array(result.y.length);
    for (let i = 0; i < out.length; i++) out[i] = raw.y[i] - result.y[i];
    return out;
  }

  /* ---------- 1.1 表格导出（CSV / TXT 共用） ---------- */
  function buildTable(raw, result, opts) {
    opts = opts || {};
    const sep = opts.sep || ',';
    const includeRaw = !!opts.includeRaw;
    const includeResidual = !!opts.includeResidual;
    const includeTruth = !!opts.includeTruth;
    const truth = includeTruth ? readTruth(raw) : null;
    const residual = includeResidual ? readResidual(raw, result, opts.explain) : null;
    const n = result.y.length;

    const lines = [];
    if (opts.includeHeader && opts.headerLines && opts.headerLines.length) {
      opts.headerLines.forEach(t => lines.push('# ' + String(t).replace(/[\r\n]+/g, ' ')));
    }

    const head = ['raman_shift'];
    if (includeRaw) head.push('raw');
    head.push('intensity');
    if (includeResidual) head.push('residual');
    if (includeTruth && truth) head.push('truth');
    lines.push(head.join(sep));

    // 大数组分块拼接：每 20000 行合并一次，避免超长数组过大
    const CHUNK = 20000;
    let buf = [];
    for (let i = 0; i < n; i++) {
      let row = fmtNum(result.x[i], 3);
      if (includeRaw) row += sep + fmtNum(raw.y[i], 3);
      row += sep + fmtNum(result.y[i], 3);
      if (includeResidual) row += sep + fmtNum(residual[i], 3);
      if (includeTruth && truth) row += sep + fmtNum(truth[i], 3);
      buf.push(row);
      if (buf.length >= CHUNK) { lines.push(buf.join('\n')); buf = []; }
    }
    if (buf.length) lines.push(buf.join('\n'));
    return { content: lines.join('\n') + '\n', columns: head, rows: n };
  }

  /* ---------- 1.2 JSON 导出 ---------- */
  function buildJSON(raw, result, opts) {
    opts = opts || {};
    // 默认字段与 v0.4 完全一致：{x, y, meta}
    const payload = { x: result.x, y: result.y, meta: result.meta || {} };
    const enhanced = opts.includeRaw || opts.includeResidual || opts.includeTruth || opts.includeHeader;
    if (!enhanced) return { content: JSON.stringify(payload, null, 2), rows: result.y.length };

    if (opts.includeRaw) payload.raw = raw.y;
    if (opts.includeResidual) payload.residual = readResidual(raw, result, opts.explain);
    if (opts.includeTruth) {
      const truth = readTruth(raw);
      if (truth) payload.truth = truth;
    }
    if (opts.includeHeader) {
      payload.model = opts.model || null;
      payload.params = opts.params || null;
      payload.metrics = opts.metrics || null;
      payload.exportedAt = opts.exportedAt || R.Utils.now();
      payload.source = (raw.meta && raw.meta.source) || 'unknown';
      payload.truthAvailable = !!readTruth(raw);
    }
    return { content: JSON.stringify(payload, null, 2), rows: result.y.length };
  }

  /* ---------- 1.3 导出摘要文字（显示在 output-stat） ---------- */
  function describeExport(opts) {
    const cols = ['raman_shift'];
    if (opts.includeRaw) cols.push('raw');
    cols.push('intensity');
    if (opts.includeResidual) cols.push('residual');
    if (opts.includeTruth) cols.push('truth');
    return cols.join(' → ');
  }

  /* ============================================================
     二、IO / UI 区
     ============================================================ */
  const Output = {
    init() {
      if (window.SpectralChart) {
        this.chart = new window.SpectralChart('output-chart', {
          height: 190,
          showResidual: true,
          onPick: xw => R.Bus.emit('chart:peak-picked', xw)
        });
        this.residualBtn = this.chart.residualBtn;
      }

      this.downloadBtn = document.getElementById('download-btn');
      this.format = document.getElementById('export-format');
      this.statLine = document.getElementById('output-stat');
      this.injectControls();

      R.Bus.on(R.EVENTS.RESULT_READY, payload => {
        this.lastPayload = payload;
        this.render(payload.raw, payload.result, payload.explain);
        if (this.downloadBtn) this.downloadBtn.disabled = false;
      });

      // 峰表行高亮 → 图上标注
      R.Bus.on('peaks:focus', pos => { if (this.chart) this.chart.setActivePeak(pos); });
      R.Bus.on('peaks:blur', () => { if (this.chart) this.chart.setActivePeak(null); });
      // 图表点击 → 通知峰表
      R.Bus.on('chart:peak-picked', xw => {
        const peaks = R.State.peaks || [];
        if (!peaks.length) return;
        let best = null, bestD = Infinity;
        peaks.forEach(p => { const d = Math.abs(p.x - xw); if (d < bestD) { bestD = d; best = p; } });
        if (best && bestD < 40) R.Bus.emit('peaks:focus', best.x);
        else R.Bus.emit('peaks:blur');
      });

      if (this.downloadBtn) this.downloadBtn.addEventListener('click', () => this.download());
      if (this.format) this.format.addEventListener('change', () => this.refreshStat());
    },

    /* 运行时注入导出选项（不改 index.html，保持 C 只动自己文件的分工） */
    injectControls() {
      if (!this.downloadBtn || document.getElementById('export-opts')) return;
      const host = this.downloadBtn.parentElement;
      const wrap = document.createElement('div');
      wrap.id = 'export-opts';
      wrap.className = 'export-opts';
      wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:6px;font-size:12px;opacity:.9';
      const items = [
        { id: 'export-include-raw', label: '含原始列', title: 'CSV/TXT/JSON 中加入未经去噪的原始强度列' },
        { id: 'export-include-residual', label: '含残差列', title: '加入 raw − denoised 残差列，便于检查残余噪声' },
        { id: 'export-include-truth', label: '含真值列', title: '仅当输入数据附带真值（cleanY，如模拟/示例数据）时可用' },
        { id: 'export-include-header', label: '附指标与参数注释', title: '文件头写入模型、参数、指标；JSON 中补 model/params/metrics' }
      ];
      items.forEach(it => {
        const label = document.createElement('label');
        label.style.cssText = 'display:inline-flex;align-items:center;gap:4px;cursor:pointer';
        label.title = it.title;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.id = it.id;
        cb.addEventListener('change', () => this.refreshStat());
        label.appendChild(cb);
        label.appendChild(document.createTextNode(it.label));
        wrap.appendChild(label);
      });
      if (host) host.appendChild(wrap);
    },

    readOpts() {
      const get = id => {
        const el = document.getElementById(id);
        return !!(el && el.checked);
      };
      return {
        includeRaw: get('export-include-raw'),
        includeResidual: get('export-include-residual'),
        includeTruth: get('export-include-truth'),
        includeHeader: get('export-include-header')
      };
    },

    /* 指标头部注释行 */
    headerLines(raw, metrics) {
      const f = (v, d) => (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 2 : d);
      const modelName = (R.Model && R.Model.getModels && (R.Model.getModels()[R.State.model] || {}).name) || R.State.model || '—';
      const lines = [];
      lines.push('Raman Denoise Export · ' + R.Utils.now());
      lines.push('source: ' + ((raw.meta && raw.meta.source) || 'unknown') + ' · points: ' + raw.y.length);
      lines.push('model: ' + modelName + ' · params: ' + JSON.stringify(R.State.params || {}));
      if (metrics) {
        lines.push('SNR: ' + f(metrics.snrDen, 2) + ' dB (gain ' + (metrics.snrGain >= 0 ? '+' : '') + f(metrics.snrGain, 2) + ' dB)' +
          ' · MSE: ' + f(metrics.mse, 2) + ' · r: ' + f(metrics.corr, 4) + ' · R2: ' + f(metrics.r2, 4) +
          ' · baseline suppress: ' + f(metrics.baselineSuppress, 1) + '%');
        if (metrics.hasReference) lines.push('reference: 内部真值 cleanY 可用 · RMSE(ref): ' + f(metrics.rmseRef, 2));
      }
      lines.push('columns: raman_shift(cmap-1), intensity=denoised');
      return lines;
    },

    render(raw, result, explain) {
      if (this.chart) {
        this.chart.setSeries([
          { name: '原始信号', x: raw.x, y: raw.y, color: '#5b748f', width: 1 },
          { name: '去噪结果', x: result.x, y: result.y, color: '#22d3ee', width: 1.6 }
        ]);
        this.chart.setResidual(readResidual(raw, result, explain)
          ? { x: raw.x, y: readResidual(raw, result, explain) } : null);
      }

      // 指标（统一走 Metrics，口径与 A 的 metrics.js 一致）
      const m = R.Metrics.compute(raw, result);
      R.State.metrics = m;
      R.Bus.emit(R.EVENTS.METRICS_READY, m);

      const fmt = (v, d) => v == null ? '—' : Number(v).toFixed(d == null ? 1 : d);
      const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
      set('metric-snr', fmt(m.snrDen, 1) + ' dB');
      set('metric-snr-gain', (m.snrGain >= 0 ? '+' : '') + fmt(m.snrGain, 1) + ' dB');
      set('metric-mse', fmt(m.mse, 1));
      set('metric-corr', fmt(m.corr, 4));
      set('metric-r2', fmt(m.r2, 4));
      set('metric-baseline', fmt(m.baselineSuppress, 1) + '%');

      // 真值列可用性提示
      const truthCb = document.getElementById('export-include-truth');
      if (truthCb) {
        const has = !!readTruth(raw);
        truthCb.disabled = !has;
        truthCb.parentElement.style.opacity = has ? '1' : '.45';
        truthCb.parentElement.title = has ? '输入数据附带真值 cleanY，可导出比对列' : '当前数据无真值（cleanY），无法导出真值列';
        if (!has) truthCb.checked = false;
      }

      this.refreshStat();
    },

    refreshStat() {
      if (!this.statLine) return;
      const raw = R.State.raw, result = R.State.result;
      if (!raw || !result) return;
      const m = R.State.metrics || {};
      const f = (v, d) => (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d == null ? 1 : d);
      const opts = this.readOpts();
      this.statLine.textContent =
        '噪声 σ：' + f(m.noiseRaw, 1) + ' → ' + f(m.noiseDen, 1) +
        ' · 点数 ' + m.points + (m.hasReference ? ' · 含真值参考' : '') +
        ' · 导出列 ' + describeExport(opts);
    },

    download() {
      const result = R.State.result;
      if (!result) return;
      const payload = this.lastPayload || { raw: R.State.raw, result: result };
      const raw = payload.raw || R.State.raw;
      const explain = payload.explain;
      const fmt = (this.format && this.format.value) || 'csv';
      const opts = this.readOpts();
      const metrics = R.State.metrics || null;

      let out, name, mime;
      if (fmt === 'json') {
        out = buildJSON(raw, result, {
          includeRaw: opts.includeRaw,
          includeResidual: opts.includeResidual,
          includeTruth: opts.includeTruth,
          includeHeader: opts.includeHeader,
          explain: explain,
          metrics: metrics,
          model: R.State.model,
          params: R.State.params
        });
        name = 'raman_denoised_' + stamp() + '.json';
        mime = 'application/json;charset=utf-8';
      } else {
        const sep = fmt === 'csv' ? ',' : '\t';
        out = buildTable(raw, result, {
          sep: sep,
          includeRaw: opts.includeRaw,
          includeResidual: opts.includeResidual,
          includeTruth: opts.includeTruth,
          includeHeader: opts.includeHeader,
          headerLines: opts.includeHeader ? this.headerLines(raw, metrics) : null,
          explain: explain
        });
        name = 'raman_denoised_' + stamp() + (fmt === 'csv' ? '.csv' : '.txt');
        mime = 'text/plain;charset=utf-8';
      }

      R.Utils.download(out.content, name, mime);
      if (this.statLine) {
        this.statLine.textContent = '已导出 ' + name + ' · ' + out.rows + ' 行 · 列：' + describeExport(opts);
      }
    }
  };

  // 暴露纯函数，便于单元测试
  Output.buildTable = buildTable;
  Output.buildJSON = buildJSON;
  Output.readTruth = readTruth;
  Output.readResidual = readResidual;
  Output.stamp = stamp;
  Output.describeExport = describeExport;

  R.register('Output', Output);
})(window.Raman);
