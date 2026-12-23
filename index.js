/* ST-Raccoon-Cache V0.2
 * 针对柏宝书副 API 请求的缓存友好型优化
 * 默认关闭。支持观察模式与优化模式。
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

  function init() {
    loadSettings();
    if (settings.enabled) installFetchHook();
    console.log('[ST-Raccoon-Cache] V0.2 已加载。默认关闭。');
    console.log('[ST-Raccoon-Cache] 控制：STRaccoonCache.enable(true) / setObserveOnly(false) / setOptimize(true) / getStats()');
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
      console.log('[ST-Raccoon-Cache] ' + (on ? '已启用' : '已关闭'));
    },
    setObserveOnly: (v) => {
      settings.observeOnly = !!v;
      saveSettings();
      console.log('[ST-Raccoon-Cache] 观察模式: ' + settings.observeOnly);
    },
    setOptimize: (v) => {
      settings.optimize = !!v;
      saveSettings();
      console.log('[ST-Raccoon-Cache] 优化模式: ' + settings.optimize);
    },
    getStats: () => {
      const totalCache = stats.cacheHitTokens + stats.cacheMissTokens;
      const hitRate = totalCache > 0 ? ((stats.cacheHitTokens / totalCache) * 100).toFixed(1) + '%' : '未知';
      return { ...stats, hitRate, note: '缓存数据不可获得时显示未知' };
    },
    resetStats: () => {
      Object.keys(stats).forEach(k => { stats[k] = 0; });
      console.log('[ST-Raccoon-Cache] 统计已重置');
    }
  };
})();
