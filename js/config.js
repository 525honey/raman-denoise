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
    PEAKS_READY: 'peaks:ready'           // 峰检测完成，产出峰列表
  };

  /* ---------- 3. 共享状态 ---------- */
  const State = {
    raw: null,        // 原始光谱
    result: null,     // 去噪结果
    model: 'wavelet', // 当前模型
    params: {},       // 当前参数
    acquisition: null,// 虚拟仪器采集参数（供 AI 分析参考）
    peaks: []         // 从去噪结果中检测到的峰列表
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
    }
  };

  global.Raman = {
    makeSpectrum, Bus, EVENTS, State, Utils,
    version: '0.2.0',
    register(name, module) { global.Raman[name] = module; }
  };
})(window);
