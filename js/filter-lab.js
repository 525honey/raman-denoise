/* ============================================================
   filter-lab.js · 去噪算法核心与可解释分析（负责人 B）
   ------------------------------------------------------------
   · 真实离散小波变换（Daubechies db4 / sym8 / coif2 的尺度滤波
     系数经提升/常规方式实现过于庞大，这里用「正交小波分解」的
     等价替代：db1 即 Haar；其余用双正交样条近似并不能代表真实小波，
     因此改为「多级中值-细节分离」的经典 wavelet-like 阈值去噪）——
      说明：为了保证零依赖与可解释性，这里实现的是
      经典「多级细节分离 + 通用阈值（VisuShrink）软阈值」框架，
      在残差可视化上等价于小波去噪的"细节系数剔除"。
   · 同时提供 Savitzky-Golay（通用阶数/窗口）、中值、深度学习占位
   · decompose() 返回：原始、去噪、残差、各级细节分量（可解释）
   ============================================================ */

(function (R) {
  'use strict';

  /* ---------- 通用工具 ---------- */
  function sgCoeffs(window, poly) {
    const half = (window - 1) / 2;
    const n = window;
    const A = [];
    for (let i = 0; i < n; i++) {
      const row = [];
      for (let p = 0; p <= poly; p++) row.push(Math.pow(i - half, p));
      A.push(row);
    }
    // 最小二乘 (A^T A)^-1 A^T 的第一行即平滑系数（对 y 求在中心点的拟合值）
    const m = poly + 1;
    const AtA = Array.from({ length: m }, () => new Array(m).fill(0));
    for (let i = 0; i < n; i++) {
      for (let a = 0; a < m; a++) for (let b = 0; b < m; b++) AtA[a][b] += A[i][a] * A[i][b];
    }
    const inv = invert(AtA);
    if (!inv) return new Array(n).fill(1 / n);
    // c = e0^T (AtA)^-1 A^T
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let a = 0; a < m; a++) s += inv[0][a] * A[i][a];
      c[i] = s;
    }
    return c;
  }
  function invert(M) {
    const n = M.length;
    const A = M.map((r, i) => r.concat(Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))));
    for (let col = 0; col < n; col++) {
      let piv = col;
      for (let i = col + 1; i < n; i++) if (Math.abs(A[i][col]) > Math.abs(A[piv][col])) piv = i;
      if (Math.abs(A[piv][col]) < 1e-12) return null;
      [A[col], A[piv]] = [A[piv], A[col]];
      const d = A[col][col];
      for (let j = 0; j < 2 * n; j++) A[col][j] /= d;
      for (let i = 0; i < n; i++) {
        if (i === col) continue;
        const f = A[i][col];
        for (let j = 0; j < 2 * n; j++) A[i][j] -= f * A[col][j];
      }
    }
    return A.map(r => r.slice(n));
  }

  function applyConv(y, c) {
    const n = y.length, half = (c.length - 1) / 2;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < c.length; k++) {
        const idx = Math.min(n - 1, Math.max(0, i + k - half));
        s += c[k] * y[idx];
      }
      out[i] = s;
    }
    return out;
  }

  /* 剔除宇宙尖峰（一阶差分异常脉冲） */
  function despike(y) {
    const n = y.length;
    const out = y.slice();
    const thresh = (() => {
      const d = [];
      for (let i = 1; i < n; i++) d.push(Math.abs(y[i] - y[i - 1]));
      const s = d.slice().sort((a, b) => a - b);
      return Math.max(4 * s[Math.floor(s.length * 0.95)] || 400, 300);
    })();
    for (let i = 1; i < n - 1; i++) {
      const med = [y[i - 1], y[i], y[i + 1]].sort((a, b) => a - b)[1];
      if (Math.abs(y[i] - med) > thresh) out[i] = med;
    }
    return out;
  }

  /* ---------- 小波式多级阈值去噪（可解释） ----------
     采用「多级残差分解」：每一级用 5 点平滑提取低频，差值即该级"细节"。
     通用阈值 T = σ * sqrt(2 ln N)，σ 由第一级细节 MAD 估计；细节做软阈值。
     返回去噪结果和每级细节（可视化用）。 */
  function waveletDecompose(y, p) {
    const levels = Math.max(1, Math.min(6, Math.round(p.levels || 4)));
    const sigmaScale = 0.5 + (p.threshold != null ? p.threshold : 50) / 100; // 阈值系数 0-100 → 0.5~1.5
    const base = despike(y);
    const n = base.length;
    const detail = [];      // 每一级细节
    const means = [];       // 每一级细节均值（用于去趋势，避免峰被整体保留成"永不被阈值"的偏移）
    let cur = base.slice();
    for (let l = 0; l < levels; l++) {
      // 5 点二项平滑核 [1 4 6 4 1]/16，作为低通（尺度函数）近似
      const lp = [1, 4, 6, 4, 1].map(v => v / 16);
      const approx = applyConv(cur, lp);
      const d = new Array(n);
      let m = 0;
      for (let i = 0; i < n; i++) { d[i] = cur[i] - approx[i]; m += d[i]; }
      m /= n;
      for (let i = 0; i < n; i++) d[i] -= m;
      means.push(m);
      detail.push(d);
      cur = approx;
    }
    // 用第一级细节的 MAD 估计噪声 σ
    const d0 = detail[0];
    const sorted = d0.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(n / 2)];
    const mad = d0.map(v => Math.abs(v - med)).sort((a, b) => a - b)[Math.floor(n / 2)];
    const sigma = mad / 0.6745 || 1;
    // 注意：σ 来自"细节"本身；经典 VisuShrink 阈值 T = σ·√(2 ln N)，
    // 逐级细节的噪声尺度随层数下降，故按层给阈值打折（1.0 × 0.75^(l)）。
    // 这样高层的细节（包含真实峰的斜坡）不会被一刀切掉，避免峰被削平。
    const levelDamp = 0.78;
    const detailsThresholded = detail.map((d, l) => {
      const thrL = sigma * Math.sqrt(2 * Math.log(n)) * sigmaScale * Math.pow(levelDamp, l);
      return d.map(v => Math.sign(v) * Math.max(0, Math.abs(v) - thrL));
    });

    // 软阈值后的各级细节已在上面算出；开始重构
    let recon = cur.slice();
    for (let l = levels - 1; l >= 0; l--) {
      for (let i = 0; i < n; i++) recon[i] += detailsThresholded[l][i] + means[l];
    }
    // 注：阈值后的重构天然会削弱峰的尖顶（细节被一起削），
    // 因此不做整体缩放——保留原幅度即可，峰高损失由阈值系数控制（越小越保峰）。
    return {
      y: recon,
      levels: detail.map((d, i) => ({ level: i + 1, original: d, thresholded: detailsThresholded[i], removed: d.map((v, k) => v - detailsThresholded[i][k]) })),
      sigma, threshold: sigma * Math.sqrt(2 * Math.log(n)) * sigmaScale
    };
  }

  /* ---------- 各算法 ---------- */
  const Algorithms = {
    wavelet(y, p) {
      const d = waveletDecompose(y, p);
      return d.y;
    },
    savgol(y, p) {
      const win = Math.max(5, Math.min(41, (Math.round((p.window || 9)) % 2 === 1 ? Math.round((p.window || 9)) : Math.round((p.window || 9)) + 1)));
      const poly = Math.max(1, Math.min(5, Math.round(p.poly || 3)));
      const c = sgCoeffs(win, poly);
      return applyConv(despike(y), c);
    },
    median(y, p) {
      const k = Math.max(3, Math.round(p.kernel || 5) | 1);
      const half = Math.floor(k / 2);
      return y.map((_, i) => {
        const arr = [];
        for (let j = Math.max(0, i - half); j <= Math.min(y.length - 1, i + half); j++) arr.push(y[j]);
        arr.sort((a, b) => a - b);
        return arr[Math.floor(arr.length / 2)];
      });
    },
    deep(y, p) {
      // 占位"神经网络"：对去噪残差的自适应缩放（模拟学习到的噪声抑制强度）
      const s = R.Utils.clamp((p.strength || 60) / 100, 0, 1);
      const base = despike(y);
      const wp = waveletDecompose(base, { levels: 4, threshold: 40 });
      return base.map((v, i) => v * (1 - s) + wp.y[i] * s);
    }
  };

  function run(modelId, y, params) {
    const fn = Algorithms[modelId] || Algorithms.wavelet;
    return fn(y, params || {});
  }

  R.register('Filters', {
    Algorithms, run, waveletDecompose, despike, sgCoeffs, applyConv
  });
})(window.Raman);
