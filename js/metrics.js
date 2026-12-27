/* ============================================================
   metrics.js · 去噪质量评价指标（负责人 C / A 共享工具）
   ------------------------------------------------------------
   纯函数库：SNR / 噪声估计 / 基线 / RMSE / 相关系数 / 峰位漂移
   另提供与模拟「真值」比对的峰检测器，用于残余噪声评价。
   ============================================================ */

(function (R) {
  'use strict';

  function mean(arr) {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return arr.length ? s / arr.length : 0;
  }
  function std(arr) {
    if (arr.length < 2) return 0;
    const m = mean(arr);
    let s = 0;
    for (let i = 0; i < arr.length; i++) { const d = arr[i] - m; s += d * d; }
    return Math.sqrt(s / arr.length);
  }
  /* 一阶差分 MAD 估计噪声（去趋势，不受宽峰与荧光影响） */
  function estimateNoise(y) {
    const d = new Array(y.length - 1);
    for (let i = 1; i < y.length; i++) d[i - 1] = y[i] - y[i - 1];
    const sorted = d.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] || 0;
    const abs = d.map(v => Math.abs(v - med)).sort((a, b) => a - b);
    const mad = abs[Math.floor(abs.length / 2)] || 0;
    return mad / 0.6745 / Math.SQRT2;
  }
  /* 分箱低分位数基线：返回基线数组 */
  function baseline(y, bins) {
    const n = y.length;
    bins = bins || Math.min(40, Math.max(12, Math.floor(n / 15)));
    const anchors = [];
    for (let b = 0; b < bins; b++) {
      const s = Math.floor(b * n / bins);
      const e = Math.max(s + 1, Math.floor((b + 1) * n / bins));
      const seg = y.slice(s, e).sort((a, c) => a - c);
      anchors.push(seg[Math.floor(seg.length * 0.12)]);
    }
    const base = new Array(n);
    for (let i = 0; i < n; i++) {
      const pos = i / (n - 1) * (bins - 1);
      const k = Math.min(bins - 2, Math.floor(pos));
      base[i] = anchors[k] * (1 - (pos - k)) + anchors[k + 1] * (pos - k);
    }
    return base;
  }
  /* 峰列表（高度够大的局部极大）用于估计残余噪声：没被识别为峰的波动 */
  function residualNoise(y) {
    const n = y.length;
    const base = baseline(y);
    const d = new Array(n);
    for (let i = 1; i < n; i++) d[i] = (y[i] - base[i]) - (y[i - 1] - base[i - 1]);
    // 先找到所有局部极大附近 ±2 点，排除后估噪声
    const mask = new Array(n).fill(true);
    const maxSurf = Math.max.apply(null, y.map((v, i) => v - base[i]));
    for (let i = 2; i < n - 2; i++) {
      const a = y[i] - base[i];
      if (a > maxSurf * 0.08 && a >= y[i - 1] - base[i - 1] && a > y[i + 1] - base[i + 1]) {
        for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 3); j++) mask[j] = false;
      }
    }
    const diffs = [];
    for (let i = 1; i < n; i++) if (mask[i] && mask[i - 1]) diffs.push(d[i]);
    if (diffs.length < 8) {
      return estimateNoise(y);
    }
    const sorted = diffs.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] || 0;
    const abs = diffs.map(v => Math.abs(v - med)).sort((a, b) => a - b);
    const mad = abs[Math.floor(abs.length / 2)] || 0;
    return mad / 0.6745 / Math.SQRT2;
  }

  /* 主入口：计算一条去噪结果与原始信号的完整指标 */
  function compute(raw, den) {
    const n = raw.y.length;
    const refY = raw.meta && Array.isArray(raw.meta.cleanY) ? raw.meta.cleanY : null;
    let ae = 0, se = 0;
    for (let i = 0; i < n; i++) { const e = den.y[i] - raw.y[i]; ae += Math.abs(e); se += e * e; }
    const mse = se / n, mae = ae / n;

    // 拟合优度 R² / 相关：优先对真值参考（若模拟数据带 cleanY），否则对原始噪声信号
    const cmpY = refY && refY.length === n ? refY : raw.y;
    const md0 = mean(den.y);
    const mc = mean(cmpY);
    let sst = 0;
    for (let i = 0; i < n; i++) { const d = cmpY[i] - mc; sst += d * d; }
    let r2 = 1, corr = 1;
    {
      let sev = 0, cov = 0, vc = 0, vd = 0;
      for (let i = 0; i < n; i++) {
        const e = den.y[i] - cmpY[i]; sev += e * e;
        const dr = cmpY[i] - mc, dd = den.y[i] - md0;
        cov += dr * dd; vc += dr * dr; vd += dd * dd;
      }
      r2 = sst > 1e-12 ? 1 - sev / sst : 1;
      corr = (vc > 1e-12 && vd > 1e-12) ? cov / Math.sqrt(vc * vd) : 1;
    }

    // 噪声与信噪比（去趋势差分 MAD，抗峰干扰）
    const noiseRaw = estimateNoise(raw.y);
    const noiseDen = residualNoise(den.y);
    // SNR：以去噪信号峰峰值 / 噪声 σ（峰信号有效高度按去噪后的 99 分位 - 基线中位）
    const base = baseline(den.y);
    const surf = den.y.map((v, i) => v - base[i]);
    const peakSig = Math.max.apply(null, surf);
    const sigLevel = peakSig > 0 ? peakSig : std(den.y);
    const snrRaw = 20 * Math.log10((sigLevel || 1) / Math.max(noiseRaw, 1e-9));
    const snrDen = 20 * Math.log10((sigLevel || 1) / Math.max(noiseDen, 1e-9));
    const snrGain = snrDen - snrRaw;

    // 基线抑制率：以「原始信号基线离散度（相对于总幅度的起伏）」的降低来度量
    // 采用基线方差，避免基线整体下移造成的 ">0 放大" 假象：
    //   suppress = 1 - (去噪结果对基线的残差 RMS) / (原始对基线的残差 RMS)
    // 如果去噪把噪声与基线抬升一起压平，比值应显著 < 1
    const baseRawArr = baseline(raw.y);
    const residRaw = raw.y.map((v, i) => v - baseRawArr[i]);
    const rmsRaw = Math.sqrt(mean(residRaw.map(v => v * v)));
    const rmsDen = Math.sqrt(mean(surf.map(v => v * v)));
    const baselineSuppress = rmsRaw > 1e-9 ? R.Utils.clamp((1 - rmsDen / rmsRaw) * 100, -999, 100) : 0;

    // 与真值 / 参考比对
    let rmseRef = null, corrRef = null, snrGainTrue = null;
    if (refY && refY.length === n) {
      let e2 = 0;
      for (let i = 0; i < n; i++) { const e = den.y[i] - refY[i]; e2 += e * e; }
      rmseRef = Math.sqrt(e2 / n);
      corrRef = corr;
      let e2raw = 0;
      for (let i = 0; i < n; i++) { const e = raw.y[i] - refY[i]; e2raw += e * e; }
      const rmseRaw = Math.sqrt(e2raw / n);
      snrGainTrue = 20 * Math.log10(rmseRaw / Math.max(rmseRef, 1e-9));
    }

    const metrics = {
      snrRaw, snrDen, snrGain, noiseRaw, noiseDen,
      mse, mae, r2, corr, baselineSuppress,
      rmseRef, corrRef, snrGainTrue,
      points: n,
      hasReference: !!(refY && refY.length === n)
    };
    return metrics;
  }

  /* 简易峰检测（与 AI 模块逻辑一致的精简版，用于指标/对比） */
  function detectPeakCenters(spec, maxPeaks) {
    const x = spec.x, y = spec.y, n = y.length;
    if (n < 10) return [];
    const base = baseline(y);
    const s = new Array(n);
    for (let i = 0; i < n; i++) {
      const a = y[i] - base[i];
      const l = i > 0 ? y[i - 1] - base[i - 1] : a;
      const r = i < n - 1 ? y[i + 1] - base[i + 1] : a;
      s[i] = (l + 2 * a + r) / 4;
    }
    const sorted = s.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(n / 2)];
    const mad = sorted.map(v => Math.abs(v - med)).sort((a, b) => a - b)[Math.floor(n / 2)];
    const noise = mad / 0.6745;
    const maxS = Math.max.apply(null, s);
    const threshold = Math.max(maxS * 0.06, noise * 5, 1);
    const found = [];
    for (let i = 2; i < n - 2; i++) {
      if (s[i] > s[i - 1] && s[i] >= s[i + 1] && s[i] > threshold) {
        const denom = s[i - 1] - 2 * s[i] + s[i + 1];
        const delta = denom !== 0 ? R.Utils.clamp(0.5 * (s[i - 1] - s[i + 1]) / denom, -0.5, 0.5) : 0;
        found.push({ x: x[i] + delta * (x[1] - x[0]), height: s[i] });
      }
    }
    const merged = [];
    found.sort((a, b) => b.height - a.height).forEach(p => {
      if (!merged.some(m => Math.abs(m.x - p.x) < 18)) merged.push(p);
    });
    return merged.slice(0, maxPeaks || 12).sort((a, b) => a.x - b.x);
  }

  /* 峰位漂移：去噪前后 / 与参考峰比对的平均绝对偏差（cm⁻¹） */
  function peakShift(peaksA, peaksB) {
    if (!peaksA.length || !peaksB.length) return null;
    let sum = 0, cnt = 0;
    peaksA.forEach(a => {
      let best = null, bestD = Infinity;
      peaksB.forEach(b => { const d = Math.abs(b.x - a.x); if (d < bestD) { bestD = d; best = b; } });
      if (best && bestD < 40) { sum += bestD; cnt++; }
    });
    return cnt ? { meanAbsShift: sum / cnt, matched: cnt, total: peaksA.length } : null;
  }

  /* 光谱对比用的衍生量：二阶导数（辅助找肩峰，可选） */
  function secondDerivative(y) {
    const n = y.length, d = new Array(n).fill(0);
    for (let i = 1; i < n - 1; i++) d[i] = y[i + 1] - 2 * y[i] + y[i - 1];
    return d;
  }

  R.register('Metrics', {
    compute, estimateNoise, residualNoise, baseline, mean, std,
    detectPeakCenters, peakShift, secondDerivative
  });
})(window.Raman);
