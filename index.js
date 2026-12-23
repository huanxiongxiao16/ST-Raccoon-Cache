/* ST-Raccoon-Cache V0.5.3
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
  // Session-only keyed fingerprints: no prompt text, identifiers or hashes in reports.
  const PREFIX_CHUNK = 256; // UTF-16 units, deliberately NOT tokens
  const MAX_PREFIX_BODY = 512 * 1024;
  const MAX_PREFIX_MESSAGES = 512;
  const MAX_PREFIX_PENDING = 2;
  const MAX_PREFIX_ROWS = 10;
  const MAX_LAYOUT_MESSAGES = 12;
  let prefixRows = [], previousPrefix = null, diagnosticEpoch = 0;
  let prefixSequence = 0, prefixPending = 0, prefixQueue = Promise.resolve();
  let sessionKeyPromise = null;

  function clearDiagnostics() {
    diagnosticEpoch++;
    prefixRows = [];
    previousPrefix = null;
    prefixSequence = 0;
    const report = document.getElementById('raccoon-prefix-report');
    if (report) { report.value = ''; report.hidden = true; }
  }

  function diagnosticRow() {
    const row = { id: ++prefixSequence, status: 'waiting', previous: null,
      sameChars: null, totalChars: null, changeMessage: null, changeRole: null,
      changeOffset: null, uncertainChars: null, hit: null, miss: null,
      usageState: 'pending', usageSource: null, inputTokens: null, outputTokens: null };
    prefixRows.push(row);
    if (prefixRows.length > MAX_PREFIX_ROWS) prefixRows.shift();
    return row;
  }

  function roleLabel(role) {
    return ['system', 'user', 'assistant', 'tool', 'developer'].includes(role) ? role : 'other';
  }

  // Labels are a closed list of public upstream template markers, not text excerpts.
  // A match is evidence of the marker's presence, not proof of its origin.
  function messageMarker(role, content) {
    if (role !== 'system') return null;
    const head = content.slice(0, 1024);
    const markers = [
      ['core', '<nvwa_standalone_core>'],
      ['character', '【角色设定(角色卡设定,只读参考)】'],
      ['persona', '【主角设定(用户操控的主角本人设定,只读参考)】'],
      ['world-info', '【世界设定(世界书激活的相关设定,只读参考)】'],
      ['task-switch', '【任务切换】'],
      ['summary-rules', '【主角当前档案规则】'],
      ['output-checklist', '【检查记录与最终结果输出协议】']
    ];
    let found = null;
    for (const [label, signature] of markers) {
      const offset = head.indexOf(signature);
      if (offset >= 0 && (!found || offset < found.offset)) found = { label, offset };
    }
    return found;
  }

  function taskHint(messages) {
    let summary = false, compression = false, batch = false;
    for (const m of messages) {
      if (m.role !== 'system') continue;
      if (m.content.includes('【摘要复核】')) summary = true;
      if (m.content.includes('【压缩复核】')) compression = true;
      if (m.content.includes('【批量任务说明(关键)】') || m.content.includes('【输出前思考(逐楼核查)】')) batch = true;
    }
    if (compression && (summary || batch)) return 'mixed';
    return compression ? 'compression' : batch ? 'batch' : summary ? 'summary' : 'unknown';
  }

  async function makeFingerprintContext() {
    // HTTPS/localhost: browser-native HMAC; regular HTTP/LAN: reuse ST's bundled
    // js-sha256 HMAC with a fresh cryptographically random session key.
    // No insecure hash fallback, external requests, or persisted key.
    if (globalThis.crypto?.subtle) {
      const subtle = globalThis.crypto.subtle;
      const key = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return { method: 'webcrypto', sign: async bytes => {
        const digest = await subtle.sign('HMAC', key, bytes);
        return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      }};
    }
    const sha256 = globalThis.SillyTavern?.libs?.sha256;
    if (typeof sha256?.hmac === 'function' && typeof globalThis.crypto?.getRandomValues === 'function') {
      const key = globalThis.crypto.getRandomValues(new Uint8Array(32));
      return { method: 'st-hmac', sign: bytes => sha256.hmac(key, bytes) };
    }
    return null;
  }

  async function fingerprint(context, value) {
    // JSON encoding preserves even isolated UTF-16 surrogate units.
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    return context.sign(bytes);
  }

  async function buildPrefix(body, scope, epoch) {
    if (scope === null) return { status: 'unknown-chat' };
    if (body.messages.length > MAX_PREFIX_MESSAGES ||
        body.messages.some(m => !m || typeof m.content !== 'string')) {
      return { status: 'unsupported-messages' };
    }
    // Retry the availability check on a later request if ST's library has not loaded yet.
    sessionKeyPromise ??= makeFingerprintContext();
    const key = await sessionKeyPromise;
    if (!key) { sessionKeyPromise = null; return { status: 'crypto-unavailable' }; }
    const scopeHash = await fingerprint(key, scope);
    const controls = await fingerprint(key, [body.tools ?? null, body.tool_choice ?? null,
      body.functions ?? null, body.function_call ?? null]);
    const messages = [];
    let totalChars = 0;
    for (const m of body.messages) {
      if (epoch !== diagnosticEpoch) return { status: 'cancelled' };
      const { content, ...metadata } = m;
      const meta = await fingerprint(key, metadata);
      const chunks = [];
      // Bound concurrent digest work even on mobile; never retain raw text across samples.
      for (let offset = 0; offset < content.length; offset += PREFIX_CHUNK * 16) {
        if (epoch !== diagnosticEpoch) return { status: 'cancelled' };
        const batch = [];
        for (let j = offset; j < Math.min(content.length, offset + PREFIX_CHUNK * 16); j += PREFIX_CHUNK) {
          batch.push(fingerprint(key, content.slice(j, j + PREFIX_CHUNK)));
        }
        chunks.push(...await Promise.all(batch));
        // Give the host a chance to process UI/stream events.
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      messages.push({ meta, chunks, length: content.length, role: roleLabel(m.role),
        marker: messageMarker(m.role, content) });
      totalChars += content.length;
    }
    return { status: 'ready', scopeHash, controls, messages, totalChars, hashBackend: key.method,
      taskHint: taskHint(body.messages) };
  }

  function comparePrefix(before, after, row) {
    row.totalChars = after.totalChars;
    row.hashBackend = after.hashBackend;
    row.taskHint = after.taskHint;
    row.messageCount = after.messages.length;
    row.layout = after.messages.slice(0, MAX_LAYOUT_MESSAGES).map((m, i) => ({
      message: i + 1, role: m.role, chars: m.length, marker: m.marker?.label ?? null,
      markerOffset: m.marker?.offset ?? null, sameAtIndex: null
    }));
    if (!before || before.id !== row.id - 1 || before.scopeHash !== after.scopeHash) {
      row.status = 'baseline';
      return;
    }
    row.previous = before.id;
    if (before.controls !== after.controls) { row.status = 'controls-changed'; return; }
    let same = 0;
    const a = before.messages, b = after.messages;
    for (const entry of row.layout) {
      const x = a[entry.message - 1], y = b[entry.message - 1];
      entry.sameAtIndex = !!x && x.meta === y.meta && x.length === y.length &&
        x.chunks.every((chunk, j) => chunk === y.chunks[j]);
    }
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i], y = b[i];
      if (!x || !y || x.meta !== y.meta) {
        row.status = 'boundary'; row.sameChars = same;
        row.changeMessage = i + 1; row.changeRole = (y || x).role;
        row.changeOffset = 0; row.uncertainChars = 0;
        return;
      }
      let offset = 0;
      const n = Math.min(x.chunks.length, y.chunks.length);
      for (let j = 0; j < n; j++) {
        if (x.chunks[j] !== y.chunks[j]) {
          row.status = 'changed'; row.sameChars = same + offset;
          row.changeMessage = i + 1; row.changeRole = y.role;
          row.changeOffset = offset;
          row.uncertainChars = Math.min(PREFIX_CHUNK - 1, x.length - offset, y.length - offset);
          return;
        }
        offset += Math.min(PREFIX_CHUNK, x.length - offset, y.length - offset);
      }
      if (x.length !== y.length) {
        row.status = 'changed'; row.sameChars = same + offset;
        row.changeMessage = i + 1; row.changeRole = y.role;
        row.changeOffset = offset; row.uncertainChars = 0;
        return;
      }
      same += y.length;
    }
    row.status = 'identical'; row.sameChars = same;
  }

  function queuePrefix(body, bodyLength, row) {
    const epoch = diagnosticEpoch;
    if (bodyLength > MAX_PREFIX_BODY || prefixPending >= MAX_PREFIX_PENDING) {
      row.status = bodyLength > MAX_PREFIX_BODY ? 'too-large' : 'busy';
      return;
    }
    // Compare only adjacent recognized requests in the same known conversation
    // and same declared model/provider/route; never combine different chats.
    let scope = null;
    try {
      const ctx = SillyTavern.getContext?.();
      const chat = ctx?.chatId;
      if (typeof chat === 'string' && chat.length) {
        scope = [chat, ctx.groupId ?? null, ctx.characterId ?? null, body.model ?? null,
          body.chat_completion_source ?? null, body.reverse_proxy ?? null,
          body.custom_url ?? null, body.api_url ?? null, body.proxy_url ?? null];
      }
    } catch { /* Unknown chat means no comparison. */ }
    prefixPending++;
    prefixQueue = prefixQueue.then(async () => {
      if (epoch !== diagnosticEpoch) return;
      const sample = await buildPrefix(body, scope, epoch);
      if (epoch !== diagnosticEpoch) return;
      if (sample.status === 'ready') {
        comparePrefix(previousPrefix, sample, row);
        previousPrefix = { ...sample, id: row.id };
      } else {
        row.status = sample.status;
        previousPrefix = null;
      }
    }).catch(() => {
      if (epoch === diagnosticEpoch) { row.status = 'error'; previousPrefix = null; }
    }).finally(() => {
      prefixPending--;
      if (epoch === diagnosticEpoch) updateStatsUI();
    });
  }

  function diagnosticsReport() {
    return { version: '0.5.3', unit: 'UTF-16 字符单元（非 token）', blockSize: PREFIX_CHUNK,
      note: '仅客户端 messages 局部前缀估算；同会话、同声明模型/来源相邻识别请求；实际命中另列。',
      capture: {
        enabled: settings.enabled,
        hook: installedHook ? (window.fetch === installedHook ? 'top' : 'wrapped-or-replaced') : 'not-installed',
        fetchSeen: stats.fetchSeen, generatePosts: stats.generatePosts,
        unsupportedBody: stats.unsupportedBody, invalidJson: stats.invalidJson,
        noProtocol: stats.noProtocol, identified: stats.identified,
        matchedPreset: stats.matchedPreset, matchedProtocol: stats.matchedProtocol,
        matchedMarker: stats.matchedMarker
      },
      rows: prefixRows.map(row => ({ ...row, ...(row.layout ? { layout: row.layout.map(m => ({ ...m })) } : {}) })) };
  }

  function formatDiagnostics() {
    const labels = { waiting: '计算中', baseline: '建立基线', 'controls-changed': '工具定义/选择变化，不比较',
      'unknown-chat': '未识别会话，不比较', 'crypto-unavailable': '无安全哈希接口或酒馆内置库',
      'unsupported-messages': '非纯文本或消息过多', 'too-large': '请求超限',
      busy: '诊断忙，跳过', error: '诊断失败', cancelled: '已取消' };
    return prefixRows.length ? prefixRows.map(r => {
      let detail = labels[r.status] || '';
      if (r.status === 'identical') detail = '消息完全相同';
      if (r.status === 'boundary') detail = '消息边界/结构变化：第' + r.changeMessage + '条 (' + r.changeRole + ')';
      if (r.status === 'changed') detail = '第' + r.changeMessage + '条 (' + r.changeRole + ')，变化位于字符单元 ' +
        (r.changeOffset + 1) + '–' + (r.changeOffset + Math.max(1, r.uncertainChars + 1)) + ' 附近';
      const prefix = r.sameChars === null ? '' : ' | 已确认相同前缀 ≥ ' + r.sameChars + '/' + r.totalChars + ' 字符单元';
      const total = r.hit === null || r.miss === null ? 0 : r.hit + r.miss;
      const actual = total > 0 ? (100 * r.hit / total).toFixed(1) + '% (' + r.hit + '/' + total + ')' : '未知';
      return '#' + r.id + (r.previous === null ? '' : ' vs #' + r.previous) + ' ' + detail + prefix + ' | 实际命中 ' + actual;
    }).join('\n') : '等待已识别的柏宝书请求…';
  }
  let stats = {
    fetchSeen: 0,
    generatePosts: 0,
    unsupportedBody: 0,
    invalidJson: 0,
    noProtocol: 0,
    matchedPreset: 0,
    matchedProtocol: 0,
    matchedMarker: 0,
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

  function classifyBaiBaiRequest(body) {
    if (!body || !Array.isArray(body.messages)) return null;
    // Upstream 1.3.7 removes the temporary BBS_REQ marker before the real fetch,
    // and its main-API mode does not guarantee tool_choice:none.
    // Match task-specific protocol pairs, not arbitrary chat mentioning memory.
    const texts = body.messages.map(m => ({
      role: m?.role,
      text: typeof m?.content === 'string' ? m.content : ''
    }));
    const system = texts.filter(m => m.role === 'system').map(m => m.text).join('\n');
    const user = texts.filter(m => m.role === 'user').map(m => m.text).join('\n');
    if (system.includes('【任务切换】以下不是剧情续写') &&
        user.includes('现在执行上述记忆整理任务:')) return 'preset';
    // Strong pairs from summary / resummary checklists, even without tool_choice.
    if (system.includes('【检查记录与最终结果输出协议】') &&
        /【摘要复核】|【压缩复核】|【主角当前档案规则】|【物品规则】/.test(system)) return 'protocol';
    // Older independent mode: require explicit no-tools handshake and a specific system rule.
    if (body.tool_choice === 'none' &&
        /【主角当前档案规则】|【物品规则】|检查记录与最终结果输出协议/.test(system)) return 'protocol';
    // A genuine upstream marker can be on the final assistant message;
    // do not accept a marker pasted into an ordinary user message.
    if (texts.some(m => (m.role === 'system' || m.role === 'assistant') &&
        /^\s*\[BBS_REQ:bbs-summary-[A-Za-z0-9_-]+\]/.test(m.text))) return 'marker';
    return null;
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
    const input = readCounter(usage, 'prompt_tokens', 'input_tokens');
    const output = readCounter(usage, 'completion_tokens', 'output_tokens');
    let cacheHit = readCounter(usage, 'prompt_cache_hit_tokens', 'cache_hit_tokens');
    let cacheMiss = readCounter(usage, 'prompt_cache_miss_tokens', 'cache_miss_tokens');
    const nested = readCounter(usage.prompt_tokens_details ?? {}, 'cached_tokens');
    const directHitPresent = usage.prompt_cache_hit_tokens != null || usage.cache_hit_tokens != null;
    const directMissPresent = usage.prompt_cache_miss_tokens != null || usage.cache_miss_tokens != null;
    const nestedPresent = usage.prompt_tokens_details?.cached_tokens != null;
    let source = null;
    if (cacheHit !== null && cacheMiss !== null) {
      if ((!nestedPresent || nested === cacheHit) && (input === null || cacheHit + cacheMiss === input)) source = 'direct';
    } else if (!directHitPresent && !directMissPresent && nested !== null &&
        Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens >= nested) {
      // DeepSeek documents cached_tokens as equivalent to prompt_cache_hit_tokens.
      // Derive the complement only from a validated prompt total, never from text length.
      cacheHit = nested; cacheMiss = usage.prompt_tokens - nested;
      source = 'prompt-details';
    }
    return { input, output, cacheHit: source ? cacheHit : null, cacheMiss: source ? cacheMiss : null,
      source, state: source ? 'complete' : (directHitPresent || directMissPresent || nestedPresent ? 'incomplete-or-conflicting-cache' : 'no-cache-fields') };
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
    const diag = document.getElementById('raccoon-prefix-stats');
    if (diag) diag.textContent = formatDiagnostics();
    if (!el) return;
    const input = stats.inputSamples ? stats.inputTokens : '未知';
    const output = stats.outputSamples ? stats.outputTokens : '未知';
    el.innerHTML = `
      生成请求: ${stats.generatePosts} | 未识别: ${stats.noProtocol} | 无法读取: ${stats.unsupportedBody + stats.invalidJson}<br>
      识别: ${stats.identified} | 待统计: ${stats.observationsPending} | 跳过: ${stats.observationsSkipped}<br>
      输入 Token: ${input} | 输出 Token: ${output}<br>
      缓存命中率: ${hitRate()} | 有效缓存统计: ${stats.cacheSamples}/${stats.identified}
    `;
  }

  function resetStats() {
    statsEpoch++;
    clearDiagnostics();
    Object.keys(stats).forEach(k => { stats[k] = 0; });
    updateStatsUI();
  }

  // Independent background read; always preserve and return the original Response.
  // Bound size, concurrent readers and time, and never await cancellation of a tee.
  async function observeResponse(response, epoch, row) {
    let reader, timer, timedOut = false;
    try {
      if (!response.ok || !response.body || activeObservations >= MAX_OBSERVATIONS) {
        if (epoch === statsEpoch) { stats.observationsSkipped++; row.usageState = !response.ok ? 'http-error' : 'skipped'; }
        return;
      }
      const contentType = response.headers.get('content-type') || '';
      const isSSE = /text\/event-stream/i.test(contentType);
      if (!isSSE && !/\bjson\b/i.test(contentType)) {
        if (epoch === statsEpoch) { stats.observationsSkipped++; row.usageState = 'unsupported-response'; }
        return;
      }
      const declaredLength = Number(response.headers.get('content-length'));
      if (declaredLength > MAX_RESPONSE_BYTES) {
        if (epoch === statsEpoch) { stats.observationsSkipped++; row.usageState = 'oversized-response'; }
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
          stats.observationsSkipped++; row.usageState = 'oversized-response';
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        if (isSSE) consumeSSE();
      }
      buffer += decoder.decode();
      if (isSSE) consumeSSE(true);
      else lastUsage = extractUsage(JSON.parse(buffer));
      if (epoch === statsEpoch) {
        recordUsage(lastUsage);
        row.usageState = lastUsage?.state ?? 'no-usage';
        row.usageSource = lastUsage?.source ?? null;
        row.inputTokens = lastUsage?.input ?? null; row.outputTokens = lastUsage?.output ?? null;
        if (lastUsage && row && lastUsage.cacheHit !== null && lastUsage.cacheMiss !== null) {
          row.hit = lastUsage.cacheHit; row.miss = lastUsage.cacheMiss;
        }
      }
    } catch {
      if (epoch === statsEpoch) { stats.observationsSkipped++; row.usageState = 'response-error'; }
    } finally {
      if (reader) {
        clearTimeout(timer);
        activeObservations--;
        if (epoch === statsEpoch) {
          stats.observationsPending--;
          if (timedOut) { stats.observationsSkipped++; row.usageState = 'timeout'; }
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
      else { clearDiagnostics(); uninstallFetchHook(); updateStatsUI(); }
    };
    if (resetBtn) resetBtn.onclick = resetStats;
    const exportBtn = document.getElementById('raccoon-prefix-export');
    const reportBox = document.getElementById('raccoon-prefix-report');
    if (exportBtn && reportBox) exportBtn.onclick = () => {
      reportBox.hidden = false;
      reportBox.value = JSON.stringify(diagnosticsReport(), null, 2);
      reportBox.select();
    };
    updateStatsUI();
  }

  function installFetchHook() {
    if (installedHook) return;
    originalFetch = window.fetch;
    const upstream = originalFetch;
    installedHook = async function (input, init) {
      if (!settings.enabled) return upstream.call(this, input, init);
      stats.fetchSeen++;
      const url = typeof input === 'string' ? input : (input?.url || input?.href || '');
      const isGenerate = typeof url === 'string' && /\/api\/backends\/chat-completions\/generate(?:[?#]|$)/.test(url);
      if (!isGenerate || String(init?.method ?? input?.method ?? '').toUpperCase() !== 'POST') {
        return upstream.call(this, input, init);
      }
      stats.generatePosts++;
      if (typeof init?.body !== 'string') {
        stats.unsupportedBody++; updateStatsUI();
        return upstream.call(this, input, init);
      }
      let body;
      try { body = JSON.parse(init.body); }
      catch {
        stats.invalidJson++; updateStatsUI();
        return upstream.call(this, input, init);
      }
      stats.requests++;
      const evidence = classifyBaiBaiRequest(body);
      if (!evidence) {
        stats.noProtocol++; updateStatsUI();
        return upstream.call(this, input, init);
      }
      if (evidence === 'preset') stats.matchedPreset++;
      if (evidence === 'protocol') stats.matchedProtocol++;
      if (evidence === 'marker') stats.matchedMarker++;
      stats.identified++;
      const epoch = statsEpoch;
      if (settings.logToConsole) console.debug('[ST-Raccoon-Cache] 识别到柏宝书副请求（仅观察）');
      updateStatsUI();
      const row = diagnosticRow();
      row.evidence = evidence;
      // Start original request before scheduling hashing. No await on diagnostics.
      const pendingResponse = upstream.call(this, input, init);
      queuePrefix(body, init.body.length, row);
      updateStatsUI();
      let response;
      try { response = await pendingResponse; }
      catch (error) { if (epoch === statsEpoch) { row.usageState = 'fetch-error'; updateStatsUI(); } throw error; }
      if (settings.enabled && epoch === statsEpoch) {
        // Do not await parsing, even for a delayed or streaming response.
        void observeResponse(response, epoch, row);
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
    console.log('[ST-Raccoon-Cache] V0.5.3 已加载。默认关闭。');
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
      else { clearDiagnostics(); uninstallFetchHook(); updateStatsUI(); }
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
    getDiagnostics: diagnosticsReport,
    resetStats
  };
})();
