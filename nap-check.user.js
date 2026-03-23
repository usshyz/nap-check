// ==UserScript==
// @name         なっぷ予約チェッカー
// @namespace    nap-check
// @version      2.0
// @description  なっぷのキャンプ場プラン空き状況を定期チェックし通知する
// @match        https://www.nap-camp.com/*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @grant        GM_deleteValue
// @connect      discord.com
// @connect      discordapp.com
// @connect      www.nap-camp.com
// ==/UserScript==

(function () {
  'use strict';

  // ─── Facility detection ───
  function getFacilityInfo() {
    const m = location.pathname.match(/^\/(\w+)\/(\d+)/);
    return m ? { key: `${m[1]}/${m[2]}`, id: m[2] } : null;
  }

  const facility = getFacilityInfo();
  if (!facility) return;

  // ─── API ───
  const API_BASE = 'https://www.nap-camp.com/api/campsite';

  function fetchJSON(url) {
    return new Promise((resolve, reject) => {
      // Use GM_xmlhttpRequest to avoid CORS issues
      if (typeof GM_xmlhttpRequest !== 'undefined') {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          headers: { 'Accept': 'application/json' },
          onload: (res) => {
            try { resolve(JSON.parse(res.responseText)); }
            catch (e) { reject(e); }
          },
          onerror: reject,
        });
      } else {
        // Fallback for testing (same-origin)
        fetch(url, { headers: { 'Accept': 'application/json' } })
          .then(r => r.json())
          .then(resolve)
          .catch(reject);
      }
    });
  }

  // Fetch ALL plans (no date filter) - for config UI
  async function fetchAllPlans() {
    const data = await fetchJSON(`${API_BASE}/${facility.id}/plans`);
    return (data.list || []).map(normalizePlan);
  }

  // Fetch available plans for specific dates
  async function fetchAvailablePlans(checkinDate, checkoutDate) {
    const ci = new Date(checkinDate);
    const co = new Date(checkoutDate);
    const url = `${API_BASE}/${facility.id}/plans?check_in=${ci.getFullYear()}-${ci.getMonth() + 1}-${ci.getDate()}&check_out=${co.getFullYear()}-${co.getMonth() + 1}-${co.getDate()}`;
    const data = await fetchJSON(url);
    return (data.list || []).map(normalizePlan);
  }

  function normalizePlan(raw) {
    return {
      id: raw.id,
      name: raw.site_name,
      price: raw.price ? `${raw.price.base.toLocaleString()}円~` : '',
      category: raw.categories?.[0]?.name || '',
      siteType: raw.basic_info?.master_site_type || '',
      maxPersons: raw.basic_info?.site_num || 0,
      checkin: raw.basic_info?.check_in || '',
      checkout: raw.basic_info?.check_out || '',
    };
  }

  // ─── Storage helpers ───
  const DEFAULT_CONFIG = {
    filterMode: 'include',
    selectedPlanIds: [],
    checkinDate: '',
    checkoutDate: '',
  };

  function getConfig() {
    try {
      const raw = GM_getValue('config_' + facility.key, null);
      if (!raw) return { ...DEFAULT_CONFIG };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_CONFIG };
      return { ...DEFAULT_CONFIG, ...parsed };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  function saveConfig(config) {
    GM_setValue('config_' + facility.key, JSON.stringify(config));
  }

  // Cache all plans so config UI always has the full list
  function getCachedAllPlans() {
    try {
      const raw = GM_getValue('all_plans_' + facility.key, null);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveCachedAllPlans(plans) {
    GM_setValue('all_plans_' + facility.key, JSON.stringify(plans));
  }

  const DEFAULT_GLOBAL_CONFIG = {
    discordWebhookUrl: '',
    intervalMinutes: 3,
    browserNotification: true,
  };

  function getGlobalConfig() {
    try {
      const raw = GM_getValue('global_config', null);
      if (!raw) return { ...DEFAULT_GLOBAL_CONFIG };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_GLOBAL_CONFIG };
      return { ...DEFAULT_GLOBAL_CONFIG, ...parsed };
    } catch {
      return { ...DEFAULT_GLOBAL_CONFIG };
    }
  }

  function saveGlobalConfig(config) {
    GM_setValue('global_config', JSON.stringify(config));
  }

  const DEFAULT_MONITOR_STATE = {
    active: false,
    lastCheck: null,
    lastResult: null,
    lastHeartbeat: null,
  };

  function getMonitorState() {
    try {
      const raw = GM_getValue('monitor_state_' + facility.key, null);
      if (!raw) return { ...DEFAULT_MONITOR_STATE };
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_MONITOR_STATE };
      return { ...DEFAULT_MONITOR_STATE, ...parsed };
    } catch {
      return { ...DEFAULT_MONITOR_STATE };
    }
  }

  function saveMonitorState(state) {
    GM_setValue('monitor_state_' + facility.key, JSON.stringify(state));
  }

  // ─── Plan filtering ───
  function filterPlans(plans, config) {
    if (config.selectedPlanIds.length === 0) return plans;
    return plans.filter(plan => {
      const isSelected = config.selectedPlanIds.includes(plan.id);
      return config.filterMode === 'include' ? isSelected : !isSelected;
    });
  }

  // ─── Notifications ───
  function sendBrowserNotification(title, message) {
    if (typeof GM_notification !== 'undefined') {
      GM_notification({ title, text: message, timeout: 0, onclick: () => window.focus() });
    } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      new Notification(title, { body: message });
    }
  }

  function sendDiscordNotification(webhookUrl, facilityName, availablePlans, config) {
    if (!webhookUrl) return;
    const planList = availablePlans.map(p => `- ${p.name} (${p.price})`).join('\n');
    const dateInfo = config.checkinDate ? `${config.checkinDate} ~ ${config.checkoutDate}` : 'いつでも';
    const content = [
      `🏕️ **空き通知** - ${facilityName}`,
      `📅 ${dateInfo}`,
      `以下のプランに空きが出ました！`,
      planList,
      `🔗 ${location.href}`,
    ].join('\n');

    if (typeof GM_xmlhttpRequest !== 'undefined') {
      GM_xmlhttpRequest({
        method: 'POST',
        url: webhookUrl,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ content }),
        onerror: (err) => console.error('[なっぷチェッカー] Discord通知エラー:', err),
      });
    } else {
      fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      }).catch(() => {});
    }
  }

  function getFacilityName() {
    const h1 = document.querySelector('h1');
    return h1 ? h1.textContent.trim() : facility.key;
  }

  // ─── Monitor logic ───
  async function checkAvailability() {
    const config = getConfig();
    const globalConfig = getGlobalConfig();
    const facilityName = getFacilityName();
    const now = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const state = getMonitorState();
    state.lastCheck = now;

    try {
      let availablePlans;
      if (config.checkinDate && config.checkoutDate) {
        availablePlans = await fetchAvailablePlans(config.checkinDate, config.checkoutDate);
      } else {
        availablePlans = await fetchAllPlans();
      }

      // Filter to only the plans user is interested in
      const targetPlans = filterPlans(availablePlans, config);

      if (targetPlans.length > 0) {
        state.lastResult = `空きあり (${targetPlans.length}件: ${targetPlans.map(p => p.name).join(', ')})`;
        saveMonitorState(state);

        const planNames = targetPlans.map(p => p.name).join(', ');
        if (globalConfig.browserNotification) {
          sendBrowserNotification('なっぷ空き通知', `${facilityName} - ${planNames} に空きが出ました！`);
        }
        if (globalConfig.discordWebhookUrl) {
          sendDiscordNotification(globalConfig.discordWebhookUrl, facilityName, targetPlans, config);
        }

        // Stop monitoring after notification
        state.active = false;
        saveMonitorState(state);
        updatePanelUI();
      } else {
        state.lastResult = '空きなし';
        saveMonitorState(state);
        updatePanelUI();
      }
    } catch (err) {
      console.error('[なっぷチェッカー] チェックエラー:', err);
      state.lastResult = `エラー: ${err.message}`;
      saveMonitorState(state);
      updatePanelUI();
    }

    return state;
  }

  // ─── Monitor timer ───
  let monitorTimer = null;

  function startMonitoring() {
    const globalConfig = getGlobalConfig();
    const state = getMonitorState();
    state.active = true;
    state.lastHeartbeat = new Date().toISOString();
    saveMonitorState(state);

    const intervalMs = Math.max(1, globalConfig.intervalMinutes) * 60 * 1000;
    monitorTimer = setInterval(async () => {
      // Update heartbeat
      const s = getMonitorState();
      s.lastHeartbeat = new Date().toISOString();
      saveMonitorState(s);

      await checkAvailability();
      const updatedState = getMonitorState();
      if (!updatedState.active) {
        clearInterval(monitorTimer);
        monitorTimer = null;
      }
    }, intervalMs);

    // Warn user on page navigation
    window.addEventListener('beforeunload', onBeforeUnload);

    // Handle tab visibility changes - catch up after sleep/background
    document.addEventListener('visibilitychange', onVisibilityChange);

    updatePanelUI();
  }

  function stopMonitoring() {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    window.removeEventListener('beforeunload', onBeforeUnload);
    document.removeEventListener('visibilitychange', onVisibilityChange);

    const state = getMonitorState();
    state.active = false;
    saveMonitorState(state);
    updatePanelUI();
  }

  function onBeforeUnload(e) {
    const state = getMonitorState();
    if (state.active) {
      e.preventDefault();
      // Most browsers show a generic message regardless of returnValue
      e.returnValue = 'なっぷ予約チェッカーが監視中です。ページを離れると監視が停止します。';
    }
  }

  async function onVisibilityChange() {
    if (document.visibilityState !== 'visible') return;
    const state = getMonitorState();
    if (!state.active || !state.lastHeartbeat) return;

    const globalConfig = getGlobalConfig();
    const expectedIntervalMs = Math.max(1, globalConfig.intervalMinutes) * 60 * 1000;
    const elapsed = Date.now() - new Date(state.lastHeartbeat).getTime();

    // If more than 2x the interval has passed, the timer likely stalled (tab sleep etc.)
    if (elapsed > expectedIntervalMs * 2) {
      console.log(`[なっぷチェッカー] タブ復帰検知 (${Math.round(elapsed / 1000)}秒経過)、即時チェックします`);
      await checkAvailability();
      const updatedState = getMonitorState();
      updatedState.lastHeartbeat = new Date().toISOString();
      saveMonitorState(updatedState);
    }
  }

  // Detect if monitoring was interrupted (page was navigated away and came back)
  function checkForInterruption() {
    const state = getMonitorState();
    if (!state.active || !state.lastHeartbeat) return null;

    const globalConfig = getGlobalConfig();
    const expectedIntervalMs = Math.max(1, globalConfig.intervalMinutes) * 60 * 1000;
    const elapsed = Date.now() - new Date(state.lastHeartbeat).getTime();

    if (elapsed > expectedIntervalMs * 2) {
      const minutes = Math.round(elapsed / 60000);
      return `監視が${minutes}分間中断されていました（ページ遷移またはタブスリープ）`;
    }
    return null;
  }

  // ─── UI Panel ───
  let panelEl = null;
  let panelContentEl = null;
  let isCollapsed = GM_getValue('panel_collapsed', false);
  let initialized = false;

  function createPanel() {
    const existing = document.getElementById('nap-checker-panel');
    if (existing) existing.remove();

    panelEl = document.createElement('div');
    panelEl.id = 'nap-checker-panel';
    panelEl.innerHTML = `
      <style>
        #nap-checker-panel {
          position: fixed;
          bottom: 20px;
          right: 20px;
          width: 360px;
          max-height: 80vh;
          overflow-y: auto;
          background: #fff;
          border: 2px solid #2e7d32;
          border-radius: 12px;
          box-shadow: 0 4px 20px rgba(0,0,0,0.15);
          z-index: 99999;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          font-size: 13px;
          color: #333;
        }
        #nap-checker-panel * { box-sizing: border-box; }
        .ncp-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 14px;
          background: #2e7d32;
          color: #fff;
          border-radius: 10px 10px 0 0;
          cursor: pointer;
          user-select: none;
        }
        .ncp-header.ncp-collapsed { border-radius: 10px; }
        .ncp-header-title { font-weight: bold; font-size: 14px; }
        .ncp-header-toggle { font-size: 18px; line-height: 1; }
        .ncp-body { padding: 12px 14px; }
        .ncp-body.collapsed { display: none; height: 0; padding: 0; overflow: hidden; }
        .ncp-section { margin-bottom: 12px; }
        .ncp-section-title {
          font-weight: bold; font-size: 13px; color: #2e7d32;
          margin-bottom: 6px; border-bottom: 1px solid #e0e0e0; padding-bottom: 4px;
        }
        .ncp-row { display: flex; align-items: center; margin-bottom: 6px; gap: 8px; }
        .ncp-row label { flex: 1; cursor: pointer; }
        .ncp-btn {
          padding: 6px 14px; border: none; border-radius: 6px;
          cursor: pointer; font-size: 13px; font-weight: bold;
        }
        .ncp-btn-primary { background: #2e7d32; color: #fff; }
        .ncp-btn-primary:hover { background: #1b5e20; }
        .ncp-btn-danger { background: #c62828; color: #fff; }
        .ncp-btn-danger:hover { background: #b71c1c; }
        .ncp-btn-secondary { background: #e0e0e0; color: #333; }
        .ncp-btn-secondary:hover { background: #bdbdbd; }
        .ncp-input { width: 100%; padding: 6px 8px; border: 1px solid #ccc; border-radius: 4px; font-size: 13px; }
        .ncp-input-small {
          width: 60px; padding: 4px 6px; border: 1px solid #ccc;
          border-radius: 4px; font-size: 13px; text-align: center;
        }
        .ncp-radio-group { display: flex; gap: 12px; margin-bottom: 8px; }
        .ncp-radio-group label { display: flex; align-items: center; gap: 4px; cursor: pointer; }
        .ncp-plan-list {
          max-height: 250px; overflow-y: auto;
          border: 1px solid #e0e0e0; border-radius: 4px; padding: 6px;
        }
        .ncp-plan-item {
          display: flex; align-items: flex-start; gap: 6px;
          padding: 4px 0; border-bottom: 1px solid #f5f5f5;
        }
        .ncp-plan-item:last-child { border-bottom: none; }
        .ncp-plan-item input[type="checkbox"] { margin-top: 2px; }
        .ncp-plan-name { flex: 1; font-size: 12px; line-height: 1.3; }
        .ncp-plan-meta { font-size: 10px; color: #888; }
        .ncp-plan-price { font-size: 11px; color: #888; white-space: nowrap; }
        .ncp-status { padding: 8px; background: #f5f5f5; border-radius: 4px; font-size: 12px; color: #666; }
        .ncp-status-active { background: #e8f5e9; color: #2e7d32; }
        .ncp-monitor-btn { width: 100%; padding: 10px; font-size: 14px; }
        .ncp-select-actions { display: flex; gap: 4px; margin-top: 4px; }
        .ncp-select-actions button {
          font-size: 11px; padding: 2px 6px; border: 1px solid #ccc;
          border-radius: 3px; background: #fff; cursor: pointer;
        }
        .ncp-select-actions button:hover { background: #f0f0f0; }
        .ncp-loading { text-align: center; color: #888; padding: 8px; }
      </style>
      <div class="ncp-header ${isCollapsed ? 'ncp-collapsed' : ''}" id="ncp-header">
        <span class="ncp-header-title">なっぷ予約チェッカー</span>
        <span class="ncp-header-toggle" id="ncp-toggle">${isCollapsed ? '+' : '-'}</span>
      </div>
      <div class="ncp-body ${isCollapsed ? 'collapsed' : ''}" id="ncp-body"></div>
    `;

    document.body.appendChild(panelEl);
    panelContentEl = panelEl.querySelector('#ncp-body');

    panelEl.querySelector('#ncp-header').addEventListener('click', () => {
      isCollapsed = !isCollapsed;
      GM_setValue('panel_collapsed', isCollapsed);
      panelContentEl.classList.toggle('collapsed', isCollapsed);
      panelEl.querySelector('#ncp-header').classList.toggle('ncp-collapsed', isCollapsed);
      panelEl.querySelector('#ncp-toggle').textContent = isCollapsed ? '+' : '-';
    });

    updatePanelUI();
  }

  function updatePanelUI() {
    if (!panelContentEl) return;

    const config = getConfig();
    const globalConfig = getGlobalConfig();
    const state = getMonitorState();
    const cachedPlans = getCachedAllPlans();

    panelContentEl.innerHTML = `
      <!-- Monitor toggle -->
      <div class="ncp-section">
        <button class="ncp-btn ${state.active ? 'ncp-btn-danger' : 'ncp-btn-primary'} ncp-monitor-btn" id="ncp-monitor-toggle">
          監視: ${state.active ? 'ON - クリックで停止' : 'OFF - クリックで開始'}
        </button>
      </div>

      <!-- Status -->
      <div class="ncp-section">
        <div class="ncp-status ${state.active ? 'ncp-status-active' : ''}">
          ${state.lastCheck ? `最終チェック: ${state.lastCheck} → ${state.lastResult || '---'}` : 'まだチェックしていません'}
          ${state.active ? `<br>次回チェック: ${globalConfig.intervalMinutes}分後` : ''}
        </div>
        ${(() => {
          const interruption = checkForInterruption();
          return interruption ? `<div style="margin-top:4px;padding:6px 8px;background:#fff3e0;color:#e65100;border-radius:4px;font-size:12px;">⚠ ${interruption}</div>` : '';
        })()}
      </div>

      <!-- Date settings -->
      <div class="ncp-section">
        <div class="ncp-section-title">日付設定</div>
        <div class="ncp-row">
          <label style="flex:none;width:80px;">チェックイン:</label>
          <input type="date" class="ncp-input" id="ncp-checkin-date"
            value="${escapeHtml(config.checkinDate)}" style="flex:1;">
        </div>
        <div class="ncp-row">
          <label style="flex:none;width:80px;">チェックアウト:</label>
          <input type="date" class="ncp-input" id="ncp-checkout-date"
            value="${escapeHtml(config.checkoutDate)}" style="flex:1;">
        </div>
        <div style="font-size:11px;color:#888;margin-top:2px;">
          未設定の場合「いつでも」（全日程）でチェックします
        </div>
      </div>

      <!-- Plan settings -->
      <div class="ncp-section">
        <div class="ncp-section-title">プラン設定</div>
        <div class="ncp-radio-group">
          <label>
            <input type="radio" name="ncp-filter-mode" value="include" ${config.filterMode === 'include' ? 'checked' : ''}>
            選択したプランのみ
          </label>
          <label>
            <input type="radio" name="ncp-filter-mode" value="exclude" ${config.filterMode === 'exclude' ? 'checked' : ''}>
            選択したプラン以外
          </label>
        </div>
        <button class="ncp-btn ncp-btn-secondary" id="ncp-load-plans" style="width:100%; margin-bottom:8px;">
          プラン読み込み (API) ${cachedPlans.length > 0 ? `(キャッシュ: ${cachedPlans.length}件)` : ''}
        </button>
        ${cachedPlans.length > 0 ? `
          <div class="ncp-plan-list" id="ncp-plan-list">
            ${cachedPlans.map(plan => `
              <div class="ncp-plan-item">
                <input type="checkbox" id="ncp-plan-${plan.id}" data-plan-id="${plan.id}"
                  ${config.selectedPlanIds.includes(plan.id) ? 'checked' : ''}>
                <label for="ncp-plan-${plan.id}">
                  <div class="ncp-plan-name">${escapeHtml(plan.name)}</div>
                  <div class="ncp-plan-meta">${escapeHtml(plan.siteType)} / ${plan.maxPersons}名まで / ${escapeHtml(plan.category)}</div>
                </label>
                <span class="ncp-plan-price">${escapeHtml(plan.price)}</span>
              </div>
            `).join('')}
          </div>
          <div class="ncp-select-actions">
            <button id="ncp-select-all">全選択</button>
            <button id="ncp-select-none">全解除</button>
          </div>
        ` : '<div style="color:#999;font-size:12px;">「プラン読み込み」を押して全プランを取得してください</div>'}
      </div>

      <!-- Notification settings -->
      <div class="ncp-section">
        <div class="ncp-section-title">通知設定</div>
        <div class="ncp-row">
          <label>Discord Webhook URL:</label>
        </div>
        <div class="ncp-row">
          <input type="text" class="ncp-input" id="ncp-discord-url"
            value="${escapeHtml(globalConfig.discordWebhookUrl)}"
            placeholder="https://discord.com/api/webhooks/...">
        </div>
        <div class="ncp-row">
          <label>
            <input type="checkbox" id="ncp-browser-notify" ${globalConfig.browserNotification ? 'checked' : ''}>
            ブラウザ通知
          </label>
          <button class="ncp-btn ncp-btn-secondary" id="ncp-test-notify" style="font-size:11px;padding:3px 8px;">テスト通知</button>
        </div>
      </div>

      <!-- Check settings -->
      <div class="ncp-section">
        <div class="ncp-section-title">チェック設定</div>
        <div class="ncp-row">
          <label>チェック間隔:</label>
          <input type="number" class="ncp-input-small" id="ncp-interval" min="1" max="60"
            value="${globalConfig.intervalMinutes}">
          <span>分</span>
        </div>
      </div>

      <!-- Save button -->
      <div class="ncp-section">
        <button class="ncp-btn ncp-btn-primary" id="ncp-save" style="width:100%;">設定保存</button>
      </div>

      <!-- Reset -->
      <div class="ncp-section" style="border-top:1px solid #e0e0e0;padding-top:8px;">
        <div style="display:flex;gap:4px;">
          <button class="ncp-btn ncp-btn-secondary" id="ncp-reset-facility"
            style="flex:1;font-size:11px;padding:4px;">この施設のデータをリセット</button>
          <button class="ncp-btn ncp-btn-secondary" id="ncp-reset-all"
            style="flex:1;font-size:11px;padding:4px;color:#c62828;">全データリセット</button>
        </div>
        <div style="font-size:10px;color:#999;margin-top:4px;">
          保存キー: config_${facility.key}, all_plans_${facility.key}, monitor_state_${facility.key}, global_config
        </div>
      </div>
    `;

    bindPanelEvents();
  }

  function bindPanelEvents() {
    // Monitor toggle
    const toggleBtn = document.getElementById('ncp-monitor-toggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', async () => {
        const state = getMonitorState();
        if (state.active) {
          stopMonitoring();
        } else {
          saveSettings();
          toggleBtn.textContent = 'チェック中...';
          toggleBtn.disabled = true;
          await checkAvailability();
          toggleBtn.disabled = false;
          const updatedState = getMonitorState();
          if (updatedState.active === false && updatedState.lastResult && !updatedState.lastResult.startsWith('空きあり')) {
            // No availability found, start periodic monitoring
            startMonitoring();
          }
          updatePanelUI();
        }
      });
    }

    // Load plans via API
    const loadBtn = document.getElementById('ncp-load-plans');
    if (loadBtn) {
      loadBtn.addEventListener('click', async () => {
        loadBtn.textContent = '読み込み中...';
        loadBtn.disabled = true;
        try {
          const plans = await fetchAllPlans();
          saveCachedAllPlans(plans);
          console.log(`[なっぷチェッカー] ${plans.length}件のプランを取得`);
          plans.forEach(p => console.log(`  - [${p.id}] ${p.name} (${p.price})`));
          updatePanelUI();
        } catch (err) {
          console.error('[なっぷチェッカー] プラン取得エラー:', err);
          loadBtn.textContent = 'エラー: ' + err.message;
          loadBtn.disabled = false;
        }
      });
    }

    // Select all / none
    document.getElementById('ncp-select-all')?.addEventListener('click', () => {
      panelContentEl.querySelectorAll('#ncp-plan-list input[type="checkbox"]').forEach(cb => cb.checked = true);
    });
    document.getElementById('ncp-select-none')?.addEventListener('click', () => {
      panelContentEl.querySelectorAll('#ncp-plan-list input[type="checkbox"]').forEach(cb => cb.checked = false);
    });

    // Test notification
    document.getElementById('ncp-test-notify')?.addEventListener('click', () => {
      const facilityName = getFacilityName();
      if (document.getElementById('ncp-browser-notify').checked) {
        sendBrowserNotification('なっぷチェッカー テスト', `${facilityName} - テスト通知です`);
      }
      const discordUrl = document.getElementById('ncp-discord-url').value.trim();
      if (discordUrl) {
        sendDiscordNotification(discordUrl, facilityName, [{ name: 'テストプラン', price: '1,000円~' }], getConfig());
      }
    });

    // Save
    document.getElementById('ncp-save')?.addEventListener('click', saveSettings);

    // Reset facility data
    document.getElementById('ncp-reset-facility')?.addEventListener('click', () => {
      if (confirm(`この施設 (${facility.key}) の設定・キャッシュ・監視状態をリセットしますか？`)) {
        stopMonitoring();
        resetFacilityData();
        updatePanelUI();
      }
    });

    // Reset all data
    document.getElementById('ncp-reset-all')?.addEventListener('click', () => {
      if (confirm('全施設の設定・キャッシュ・グローバル設定をリセットしますか？')) {
        stopMonitoring();
        resetAllData();
        updatePanelUI();
      }
    });
  }

  function saveSettings() {
    const config = getConfig();
    const globalConfig = getGlobalConfig();

    // Filter mode
    const filterRadio = panelContentEl.querySelector('input[name="ncp-filter-mode"]:checked');
    if (filterRadio) config.filterMode = filterRadio.value;

    // Selected plans (by ID)
    config.selectedPlanIds = [];
    panelContentEl.querySelectorAll('#ncp-plan-list input[type="checkbox"]').forEach(cb => {
      if (cb.checked) config.selectedPlanIds.push(parseInt(cb.dataset.planId, 10));
    });

    // Dates
    const ci = document.getElementById('ncp-checkin-date');
    const co = document.getElementById('ncp-checkout-date');
    if (ci) config.checkinDate = ci.value;
    if (co) config.checkoutDate = co.value;

    // Discord webhook
    const discord = document.getElementById('ncp-discord-url');
    if (discord) globalConfig.discordWebhookUrl = discord.value.trim();

    // Browser notification
    const bn = document.getElementById('ncp-browser-notify');
    if (bn) globalConfig.browserNotification = bn.checked;

    // Interval
    const intv = document.getElementById('ncp-interval');
    if (intv) globalConfig.intervalMinutes = Math.max(1, parseInt(intv.value, 10) || 3);

    saveConfig(config);
    saveGlobalConfig(globalConfig);

    const saveBtn = document.getElementById('ncp-save');
    if (saveBtn) {
      const orig = saveBtn.textContent;
      saveBtn.textContent = '保存しました';
      saveBtn.style.background = '#66bb6a';
      setTimeout(() => { saveBtn.textContent = orig; saveBtn.style.background = ''; }, 1500);
    }
  }

  // ─── Data management ───
  function deleteValue(key) {
    if (typeof GM_deleteValue !== 'undefined') {
      GM_deleteValue(key);
    } else {
      // Fallback: store empty string (falsy for our getters)
      GM_setValue(key, '');
    }
  }

  function resetFacilityData() {
    deleteValue('config_' + facility.key);
    deleteValue('all_plans_' + facility.key);
    deleteValue('monitor_state_' + facility.key);
  }

  function resetAllData() {
    resetFacilityData();
    deleteValue('global_config');
    deleteValue('panel_collapsed');
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  // ─── Initialization ───
  async function init() {
    if (initialized) return;
    initialized = true;

    console.log(`[なっぷチェッカー] 施設: ${facility.key}`);

    // Create UI panel immediately
    createPanel();

    // Auto-load plans if not cached
    const cached = getCachedAllPlans();
    if (cached.length === 0) {
      try {
        const plans = await fetchAllPlans();
        saveCachedAllPlans(plans);
        console.log(`[なっぷチェッカー] ${plans.length}件のプランを自動取得`);
        updatePanelUI();
      } catch (err) {
        console.error('[なっぷチェッカー] 初回プラン取得エラー:', err);
      }
    }

    // Resume monitoring if it was active (e.g., page was reloaded or navigated back)
    const state = getMonitorState();
    if (state.active) {
      // リロードかページ遷移かを判定
      const navEntry = performance.getEntriesByType('navigation')[0];
      const isReload = navEntry && navEntry.type === 'reload';

      if (isReload) {
        // リロードの場合は監視を再開
        const interruption = checkForInterruption();
        if (interruption) {
          console.log(`[なっぷチェッカー] ${interruption}`);
        }
        console.log('[なっぷチェッカー] 監視を再開します');

        // Immediate check on resume
        await checkAvailability();
        const updatedState = getMonitorState();
        if (!updatedState.lastResult?.startsWith('空きあり')) {
          // No availability found, restart periodic monitoring
          startMonitoring();
        }
      } else {
        // ページ遷移からの復帰の場合は監視を停止
        console.log('[なっぷチェッカー] ページ遷移を検知したため監視を停止します');
        state.active = false;
        saveMonitorState(state);
        updatePanelUI();
      }
    }

    // Register Tampermonkey menu commands
    if (typeof GM_registerMenuCommand !== 'undefined') {
      GM_registerMenuCommand('この施設のデータをリセット', () => {
        if (confirm(`${facility.key} のデータをリセットしますか？`)) {
          stopMonitoring();
          resetFacilityData();
          updatePanelUI();
        }
      });
      GM_registerMenuCommand('全データをリセット', () => {
        if (confirm('なっぷチェッカーの全データをリセットしますか？')) {
          stopMonitoring();
          resetAllData();
          updatePanelUI();
        }
      });
    }

    // Request notification permission
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
