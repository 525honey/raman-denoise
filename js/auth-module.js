/* ============================================================
   auth-module.js · 登录状态 / 用户菜单 / 修改密码（负责人 A）
   ------------------------------------------------------------
   服务端已启用访问控制时：
   - 页面本身由服务端守卫（未登录返回登录页），登录后进入
   - 登录后拉取 /api/auth/status，在页头显示当前用户与「修改密码 / 退出」
   说明：纯静态打开（file://）或 AUTH_ENABLED=0 时自动隐藏用户菜单。
   ============================================================ */

(function (R) {
  'use strict';

  const Auth = {
    init() {
      this.menu = document.getElementById('user-menu');
      this.userName = document.getElementById('user-name');
      this.logoutBtn = document.getElementById('logout-btn');
      this.passBtn = document.getElementById('change-pass-btn');
      this.passBox = document.getElementById('pass-box');
      this.passOld = document.getElementById('pass-old');
      this.passNew = document.getElementById('pass-new');
      this.passSave = document.getElementById('pass-save');
      this.passCancel = document.getElementById('pass-cancel');
      this.passMsg = document.getElementById('pass-msg');
      if (!this.menu) return;

      if (this.logoutBtn) this.logoutBtn.addEventListener('click', () => this.logout());
      if (this.passBtn) this.passBtn.addEventListener('click', () => this.togglePassBox());
      if (this.passCancel) this.passCancel.addEventListener('click', () => { this.passBox.hidden = true; });
      if (this.passSave) this.passSave.addEventListener('click', () => this.changePassword());
      this.refresh();
    },

    async refresh() {
      try {
        const resp = await fetch('/api/auth/status', { cache: 'no-store' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        if (data.enabled && data.authenticated) {
          this.menu.hidden = false;
          if (this.userName) this.userName.textContent = (data.user && (data.user.display || data.user.username)) || '用户';
        } else {
          this.menu.hidden = true;
        }
      } catch (e) {
        // 纯静态 / 无后端：隐藏用户菜单
        this.menu.hidden = true;
      }
    },

    togglePassBox() {
      if (!this.passBox) return;
      this.passBox.hidden = !this.passBox.hidden;
      if (!this.passBox.hidden && this.passMsg) this.passMsg.textContent = '';
    },

    async changePassword() {
      const oldPassword = this.passOld.value;
      const newPassword = this.passNew.value;
      if (!oldPassword || !newPassword) { this.passMsg.textContent = '请填写原密码和新密码'; return; }
      if (newPassword.length < 6) { this.passMsg.textContent = '新密码至少 6 位'; return; }
      this.passSave.disabled = true;
      try {
        const resp = await fetch('/api/auth/change-password', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ oldPassword, newPassword })
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        this.passOld.value = ''; this.passNew.value = '';
        this.passMsg.textContent = data.message || '密码已修改';
        this.passMsg.className = 'pass-msg ok';
      } catch (e) {
        this.passMsg.textContent = e.message;
        this.passMsg.className = 'pass-msg err';
      } finally { this.passSave.disabled = false; }
    },

    async logout() {
      try {
        await fetch('/api/auth/logout', { method: 'POST' });
      } catch (e) { /* 忽略 */ }
      location.reload();
    }
  };

  R.register('Auth', Auth);
})(window.Raman);
