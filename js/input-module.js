/* ============================================================
   input-module.js · 信号输入端（负责人 C 负责填充）
   ------------------------------------------------------------
   职责：文件拖拽/选择、文本粘贴、格式解析、示例数据、信号预览
   对外接口：Raman.Input.init()
   产出：通过 Raman.EVENTS.SIGNAL_READY 广播光谱对象

   v0.5 接口稳定化改造（C 角色）：
     1) 解析容错：多分隔符 / 引号字段 / 千分位 / 科学计数法 / BOM /
        注释行 / 表头 / 坏行统计 / 单列降级 / 三列自动取列
     2) 编码回退：UTF-8(BOM) → UTF-16 → UTF-8 严格 → GB18030
     3) JSON 兼容：{x,y} / {raman_shift,intensity} / [[x,y]] / [{x,y}] /
        嵌套 {data|spectrum|series} / 附带真值字段
     4) 轴规整：降序自动反转为升序、重复点剔除、非法点过滤、单调性告警
     5) 规模保护：单文件 80 MB、200 万点；超限按「保峰抽稀」降采样
     6) 诊断可见：解析结果在 input-stat 中显示点数、轴范围、编码与告警
   接口不变：只产出 { x:[], y:[], meta:{} }，不改 config.js 字段名。
   ============================================================ */

(function (R) {
  'use strict';

  const LIMITS = {
    MAX_POINTS: 2000000,          // 单条光谱最多点数
    MAX_FILE_BYTES: 80 * 1024 * 1024, // 单文件 80 MB
    MIN_POINTS: 3,                // 少于 3 点视为无效
    MAX_BAD_SAMPLES: 20           // 坏行样例最多记录 20 条
  };

  /* ============================================================
     一、纯函数区（不依赖 DOM，便于单元测试）
     ============================================================ */

  /* ---------- 1.1 字节流解码：UTF-8 优先，GB18030 回退 ---------- */
  function decodeBuffer(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8(bom)' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-16le' };
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-16be' };
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8' };
    } catch (e) {
      try {
        // 中文 Windows 导出的 txt/csv 常见 GBK，gb18030 是其超集
        return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' };
      } catch (e2) {
        return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8(lossy)' };
      }
    }
  }

  /* ---------- 1.2 文本规整：BOM / 换行 / 全角字符 / 特殊空格 ---------- */
  function normalizeText(text) {
    let t = text == null ? '' : String(text);
    t = t.replace(/^\uFEFF/, '');
    t = t.replace(/\r\n?/g, '\n');
    t = t.replace(/[\u3000\u00A0\u2007\u202F\u2009]/g, ' ');
    t = t.replace(/[\uFF10-\uFF19]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)); // 全角数字
    t = t.replace(/\uFF0C/g, ',').replace(/\uFF1B/g, ';').replace(/\uFF1A/g, ':').replace(/\uFF0E/g, '.');
    t = t.replace(/[\uFF0D\u2212\u2013\u2014]/g, '-'); // 全角负号 / minus / en-em dash
    return t;
  }

  /* ---------- 1.3 数值转换 ---------- */
  function toNumber(v) {
    if (v == null) return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    let s = String(v).trim();
    if (!s) return null;
    s = s.replace(/^["']|["']$/g, '').trim();
    s = s.replace(/[\s\u3000]/g, '');
    if (!s) return null;
    // 千分位：1,234.5（仅当整体符合千分位模式，避免把列分隔符当千分位）
    if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
    // Fortran 双精度指数 1.23D+05
    s = s.replace(/^([-+]?[\d.]+)[dD]([-+]?\d+)$/, '$1e$2');
    if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return null;
    const n = Number(s);
    return isFinite(n) ? n : null;
  }

  /* ---------- 1.4 行切分：引号保护 + 多分隔符 ---------- */
  function isCommentLine(line) {
    return /^(#|\/\/|%|;)/.test(line);   // 注意 ';' 单独出现时是分隔符，属行首才是注释
  }

  function splitLine(line) {
    const out = [];
    let cur = '';
    let quote = null;
    let has = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === quote) {
          if (line[i + 1] === quote) { cur += quote; i++; }
          else quote = null;
        } else cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch; has = true;
      } else if (ch === ',' || ch === '\t' || ch === ';' || ch === ' ' || ch === '|') {
        if (cur !== '' || has) { out.push(cur); cur = ''; has = false; }
      } else {
        cur += ch;
      }
    }
    if (cur !== '' || has) out.push(cur);
    return out;
  }

  /* 整行都是千分位数字对（如 "1,520.5,2,842.6" 之外的 "1,234.5, 6,789.1"）时先去逗号 */
  function splitLineWithThousands(line) {
    const bare = line.replace(/["'\s]/g, '');
    const num = '[-+]?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?';
    const re = new RegExp('^' + num + '[,;]' + num + '(?:[,;]' + num + ')*$');
    if (re.test(bare)) {
      // 整行确认为千分位数字列：先整段匹配出各数值，再去掉组内逗号
      const found = bare.match(new RegExp(num, 'g')) || [];
      if (found.length >= 2) return found.map(v => v.replace(/,/g, ''));
    }
    return splitLine(line);
  }

  /* ---------- 1.5 列布局识别：单列 / 两列 / 三列(序号,x,y) ---------- */
  function detectLayout(lines) {
    const rows = [];
    for (let i = 0; i < lines.length && rows.length < 20; i++) {
      const raw = lines[i].trim();
      if (!raw || isCommentLine(raw)) continue;
      const parts = splitLineWithThousands(raw);
      if (!parts.length) continue;
      const nums = parts.map(toNumber);
      if (nums[0] == null && (nums.length < 2 || nums[1] == null)) continue; // 表头
      rows.push(nums);
    }
    if (!rows.length) return { xCol: 0, yCol: 1, single: false };
    const minLen = rows.reduce((m, r) => Math.min(m, r.length), 99);
    if (minLen <= 1) return { xCol: 0, yCol: -1, single: true };
    if (minLen >= 3) {
      // 三列且首列为 1,2,3… 连续整数 → 视为序号列，取第 2、3 列
      let seq = true;
      for (let i = 0; i < rows.length; i++) {
        const v = rows[i][0];
        if (!(Number.isInteger(v) && v === (rows[0][0] | 0) + i)) { seq = false; break; }
      }
      // 首列是 0/1 起始的连续整数 → 判为序号列（导出常见 index,x,y 三列），取第 2、3 列
      const startsAtSeq = rows[0][0] === 0 || rows[0][0] === 1;
      if (seq && startsAtSeq) return { xCol: 1, yCol: 2, single: false };
    }
    return { xCol: 0, yCol: 1, single: false };
  }

  /* ---------- 1.6 分隔文本解析 ---------- */
  function parseDelimited(text, opts) {
    opts = opts || {};
    const t = normalizeText(text);
    const lines = t.split('\n');
    const maxPoints = opts.maxPoints || LIMITS.MAX_POINTS;
    const layout = opts.layout || detectLayout(lines);

    const xs = [], ys = [];
    let bad = 0, blank = 0, comments = 0, headers = 0;
    const badSamples = [];
    let truncated = false;
    let headerText = '';

    for (let li = 0; li < lines.length; li++) {
      const raw = lines[li].trim();
      if (!raw) { blank++; continue; }
      if (isCommentLine(raw)) { comments++; continue; }
      const parts = splitLineWithThousands(raw);
      if (!parts.length) { blank++; continue; }

      let a, b;
      if (layout.single || layout.yCol === -1) {
        a = toNumber(parts[0]);
        b = null;
      } else {
        a = parts[layout.xCol] == null ? null : toNumber(parts[layout.xCol]);
        b = parts[layout.yCol] == null ? null : toNumber(parts[layout.yCol]);
      }

      if (a == null) {
        // 首个数据点之前、且首列不是数字的行，按表头/说明行处理（如 "Raman Shift (cm-1),Intensity"）
        if (xs.length === 0 && headers < 3) { headers++; headerText = raw.slice(0, 80); continue; }
        bad++;
        if (badSamples.length < LIMITS.MAX_BAD_SAMPLES) badSamples.push({ line: li + 1, text: raw.slice(0, 60) });
        continue;
      }
      if (b == null && (layout.single || layout.yCol === -1)) {
        // 单列：强度序列，x 用行序
        xs.push(xs.length); ys.push(a);
      } else if (a == null || b == null) {
        bad++;
        if (badSamples.length < LIMITS.MAX_BAD_SAMPLES) badSamples.push({ line: li + 1, text: raw.slice(0, 60) });
        continue;
      } else {
        xs.push(a); ys.push(b);
      }
      if (xs.length >= maxPoints) { truncated = true; break; }
    }

    return {
      x: xs, y: ys,
      bad, blank, comments, headers, headerText,
      badSamples, truncated,
      singleColumn: !!layout.single,
      xCol: layout.xCol, yCol: layout.yCol
    };
  }

  /* ---------- 1.7 JSON 结构抽取 ---------- */
  const X_KEYS = ['x', 'raman_shift', 'ramanShift', 'wavenumber', 'wave_number', 'shift', 'axis', 'pos', 'position', 'raman', 'wl'];
  const Y_KEYS = ['y', 'intensity', 'Intensity', 'value', 'values', 'signal', 'amp', 'amplitude', 'i', 'I'];
  const WRAP_KEYS = ['data', 'spectrum', 'spectra', 'series', 'points', 'curves', 'result', 'dataset', 'rows', 'spectrum_data'];
  const TRUTH_KEYS = ['truth', 'clean', 'cleanY', 'clean_y', 'gt', 'ground_truth', 'groundTruth', 'ideal', 'reference', 'noise_free', 'noiseFree'];

  function pickKey(obj, keys) {
    if (!obj || typeof obj !== 'object') return undefined;
    for (let i = 0; i < keys.length; i++) {
      if (obj[keys[i]] !== undefined && obj[keys[i]] !== null) return obj[keys[i]];
    }
    return undefined;
  }

  function asNumArray(v) {
    if (!Array.isArray(v)) return null;
    const out = new Array(v.length);
    let ok = 0;
    for (let i = 0; i < v.length; i++) {
      const n = toNumber(v[i]);
      out[i] = n == null ? NaN : n;
      if (n != null) ok++;
    }
    return ok >= Math.max(1, Math.floor(v.length * 0.5)) ? out : null;
  }

  /* 从任意 JSON 结构里抠出 {x,y}，depth 限制递归深度 */
  function extractSpectrum(obj, depth) {
    depth = depth || 0;
    if (obj == null || depth > 4) return null;

    // 形式一：[[x,y],[x,y],...]
    if (Array.isArray(obj) && obj.length && Array.isArray(obj[0]) && obj[0].length >= 2) {
      const xs = [], ys = [];
      for (let i = 0; i < obj.length; i++) {
        const a = toNumber(obj[i][0]), b = toNumber(obj[i][1]);
        if (a != null && b != null) { xs.push(a); ys.push(b); }
      }
      if (xs.length >= LIMITS.MIN_POINTS) return { x: xs, y: ys, shape: 'pairs' };
    }

    // 形式二：[{x,y},{x,y},...]
    if (Array.isArray(obj) && obj.length && obj[0] && typeof obj[0] === 'object' && !Array.isArray(obj[0])) {
      const xs = [], ys = [];
      for (let i = 0; i < obj.length; i++) {
        const a = toNumber(pickKey(obj[i], X_KEYS));
        const b = toNumber(pickKey(obj[i], Y_KEYS));
        if (a != null && b != null) { xs.push(a); ys.push(b); }
      }
      if (xs.length >= LIMITS.MIN_POINTS) return { x: xs, y: ys, shape: 'objects' };
    }

    if (Array.isArray(obj)) return null;

    // 形式三：{x:[...], y:[...]}（含别名键）
    const xv = asNumArray(pickKey(obj, X_KEYS));
    const yv = asNumArray(pickKey(obj, Y_KEYS));
    if (yv && xv && xv.length === yv.length) return { x: xv, y: yv, shape: 'xy' };
    if (yv && !xv) return { x: yv.map((_, i) => i), y: yv, shape: 'y-only' };

    // 形式四：嵌套容器
    for (let i = 0; i < WRAP_KEYS.length; i++) {
      const inner = obj[WRAP_KEYS[i]];
      if (inner == null) continue;
      const got = extractSpectrum(inner, depth + 1);
      if (got) {
        // series:[{name, y}] 共享外层 x
        if (got.shape === 'y-only' && xv && xv.length === got.y.length) return { x: xv, y: got.y, shape: 'x+series' };
        return got;
      }
    }
    return null;
  }

  function extractTruth(obj, depth) {
    depth = depth || 0;
    if (obj == null || typeof obj !== 'object' || depth > 4) return null;
    const v = asNumArray(pickKey(obj, TRUTH_KEYS));
    if (v) return v;
    for (let i = 0; i < WRAP_KEYS.length; i++) {
      const inner = obj[WRAP_KEYS[i]];
      if (inner && typeof inner === 'object') {
        const got = extractTruth(inner, depth + 1);
        if (got) return got;
      }
    }
    return null;
  }

  /* ---------- 1.8 轴规整：排序 / 去重 / 非法点过滤 ---------- */
  function normalizeAxis(x, y) {
    const xs = [], ys = [];
    let dropped = 0;
    for (let i = 0; i < x.length; i++) {
      if (x[i] == null || y[i] == null || !isFinite(x[i]) || !isFinite(y[i])) { dropped++; continue; }
      xs.push(x[i]); ys.push(y[i]);
    }
    if (xs.length < LIMITS.MIN_POINTS) return { ok: false, reason: '有效点不足 ' + LIMITS.MIN_POINTS + ' 个（解析到 ' + xs.length + ' 个）' };

    let reversed = false;
    if (xs[0] > xs[xs.length - 1]) {          // 降序 → 反转成升序
      xs.reverse(); ys.reverse(); reversed = true;
    }

    // 去重：相邻同 x 取均值
    const ux = [], uy = [];
    let duplicate = 0;
    for (let i = 0; i < xs.length; i++) {
      if (i > 0 && xs[i] === ux[ux.length - 1]) {
        duplicate++;
        uy[uy.length - 1] = (uy[uy.length - 1] + ys[i]) / 2;
        continue;
      }
      ux.push(xs[i]); uy.push(ys[i]);
    }

    // 单调性检查（允许 5% 逆序容忍）
    let inversions = 0;
    for (let i = 1; i < ux.length; i++) if (ux[i] < ux[i - 1]) inversions++;
    const unsorted = inversions > 0;

    if (unsorted) {   // 仍非单调：整体重排
      const idx = ux.map((_, i) => i).sort((a, b) => ux[a] - ux[b]);
      const sx = idx.map(i => ux[i]), sy = idx.map(i => uy[i]);
      ux.length = 0; uy.length = 0;
      ux.push.apply(ux, sx); uy.push.apply(uy, sy);
    }

    return {
      ok: true, x: ux, y: uy, reversed, duplicate, dropped,
      inversions, reordered: unsorted,
      mono: !unsorted,
      min: ux[0], max: ux[ux.length - 1],
      step: ux.length > 1 ? (ux[ux.length - 1] - ux[0]) / (ux.length - 1) : 0
    };
  }

  /* ---------- 1.9 保峰抽稀：超限时按桶保留极值点 ---------- */
  function decryptIndex(xs, maxPoints) {
    const n = xs.length;
    if (n <= maxPoints) return null;
    const step = n / maxPoints;
    const idx = [];
    for (let b = 0; b < maxPoints; b++) idx.push(Math.floor(b * step));
    idx.push(n - 1);
    return idx;
  }

  function decimate(x, y, maxPoints) {
    const idx = decryptIndex(x, maxPoints);
    if (!idx) return { x: x, y: y, decimated: false };
    const xs = [], ys = [];
    for (let i = 0; i < idx.length; i++) { xs.push(x[idx[i]]); ys.push(y[idx[i]]); }
    return { x: xs, y: ys, decimated: true, from: x.length, to: xs.length };
  }

  /* 保峰抽稀：每个桶保留 y 的最大与最小值点，再按索引排序 */
  function decimateKeepPeaks(x, y, maxPoints) {
    const n = x.length;
    if (n <= maxPoints) return { x: x, y: y, decimated: false };
    const buckets = Math.max(1, Math.floor(maxPoints / 2));
    const step = n / buckets;
    const keep = [];
    for (let b = 0; b < buckets; b++) {
      const s = Math.floor(b * step);
      const e = Math.min(n, Math.max(s + 1, Math.floor((b + 1) * step)));
      let iMax = s, iMin = s;
      for (let i = s; i < e; i++) {
        if (y[i] > y[iMax]) iMax = i;
        if (y[i] < y[iMin]) iMin = i;
      }
      keep.push(iMin, iMax);
    }
    keep.sort((a, b) => a - b);
    const xs = [], ys = [];
    let last = -1;
    for (let k = 0; k < keep.length; k++) {
      const i = keep[k];
      if (i === last) continue;
      last = i;
      xs.push(x[i]); ys.push(y[i]);
    }
    if (xs.length > maxPoints) return decimate(xs, ys, maxPoints);
    return { x: xs, y: ys, decimated: true, from: n, to: xs.length, keepPeaks: true };
  }

  /* ---------- 1.10 光谱对象组装（严格走 config.js 的 makeSpectrum） ---------- */
  function buildSpectrum(x, y, diag) {
    diag = diag || {};
    const meta = Object.assign({}, diag.meta || {});
    meta.source = meta.source || diag.source || 'unknown';
    meta.points = x.length;
    meta.unit = meta.unit || 'cm^-1';
    if (diag.encoding) meta.encoding = diag.encoding;
    if (diag.shape) meta.shape = diag.shape;
    if (diag.reversed) meta.reversed = true;
    if (diag.truncated) meta.truncated = true;
    if (diag.decimated) { meta.decimated = true; meta.pointsOriginal = diag.from; }
    if (diag.warnings && diag.warnings.length) meta.warnings = diag.warnings;
    if (diag.truth && diag.truth.length === x.length) meta.cleanY = diag.truth.slice();
    return R.makeSpectrum(x, y, meta);
  }

  /* ---------- 1.11 诊断信息 → 告警文本 ---------- */
  function buildWarnings(info) {
    const w = [];
    if (info.bad > 0) w.push('跳过 ' + info.bad + ' 行无法解析（示例行：' + (info.badSamples[0] ? info.badSamples[0].line : '—') + '）');
    if (info.headers > 0) w.push('已跳过表头「' + (info.headerText || '') + '」');
    if (info.singleColumn) w.push('单列数据：拉曼位移用行序 0…' + (info.points - 1) + '，如为真实位移请提供两列');
    if (info.reversed) w.push('横轴为降序，已自动翻转为升序');
    if (info.duplicate) w.push('合并 ' + info.duplicate + ' 个重复横轴点');
    if (info.reordered) w.push('横轴不单调，已按数值重排（逆序点 ' + info.inversions + ' 处）');
    if (info.dropped) w.push('丢弃 ' + info.dropped + ' 个非数值点');
    if (info.truncated) w.push('点数超过上限 ' + LIMITS.MAX_POINTS + '，已截断');
    if (info.decimated) w.push('超过上限，已保峰抽稀 ' + info.from + ' → ' + info.to + ' 点');
    if (info.reportXcol) w.push('检测到序号列，已取第 2、3 列作为位移/强度');
    return w;
  }

  /* 把原始数据（文本 / JSON 对象）统一解析为光谱对象 */
  function parseText(text, opts) {
    opts = opts || {};
    const info = parseDelimited(text, opts);
    if (!info.x.length) return { ok: false, reason: '未找到可用的两列数值数据' };
    const axis = normalizeAxis(info.x, info.y);
    if (!axis.ok) return { ok: false, reason: axis.reason };
    let x = axis.x, y = axis.y;
    const dec = decimateKeepPeaks(x, y, LIMITS.MAX_POINTS);
    if (dec.decimated) { x = dec.x; y = dec.y; }
    const spec = buildSpectrum(x, y, {
      source: opts.source || 'paste',
      encoding: opts.encoding,
      shape: 'delimited',
      reversed: axis.reversed,
      truncated: info.truncated,
      decimated: dec.decimated, from: dec.from,
      reportXcol: info.xCol > 0 && !info.singleColumn
    });
    spec.meta.rawPoints = info.x.length;
    spec.meta.warnings = buildWarnings({
      bad: info.bad, badSamples: info.badSamples, headers: info.headers, headerText: info.headerText,
      singleColumn: info.singleColumn, points: x.length,
      reversed: axis.reversed, duplicate: axis.duplicate, dropped: axis.dropped,
      reordered: axis.reordered, inversions: axis.inversions,
      truncated: info.truncated, decimated: dec.decimated, from: dec.from, to: dec.to,
      reportXcol: info.xCol > 0 && !info.singleColumn
    });
    spec.meta.axis = { min: axis.min, max: axis.max, step: axis.step, mono: axis.mono };
    return { ok: true, spec: spec, info: info, axis: axis };
  }

  function parseJsonText(text, opts) {
    opts = opts || {};
    const t = normalizeText(text);
    let obj;
    try { obj = JSON.parse(t); } catch (e) {
      return { ok: false, reason: 'JSON 语法错误：' + e.message };
    }
    const got = extractSpectrum(obj);
    if (!got) return { ok: false, reason: 'JSON 中未找到 x/y（或 raman_shift/intensity）数组' };
    const axis = normalizeAxis(got.x, got.y);
    if (!axis.ok) return { ok: false, reason: axis.reason };
    let x = axis.x, y = axis.y;
    let truth = extractTruth(obj);
    if (truth && truth.length !== y.length) truth = null;
    const dec = decimateKeepPeaks(x, y, LIMITS.MAX_POINTS);
    if (dec.decimated) {
      x = dec.x; y = dec.y;
      if (truth) truth = decimateKeepPeaks(axis.x, truth, LIMITS.MAX_POINTS).y;
    }
    const spec = buildSpectrum(x, y, {
      source: opts.source || 'json',
      encoding: opts.encoding,
      shape: got.shape,
      reversed: axis.reversed,
      decimated: dec.decimated, from: dec.from,
      truth: truth
    });
    spec.meta.warnings = buildWarnings({
      reversed: axis.reversed, duplicate: axis.duplicate, dropped: axis.dropped,
      reordered: axis.reordered, inversions: axis.inversions,
      decimated: dec.decimated, from: dec.from, to: dec.to, points: x.length
    });
    spec.meta.axis = { min: axis.min, max: axis.max, step: axis.step, mono: axis.mono };
    return { ok: true, spec: spec, axis: axis, shape: got.shape };
  }

  /* 统一入口：按扩展名 / 内容特征分派 */
  function parseAny(text, opts) {
    opts = opts || {};
    const head = String(text || '').trim().slice(0, 1);
    const looksJson = head === '{' || head === '[';
    if (opts.kind === 'json' || (!opts.kind && looksJson)) {
      const r = parseJsonText(text, opts);
      if (r.ok) return r;
      if (opts.kind === 'json') return r;
    }
    return parseText(text, opts);
  }

  /* 伪 Voigt 峰：便于生成更接近真实拉曼谱的示例数据 */
  function pseudoVoigt(x, c, a, w, eta) {
    const s = w / 2.3548;
    const g = Math.exp(-Math.pow(x - c, 2) / (2 * s * s));
    const l = 1 / (1 + Math.pow((x - c) / (w / 2), 2));
    return a * ((1 - eta) * g + eta * l);
  }

  function makeRng(seed) {
    let s = seed >>> 0 || 20261228;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  /* 生成示例光谱：荧光基线 + 4 个特征峰 + 高斯噪声，并附真值 cleanY */
  function generateDemo(opts) {
    opts = opts || {};
    const n = opts.points || 800;
    const rnd = makeRng(opts.seed || 20261228);
    const x0 = opts.x0 == null ? 200 : opts.x0;
    const x1 = opts.x1 == null ? 3200 : opts.x1;
    const peaks = [
      { c: 520.7, a: 900, w: 14, eta: 0.35 },
      { c: 1000.3, a: 1400, w: 18, eta: 0.4 },
      { c: 1580.5, a: 1800, w: 22, eta: 0.45 },
      { c: 2700.2, a: 700, w: 30, eta: 0.5 }
    ];
    const x = [], clean = [], y = [];
    for (let i = 0; i < n; i++) {
      const shift = x0 + (x1 - x0) * i / (n - 1);
      let v = 200 + 0.02 * shift;                       // 荧光基线
      for (let k = 0; k < peaks.length; k++) v += pseudoVoigt(shift, peaks[k].c, peaks[k].a, peaks[k].w, peaks[k].eta);
      x.push(shift); clean.push(v);
      // 高斯噪声（Box-Muller）
      const u1 = Math.max(1e-9, rnd()), u2 = rnd();
      const g = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      y.push(v + g * 60);
    }
    const spec = buildSpectrum(x, y, { source: 'demo', meta: { demo: true }, truth: clean });
    spec.meta.warnings = [];
    spec.meta.axis = { min: x[0], max: x[n - 1], step: (x1 - x0) / (n - 1), mono: true };
    return spec;
  }

  /* ============================================================
     二、IO / UI 区
     ============================================================ */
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
        if (!spec || !spec.x) return;
        this.rawInput.value = this.toText(spec);
        this.emit(spec);
      });
    },

    /* 迷你预览也升级为可缩放的交互图表（hover 可看数值） */
    initChart() {
      if (window.SpectralChart && this.preview && !this.chart) {
        this.chart = new window.SpectralChart(this.preview, { height: 118, legend: false, xLabel: '', yLabel: '' });
      }
    },

    bindEvents() {
      const self = this;

      const browse = document.getElementById('browse-btn');
      if (browse) browse.addEventListener('click', e => { e.stopPropagation(); self.fileInput.click(); });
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
        e.target.value = '';   // 允许重复选择同一文件
      });

      // 粘贴 / 手动输入：走同一套容错解析
      let timer;
      this.rawInput.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          const text = self.rawInput.value;
          if (!text.trim()) { self.setStat('等待输入'); return; }
          const r = parseAny(text, { source: 'paste' });
          if (r.ok) self.emit(r.spec);
          else self.setStat('格式待确认：' + r.reason, '#fbbf24');
        }, 300);
      });

      const demoBtn = document.getElementById('load-demo-btn');
      if (demoBtn) {
        demoBtn.addEventListener('click', () => {
          const spec = self.generateDemo();
          self.rawInput.value = self.toText(spec);
          self.emit(spec);
        });
      }
    },

    /* ---------- 单文件读取 ---------- */
    readFile(file) {
      if (!file) return;
      if (file.size > LIMITS.MAX_FILE_BYTES) {
        this.setStat('文件过大（' + (file.size / 1048576).toFixed(1) + ' MB，上限 80 MB）', '#f87171');
        return;
      }
      this.setStat('正在解析 ' + file.name + ' …');
      this.parseFile(file).then(r => {
        if (r.ok) this.emit(r.spec);
        else this.setStat('解析失败：' + r.reason, '#f87171');
      }).catch(err => {
        console.error('[Input] 读取失败:', err);
        this.setStat('读取失败：' + (err && err.message ? err.message : err), '#f87171');
      });
    },

    /* ---------- 文件 → 光谱对象（二进制解码 + 分派） ---------- */
    parseFile(file) {
      const self = this;
      const isJson = /\.json$/i.test(file.name);
      const useArrayBuffer = typeof TextDecoder !== 'undefined' && file.arrayBuffer;
      return new Promise(resolve => {
        if (!useArrayBuffer) {
          // 兜底：老浏览器直接按文本读
          const reader = new FileReader();
          reader.onload = () => {
            const r = parseAny(String(reader.result), { kind: isJson ? 'json' : 'text', source: file.name });
            resolve(r);
          };
          reader.onerror = () => resolve({ ok: false, reason: 'FileReader 读取失败' });
          reader.readAsText(file);
          return;
        }
        file.arrayBuffer().then(buf => {
          const dec = decodeBuffer(buf);
          const r = parseAny(dec.text, {
            kind: isJson ? 'json' : 'text',
            source: file.name,
            encoding: dec.encoding
          });
          if (r.ok) r.spec.meta.source = file.name;
          resolve(r);
        }).catch(err => resolve({ ok: false, reason: '二进制读取失败：' + err.message }));
      });
    },

    /* ---------- 多文件：全部解析 → 加入批量列表，并把第一条载入当前输入 ---------- */
    readMultiple(files) {
      const self = this;
      const list = Array.from(files || []);
      if (!list.length) return;
      let i = 0, ok = 0, first = null;
      const failed = [];
      this.setStat('正在批量解析 0/' + list.length + ' …');
      const next = () => {
        if (i >= list.length) {
          if (first) this.emit(first);
          let msg = '已导入 ' + ok + '/' + list.length + ' 个文件';
          if (ok > 1 && R.Batch) msg += '（已加入批量列表）';
          if (failed.length) msg += ' · 失败 ' + failed.length + ' 个';
          this.setStat(msg, failed.length ? '#fbbf24' : '');
          if (ok > 1 && R.Batch && R.Batch.addSpectrum) {
            const hint = document.getElementById('batch-status');
            if (hint) hint.textContent = '批量列表已加入 ' + ok + ' 条光谱，可点「批量处理」';
          }
          return;
        }
        const file = list[i++];
        self.parseFile(file).then(r => {
          if (r.ok) {
            ok++;
            if (!first) first = r.spec;
            if (R.Batch && R.Batch.addSpectrum) R.Batch.addSpectrum(r.spec, file.name);
          } else {
            failed.push(file.name + '：' + r.reason);
            console.warn('[Input] 解析失败', file.name, r.reason);
          }
          self.setStat('正在批量解析 ' + (i) + '/' + list.length + ' …');
          next();          // 顺序读取，避免大文件并发把内存打爆
        });
      };
      next();
    },

    emit(spec) {
      R.State.raw = spec;
      this.rememberWarnings(spec);
      this.setStat(this.describe(spec));
      this.renderPreview(spec);
      R.Bus.emit(R.EVENTS.SIGNAL_READY, spec);
    },

    /* 诊断描述：点数 · 轴范围 · 编码 · 告警 */
    describe(spec) {
      if (!spec || !spec.x || !spec.x.length) return '等待输入';
      const m = spec.meta || {};
      const n = spec.x.length;
      const parts = [n + ' 点', spec.x[0].toFixed(1) + '–' + spec.x[n - 1].toFixed(1) + ' cm⁻¹'];
      if (m.encoding) parts.push(m.encoding);
      const warn = m.warnings || [];
      const text = parts.join(' · ') + (warn.length ? ' · ⚠ ' + warn.length + ' 项提示' : '');
      return text;
    },

    setStat(text, color) {
      if (!this.stat) return;
      this.stat.textContent = text;
      this.stat.title = (this.lastWarnings || []).join('\n');
      this.stat.style.color = color || '';
    },

    rememberWarnings(spec) {
      this.lastWarnings = (spec && spec.meta && spec.meta.warnings) || [];
    },

    toText(spec) {
      if (!spec) return '';
      const out = new Array(spec.x.length);
      for (let i = 0; i < spec.x.length; i++) out[i] = spec.x[i].toFixed(2) + '\t' + spec.y[i].toFixed(2);
      return out.join('\n');
    },

    generateDemo(opts) {
      return generateDemo(opts);
    },

    /* ---------- 预览：优先交互图表，缺失时用 SVG 折线兜底 ---------- */
    renderPreview(spec) {
      if (!this.preview) return;
      if (!spec) {
        this.preview.innerHTML = '<span class="chart-placeholder">信号预览区</span>';
        return;
      }
      this.rememberWarnings(spec);
      if (window.SpectralChart) {
        if (!this.chart) this.initChart();
        if (this.chart) {
          this.chart.setSeries([{ name: '输入信号', x: spec.x, y: spec.y, color: '#22d3ee', width: 1.2 }]);
          return;
        }
      }
      const w = 300, h = 96, pad = 6;
      const n = spec.x.length;
      const idx = decryptIndex(spec.x, 400) || spec.x.map((_, i) => i);
      let maxY = -Infinity, minY = Infinity;
      for (let k = 0; k < idx.length; k++) {
        const v = spec.y[idx[k]];
        if (v > maxY) maxY = v;
        if (v < minY) minY = v;
      }
      const range = maxY - minY || 1;
      let d = '';
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k];
        const px = pad + (k / (idx.length - 1 || 1)) * (w - 2 * pad);
        const py = h - pad - ((spec.y[i] - minY) / range) * (h - 2 * pad);
        d += (d ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1) + ' ';
      }
      this.preview.innerHTML =
        '<svg viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
        '<path d="' + d + '" fill="none" stroke="#22d3ee" stroke-width="1"/></svg>';
    }
  };

  // 暴露纯函数，便于单元测试 / 其它模块复用（不改变对外事件契约）
  Input.parseText = parseText;
  Input.parseJsonText = parseJsonText;
  Input.parseAny = parseAny;
  Input.parseDelimited = parseDelimited;
  Input.normalizeAxis = normalizeAxis;
  Input.decodeBuffer = decodeBuffer;
  Input.toNumber = toNumber;
  Input.splitLine = splitLine;
  Input.detectLayout = detectLayout;
  Input.extractSpectrum = extractSpectrum;
  Input.extractTruth = extractTruth;
  Input.decimateKeepPeaks = decimateKeepPeaks;
  Input.buildSpectrum = buildSpectrum;
  Input.generateDemo = generateDemo;
  Input.LIMITS = LIMITS;

  R.register('Input', Input);
})(window.Raman);
