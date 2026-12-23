/* ST-Raccoon-Cache V0.3
 * 针对柏宝书副 API 请求的缓存友好型优化
 * 默认关闭。支持观察模式与优化模式 + 基础设置面板。
 * 不修改上游、不额外调用 API、不上传数据。
 */

(function () {
  'use strict';

  const SETTINGS_KEY = 'st_raccoon_cache';
  const DEFAULT_SETTINGS = {
    enabled: false,
    observeOnly: true,
    optimize: false,
    logToConsole: true
  };

  let settings = { ...DEFAULT_SETTINGS };
  let originalFetch = null;
  let stats = {
    requests: 0,
    identified: 0,
    optimized: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    prefixImproved: 0
  };

  function loadSettings() {
    try {
      const ctx = SillyTavern.getContext?.();
      const saved = ctx?.extensionSettings?.[SETTINGS_KEY];
      if (saved) Object.assign(settings, saved);
    } catch (e) { /* ignore */ }
  }

  function saveSettings() {
    try {
      const ctx = SillyTavern.getContext?.();
      if (ctx?.extensionSettings) {
        ctx.extensionSettings[SETTINGS_KEY] = { ...settings };
        ctx.saveSettingsDebounced?.();
      }
    } catch (e) { /* ignore */ }
  }

  function isBaiBaiRequest(body) {
    if (!body || typeof body !== 'object') return false;
    if (body.tool_choice !== 'none') return false;
    const messages = body.messages;
    if (!Array.isArray(messages) || messages.length === 0) return false;
    const text = messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    return /\[BBS_REQ:/.test(text) ||
           /【主角当前档案规则】/.test(text) ||
           /【物品规则】/.test(text) ||
           /检查记录与最终结果输出协议/.test(text) ||
           /柏宝书/.test(text);
  }

  function optimizeMessages(messages) {
    if (!Array.isArray(messages) || messages.length < 2) return messages;
    const fixedRules = [];
    const dynamic = [];
    for (const msg of messages) {
      const content = typeof msg.content === 'string' ? msg.content : '';
      const isFixedRule = msg.role === 'system' && (
        /【主角当前档案规则】/.test(content) ||
        /【物品规则】/.test(content) ||
        /【计划|悬念】/.test(content) ||
        /输出协议|检查记录/.test(content)
      );
      if (isFixedRule) fixedRules.push(msg);
      else dynamic.push(msg);
    }
    if (fixedRules.length === 0) return messages;
    const reordered = [...fixedRules, ...dynamic];
    const changed = reordered.some((m, i) => m !== messages[i]);
    return changed ? reordered : messages;
  }

  function estimatePrefixStability(messages) {
    if (!Array.isArray(messages)) return 0;
    let fixedLen = 0, total = 0;
    for (const msg of messages) {
      const len = (typeof msg.content === 'string' ? msg.content.length : 0);
      total += len;
      if (msg.role === 'system' && /【主角|物品|计划|输出协议|检查记录】/.test(msg.content || '')) {
        fixedLen += len;
      }
    }
    return total > 0 ? Math.round((fixedLen / total) * 100) : 0;
  }

  function extractUsage(responseData) {
    const usage = responseData?.usage || responseData?.choices?.[0]?.usage || {};
    return {
      input: usage.prompt_tokens || usage.input_tokens || null,
      output: usage.completion_tokens || usage.output_tokens || null,
      cacheHit: usage.prompt_cache_hit_tokens || usage.cache_hit_tokens || null,
      cacheMiss: usage.prompt_cache_miss_tokens || usage.cache_miss_tokens || null
    };
  }

  function updateStatsUI() {
    const el = document.getElementById('raccoon-stats');
    if (!el) return;
    const totalCache = stats.cacheHitTokens + stats.cacheMissTokens;
    const hitRate = totalCache > 0
      ? ((stats.cacheHitTokens / totalCache) * 100).toFixed(1) + '%'
      : '未知';
    el.innerHTML = `
      识别: ${stats.identified} | 优化: ${stats.optimized} | 前缀改善: ${stats.prefixImproved}<br>
      输入 Token: ${stats.inputTokens || '未知'} | 输出 Token: ${stats.outputTokens || '未知'}<br>
      缓存命中率: ${hitRate}
    `;
  }

  function bindSettingsUI() {
    const enabled = document.getElementById('raccoon-enabled');
    const observe = document.getElementById('raccoon-observe');
    const optimize = document.getElementById('raccoon-optimize');
    const resetBtn = document.getElementById('raccoon-reset');

    if (!enabled) return;

    enabled.checked = settings.enabled;
    observe.checked = settings.observeOnly;
    optimize.checked = settings.optimize;

    enabled.onchange = () => {
      settings.enabled = enabled.checked;
      saveSettings();
      if (settings.enabled) installFetchHook();
      else uninstallFetchHook();
    };
    observe.onchange = () => {
      settings.observeOnly = observe.checked;
      saveSettings();
    };
    optimize.onchange = () => {
      settings.optimize = optimize.checked;
      saveSettings();
    };
    if (resetBtn) {
      resetBtn.onclick = () => {
        Object.keys(stats).forEach(k => { stats[k] = 0; });
        updateStatsUI();
      };
    }
    updateStatsUI();
  }

  async function installFetchHook() {
    if (originalFetch) return;
    originalFetch = window.fetch.bind(window);

    window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : (input?.url || '');
      const isGenerate = url.includes('/api/backends/chat-completions/generate');

      if (!settings.enabled || !isGenerate || !init || init.method !== 'POST') {
        return originalFetch(input, init);
      }

      let body;
      try {
        body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
      } catch {
        return originalFetch(input, init);
      }

      stats.requests++;
      if (!isBaiBaiRequest(body)) {
        return originalFetch(input, init);
      }

      stats.identified++;
      const originalStability = estimatePrefixStability(body.messages);
      let didOptimize = false;

      if (settings.optimize && !settings.observeOnly) {
        try {
          const newMessages = optimizeMessages(body.messages);
          if (newMessages !== body.messages) {
            const newStability = estimatePrefixStability(newMessages);
            if (newStability >= originalStability) {
              body.messages = newMessages;
              init.body = JSON.stringify(body);
              didOptimize = true;
              stats.optimized++;
              if (newStability > originalStability) stats.prefixImproved++;
            }
          }
        } catch (e) {
          console.warn('[ST-Raccoon-Cache] 优化异常，回退原始请求', e);
        }
      }

      if (settings.logToConsole) {
        console.debug('[ST-Raccoon-Cache] 识别到柏宝书副请求', {
          observeOnly: settings.observeOnly,
          optimized: didOptimize,
          stability: originalStability + '%'
        });
      }

      const response = await originalFetch(input, init);

      try {
        const clone = response.clone();
        const data = await clone.json();
        const usage = extractUsage(data);
        if (usage.input != null) stats.inputTokens += usage.input;
        if (usage.output != null) stats.outputTokens += usage.output;
        if (usage.cacheHit != null) stats.cacheHitTokens += usage.cacheHit;
        if (usage.cacheMiss != null) stats.cacheMissTokens += usage.cacheMiss;
        updateStatsUI();
      } catch { /* 流式或非 JSON */ }

      return response;
    };
  }

  function uninstallFetchHook() {
    if (originalFetch) {
      window.fetch = originalFetch;
      originalFetch = null;
    }
  }

  async function injectSettings() {
    try {
      const container = document.querySelector('#extensions_settings') ||
                        document.querySelector('.extensions_block') ||
                        document.querySelector('#extensions');
      if (!container) return;

      const existing = document.getElementById('raccoon-cache-panel-root');
      if (existing) existing.remove();

      const root = document.createElement('div');
      root.id = 'raccoon-cache-panel-root';
      try {
        const resp = await fetch('/scripts/extensions/third-party/ST-Raccoon-Cache/settings.html');
        if (resp.ok) {
          root.innerHTML = await resp.text();
        } else {
          root.innerHTML = '<div style="padding:8px;color:#9c4540;">设置面板加载失败（请确认扩展已安装）</div>';
        }
      } catch {
        root.innerHTML = '<div style="padding:8px;color:#9c4540;">设置面板加载失败</div>';
      }
      container.appendChild(root);
      bindSettingsUI();
    } catch (e) {
      console.warn('[ST-Raccoon-Cache] 设置面板注入失败', e);
    }
  }

  function init() {
    loadSettings();
    if (settings.enabled) installFetchHook();
    setTimeout(injectSettings, 1500);
    console.log('[ST-Raccoon-Cache] V0.3 已加载。默认关闭。');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  globalThis.STRaccoonCache = {
    enable: (on = true) => {
      settings.enabled = !!on;
      saveSettings();
      if (on) installFetchHook();
      else uninstallFetchHook();
      const el = document.getElementById('raccoon-enabled');
      if (el) el.checked = settings.enabled;
    },
    setObserveOnly: (v) => {
      settings.observeOnly = !!v;
      saveSettings();
      const el = document.getElementById('raccoon-observe');
      if (el) el.checked = settings.observeOnly;
    },
    setOptimize: (v) => {
      settings.optimize = !!v;
      saveSettings();
      const el = document.getElementById('raccoon-optimize');
      if (el) el.checked = settings.optimize;
    },
    getStats: () => {
      const totalCache = stats.cacheHitTokens + stats.cacheMissTokens;
      const hitRate = totalCache > 0 ? ((stats.cacheHitTokens / totalCache) * 100).toFixed(1) + '%' : '未知';
      return { ...stats, hitRate, note: '缓存数据不可获得时显示未知' };
    },
    resetStats: () => {
      Object.keys(stats).forEach(k => { stats[k] = 0; });
      updateStatsUI();
    }
  };
})();
