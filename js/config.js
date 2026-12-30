/* ============================================================
   config.js · 全局配置与模块间接口约定（负责人 A 维护）
   ------------------------------------------------------------
   三位成员都依赖此文件。请勿随意改动字段结构，
   需要新增字段时先在这里登记，再同步给其他两人。
   ============================================================ */

(function (global) {
  'use strict';

  /* ---------- 1. 统一数据格式（核心约定） ----------
     所有模块之间只传递这种结构的光谱对象：
     {
       x:    [520.1, 520.3, ...],   // 拉曼位移 (cm^-1)
       y:    [1842, 1901, ...],     // 强度
       meta: { source: 'demo', points: 1024, unit: 'cm^-1' }
     }
  */
  function makeSpectrum(x, y, meta) {
    return {
      x: Array.from(x, Number),
      y: Array.from(y, Number),
      meta: Object.assign({ source: 'unknown', points: x.length, unit: 'cm^-1' }, meta || {})
    };
  }

  /* ---------- 2. 极简事件总线，用于模块解耦 ---------- */
  const listeners = {};
  const Bus = {
    on(event, fn) {
      (listeners[event] || (listeners[event] = [])).push(fn);
      return this;
    },
    emit(event, payload) {
      (listeners[event] || []).forEach(fn => {
        try { fn(payload); } catch (e) { console.error('[Bus] ' + event, e); }
      });
      return this;
    }
  };

  /* 事件名登记表（三人共用，避免拼写不一致） */
  const EVENTS = {
    SIGNAL_READY: 'signal:ready',        // 输入端产出有效光谱
    MODEL_CHANGED: 'model:changed',      // 用户切换模型
    PARAMS_CHANGED: 'params:changed',    // 参数被调整
    RUN_REQUEST: 'run:request',          // 点击"执行去噪"
    RESULT_READY: 'result:ready',        // 算法产出去噪结果
    SIM_ACQUIRED: 'sim:acquired',        // 虚拟仪器采集完成，产出模拟光谱
    PEAKS_READY: 'peaks:ready',          // 峰检测完成，产出峰列表
    METRICS_READY: 'metrics:ready',      // 去噪质量指标计算完成
    COMPARE_READY: 'compare:ready',      // 多模型对比完成
    MATCH_READY: 'match:ready',          // 谱库匹配完成
    PRESET_APPLIED: 'preset:applied',    // 已应用一个参数预设 / 分享链接
    BATCH_READY: 'batch:ready'           // 批量处理完成
  };

  /* ---------- 3. 共享状态 ---------- */
  const State = {
    raw: null,          // 原始光谱
    result: null,       // 去噪结果
    model: 'wavelet',   // 当前模型
    params: {},         // 当前参数
    acquisition: null,  // 虚拟仪器采集参数（供 AI 分析参考）
    peaks: [],          // 从去噪结果中检测到的峰列表
    metrics: null,      // 最近一次去噪的质量指标
    compare: null,      // 多模型对比结果
    match: [],          // 谱库匹配 Top-N 候选
    history: [],        // 实验记录（本次会话内的处理记录）
    lastReport: null,   // 最近一次 AI/本地分析文本
    spectrumSpec: null  // 当前展示数据的完整可复现快照（采集参数、模型、参数、峰）
  };

  /* ---------- 3.5 拉曼通用常量 ---------- */
  const CONST = {
    HBAR_C_CM: 1.23984193e-4, // ℏc (eV·cm) 等换算常量占位
    PEAK_DETECT: { minHeightRatio: 0.06, noiseK: 5 }
  };

  /* ---------- 4. 工具函数 ---------- */
  const Utils = {
    clamp(v, min, max) { return Math.min(max, Math.max(min, v)); },
    parseNumericPairs(text) {
      // 支持逗号、空格、制表符分隔的两列文本
      const x = [], y = [];
      text.split(/\r?\n/).forEach(line => {
        const parts = line.trim().split(/[\s,;]+/).filter(Boolean);
        if (parts.length >= 2) {
          const a = Number(parts[0]), b = Number(parts[1]);
          if (!Number.isNaN(a) && !Number.isNaN(b)) { x.push(a); y.push(b); }
        } else if (parts.length === 1) {
          const b = Number(parts[0]);
          if (!Number.isNaN(b)) { x.push(x.length); y.push(b); }
        }
      });
      return x.length ? makeSpectrum(x, y, { source: 'paste' }) : null;
    },
    download(content, filename, mime) {
      const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    },
    escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    },
    /* 将十进制 rgb 混色，便于生成派生配色 */
    mix(hexA, hexB, t) {
      const a = parseInt(hexA.slice(1), 16), b = parseInt(hexB.slice(1), 16);
      const r = Math.round(((a >> 16) & 255) * (1 - t) + ((b >> 16) & 255) * t);
      const g = Math.round(((a >> 8) & 255) * (1 - t) + ((b >> 8) & 255) * t);
      const bl = Math.round((a & 255) * (1 - t) + (b & 255) * t);
      return '#' + [r, g, bl].map(v => v.toString(16).padStart(2, '0')).join('');
    },
    /* 安全的 base64url 编解码（支持中文 UTF-8）；语义方向更直观：先 encode 再 decode */
    b64encode(str) {
      return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    },
    b64decode(str) {
      const s = str.replace(/-/g, '+').replace(/_/g, '/');
      return decodeURIComponent(escape(atob(s + '='.repeat((4 - s.length % 4) % 4))));
    },
    /* 复制文本到剪贴板，返回 Promise<boolean> */
    copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => fallback());
      }
      return Promise.resolve(fallback());
      function fallback() {
        try {
          const ta = document.createElement('textarea');
          ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          return ok;
        } catch (e) { return false; }
      }
    },
    /* 当前时间戳（本地可读） */
    now() {
      const d = new Date();
      const p = n => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }
  };

  global.Raman = {
    makeSpectrum, Bus, EVENTS, State, Utils,
    version: '0.6.0',
    register(name, module) { global.Raman[name] = module; }
  };
})(window);
