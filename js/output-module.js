/* ============================================================
   output-module.js · 结果输出端（负责人 C 负责填充）
   ------------------------------------------------------------
   职责：绘制去噪前后对比、计算评价指标、导出文件
   对外接口：Raman.Output.init()
   监听：Raman.EVENTS.RESULT_READY → 渲染结果
   ============================================================ */

(function (R) {
  'use strict';

  const Output = {
    init() {
      this.chart = document.getElementById('output-chart');
      this.snr = document.getElementById('metric-snr');
      this.mse = document.getElementById('metric-mse');
      this.downloadBtn = document.getElementById('download-btn');
      this.format = document.getElementById('export-format');

      R.Bus.on(R.EVENTS.RESULT_READY, payload => {
        this.render(payload.raw, payload.result);
        this.downloadBtn.disabled = false;
      });

      this.downloadBtn.addEventListener('click', () => this.download());
    },

    render(raw, result) {
      const w = 300, h = 150, pad = 10;
      const all = raw.y.concat(result.y);
      const maxY = Math.max.apply(null, all), minY = Math.min.apply(null, all);
      const range = maxY - minY || 1;
      const step = Math.max(1, Math.floor(raw.x.length / 240));
      const path = (spec, color) => {
        let d = '';
        for (let i = 0; i < spec.x.length; i += step) {
          const px = pad + (i / (spec.x.length - 1)) * (w - 2 * pad);
          const py = h - pad - ((spec.y[i] - minY) / range) * (h - 2 * pad);
          d += (d ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1) + ' ';
        }
        return '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="1.3"/>';
      };
      this.chart.innerHTML =
        '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
        path(raw, '#5b748f') + path(result, '#22d3ee') +
        '</svg>' +
        '<span class="chart-legend"><i style="color:#5b748f">━━ 原始</i><i style="color:#22d3ee">━━ 去噪</i></span>';

      // 评价指标（以原始信号为参考，B/C 可换成更严谨定义）
      let mse = 0, sig = 0;
      for (let i = 0; i < raw.y.length; i++) {
        const d = raw.y[i] - result.y[i];
        mse += d * d; sig += raw.y[i] * raw.y[i];
      }
      mse /= raw.y.length;
      const snr = 10 * Math.log10((sig / raw.y.length) / (mse || 1e-9));
      this.snr.textContent = snr.toFixed(1) + ' dB';
      this.mse.textContent = mse.toFixed(1);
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
