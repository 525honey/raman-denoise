/* ============================================================
   input-module.js · 信号输入端（负责人 C 负责填充）
   ------------------------------------------------------------
   职责：文件拖拽/选择、文本粘贴、格式解析、示例数据、信号预览
   对外接口：Raman.Input.init()
   产出：通过 Raman.EVENTS.SIGNAL_READY 广播光谱对象
   ============================================================ */

(function (R) {
  'use strict';

  const Input = {
    init() {
      this.dropZone = document.getElementById('drop-zone');
      this.fileInput = document.getElementById('file-input');
      this.rawInput  = document.getElementById('raw-input');
      this.stat      = document.getElementById('input-stat');
      this.preview   = document.getElementById('input-preview');
      this.bindEvents();
      this.renderPreview(null);

      // 虚拟仪器采集完成后，自动把读数载入输入端（模拟仪器 → 网站的数据流）
      R.Bus.on(R.EVENTS.SIM_ACQUIRED, spec => {
        this.rawInput.value = this.toText(spec);
        this.emit(spec);
      });
    },

    /* 迷你预览也升级为可缩放的交互图表（hover 可看数值） */
    initChart() {
      if (window.SpectralChart && !this.chart) {
        this.chart = new window.SpectralChart(this.preview, { height: 118, legend: false, xLabel: '', yLabel: '' });
      }
    },

    bindEvents() {
      const self = this;

      document.getElementById('browse-btn').addEventListener('click', e => {
        e.stopPropagation();
        self.fileInput.click();
      });
      this.dropZone.addEventListener('click', () => self.fileInput.click());
      this.dropZone.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); self.fileInput.click(); }
      });

      ['dragenter', 'dragover'].forEach(ev =>
        this.dropZone.addEventListener(ev, e => {
          e.preventDefault(); self.dropZone.classList.add('dragover');
        })
      );
      ['dragleave', 'drop'].forEach(ev =>
        this.dropZone.addEventListener(ev, e => {
          e.preventDefault(); self.dropZone.classList.remove('dragover');
        })
      );
      this.dropZone.addEventListener('drop', e => {
        const files = Array.from(e.dataTransfer.files || []);
        if (files.length > 1) self.readMultiple(files);
        else if (files[0]) self.readFile(files[0]);
      });
      this.fileInput.addEventListener('change', e => {
        const files = Array.from(e.target.files || []);
        if (files.length > 1) self.readMultiple(files);
        else if (files[0]) self.readFile(files[0]);
      });

      let timer;
      this.rawInput.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const spec = R.Utils.parseNumericPairs(self.rawInput.value);
          if (spec) { self.emit(spec); }
          else { self.setStat(self.rawInput.value.trim() ? '格式待确认' : '等待输入'); }
        }, 300);
      });

      document.getElementById('load-demo-btn').addEventListener('click', () => {
        const spec = self.generateDemo();
        self.rawInput.value = self.toText(spec);
        self.emit(spec);
      });
    },

    readFile(file) {
      const reader = new FileReader();
      reader.onload = () => {
        let spec = null;
        try {
          if (file.name.toLowerCase().endsWith('.json')) {
            const obj = JSON.parse(reader.result);
            const x = obj.x || obj.raman_shift || obj.wavenumber;
            const y = obj.y || obj.intensity;
            if (x && y) spec = R.makeSpectrum(x, y, { source: file.name });
          } else {
            spec = R.Utils.parseNumericPairs(reader.result);
            if (spec) spec.meta.source = file.name;
          }
        } catch (err) {
          console.error('[Input] 解析失败:', err);
        }
        if (spec) this.emit(spec);
        else this.setStat('解析失败，请检查格式');
      };
      reader.readAsText(file);
    },

    /* 多文件：全部解析 → 加入批量列表，并把第一条载入当前输入 */
    readMultiple(files) {
      let pending = files.length, first = null, ok = 0;
      files.forEach(file => {
        const reader = new FileReader();
        reader.onload = () => {
          let spec = null;
          try {
            if (file.name.toLowerCase().endsWith('.json')) {
              const obj = JSON.parse(reader.result);
              const x = obj.x || obj.raman_shift || obj.wavenumber;
              const y = obj.y || obj.intensity;
              if (x && y) spec = R.makeSpectrum(x, y, { source: file.name });
            } else {
              spec = R.Utils.parseNumericPairs(reader.result);
              if (spec) spec.meta.source = file.name;
            }
          } catch (err) { console.error('[Input] 解析失败:', err); }
          if (spec) {
            ok++;
            if (!first) first = spec;
            if (R.Batch) R.Batch.addSpectrum(spec, file.name);
          }
          if (--pending === 0) {
            if (first) this.emit(first);
            this.setStat('已导入 ' + ok + '/' + files.length + ' 个文件（' + (ok > 1 ? '已加入批量列表' : '') + '）');
            if (ok > 1 && R.Batch) {
              const hint = document.getElementById('batch-status');
              if (hint) hint.textContent = '批量列表已加入 ' + ok + ' 条光谱，可点「批量处理」';
            }
          }
        };
        reader.readAsText(file);
      });
    },

    emit(spec) {
      R.State.raw = spec;
      this.setStat(spec.meta.points + ' 点 · 已就绪');
      this.renderPreview(spec);
      R.Bus.emit(R.EVENTS.SIGNAL_READY, spec);
    },

    setStat(text) { this.stat.textContent = text; },

    toText(spec) {
      return spec.x.map((v, i) => v.toFixed(2) + '\t' + spec.y[i].toFixed(2)).join('\n');
    },

    /* 生成带高斯峰 + 噪声的示例拉曼光谱 */
    generateDemo() {
      const n = 400, x = [], y = [];
      const peaks = [
        { c: 520, a: 900, w: 6 }, { c: 1000, a: 1400, w: 8 },
        { c: 1580, a: 1800, w: 10 }, { c: 2700, a: 700, w: 14 }
      ];
      for (let i = 0; i < n; i++) {
        const shift = 400 + i * 7;
        let val = 200 + 0.02 * shift;
        peaks.forEach(p => { val += p.a * Math.exp(-Math.pow(shift - p.c, 2) / (2 * p.w * p.w)); });
        val += (Math.random() - 0.5) * 220;
        x.push(shift); y.push(val);
      }
      return R.makeSpectrum(x, y, { source: 'demo' });
    },

    /* 迷你折线预览（升级为可缩放交互图表） */
    renderPreview(spec) {
      if (!spec) {
        this.preview.innerHTML = '<span class="chart-placeholder">信号预览区</span>';
        return;
      }
      if (window.SpectralChart) {
        if (!this.chart) this.initChart();
        this.chart.setSeries([{ name: '输入信号', x: spec.x, y: spec.y, color: '#22d3ee', width: 1.2 }]);
        return;
      }
      const w = 300, h = 96, pad = 6;
      const maxY = Math.max.apply(null, spec.y), minY = Math.min.apply(null, spec.y);
      const range = maxY - minY || 1;
      const step = Math.max(1, Math.floor(spec.x.length / 200));
      let d = '';
      for (let i = 0; i < spec.x.length; i += step) {
        const px = pad + (i / (spec.x.length - 1)) * (w - 2 * pad);
        const py = h - pad - ((spec.y[i] - minY) / range) * (h - 2 * pad);
        d += (d ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1) + ' ';
      }
      this.preview.innerHTML =
        '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
        '<path d="' + d + '" fill="none" stroke="#22d3ee" stroke-width="1"/>' +
        '</svg>';
    }
  };

  R.register('Input', Input);
})(window.Raman);
