/* ============================================================
   output-module.js · 结果输出端（负责人 C 负责填充）
   ------------------------------------------------------------
   职责：绘制交互式去噪前后对比图（悬停/缩放/峰标注/残差）、
         计算评价指标、导出结果文件
   对外接口：Raman.Output.init()
   监听：RESULT_READY → 渲染曲线与指标
   ============================================================ */

(function (R) {
  'use strict';

  const Output = {
    init() {
      this.chart = new window.SpectralChart('output-chart', {
        height: 190,
        showResidual: true,
        onPick: xw => R.Bus.emit('chart:peak-picked', xw)
      });
      this.residualBtn = this.chart.residualBtn;

      this.downloadBtn = document.getElementById('download-btn');
      this.format = document.getElementById('export-format');
      this.statLine = document.getElementById('output-stat');

      R.Bus.on(R.EVENTS.RESULT_READY, payload => {
        this.render(payload.raw, payload.result, payload.explain);
        this.downloadBtn.disabled = false;
      });

      // 峰表行高亮 → 图上标注
      R.Bus.on('peaks:focus', pos => this.chart.setActivePeak(pos));
      R.Bus.on('peaks:blur', () => this.chart.setActivePeak(null));
      // 图表点击 → 通知峰表
      R.Bus.on('chart:peak-picked', xw => {
        const peaks = R.State.peaks || [];
        if (!peaks.length) return;
        let best = null, bestD = Infinity;
        peaks.forEach(p => { const d = Math.abs(p.x - xw); if (d < bestD) { bestD = d; best = p; } });
        if (best && bestD < 40) R.Bus.emit('peaks:focus', best.x);
        else R.Bus.emit('peaks:blur');
      });

      this.downloadBtn.addEventListener('click', () => this.download());
    },

    render(raw, result, explain) {
      // 曲线：原始（灰） + 去噪（青）；如有残差则传入残差
      this.chart.setSeries([
        { name: '原始信号', x: raw.x, y: raw.y, color: '#5b748f', width: 1 },
        { name: '去噪结果', x: result.x, y: result.y, color: '#22d3ee', width: 1.6 }
      ]);
      const residual = explain && explain.residual
        ? explain.residual
        : { x: raw.x, y: raw.y.map((v, i) => v - result.y[i]) };
      this.chart.setResidual(residual);

      // 指标（统一走 Metrics）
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
      if (this.statLine) {
        this.statLine.textContent =
          '噪声 σ：' + fmt(m.noiseRaw, 1) + ' → ' + fmt(m.noiseDen, 1) +
          ' · 点数 ' + m.points + (m.hasReference ? ' · 含真值参考' : '');
      }
    },

    download() {
      const result = R.State.result;
      if (!result) return;
      const fmt = this.format.value;
      const name = 'raman_denoised.' + fmt;
      let content = '';
      if (fmt === 'json') {
        content = JSON.stringify({ x: result.x, y: result.y, meta: result.meta }, null, 2);
      } else {
        const sep = fmt === 'csv' ? ',' : '\t';
        content = ['raman_shift' + sep + 'intensity'].concat(
          result.x.map((v, i) => v.toFixed(3) + sep + result.y[i].toFixed(3))
        ).join('\n');
      }
      R.Utils.download(content, name, fmt === 'json' ? 'application/json' : 'text/plain;charset=utf-8');
    }
  };

  R.register('Output', Output);
})(window.Raman);
