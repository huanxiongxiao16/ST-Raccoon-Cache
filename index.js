/* ST-Raccoon-Cache V0.4
 * 针对柏宝书副 API 请求的缓存友好型优化
 * 默认关闭。仅观察；不修改请求。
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
  let installedHook = null;
  let statsEpoch = 0;
  const MAX_OBSERVATIONS = 4;
  const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
  const OBSERVATION_TIMEOUT_MS = 30000;
  let activeObservations = 0;
  let stats = {
    requests: 0,
    identified: 0,
    optimized: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    prefixImproved: 0,
    usageResponses: 0,
    cacheSamples: 0,
    inputSamples: 0,
    outputSamples: 0,
    observationsPending: 0,
    observationsSkipped: 0
  };

  function loadSettings() {
    try {
      const ctx = SillyTavern.getContext?.();
      const saved = ctx?.extensionSettings?.[SETTINGS_KEY];
      if (saved) Object.assign(settings, saved);
      // Upgrade cannot silently reactivate the unvalidated v0.3 reordering.
      settings.observeOnly = true;
      settings.optimize = false;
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
    if (!body || body.tool_choice !== 'none' || !Array.isArray(body.messages)) return false;
    // Require specific protocol evidence; ordinary chat mentioning the book is not a match.
    const systemText = body.messages.filter(m => m?.role === 'system' && typeof m.content === 'string')
      .map(m => m.content).join('\n');
    return /\[BBS_REQ:[^\]\r\n]+\]/.test(systemText) ||
      /【主角当前档案规则】|【物品规则】|检查记录与最终结果输出协议/.test(systemText);
  }

  function readCounter(usage, ...names) {
    // A reported zero is valid; absent, negative, fractional and string values are not.
    for (const name of names) {
      if (usage[name] == null) continue;
      return Number.isSafeInteger(usage[name]) && usage[name] >= 0 ? usage[name] : null;
    }
    return null;
  }

  function extractUsage(data) {
    const usage = data?.usage ?? data?.choices?.[0]?.usage;
    if (!usage || typeof usage !== 'object') return null;
    return {
      input: readCounter(usage, 'prompt_tokens', 'input_tokens'),
      output: readCounter(usage, 'completion_tokens', 'output_tokens'),
      cacheHit: readCounter(usage, 'prompt_cache_hit_tokens', 'cache_hit_tokens'),
      cacheMiss: readCounter(usage, 'prompt_cache_miss_tokens', 'cache_miss_tokens')
    };
  }

  function hitRate() {
    const total = stats.cacheHitTokens + stats.cacheMissTokens;
    return total > 0 ? ((stats.cacheHitTokens / total) * 100).toFixed(1) + '%' : '未知';
  }

  function recordUsage(usage) {
    if (!usage) return;
    stats.usageResponses++;
    if (usage.input !== null) { stats.inputTokens += usage.input; stats.inputSamples++; }
    if (usage.output !== null) { stats.outputTokens += usage.output; stats.outputSamples++; }
    if (usage.cacheHit !== null && usage.cacheMiss !== null) {
      stats.cacheHitTokens += usage.cacheHit;
      stats.cacheMissTokens += usage.cacheMiss;
      stats.cacheSamples++;
    }
  }

  function updateStatsUI() {
    const el = document.getElementById('raccoon-stats');
    if (!el) return;
    const input = stats.inputSamples ? stats.inputTokens : '未知';
    const output = stats.outputSamples ? stats.outputTokens : '未知';
    el.innerHTML = `
      识别: ${stats.identified} | 待统计: ${stats.observationsPending} | 跳过: ${stats.observationsSkipped}<br>
      输入 Token: ${input} | 输出 Token: ${output}<br>
      缓存命中率: ${hitRate()} | 有效缓存统计: ${stats.cacheSamples}/${stats.identified}
    `;
  }

  function resetStats() {
    statsEpoch++;
    Object.keys(stats).forEach(k => { stats[k] = 0; });
    updateStatsUI();
  }

  // Independent background read; always preserve and return the original Response.
  // Bound size, concurrent readers and time, and never await cancellation of a tee.
  async function observeResponse(response, epoch) {
    let reader, timer, timedOut = false;
    try {
      if (!response.ok || !response.body || activeObservations >= MAX_OBSERVATIONS) {
        if (epoch === statsEpoch) stats.observationsSkipped++;
        return;
      }
      const contentType = response.headers.get('content-type') || '';
      const isSSE = /text\/event-stream/i.test(contentType);
      if (!isSSE && !/\bjson\b/i.test(contentType)) {
        if (epoch === statsEpoch) stats.observationsSkipped++;
        return;
      }
      const declaredLength = Number(response.headers.get('content-length'));
      if (declaredLength > MAX_RESPONSE_BYTES) {
        if (epoch === statsEpoch) stats.observationsSkipped++;
        return;
      }
      reader = response.clone().body.getReader();
      activeObservations++;
      if (epoch === statsEpoch) stats.observationsPending++;
      timer = setTimeout(() => {
        timedOut = true;
        void reader.cancel().catch(() => {});
      }, OBSERVATION_TIMEOUT_MS);
      const decoder = new TextDecoder();
      let bytes = 0, buffer = '', lastUsage = null;
      function consumeSSE(final = false) {
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        if (final && buffer) { lines.push(buffer); buffer = ''; }
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try { const u = extractUsage(JSON.parse(data)); if (u) lastUsage = u; } catch { /* non-JSON frame */ }
        }
      }
      for (;;) {
        const { done, value } = await reader.read();
        if (timedOut || epoch !== statsEpoch) return;
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          stats.observationsSkipped++;
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        if (isSSE) consumeSSE();
      }
      buffer += decoder.decode();
      if (isSSE) consumeSSE(true);
      else lastUsage = extractUsage(JSON.parse(buffer));
      if (epoch === statsEpoch) recordUsage(lastUsage);
    } catch {
      if (epoch === statsEpoch) stats.observationsSkipped++;
    } finally {
      if (reader) {
        clearTimeout(timer);
        activeObservations--;
        if (epoch === statsEpoch) {
          stats.observationsPending--;
          if (timedOut) stats.observationsSkipped++;
        }
        void reader.cancel().catch(() => {});
      }
      if (epoch === statsEpoch) updateStatsUI();
    }
  }

  function bindSettingsUI() {
    const enabled = document.getElementById('raccoon-enabled');
    const observe = document.getElementById('raccoon-observe');
    const optimize = document.getElementById('raccoon-optimize');
    const resetBtn = document.getElementById('raccoon-reset');

    if (!enabled) return;

    enabled.checked = settings.enabled;
    observe.checked = true;
    observe.disabled = true;
    optimize.checked = false;
    optimize.disabled = true;

    enabled.onchange = () => {
      settings.enabled = enabled.checked;
      saveSettings();
      if (settings.enabled) installFetchHook();
      else uninstallFetchHook();
    };
    if (resetBtn) resetBtn.onclick = resetStats;
    updateStatsUI();
  }

  function installFetchHook() {
    if (installedHook) return;
    originalFetch = window.fetch;
    const upstream = originalFetch;
    installedHook = async function (input, init) {
      const url = typeof input === 'string' ? input : (input?.url || '');
      const isGenerate = url.includes('/api/backends/chat-completions/generate');

      if (!settings.enabled || !isGenerate || !init || String(init.method).toUpperCase() !== 'POST') {
        return upstream.call(this, input, init);
      }
      let body;
      try {
        body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      } catch {
        return upstream.call(this, input, init);
      }
      stats.requests++;
      if (!isBaiBaiRequest(body)) return upstream.call(this, input, init);
      stats.identified++;
      const epoch = statsEpoch;
      if (settings.logToConsole) console.debug('[ST-Raccoon-Cache] 识别到柏宝书副请求（仅观察）');
      updateStatsUI();
      const response = await upstream.call(this, input, init);
      if (settings.enabled && epoch === statsEpoch) {
        // Do not await parsing, even for a delayed or streaming response.
        void observeResponse(response, epoch);
      }
      return response;
    };
    window.fetch = installedHook;
  }

  function uninstallFetchHook() {
    if (installedHook && window.fetch === installedHook) {
      window.fetch = originalFetch;
      installedHook = null;
      originalFetch = null;
    }
    // If another extension wrapped our hook, do not clobber its wrapper.
    // Our disabled hook passes through until re-enabled.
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
    console.log('[ST-Raccoon-Cache] V0.4 已加载。默认关闭。');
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
    setObserveOnly: () => {
      settings.observeOnly = true;
      saveSettings();
      return true;
    },
    setOptimize: () => {
      settings.optimize = false;
      saveSettings();
      return false;
    },
    getStats: () => ({
      ...stats,
      hitRate: hitRate(),
      note: '只汇总同时存在且有效的命中/未命中计数；没有数据不等于零'
    }),
    resetStats
  };
})();
