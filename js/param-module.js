/* ============================================================
   param-module.js · 参数调节（负责人 B 负责填充）
   ------------------------------------------------------------
   职责：按所选模型渲染参数控件、收集参数值、重置
   对外接口：Raman.Params.init()
   产出：Raman.EVENTS.PARAMS_CHANGED
   说明：不同模型的参数定义见 PARAM_DEFS，B 可自由扩展
   ============================================================ */

(function (R) {
  'use strict';

  /* 每种模型的参数定义：id → { label, type, min, max, step, default, format } */
  const PARAM_DEFS = {
    levels:    { label: '分解层数',   type: 'range',  min: 1,  max: 8,   value: 4,  format: v => String(v) },
    threshold: { label: '阈值系数',   type: 'range',  min: 0,  max: 100, value: 50, format: v => (v / 100).toFixed(2) },
    wavelet:   { label: '小波基',     type: 'select', options: ['db4', 'sym8', 'coif2'], value: 'db4' },
    window:    { label: '窗口大小',   type: 'range',  min: 3,  max: 31,  value: 9,  format: v => String(v | 1) },
    poly:      { label: '多项式阶数', type: 'range',  min: 1,  max: 5,   value: 3,  format: v => String(v) },
    kernel:    { label: '核大小',     type: 'range',  min: 3,  max: 15,  value: 5,  format: v => String(v | 1) },
    strength:  { label: '去噪强度',   type: 'range',  min: 0,  max: 100, value: 60, format: v => String(v) }
  };

  const Params = {
    init() {
      this.list = document.getElementById('param-list');
      this.context = document.getElementById('param-context');

      R.Bus.on(R.EVENTS.MODEL_CHANGED, payload => {
        this.render(payload.params);
        this.context.textContent = '当前模型：' + payload.name;
      });

      document.getElementById('reset-params-btn').addEventListener('click', () => {
        this.collectModelParams(); // 重新渲染即恢复默认
      });

      // 初始化为当前模型（wavelet）
      this.render(['levels', 'threshold', 'wavelet']);
    },

    render(paramIds) {
      this.list.innerHTML = '';
      paramIds.forEach(id => {
        const def = PARAM_DEFS[id];
        if (!def) return;
        const row = document.createElement('div');
        row.className = 'param-row';
        if (def.type === 'range') {
          row.innerHTML =
            '<div class="param-label"><span>' + def.label + '</span><output id="out-' + id + '">' +
            def.format(def.value) + '</output></div>' +
            '<input type="range" id="param-' + id + '" min="' + def.min + '" max="' + def.max +
            '" value="' + def.value + '" />';
          const input = row.querySelector('input');
          const out = row.querySelector('output');
          input.addEventListener('input', () => {
            out.textContent = def.format(Number(input.value));
            this.emit();
          });
        } else if (def.type === 'select') {
          row.innerHTML =
            '<div class="param-label"><span>' + def.label + '</span><output>' + def.value + '</output></div>' +
            '<select id="param-' + id + '" class="select-ctrl">' +
            def.options.map(o => '<option value="' + o + '"' + (o === def.value ? ' selected' : '') + '>' + o + '</option>').join('') +
            '</select>';
          row.querySelector('select').addEventListener('change', () => this.emit());
        }
        this.list.appendChild(row);
      });
      this.emit();
    },

    collectModelParams() {
      const ids = (R.Model.getModels()[R.State.model] || {}).params || [];
      this.render(ids);
    },

    /* 返回某模型的默认参数对象 */
    getDefaults(modelId) {
      const ids = (R.Model.getModels()[modelId] || {}).params || [];
      const out = {};
      ids.forEach(id => { if (PARAM_DEFS[id]) out[id] = PARAM_DEFS[id].value; });
      return out;
    },

    /* 应用一组参数（预设 / 分享链接）：渲染后逐个设置控件值 */
    apply(modelId, values) {
      const ids = (R.Model.getModels()[modelId] || {}).params || [];
      if (!ids.length) return;
      this.render(ids);
      ids.forEach(id => {
        if (values == null || values[id] == null) return;
        const el = document.getElementById('param-' + id);
        if (!el) return;
        const def = PARAM_DEFS[id];
        if (def && def.type === 'range') {
          const v = R.Utils.clamp(Number(values[id]), def.min, def.max);
          el.value = v;
          const out = document.getElementById('out-' + id);
          if (out) out.textContent = def.format(v);
        } else {
          el.value = String(values[id]);
        }
      });
      this.emit();
    },

    /* 当前参数的拷贝 */
    snapshot() { return Object.assign({}, R.State.params); },

    collect() {
      const ids = (R.Model.getModels()[R.State.model] || {}).params || [];
      const out = {};
      ids.forEach(id => {
        const el = document.getElementById('param-' + id);
        if (el) out[id] = el.type === 'range' ? Number(el.value) : el.value;
      });
      return out;
    },

    emit() {
      R.State.params = this.collect();
      R.Bus.emit(R.EVENTS.PARAMS_CHANGED, R.State.params);
    }
  };

  R.register('Params', Params);
})(window.Raman);
