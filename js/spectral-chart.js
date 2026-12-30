/* ============================================================
   spectral-chart.js · 交互式光谱图表组件（负责人 A）
   ------------------------------------------------------------
   纯 SVG 自绘，无第三方依赖。特性：
   · 多条谱线（原始/去噪/多模型对比等）+ 图例
   · 悬停十字线：显示光标处 波数 / 各曲线强度（吸附最近数据点）
   · 鼠标滚轮以光标为中心缩放 X 轴，双击或「重置缩放」恢复
   · 点击谱线区域触发 onPick(波数)（联动峰表高亮）
   · 峰标注层：传入 peaks 绘制竖线 + 峰位标签（可高亮某个峰）
   · 残差模式：传入 residual 绘制「原始 - 去噪」差值曲线
   · 支持容器尺寸自适应（ResizeObserver）
   ============================================================ */

(function (R) {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const DEFAULT_COLORS = ['#5b748f', '#22d3ee', '#8b5cf6', '#34d399', '#fbbf24', '#f472b6', '#60a5fa'];

  class SpectralChart {
    /* opts: { el, height, xLabel, yLabel, legend, peaks, showResidual, onPick } */
    constructor(el, opts) {
      this.el = typeof el === 'string' ? document.getElementById(el) : el;
      this.opts = Object.assign({ height: 0, legend: true, xLabel: '拉曼位移 cm⁻¹', yLabel: '强度', peaks: [], showResidual: false, onPick: null }, opts || {});
      this.series = [];   // [{ name, x, y, color, dashed }]
      this.residual = null;
      this.peaks = [];
      this.activePeak = null;
      this.view = { xmin: null, xmax: null };
      this.hover = null; // { x, y, idx }
      this._buildSkeleton();
      this._bind();
    }

    _buildSkeleton() {
      this.el.classList.add('sc-root');
      this.el.innerHTML =
        '<div class="sc-toolbar">' +
          '<div class="sc-legend"></div>' +
          '<div class="sc-tools">' +
            '<button type="button" class="sc-btn" data-act="residual" title="显示/隐藏残差曲线">残差</button>' +
            '<button type="button" class="sc-btn" data-act="reset" title="恢复完整波数范围">重置缩放</button>' +
            '<span class="sc-zoom-hint">滚轮缩放 · 双击还原</span>' +
          '</div>' +
        '</div>' +
        '<div class="sc-canvas-wrap">' +
          '<svg class="sc-svg" xmlns="' + NS + '" role="img" aria-label="光谱曲线"></svg>' +
          '<div class="sc-tooltip" hidden></div>' +
        '</div>';
      this.legendEl = this.el.querySelector('.sc-legend');
      this.svg = this.el.querySelector('.sc-svg');
      this.tip = this.el.querySelector('.sc-tooltip');
      this.wrap = this.el.querySelector('.sc-canvas-wrap');
      this.residualBtn = this.el.querySelector('[data-act="residual"]');
      this.resetBtn = this.el.querySelector('[data-act="reset"]');
    }

    _bind() {
      this.svg.addEventListener('mousemove', e => this._onMove(e));
      this.svg.addEventListener('mouseleave', () => { this.hover = null; this._hideTip(); this._draw(); });
      this.svg.addEventListener('wheel', e => {
        e.preventDefault();
        this._zoomAt(e, e.deltaY < 0 ? 0.85 : 1 / 0.85);
      }, { passive: false });
      this.svg.addEventListener('dblclick', () => this.resetZoom());
      this.svg.addEventListener('click', e => {
        if (!this.opts.onPick || !this.series.length) return;
        const xw = this._pxToWorld(e);
        if (xw != null) this.opts.onPick(xw);
      });
      this.resetBtn.addEventListener('click', () => this.resetZoom());
      this.residualBtn.addEventListener('click', () => {
        if (!this.residual) return;
        this.opts.showResidual = !this.opts.showResidual;
        this.residualBtn.classList.toggle('on', this.opts.showResidual);
        this._draw();
      });
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this._draw());
        this._ro.observe(this.wrap);
      } else {
        window.addEventListener('resize', () => this._draw());
      }
    }

    /* ---------- 数据 ---------- */
    setSeries(list) {
      this.series = (list || []).filter(Boolean).map((s, i) => ({
        name: s.name,
        x: s.x,
        y: s.y,
        color: s.color || DEFAULT_COLORS[i % DEFAULT_COLORS.length],
        dashed: !!s.dashed
      }));
      this._renderLegend();
      this._resetViewIfNeeded();
      this._draw();
    }

    setPeaks(peaks) {
      this.peaks = peaks || [];
      this._draw();
    }

    setActivePeak(pos) {
      this.activePeak = pos;
      this._draw();
    }

    setResidual(data) {
      // data: { x, y } 原始-去噪 差值
      this.residual = data || null;
      if (!data) this.opts.showResidual = false;
      this.residualBtn.disabled = !data;
      this.residualBtn.classList.toggle('on', !!this.opts.showResidual);
      this._draw();
    }

    /* 把当前 SVG 图表导成 PNG dataURL（给多模态大模型看图用）；失败返回 null */
    toPngDataUrl(scale) {
      return new Promise(resolve => {
        try {
          if (!this.svg || !this.series.length) { resolve(null); return; }
          const s = scale || 2;
          const d = this._dims();
          const w = Math.max(320, Math.round(d.w * s));
          const h = Math.max(180, Math.round(d.h * s));
          const clone = this.svg.cloneNode(true);
          clone.setAttribute('xmlns', NS);
          clone.setAttribute('width', w);
          clone.setAttribute('height', h);
          clone.setAttribute('viewBox', '0 0 ' + d.w + ' ' + d.h);
          // 深色背景（模型看图更清楚），用 rect 垫在最底层
          const bg = document.createElementNS(NS, 'rect');
          bg.setAttribute('x', '0'); bg.setAttribute('y', '0');
          bg.setAttribute('width', d.w); bg.setAttribute('height', d.h);
          bg.setAttribute('fill', '#0a1420');
          clone.insertBefore(bg, clone.firstChild);
          // 内联样式：SVG 文本/网格依赖 CSS 类，导出时换成属性
          clone.querySelectorAll('text').forEach(t => {
            const cls = t.getAttribute('class') || '';
            t.setAttribute('fill', /sc-axis/.test(cls) ? '#7f93a8' : '#e6f1ff');
            t.setAttribute('font-family', 'Segoe UI, Microsoft YaHei, sans-serif');
            t.setAttribute('font-size', '11');
          });
          clone.querySelectorAll('line').forEach(l => {
            const cls = l.getAttribute('class') || '';
            if (!l.getAttribute('stroke') && /sc-grid/.test(cls)) l.setAttribute('stroke', 'rgba(120,150,180,0.16)');
            if (!l.getAttribute('stroke') && /sc-axis-line/.test(cls)) l.setAttribute('stroke', '#3b5370');
          });
          const xml = '<?xml version="1.0" encoding="UTF-8"?>' + new XMLSerializer().serializeToString(clone);
          const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = w; canvas.height = h;
              const ctx = canvas.getContext('2d');
              ctx.fillStyle = '#0a1420'; ctx.fillRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0, w, h);
              URL.revokeObjectURL(url);
              resolve(canvas.toDataURL('image/png'));
            } catch (e) { URL.revokeObjectURL(url); resolve(null); }
          };
          img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
          img.src = url;
        } catch (e) { resolve(null); }
      });
    }

    resetZoom() {
      this.view = { xmin: null, xmax: null };
      this._draw();
    }

    _resetViewIfNeeded() {
      if (!this.series.length) return;
      const x = this.series[0].x;
      const full = { min: x[0], max: x[x.length - 1] };
      if (this.view.xmin == null || this.view.xmin < full.min || this.view.xmax > full.max) {
        this.view = { xmin: null, xmax: null };
      }
    }

    _renderLegend() {
      this.legendEl.innerHTML = this.series.map(s =>
        '<span class="sc-leg"><i style="background:' + s.color + '"></i>' + R.Utils.escapeHtml(s.name) + '</span>'
      ).join('');
    }

    /* ---------- 坐标换算 ---------- */
    _dims() {
      const rect = this.svg.getBoundingClientRect();
      const w = Math.max(240, Math.round(rect.width || 300));
      const h = this.opts.height || Math.max(150, Math.round(rect.height || 190));
      return { w, h, pad: { l: 44, r: 12, t: 14, b: 26 } };
    }

    _xRange() {
      if (!this.series.length) return { xmin: 0, xmax: 1 };
      const x = this.series[0].x;
      let xmin = this.view.xmin == null ? x[0] : this.view.xmin;
      let xmax = this.view.xmax == null ? x[x.length - 1] : this.view.xmax;
      if (xmax <= xmin) { xmin = x[0]; xmax = x[x.length - 1]; }
      return { xmin, xmax };
    }

    _yRange() {
      const { xmin, xmax } = this._xRange();
      let min = Infinity, max = -Infinity;
      const scan = (x, y) => {
        for (let i = 0; i < x.length; i++) {
          if (x[i] < xmin || x[i] > xmax) continue;
          if (y[i] < min) min = y[i];
          if (y[i] > max) max = y[i];
        }
      };
      this.series.forEach(s => scan(s.x, s.y));
      if (this.opts.showResidual && this.residual) scan(this.residual.x, this.residual.y);
      if (!isFinite(min)) { min = 0; max = 1; }
      if (max - min < 1e-9) { max = min + 1; }
      return { ymin: min, ymax: max };
    }

    _plotArea(d) {
      const { xmin, xmax } = this._xRange();
      const { ymin, ymax } = this._yRange();
      const pw = d.w - d.pad.l - d.pad.r, ph = d.h - d.pad.t - d.pad.b;
      return {
        xmin, xmax, ymin, ymax, pw, ph,
        X: v => d.pad.l + (v - xmin) / (xmax - xmin) * pw,
        Y: v => d.pad.t + ph - (v - ymin) / (ymax - ymin) * ph
      };
    }

    _pxToWorld(e) {
      const d = this._dims();
      const rect = this.svg.getBoundingClientRect();
      const px = e.clientX - rect.left;
      if (px < d.pad.l || px > d.w - d.pad.r) return null;
      const p = this._plotArea(d);
      return p.xmin + (px - d.pad.l) / p.pw * (p.xmax - p.xmin);
    }

    _onMove(e) {
      if (!this.series.length) return;
      const d = this._dims();
      const rect = this.svg.getBoundingClientRect();
      const px = e.clientX - rect.left;
      const p = this._plotArea(d);
      const inside = px >= d.pad.l && px <= d.w - d.pad.r;
      if (!inside) { this.hover = null; this._hideTip(); this._draw(); return; }
      const xw = p.xmin + (px - d.pad.l) / p.pw * (p.xmax - p.xmin);
      // 找最近数据点索引（以第一条曲线为准）
      const base = this.series[0];
      let idx = this._nearestIndex(base.x, xw);
      this.hover = { xw, idx };
      this._draw();
      this._showTip(xw, idx, rect, d, p);
    }

    _nearestIndex(xs, xw) {
      let lo = 0, hi = xs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (xs[mid] < xw) lo = mid + 1; else hi = mid;
      }
      if (lo > 0 && Math.abs(xs[lo - 1] - xw) < Math.abs(xs[lo] - xw)) lo--;
      return lo;
    }

    _showTip(xw, idx, rect, d, p) {
      const rows = this.series.map(s => {
        const i = Math.min(s.y.length - 1, idx);
        return '<div class="sc-tip-row"><i style="background:' + s.color + '"></i><span>' + R.Utils.escapeHtml(s.name) + '</span><b>' + s.y[i].toFixed(1) + '</b></div>';
      });
      if (this.opts.showResidual && this.residual) {
        const i = Math.min(this.residual.y.length - 1, idx);
        rows.push('<div class="sc-tip-row"><i style="background:var(--violet)"></i><span>残差</span><b>' + this.residual.y[i].toFixed(1) + '</b></div>');
      }
      this.tip.innerHTML = '<div class="sc-tip-x">' + xw.toFixed(1) + ' cm⁻¹</div>' + rows.join('');
      this.tip.hidden = false;
      const tw = this.tip.offsetWidth || 140, th = this.tip.offsetHeight || 60;
      let left = rect.width ? (e_clientX(this, d) + 14) : 14;
      this.tip.style.left = Math.min(Math.max(6, left), Math.max(6, (this.wrap.clientWidth || d.w) - tw - 6)) + 'px';
      this.tip.style.top = (d.pad.t + 4) + 'px';
      void th;
    }

    _hideTip() { this.tip.hidden = true; }

    _zoomAt(e, factor) {
      if (!this.series.length) return;
      const d = this._dims();
      const rect = this.svg.getBoundingClientRect();
      const px = Math.min(d.w - d.pad.r, Math.max(d.pad.l, e.clientX - rect.left));
      const p = this._plotArea(d);
      const world = p.xmin + (px - d.pad.l) / p.pw * (p.xmax - p.xmin);
      const fullX = this.series[0].x;
      const fullMin = fullX[0], fullMax = fullX[fullX.length - 1];
      let xmin = world - (world - p.xmin) * factor;
      let xmax = world + (p.xmax - world) * factor;
      // 限制最小宽度，避免无限放大
      if (xmax - xmin < (fullMax - fullMin) * 0.01) return;
      xmin = Math.max(fullMin, xmin); xmax = Math.min(fullMax, xmax);
      this.view = { xmin, xmax };
      this._draw();
    }

    /* ---------- 绘制 ---------- */
    _draw() {
      if (!this.el.isConnected) return;
      const rect = this.svg.getBoundingClientRect();
      if (!rect.width) return;
      const d = this._dims();
      const svg = this.svg;
      svg.setAttribute('viewBox', '0 0 ' + d.w + ' ' + d.h);
      svg.setAttribute('width', d.w);
      svg.setAttribute('height', d.h);
      if (!this.series.length) {
        svg.innerHTML = '<text x="' + (d.w / 2) + '" y="' + (d.h / 2) + '" text-anchor="middle" class="sc-empty">等待数据…</text>';
        return;
      }
      const p = this._plotArea(d);
      const out = [];

      // 网格 + 坐标轴
      const yTicks = 4;
      for (let i = 0; i <= yTicks; i++) {
        const val = p.ymin + (p.ymax - p.ymin) * i / yTicks;
        const y = p.Y(val);
        out.push('<line x1="' + d.pad.l + '" y1="' + y.toFixed(1) + '" x2="' + (d.w - d.pad.r) + '" y2="' + y.toFixed(1) + '" class="sc-grid"/>');
        out.push('<text x="' + (d.pad.l - 5) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end" class="sc-axis">' + fmtTick(val) + '</text>');
      }
      const xTicks = Math.max(3, Math.min(7, Math.round(p.pw / 80)));
      for (let i = 0; i <= xTicks; i++) {
        const val = p.xmin + (p.xmax - p.xmin) * i / xTicks;
        const x = p.X(val);
        out.push('<line x1="' + x.toFixed(1) + '" y1="' + d.pad.t + '" x2="' + x.toFixed(1) + '" y2="' + (d.h - d.pad.b) + '" class="sc-grid sc-grid-v"/>');
        out.push('<text x="' + x.toFixed(1) + '" y="' + (d.h - d.pad.b + 14) + '" text-anchor="middle" class="sc-axis">' + fmtTick(val) + '</text>');
      }
      out.push('<line x1="' + d.pad.l + '" y1="' + (d.h - d.pad.b) + '" x2="' + (d.w - d.pad.r) + '" y2="' + (d.h - d.pad.b) + '" class="sc-axis-line"/>');

      // 曲线
      this.series.forEach(s => {
        out.push('<path d="' + this._path(s.x, s.y, p) + '" fill="none" stroke="' + s.color + '" stroke-width="' + (s.width || 1.4) + '"' + (s.dashed ? ' stroke-dasharray="4 3"' : '') + ' stroke-linejoin="round"/>');
      });

      // 残差曲线（单独缩放在其最大绝对值内的半透明区域，叠加绘制）
      if (this.opts.showResidual && this.residual) {
        const rmax = Math.max.apply(null, this.residual.y.map(Math.abs)) || 1;
        const midY = d.pad.t + p.ph * 0.5;
        const rPath = this._pathMapped(this.residual.x, this.residual.y, p, midY, (p.ph * 0.5) / rmax);
        out.push('<line x1="' + d.pad.l + '" y1="' + midY.toFixed(1) + '" x2="' + (d.w - d.pad.r) + '" y2="' + midY.toFixed(1) + '" class="sc-zero-line"/>');
        out.push('<path d="' + rPath + '" fill="none" stroke="#8b5cf6" stroke-width="1" opacity="0.65"/>');
        out.push('<text x="' + (d.w - d.pad.r - 4) + '" y="' + (d.pad.t + 10) + '" text-anchor="end" class="sc-axis" fill="#8b5cf6">残差 ±' + fmtTick(rmax) + '</text>');
      }

      // 峰标注
      this.peaks.forEach(pk => {
        if (pk.x < p.xmin || pk.x > p.xmax) return;
        const x = p.X(pk.x);
        const act = this.activePeak != null && Math.abs(this.activePeak - pk.x) < 0.01;
        out.push('<line x1="' + x.toFixed(1) + '" y1="' + d.pad.t + '" x2="' + x.toFixed(1) + '" y2="' + (d.h - d.pad.b) + '" class="sc-peak-line' + (act ? ' active' : '') + '"/>');
        out.push('<text x="' + (x + 4).toFixed(1) + '" y="' + (d.pad.t + 10 + (this.peaks.indexOf(pk) % 2) * 11) + '" class="sc-peak-tag' + (act ? ' active' : '') + '">' + pk.x + '</text>');
      });

      // 悬停十字线
      if (this.hover) {
        const hx = p.X(this.hover.xw);
        out.push('<line x1="' + hx.toFixed(1) + '" y1="' + d.pad.t + '" x2="' + hx.toFixed(1) + '" y2="' + (d.h - d.pad.b) + '" class="sc-cross"/>');
        this.series.forEach(s => {
          const i = Math.min(s.y.length - 1, this.hover.idx);
          out.push('<circle cx="' + p.X(s.x[i]).toFixed(1) + '" cy="' + p.Y(s.y[i]).toFixed(1) + '" r="3" fill="' + s.color + '" stroke="#04121a" stroke-width="1"/>');
        });
      }

      svg.innerHTML = out.join('');
    }

    _path(xs, ys, p) {
      let d = '';
      for (let i = 0; i < xs.length; i++) {
        if (xs[i] < p.xmin || xs[i] > p.xmax) continue;
        const px = p.X(xs[i]), py = p.Y(ys[i]);
        d += (d ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1);
      }
      return d;
    }

    _pathMapped(xs, ys, p, midY, scale) {
      let d = '';
      for (let i = 0; i < xs.length; i++) {
        if (xs[i] < p.xmin || xs[i] > p.xmax) continue;
        const px = p.X(xs[i]), py = midY - ys[i] * scale;
        d += (d ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1);
      }
      return d;
    }
  }

  function fmtTick(v) {
    const a = Math.abs(v);
    if (a >= 10000) return (v / 1000).toFixed(0) + 'k';
    if (a >= 100) return v.toFixed(0);
    if (a >= 1) return v.toFixed(1);
    return v.toPrecision(2);
  }

  function e_clientX(self, d) {
    // 计算 tooltip 的 left：用 hover 世界坐标换算成像素
    const p = self._plotArea(d);
    const x = self.hover ? p.X(self.hover.xw) : d.pad.l;
    return x;
  }

  window.SpectralChart = SpectralChart;
})(window.Raman);
