/* ST-Raccoon-Cache V0.1
 * 针对柏宝书副 API 请求的缓存友好型优化助手
 * 默认关闭。仅观察模式或优化模式。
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
    outputTokens: 0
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
    if (!Array.isArray(messages)) return false;
    const text = messages.map(m => (m.content || '')).join('\n');
    return /\[BBS_REQ:/.test(text) ||
           /【主角当前档案规则】/.test(text) ||
           /柏宝书|BaiBai.?Book/i.test(text) ||
           /SUMMARY_OUTPUT_PROTOCOL|检查记录与最终结果/.test(text);
  }

  function optimizeMessages(messages) {
    if (!Array.isArray(messages)) return messages;
    return messages;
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
      const url = typeof input === 'string' ? input : input?.url || '';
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
      const identified = isBaiBaiRequest(body);

      if (!identified) {
        return originalFetch(input, init);
      }

      stats.identified++;

      if (settings.optimize && !settings.observeOnly) {
        const optimized = optimizeMessages(body.messages);
        if (optimized !== body.messages) {
          body.messages = optimized;
          init.body = JSON.stringify(body);
          stats.optimized++;
        }
      }

      if (settings.logToConsole) {
        console.debug('[ST-Raccoon-Cache] 识别到柏宝书副请求', { observeOnly: settings.observeOnly });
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
      } catch { /* 流式或非 JSON，忽略 */ }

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
    console.log('[ST-Raccoon-Cache] V0.1 已加载。默认关闭。');
    console.log('[ST-Raccoon-Cache] 技术可行性：可通过精准 fetch 拦截 + 特征匹配实现。详见 README。');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  globalThis.STRaccoonCache = {
    enable: (on = true) => { settings.enabled = on; saveSettings(); on ? installFetchHook() : uninstallFetchHook(); },
    setObserveOnly: (v) => { settings.observeOnly = v; saveSettings(); },
    setOptimize: (v) => { settings.optimize = v; saveSettings(); },
    getStats: () => ({ ...stats }),
    resetStats: () => { Object.keys(stats).forEach(k => stats[k] = 0); }
  };
})();
