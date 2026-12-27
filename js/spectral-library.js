/* ============================================================
   spectral-library.js · 拉曼谱库与物相匹配评分（负责人 B / A）
   ------------------------------------------------------------
   内置 15 种常见物质的拉曼特征峰（峰位 cm⁻¹ / 相对强度 / 半高宽），
   将检测到的峰表与库中每条谱做「命中峰数 + 峰位误差 + 强度相关性」
   打分，输出 Top-N 候选物相与匹配度（0-100）。
   数据来自公开文献整理，仅作演示/初筛参考。
   ============================================================ */

(function (R) {
  'use strict';

  /* 每条记录：{ name, formula, category, peaks:[[center, relIntensity(0-1), fwhm], ...] } */
  const LIBRARY = [
    { name: '单晶硅', formula: 'Si', category: '半导体', peaks: [[520, 1.0, 6], [300, 0.07, 22], [960, 0.11, 16]] },
    { name: '石墨烯', formula: 'C (sp²)', category: '碳材料', peaks: [[1582, 1.0, 16], [2700, 0.62, 34], [1350, 0.82, 20]] },
    { name: '石墨（石墨化碳）', formula: 'C', category: '碳材料', peaks: [[1582, 1.0, 18], [1350, 0.45, 22], [2700, 0.28, 38]] },
    { name: '苯', formula: 'C₆H₆', category: '芳香烃', peaks: [[992, 1.0, 8], [1178, 0.23, 10], [1585, 0.46, 11], [3064, 0.38, 15]] },
    { name: '聚苯乙烯', formula: '(C₈H₈)n', category: '聚合物', peaks: [[1002, 1.0, 8], [1032, 0.45, 9], [1200, 0.35, 10], [1602, 0.5, 12], [3054, 0.55, 16]] },
    { name: '甲苯', formula: 'C₇H₈', category: '芳香烃', peaks: [[786, 0.55, 8], [1003, 1.0, 8], [1210, 0.3, 10], [1604, 0.35, 11], [3062, 0.4, 15]] },
    { name: '乙醇', formula: 'C₂H₅OH', category: '醇类', peaks: [[882, 0.65, 14], [1050, 0.4, 16], [1450, 0.35, 20], [2930, 1.0, 40], [3300, 0.2, 80]] },
    { name: '丙酮', formula: 'C₃H₆O', category: '酮类', peaks: [[787, 0.65, 10], [1066, 0.15, 12], [1430, 0.15, 16], [1710, 0.15, 18], [2920, 1.0, 30]] },
    { name: '二氧化钛（锐钛矿）', formula: 'TiO₂', category: '无机氧化物', peaks: [[144, 1.0, 10], [399, 0.35, 16], [516, 0.5, 20], [639, 0.45, 24]] },
    { name: '氧化锌', formula: 'ZnO', category: '无机氧化物', peaks: [[437, 1.0, 18], [580, 0.55, 24], [1150, 0.2, 60]] },
    { name: '金刚石', formula: 'C (sp³)', category: '碳材料', peaks: [[1332, 1.0, 6], [2700, 0.08, 40]] },
    { name: '单壁碳纳米管', formula: 'SWCNT', category: '碳材料', peaks: [[1590, 1.0, 20], [1350, 0.3, 24], [175, 0.6, 24], [270, 0.5, 24]] },
    { name: '碳酸钙（方解石）', formula: 'CaCO₃', category: '矿物', peaks: [[1086, 1.0, 10], [712, 0.35, 12], [281, 0.8, 12], [1436, 0.3, 16]] },
    { name: '硫酸钡', formula: 'BaSO₄', category: '矿物', peaks: [[988, 1.0, 12], [452, 0.35, 16], [617, 0.25, 16], [1086, 0.2, 16]] },
    { name: '石英', formula: 'SiO₂', category: '矿物', peaks: [[465, 1.0, 16], [206, 0.6, 20], [128, 0.2, 26], [696, 0.15, 20]] },
    { name: '聚甲基丙烯酸甲酯（PMMA）', formula: '(C₅H₈O₂)n', category: '聚合物', peaks: [[812, 0.5, 10], [1450, 0.4, 16], [1730, 0.3, 18], [2952, 1.0, 34]] },
    { name: '水', formula: 'H₂O', category: '溶剂', peaks: [[1640, 0.25, 60], [3400, 1.0, 180]] },
    { name: '氯仿', formula: 'CHCl₃', category: '卤代烃', peaks: [[262, 0.6, 10], [366, 0.15, 10], [668, 1.0, 10], [1220, 0.2, 14], [3034, 0.35, 16]] }
  ];

  const FWHM_TOL = 45;      // 峰宽容忍（cm⁻¹）
  const POS_TOL = 28;       // 峰位匹配容忍（cm⁻¹）

  function gaussianWeight(d, sig) {
    return Math.exp(-(d * d) / (2 * sig * sig));
  }

  /* 单条峰与某参考峰的最佳得分（同时考虑峰位与峰宽，最多 1） */
  function peakScore(p, ref) {
    const [rc, ri, rw] = ref;
    const d = Math.abs(p.x - rc);
    if (d > POS_TOL + (rw - 6) * 0.5) return 0;
    const posW = gaussianWeight(d, POS_TOL * 0.7);
    const wRatio = p.fwhm / rw;
    const wW = (wRatio < 0.35 || wRatio > 3.2) ? 0.55 : 1; // 明显宽窄不符时降权
    const intenW = p.height > 0 ? 1 : 0.5;
    return posW * wW * intenW;
  }

  /* 与库中一条谱比较：
     coverage = 库特征峰中匹配上的比例（考虑强度权重，强峰命中权重更大）
     precision = 检测峰中有归属的比例（越多峰能匹配越好）
     shape = 在匹配峰集合上，检测峰强度与库相对强度的 Pearson 相关 */
  function scoreCandidate(spectrum, peaks) {
    if (!peaks || !peaks.length) return null;
    const refs = spectrum.peaks;
    let matchedW = 0, totalW = 0;
    const matchedPairs = [];
    refs.forEach(ref => {
      totalW += ref[1];
      let bestScore = 0, bestPeak = null;
      peaks.forEach(p => {
        const s = peakScore(p, ref);
        if (s > bestScore) { bestScore = s; bestPeak = p; }
      });
      if (bestScore > 0.45 && bestPeak) {
        matchedW += ref[1] * Math.min(1, bestScore + 0.15);
        matchedPairs.push({ ref, peak: bestPeak, score: bestScore });
      }
    });
    const coverage = totalW > 0 ? matchedW / totalW : 0;

    // 检测峰中有多少能对到某条库特征峰（避免全是解释不了的峰也拿高分）
    let explained = 0;
    peaks.forEach(p => {
      let best = 0;
      refs.forEach(ref => { const s = peakScore(p, ref); if (s > best) best = s; });
      if (best > 0.45) explained++;
    });
    const precision = explained / peaks.length;

    // 强度相关性
    let shape = 0.5;
    if (matchedPairs.length >= 2) {
      const xs = matchedPairs.map(m => m.ref[1]);
      const ys = matchedPairs.map(m => m.peak.height);
      shape = pearson(xs, ys);
      shape = (shape + 1) / 2; // 映射到 0-1
    } else if (matchedPairs.length === 1) {
      shape = 0.75;
    }

    // 额外的峰位平均误差
    const meanErr = matchedPairs.length
      ? matchedPairs.reduce((s, m) => s + Math.abs(m.peak.x - m.ref[0]), 0) / matchedPairs.length
      : null;

    // 「排他性」加权：该候选库中"其他物质没有的独有峰"是否命中，
    // 避免通用峰（如石墨烯 G 峰 1582）让不太相关的物质也拿高分。
    // 对每个库峰，统计有多少个其它库也在 ±POS_TOL 内只有峰。
    const others = LIBRARY.filter(lib => lib !== spectrum);
    let uniqHit = 0, uniqTotal = 0;
    matchedPairs.forEach(m => {
      const rc = m.ref[0];
      const competitors = others.filter(lib => lib.peaks.some(ref => Math.abs(ref[0] - rc) <= POS_TOL)).length;
      const weight = 1 / (1 + competitors);
      uniqTotal += weight;
      uniqHit += weight * Math.min(1, m.score + 0.15);
    });
    // 归一化：uniqTotal 与库峰总权重比 = 加权覆盖，但只对独有峰给奖励
    let totalUniqW = 0;
    refs.forEach(ref => {
      const competitors = others.filter(lib => lib.peaks.some(r => Math.abs(r[0] - ref[0]) <= POS_TOL)).length;
      totalUniqW += 1 / (1 + competitors);
    });
    const specificity = totalUniqW > 0 ? uniqHit / totalUniqW : 0;

    // 匹配度 0-100（覆盖 + 精确 + 强度相关 + 排他性）
    const raw = coverage * 0.34 + precision * 0.18 + shape * 0.18 + specificity * 0.30;
    const score = Math.round(R.Utils.clamp(raw, 0, 1) * 100);
    return {
      name: spectrum.name,
      formula: spectrum.formula,
      category: spectrum.category,
      score,
      coverage: Number((coverage * 100).toFixed(1)),
      precision: Number((precision * 100).toFixed(1)),
      shape: Number((shape * 100).toFixed(1)),
      meanErr: meanErr == null ? null : Number(meanErr.toFixed(1)),
      matched: matchedPairs.map(m => ({ shift: m.peak.x, ref: m.ref[0], intensity: m.peak.height, score: Number((m.score * 100).toFixed(0)) })),
      missing: refs.filter(ref => !matchedPairs.some(m => m.ref === ref)).map(ref => ref[0])
    };
  }

  function pearson(a, b) {
    const n = a.length;
    if (n < 2) return 0;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let cov = 0, va = 0, vb = 0;
    for (let i = 0; i < n; i++) {
      const da = a[i] - ma, db = b[i] - mb;
      cov += da * db; va += da * da; vb += db * db;
    }
    return va > 1e-12 && vb > 1e-12 ? cov / Math.sqrt(va * vb) : 0;
  }

  function match(peaks, topN) {
    if (!peaks || !peaks.length) return [];
    const results = LIBRARY.map(lib => scoreCandidate(lib, peaks)).filter(Boolean);
    results.sort((a, b) => b.score - a.score || a.meanErr - b.meanErr);
    return results.slice(0, topN || 5);
  }

  R.register('Library', {
    all: LIBRARY,
    match,
    scoreCandidate,
    /* 给出每个检测峰的候选归属（Top-2） */
    assignPeak(p) {
      const cands = [];
      LIBRARY.forEach(lib => {
        lib.peaks.forEach(ref => {
          const s = peakScore(p, ref);
          if (s > 0.45) cands.push({ score: s, lib: lib.name, center: ref[0], rel: ref[1] });
        });
      });
      cands.sort((a, b) => b.score - a.score);
      return cands.slice(0, 2);
    }
  });
})(window.Raman);
