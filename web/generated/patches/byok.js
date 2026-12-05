(function(){
/**
 * patches/byok/config.js - config, guard and bundle scope.
 *
 * First fragment: if the patch already installed, exit the whole IIFE.
 *
 * BYOK (Bring Your Own Key) custom AI providers:
 *   - provider name
 *   - endpoint (base URL)
 *   - endpoint type with auto-detection (OpenAI-compatible / Anthropic / Gemini)
 *   - key/token
 *   - model IDs, manual or auto-fetched from the endpoint
 *
 * The active provider is handed to the Android host (files/byok/
 * active_provider.json via window.Android.byokWriteActive) and mapped onto
 * the engine's generic LLM gateway environment (AGY_LLM_GATEWAY_URL/_API_KEY/
 * _MODELS/_WIRE_PROTOCOL/_HEADERS, present in language_server) on the next
 * engine start. Restarting the engine applies it.
 */
'use strict';

if (window.__agByok && window.__agByok.__installed) {
  return;
}

var CONFIG = {
  // localStorage key holding { providers: [...], activeId: string|null }
  storageKey: 'ag_byok_providers_v1',
  fetchTimeoutMs: 12000,
  // model selector panel node the launcher button is appended to
  selectorPanel: '[data-testid="model-selector-panel"]',
  // composer trigger the chip is appended next to
  selectorTrigger: '[data-testid="model-selector-trigger"]',
  // settings sidebar
  settingsSidebar: '[data-testid="settings-sidebar"]',
  // observer root
  root: '#root'
};

/**
 * patches/byok/store.js - provider persistence (localStorage) + native sync.
 */
var byokState = {
  providers: [],
  activeId: null,
  overlayOpen: false,
  observer: null,
  scanTimer: 0
};

function byokLoad() {
  byokState.providers = [];
  byokState.activeId = null;
  try {
    var raw = window.localStorage.getItem(CONFIG.storageKey);
    if (raw) {
      var parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.providers)) {
        byokState.providers = parsed.providers;
        byokState.activeId = parsed.activeId || null;
      }
    }
  } catch (_) { /* corrupted state: start empty */ }
}

function byokPersist() {
  try {
    window.localStorage.setItem(CONFIG.storageKey, JSON.stringify({
      providers: byokState.providers,
      activeId: byokState.activeId
    }));
  } catch (_) { /* storage unavailable */ }
}

function byokGet(id) {
  for (var i = 0; i < byokState.providers.length; i++) {
    if (byokState.providers[i].id === id) return byokState.providers[i];
  }
  return null;
}

function byokUpsert(provider) {
  if (!provider.id) provider.id = 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  var found = false;
  for (var i = 0; i < byokState.providers.length; i++) {
    if (byokState.providers[i].id === provider.id) {
      byokState.providers[i] = provider;
      found = true;
      break;
    }
  }
  if (!found) byokState.providers.push(provider);
  byokPersist();
  return provider;
}

function byokRemove(id) {
  byokState.providers = byokState.providers.filter(function (p) { return p.id !== id; });
  if (byokState.activeId === id) byokState.activeId = null;
  byokPersist();
}

function byokAndroid() {
  return (typeof window.Android !== 'undefined') ? window.Android : null;
}

function byokBridgeToken() {
  try { return window.__AG_NATIVE_BRIDGE_TOKEN__ || ''; } catch (_) { return ''; }
}

/**
 * Pushes the active provider to the Android host so the next engine start
 * exports the AGY_LLM_GATEWAY_* environment. Returns true on success.
 * Pass null to deactivate (fall back to built-in Google auth).
 */
function byokSyncActive(provider) {
  var android = byokAndroid();
  if (!android || typeof android.byokWriteActive !== 'function') {
    return { ok: false, reason: 'native bridge unavailable (web/desktop mode?)' };
  }
  if (!provider) {
    try {
      android.byokClearActive();
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: String(e) };
    }
  }
  var doc = {
    name: provider.name || '',
    endpoint: provider.endpoint || '',
    type: provider.type || 'openai',
    apiKey: provider.apiKey || '',
    models: Array.isArray(provider.models) ? provider.models : [],
    wireProtocol: provider.wireProtocol || '',
    headers: (provider.headers && typeof provider.headers === 'object') ? provider.headers : {},
    caCert: provider.caCert || '',
    proxyUrl: provider.proxyUrl || ''
  };
  try {
    var ok = android.byokWriteActive(JSON.stringify(doc));
    return ok ? { ok: true } : { ok: false, reason: 'host rejected the document' };
  } catch (e) {
    return { ok: false, reason: String(e) };
  }
}

/** Restarts the engine so the gateway environment is re-applied. */
function byokRestartEngine() {
  var android = byokAndroid();
  if (android && typeof android.byokRestartEngine === 'function') {
    try {
      android.byokRestartEngine(byokBridgeToken());
      return true;
    } catch (_) { return false; }
  }
  return false;
}

/**
 * patches/byok/detect.js - endpoint probing and model fetching.
 *
 * Desktop: all probes run through window.Android.byokHttpProbe (Electron
 * main process, Node http/https) because the desktop UI origin is a standard
 * corsEnabled custom scheme — Chromium enforces CORS on renderer fetch() and
 * most AI endpoints fail the preflight ("Failed to fetch") even when the
 * endpoint, key and model are fine. The main process has no CORS.
 *
 * Android WebView: no probe bridge; direct fetch() from the engine-loopback
 * origin. If an endpoint blocks browser calls, model IDs can still be
 * entered manually.
 */

function byokTrimBase(base) {
  return String(base || '').trim().replace(/\/+$/, '');
}

/** Wraps a main-process probe result in the minimal Response-like surface
 *  the probe helpers use: { ok, status, text(), json() }. */
function byokBridgeResponse(res) {
  if (!res || typeof res !== 'object') throw new Error('probe bridge returned no result');
  if (res.error && !res.status) throw new Error(String(res.error));
  return {
    ok: !!res.ok,
    status: res.status || 0,
    text: function () { return Promise.resolve(String(res.body || '')); },
    json: function () {
      return new Promise(function (resolve, reject) {
        try { resolve(JSON.parse(String(res.body || ''))); }
        catch (_) { reject(new Error('invalid JSON in probe response')); }
      });
    }
  };
}

function byokFetch(url, options) {
  var opts = options || {};
  // Desktop: prefer the main-process probe bridge (no CORS).
  if (typeof window !== 'undefined' && window.Android &&
      typeof window.Android.byokHttpProbe === 'function') {
    var h = {};
    try {
      var oh = opts.headers || {};
      for (var k in oh) if (Object.prototype.hasOwnProperty.call(oh, k)) h[k] = String(oh[k]);
    } catch (_) {}
    var timeout = (typeof CONFIG !== 'undefined' && CONFIG.fetchTimeoutMs) || 30000;
    return Promise.resolve().then(function () {
      return window.Android.byokHttpProbe(
        String(opts.method || 'GET'), String(url), JSON.stringify(h),
        (opts.body == null) ? '' : String(opts.body), timeout);
    }).then(byokBridgeResponse);
  }
  // Android WebView fallback: direct renderer fetch (CORS may apply).
  var controller = (typeof AbortController === 'function') ? new AbortController() : null;
  if (controller) {
    opts.signal = controller.signal;
    setTimeout(function () { try { controller.abort(); } catch (_) {} }, CONFIG.fetchTimeoutMs);
  }
  return fetch(url, opts);
}

/** OpenAI-compatible: GET {base}/v1/models (or {base}/models when base has /v1). */
function byokFetchOpenAI(base, key) {
  var b = byokTrimBase(base);
  var url = /\/v\d+$/.test(b) ? b + '/models' : b + '/v1/models';
  var headers = { 'Accept': 'application/json' };
  if (key) headers['Authorization'] = 'Bearer ' + key;
  return byokFetch(url, { headers: headers }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (j) {
    var ids = [];
    if (j && Array.isArray(j.data)) {
      for (var i = 0; i < j.data.length; i++) {
        if (j.data[i] && j.data[i].id) ids.push(String(j.data[i].id));
      }
    }
    if (!ids.length) throw new Error('no models in response');
    return ids;
  });
}

/** Anthropic: GET {base}/v1/models with x-api-key (+ browser access opt-in). */
function byokFetchAnthropic(base, key) {
  var b = byokTrimBase(base);
  var url = /\/v\d+$/.test(b) ? b + '/models' : b + '/v1/models';
  return byokFetch(url, {
    headers: {
      'x-api-key': key || '',
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'Accept': 'application/json'
    }
  }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (j) {
    var ids = [];
    if (j && Array.isArray(j.data)) {
      for (var i = 0; i < j.data.length; i++) {
        if (j.data[i] && j.data[i].id) ids.push(String(j.data[i].id));
      }
    }
    if (!ids.length) throw new Error('no models in response');
    return ids;
  });
}

/** Gemini API: GET {base}/v1beta/models?key=... -> models[].name */
function byokFetchGemini(base, key) {
  var b = byokTrimBase(base);
  var url = /\/v\d+[a-z]*$/.test(b) ? b + '/models' : b + '/v1beta/models';
  url += (url.indexOf('?') === -1 ? '?' : '&') + 'key=' + encodeURIComponent(key || '');
  return byokFetch(url, { headers: { 'Accept': 'application/json' } }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (j) {
    var ids = [];
    if (j && Array.isArray(j.models)) {
      for (var i = 0; i < j.models.length; i++) {
        var name = j.models[i] && j.models[i].name;
        if (name) ids.push(String(name).replace(/^models\//, ''));
      }
    }
    if (!ids.length) throw new Error('no models in response');
    return ids;
  });
}

/**
 * Fetch model IDs for an explicit endpoint type.
 * Returns Promise<{ type: string, models: string[] }>.
 */
function byokFetchModels(type, base, key) {
  var t = (type || 'auto').toLowerCase();
  if (t === 'openai') {
    return byokFetchOpenAI(base, key).then(function (m) { return { type: 'openai', models: m }; });
  }
  if (t === 'anthropic') {
    return byokFetchAnthropic(base, key).then(function (m) { return { type: 'anthropic', models: m }; });
  }
  if (t === 'gemini') {
    return byokFetchGemini(base, key).then(function (m) { return { type: 'gemini', models: m }; });
  }
  // auto: probe openai -> anthropic -> gemini, first success wins
  var attempts = [
    { type: 'openai', fn: byokFetchOpenAI },
    { type: 'anthropic', fn: byokFetchAnthropic },
    { type: 'gemini', fn: byokFetchGemini }
  ];
  var errors = [];
  function attempt(i) {
    if (i >= attempts.length) {
      return Promise.reject(new Error(
        'auto-detect failed: ' + (errors.join('; ') || 'endpoint unreachable')));
    }
    return attempts[i].fn(base, key)
      .then(function (m) { return { type: attempts[i].type, models: m }; })
      .catch(function (e) {
        errors.push(attempts[i].type + ': ' + (e && e.message ? e.message : String(e)));
        return attempt(i + 1);
      });
  }
  return attempt(0);
}

/**
 * Sends a minimal chat completion to the endpoint ("do the models respond?
 * "). Used by the "Send test request" button so an endpoint/key/model
 * combination can be verified before activating the provider. Returns
 * Promise<{ ok: bool, detail: string }> - never throws.
 * Note: on desktop the probe runs in the Electron main process (no CORS),
 * so a network failure here means the endpoint is really unreachable; the
 * ENGINE path still works independently of this result.
 */
function byokTestChat(type, base, key, model, extraHeaders) {
  var t = (type || 'openai').toLowerCase();
  var b = byokTrimBase(base);
  var started = Date.now();
  function finish(ok, detail) {
    return { ok: ok, detail: detail + ' (' + (Date.now() - started) + ' ms)' };
  }
  function handle(promise) {
    return promise.then(function (r) { return finish(true, r); })
      .catch(function (e) { return finish(false, (e && e.message) ? e.message : String(e)); });
  }
  var headers = Object.assign({}, extraHeaders || {});

  if (t === 'gemini') {
    var gurl = /\/v\d+[a-z]*$/.test(b) ? b : b + '/v1beta';
    gurl += '/models/' + encodeURIComponent(model) + ':generateContent';
    gurl += (gurl.indexOf('?') === -1 ? '?' : '&') + 'key=' + encodeURIComponent(key || '');
    return handle(byokFetch(gurl, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
      body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with exactly: OK' }] }],
        generationConfig: { maxOutputTokens: 16 } })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var txt = j && j.candidates && j.candidates[0] && j.candidates[0].content &&
        j.candidates[0].content.parts && j.candidates[0].content.parts[0] &&
        j.candidates[0].content.parts[0].text || '(empty response)';
      return 'model replied: ' + String(txt).slice(0, 80);
    }));
  }

  if (t === 'anthropic') {
    var aurl = /\/v\d+$/.test(b) ? b + '/messages' : b + '/v1/messages';
    headers['x-api-key'] = key || '';
    headers['anthropic-version'] = '2023-06-01';
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    headers['Content-Type'] = 'application/json';
    return handle(byokFetch(aurl, {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({ model: model, max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }] })
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var txt = j && Array.isArray(j.content) && j.content[0] && j.content[0].text || '(empty response)';
      return 'model replied: ' + String(txt).slice(0, 80);
    }));
  }

  // openai (default)
  var ourl = /\/v\d+$/.test(b) ? b + '/chat/completions' : b + '/v1/chat/completions';
  if (key) headers['Authorization'] = 'Bearer ' + key;
  headers['Content-Type'] = 'application/json';
  return handle(byokFetch(ourl, {
    method: 'POST',
    headers: headers,
    body: JSON.stringify({ model: model, stream: false, max_tokens: 16,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }] })
  }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function (j) {
    var txt = j && j.choices && j.choices[0] && j.choices[0].message &&
      j.choices[0].message.content || '(empty response)';
    return 'model replied: ' + String(txt).slice(0, 80);
  }));
}

/**
 * patches/byok/presets.js - provider presets, a curated catalog of
 * popular AI providers (Fo AI, Z.ai plans, OpenRouter, DeepSeek, Ollama, ...).
 * Each preset pre-fills name / endpoint / endpoint type
 * / model IDs; the user only supplies their own API key.
 *
 * Every preset is activatable: the in-app local gateway proxy translates
 * between the engine's OpenAI wire and the provider's real protocol
 * (openai-chat-completions, openai-responses via /chat/completions,
 * anthropic-messages via /v1/messages, gemini via :generateContent).
 */
var BYOK_PRESETS = [
  { id: "fo-ai", name: "Fo AI", endpoint: "https://mcp.api.wajo.ai/fo", type: "openai", apiType: "openai-chat-completions", keyUrl: "", models: ["Fo"] },
  { id: "zai-api", name: "Z.ai Coding Plan", endpoint: "https://api.z.ai/api/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://z.ai/manage-apikey/apikey-list", models: ["glm-5.4", "glm-5.4[1m]", "glm-5.3-flash", "glm-5.3-flash[1m]", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] },
  { id: "zai-standard-api", name: "Z.ai API", endpoint: "https://api.z.ai/api/paas/v4", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://z.ai/manage-apikey/apikey-list", models: ["glm-5.4", "glm-5.3-flash", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash", "glm-5.3-flashx", "GLM-5V-Turbo", "GLM-5.1", "GLM-5.1-Highspeed", "GLM-5", "GLM-5-Turbo", "GLM-4.7", "GLM-4.7-FlashX", "GLM-4.7-Flash", "GLM-4.6", "GLM-4.5-Air", "GLM-4.5", "GLM-4.6V", "GLM-4.6V-Flash", "GLM-4.6V-FlashX", "GLM-4.1V-Thinking-FlashX", "GLM-4.1V-Thinking-Flash", "GLM-4-FlashX-250414", "GLM-4-Flash-250414", "GLM-4V-Flash", "codegeex-4", "charglm-4", "emohaa"] },
  { id: "zai-coding-api", name: "Z.ai Coding API (OpenAI-compat)", endpoint: "https://api.z.ai/api/coding/paas/v4", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://z.ai/manage-apikey/apikey-list", models: ["glm-5.4", "glm-5.4[1m]", "glm-5.3-flash", "glm-5.3-flash[1m]", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash", "glm-5.3-flashx", "GLM-5.2", "GLM-5-Turbo"] },
  { id: "zai-start-plan", name: "Z.ai Start Plan", endpoint: "https://zcode.z.ai/api/v1/zcode-plan/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://z.ai/manage-apikey/apikey-list", models: ["glm-5.4", "glm-5.4[1m]", "glm-5.3-flash", "glm-5.3-flash[1m]", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] },
  { id: "zai-offpeak-plan", name: "Z.ai Off-Peak Plan", endpoint: "https://zcode.z.ai/api/v1/off-peak/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://z.ai/manage-apikey/apikey-list", models: ["glm-5.4", "glm-5.4[1m]", "glm-5.3-flash", "glm-5.3-flash[1m]", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] },
  { id: "zai-highspeed-plan", name: "Z.ai Highspeed Card", endpoint: "https://zcode.z.ai/api/v1/highspeed/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://z.ai/manage-apikey/apikey-list", models: ["glm-5.4", "glm-5.4[1m]", "glm-5.3-flash", "glm-5.3-flash[1m]", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] },
  { id: "bigmodel-api", name: "BigModel Coding Plan", endpoint: "https://open.bigmodel.cn/api/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://bigmodel.cn/coding-plan/personal/overview", models: ["glm-5.4", "glm-5.4[1m]", "glm-5.3-flash", "glm-5.3-flash[1m]", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash"] },
  { id: "bigmodel-standard-api", name: "BigModel API", endpoint: "https://open.bigmodel.cn/api/paas/v4", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys", models: ["glm-5.4", "glm-5.3-flash", "glm-5.3", "GLM-5.4", "GLM-5.3", "GLM-5.3-Flash", "GLM-5V-Turbo", "GLM-5.1", "GLM-5.1-Highspeed", "GLM-5", "GLM-5-Turbo", "GLM-4.7", "GLM-4.7-FlashX", "GLM-4.7-Flash", "GLM-4.6", "GLM-4.5-Air", "GLM-4.5", "GLM-4.6V", "GLM-4.6V-Flash", "GLM-4.6V-FlashX", "GLM-4.1V-Thinking-FlashX", "GLM-4.1V-Thinking-Flash", "GLM-4-FlashX-250414", "GLM-4-Flash-250414", "GLM-4V-Flash", "codegeex-4", "charglm-4", "emohaa"] },
  { id: "moonshot-kimi", name: "Kimi", endpoint: "https://api.moonshot.cn/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.kimi.com/console/api-keys", models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed", "kimi-k3", "kimi-k2.7-code", "kimi-k2.6", "kimi-k2.7-code-highspeed", "k3", "k3-256k"] },
  { id: "moonshot-kimi-openai", name: "Kimi (OpenAI-compat)", endpoint: "https://api.moonshot.ai/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://platform.kimi.com/console/api-keys", models: ["kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"] },
  { id: "kimi-code-cn", name: "Kimi Code (China)", endpoint: "https://api.kimi.com/coding/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://www.kimi.com/code/console", models: ["k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"] },
  { id: "kimi-code-intl", name: "Kimi Code (International)", endpoint: "https://api.kimi.ai/coding/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://www.kimi.com/code/console", models: ["k3.1-pro", "k3.1-pro-highspeed", "k3", "k3-256k", "kimi-for-coding", "kimi-for-coding-highspeed"] },
  { id: "minimax", name: "MiniMax", endpoint: "https://api.minimaxi.com/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.minimaxi.com/console/access?tab=api-keys", models: ["MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M2.5", "MiniMax-M2.5-highspeed"] },
  { id: "minimax-m-plan-cn", name: "MiniMax M Plan (China)", endpoint: "https://api.minimax.cn/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.minimax.cn/console/plan", models: ["MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash-Preview"] },
  { id: "deepseek", name: "DeepSeek", endpoint: "https://api.deepseek.com/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.deepseek.com/api_keys", models: ["deepseek-flash", "deepseek-v4-pro"] },
  { id: "deepseek-chat", name: "DeepSeek (OpenAI-compat)", endpoint: "https://api.deepseek.com", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://platform.deepseek.com/api_keys", models: ["deepseek-chat", "deepseek-reasoner"] },
  { id: "qwen-alibaba-model-studio-cn", name: "Alibaba Cloud (China)", endpoint: "https://dashscope.aliyuncs.com/apps/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://bailian.console.aliyun.com/cn-beijing?tab=model", models: ["qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.7-flash", "qwen3.6-plus", "qwen3.6-flash", "qwen3.5-plus", "qwen3.5-flash", "qwen3-max", "qwen-plus", "qwen-flash", "qwen3-vl-plus"] },
  { id: "qwen-alibaba-model-studio-intl", name: "Alibaba Cloud (Global)", endpoint: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://modelstudio.console.aliyun.com/ap-southeast-1?tab=dashboard", models: ["qwen3.8-max", "qwen3.8-flash", "qwen3.8-omni-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.7-flash", "qwen3.6-plus", "qwen3.6-flash", "qwen3.5-plus", "qwen3.5-flash", "qwen3-max", "qwen-plus", "qwen-flash", "qwen3-vl-plus"] },
  { id: "qwen-coding-plan-cn", name: "Alibaba Coding Plan (China)", endpoint: "https://coding.dashscope.aliyuncs.com/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://bailian.console.aliyun.com/cn-beijing/?tab=coding-plan", models: ["qwen3.7-plus"] },
  { id: "qwen-token-plan-team-cn", name: "Alibaba Token Plan Team (China)", endpoint: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://bailian.console.aliyun.com/", models: ["qwen3.8-max", "qwen3.8-flash"] },
  { id: "xiaomi-mimo", name: "Xiaomi MiMo API", endpoint: "https://api.xiaomimimo.com/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.xiaomimimo.com/", models: ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5-pro", "mimo-v2.5"] },
  { id: "xiaomi-mimo-token-plan", name: "Xiaomi MiMo Token Plan", endpoint: "https://token-plan-cn.xiaomimimo.com/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.xiaomimimo.com/", models: ["mimo-v2.6-pro", "mimo-v2.6-flash"] },
  { id: "tencent-tokenhub-cn", name: "Tencent TokenHub Guangzhou API (China account)", endpoint: "https://tokenhub.tencentmaas.com/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://console.cloud.tencent.com/tokenhub", models: ["hy3", "hy4-preview"] },
  { id: "tencent-tokenhub-intl", name: "Tencent TokenHub Singapore API (China account)", endpoint: "https://tokenhub-intl.tencentmaas.com/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://console.cloud.tencent.com/tokenhub", models: ["hy3", "hy4-preview"] },
  { id: "volcengine-ark", name: "Volcano Ark API", endpoint: "https://ark.cn-beijing.volces.com/api/compatible", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://ark.volcengine.com/region:cn-beijing/apikey", models: ["doubao-seed-evolving", "doubao-seed-2-1-pro-260915", "doubao-seed-2-1-lite-260915", "doubao-seed-2-1-turbo-260628"] },
  { id: "volcengine-coding-plan", name: "Volcano Ark Coding Plan", endpoint: "https://ark.cn-beijing.volces.com/api/coding", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://ark.volcengine.com/region:cn-beijing", models: ["doubao-seed-2.1-pro", "doubao-seed-2.1-lite"] },
  { id: "volcengine-agent-plan", name: "Volcano Ark Agent Plan", endpoint: "https://ark.cn-beijing.volces.com/api/plan", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://ark.volcengine.com/region:cn-beijing", models: ["doubao-seed-2.1-pro", "doubao-seed-2.1-lite"] },
  { id: "stepfun", name: "StepFun API", endpoint: "https://api.stepfun.com", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.stepfun.com/interface-key", models: ["step-5-preview", "step-3.7-flash"] },
  { id: "stepfun-step-plan", name: "StepFun Step Plan", endpoint: "https://api.stepfun.com/step_plan", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.stepfun.com/interface-key", models: ["step-5-preview", "step-3.7-flash"] },
  { id: "openai", name: "OpenAI", endpoint: "https://api.openai.com/v1", type: "openai", apiType: "openai-responses", keyUrl: "https://platform.openai.com/api-keys", models: ["gpt-6-astra", "gpt-5.6-terra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.6", "gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.3-codex"] },
  { id: "codex", name: "OpenAI Codex (Responses)", endpoint: "https://api.openai.com/v1", type: "openai", apiType: "openai-responses", keyUrl: "https://platform.openai.com/api-keys", models: ["gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.1-codex-max", "gpt-5.1-codex-mini"] },
  { id: "anthropic", name: "Anthropic", endpoint: "https://api.anthropic.com/v1", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://console.anthropic.com/settings/keys", models: ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"] },
  { id: "xai", name: "xAI", endpoint: "https://api.x.ai/v1", type: "openai", apiType: "openai-responses", keyUrl: "https://console.x.ai", models: ["grok-build-0.1", "grok-4.7", "grok-4.6", "grok-4.3"] },
  { id: "siliconflow-cn", name: "SiliconFlow API (China)", endpoint: "https://api.siliconflow.cn/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://cloud.siliconflow.cn/account/ak", models: ["zai-org/GLM-5.3", "deepseek-ai/DeepSeek-V4-Flash", "moonshotai/Kimi-K2.7-Code"] },
  { id: "openrouter", name: "OpenRouter", endpoint: "https://openrouter.ai/api", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://openrouter.ai/keys", models: ["minimax/minimax-m3.1-flash", "moonshotai/kimi-k3.1-pro", "anthropic/claude-fable-5.1", "openai/gpt-6-astra", "deepseek/deepseek-v4-pro", "moonshotai/kimi-k3", "z-ai/glm-5.3", "qwen/qwen3.8-max", "minimax/minimax-m3", "openai/gpt-6.1-sol", "openai/gpt-6-luna", "anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5.5", "anthropic/claude-haiku-5.5", "x-ai/grok-4.7", "z-ai/glm-5.3-flashx", "xiaomi/mimo-v2.6-pro", "xiaomi/mimo-v2.6-flash", "openai/gpt-5.6-sol", "anthropic/claude-opus-5", "xiaomi/mimo-v2.5-pro", "x-ai/grok-4.6", "deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-max-0902", "openai/gpt-5.6-terra", "openai/gpt-5.6-luna", "openai/gpt-5.6", "openai/gpt-5.4", "openai/gpt-5.4-pro", "openai/gpt-5.4-mini", "openai/gpt-5.4-nano", "openai/gpt-5.3-codex", "anthropic/claude-sonnet-5", "anthropic/claude-haiku-4.5", "anthropic/claude-opus-4.8", "anthropic/claude-opus-4.7", "anthropic/claude-opus-4.6", "anthropic/claude-opus-4.5", "anthropic/claude-sonnet-4.6", "anthropic/claude-sonnet-4.5", "deepseek/deepseek-v4-flash", "moonshotai/kimi-k2.7-code", "moonshotai/kimi-k2.6", "moonshotai/kimi-k2.5", "z-ai/glm-5.3-flash", "z-ai/glm-5.2", "z-ai/glm-5.1", "z-ai/glm-5v-turbo", "z-ai/glm-5", "z-ai/glm-5-turbo", "z-ai/glm-4.7", "z-ai/glm-4.7-flash", "z-ai/glm-4.6", "z-ai/glm-4.6v", "z-ai/glm-4.5-air", "z-ai/glm-4.5", "qwen/qwen3.8-flash", "qwen/qwen3.7-max", "qwen/qwen3.7-plus", "qwen/qwen3.7-flash", "qwen/qwen3.6-plus", "qwen/qwen3.6-flash", "qwen/qwen3.5-plus-20260420", "qwen/qwen3-vl-plus", "qwen/qwen3-vl-flash", "minimax/minimax-m2.7", "minimax/minimax-m2.5", "xiaomi/mimo-v2.5", "x-ai/grok-build-0.1", "x-ai/grok-4.3"] },
  { id: "opencode-go-responses", name: "OpenCode Go (Responses)", endpoint: "https://opencode.ai/zen/go/v1", type: "openai", apiType: "openai-responses", keyUrl: "https://opencode.ai/auth", models: ["gpt-6-luna", "grok-4.7", "gpt-5.6-luna", "grok-4.6"] },
  { id: "opencode-go-messages", name: "OpenCode Go (Anthropic)", endpoint: "https://opencode.ai/zen/go/v1", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://opencode.ai/auth", models: ["minimax-m3", "qwen3.8-max", "qwen3.8-flash", "claude-haiku-5-5", "minimax-m2.7", "minimax-m2.5", "qwen3.7-max", "qwen3.7-plus", "qwen3.6-plus"] },
  { id: "opencode-go-chat", name: "OpenCode Go (Chat)", endpoint: "https://opencode.ai/zen/go/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://opencode.ai/auth", models: ["minimax-m3.1-flash", "kimi-k3.1-pro", "glm-5.3-flash", "glm-5.3", "kimi-k3", "kimi-k2.7-code", "deepseek-v4.1-flash", "deepseek-v4-pro", "mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5", "mimo-v2.5-pro", "glm-5.2", "glm-5.1", "kimi-k2.6", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "hy4-preview", "hy3"] },
  { id: "opencode-zen-responses", name: "OpenCode Zen (Responses)", endpoint: "https://opencode.ai/zen/v1", type: "openai", apiType: "openai-responses", keyUrl: "https://opencode.ai/auth", models: ["gpt-6-astra", "gpt-6.1-sol", "gpt-6-luna", "grok-4.7", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.5-pro", "gpt-5.4", "gpt-5.4-pro", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.2", "gpt-5.1"] },
  { id: "opencode-zen-messages", name: "OpenCode Zen (Anthropic)", endpoint: "https://opencode.ai/zen/v1", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://opencode.ai/auth", models: ["claude-fable-5-1", "qwen3.7-max", "qwen3.6-plus", "qwen3.5-plus", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-opus-4-5", "claude-sonnet-4-6", "claude-sonnet-4-5", "qwen3.7-plus"] },
  { id: "opencode-zen-chat", name: "OpenCode Zen (Chat)", endpoint: "https://opencode.ai/zen/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://opencode.ai/auth", models: ["kimi-k3", "minimax-m3", "deepseek-v4-pro", "glm-5.2", "big-pickle", "mimo-v2.5-free", "hy3-free", "ling-3.0-flash-fin-free", "nemotron-3-ultra-free", "muse-spark-1.2-contributor-free", "mimo-v2.6-flash-free", "minimax-m2.7", "deepseek-v4-flash", "glm-5.1", "nemotron-3.5-lightning-free"] },
  { id: "google-gemini", name: "Google Gemini", endpoint: "https://generativelanguage.googleapis.com/v1beta", type: "gemini", apiType: "google-generative-ai", keyUrl: "https://aistudio.google.com/apikey", models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"] },
  { id: "groq", name: "Groq", endpoint: "https://api.groq.com/openai/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://console.groq.com/keys", models: ["llama-3.3-70b-versatile", "llama-3.1-8b-instant", "deepseek-r1-distill-llama-70b", "qwen-qwq-32b"] },
  { id: "cerebras", name: "Cerebras", endpoint: "https://api.cerebras.ai/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://cloud.cerebras.ai", models: ["llama-3.3-70b", "qwen-3-32b", "deepseek-r1-distill-llama-70b"] },
  { id: "together", name: "Together AI", endpoint: "https://api.together.ai/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://api.together.xyz/settings/api-keys", models: ["deepseek-ai/DeepSeek-V3", "deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-Coder-32B-Instruct", "meta-llama/Llama-3.3-70B-Instruct-Turbo"] },
  { id: "fireworks", name: "Fireworks AI", endpoint: "https://api.fireworks.ai/inference/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://fireworks.ai/account/api-keys", models: ["accounts/fireworks/models/deepseek-v3", "accounts/fireworks/models/deepseek-r1", "accounts/fireworks/models/qwen2p5-coder-32b-instruct"] },
  { id: "mistral", name: "Mistral AI", endpoint: "https://api.mistral.ai/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://console.mistral.ai/api-keys", models: ["mistral-large-latest", "codestral-latest", "mistral-small-latest"] },
  { id: "nvidia", name: "NVIDIA NIM", endpoint: "https://integrate.api.nvidia.com/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://build.nvidia.com", models: ["deepseek-ai/deepseek-r1", "meta/llama-3.3-70b-instruct", "qwen/qwen2.5-coder-32b-instruct"] },
  { id: "baseten", name: "Baseten", endpoint: "https://inference.baseten.co/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://app.baseten.co/settings/api_keys", models: ["deepseek-ai/DeepSeek-V3-0324", "deepseek-ai/DeepSeek-R1"] },
  { id: "huggingface", name: "Hugging Face Router", endpoint: "https://router.huggingface.co/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://huggingface.co/settings/tokens", models: ["deepseek-ai/DeepSeek-R1", "Qwen/Qwen2.5-Coder-32B-Instruct"] },
  { id: "vercel-ai-gateway", name: "Vercel AI Gateway", endpoint: "https://ai-gateway.vercel.sh/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://vercel.com/dashboard", models: ["anthropic/claude-sonnet-4", "openai/gpt-4o", "google/gemini-2.5-pro"] },
  { id: "minimax-io", name: "MiniMax (Global)", endpoint: "https://api.minimax.io/anthropic", type: "anthropic", apiType: "anthropic-messages", keyUrl: "https://platform.minimax.io", models: ["MiniMax-M3.1-Flash", "MiniMax-M3", "MiniMax-M2.7"] },
  { id: "zai-coding-cn", name: "BigModel Coding API (OpenAI-compat)", endpoint: "https://open.bigmodel.cn/api/coding/paas/v4", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://open.bigmodel.cn", models: ["glm-5.4", "glm-5.3-flash", "glm-5.3", "glm-5.2"] },
  { id: "qwen-token-plan-intl", name: "Alibaba Token Plan (Global)", endpoint: "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://modelstudio.console.alibabacloud.com", models: ["qwen3.8-max", "qwen3.8-flash"] },
  { id: "xiaomi-token-plan-ams", name: "Xiaomi MiMo Token Plan (AMS)", endpoint: "https://token-plan-ams.xiaomimimo.com/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://platform.xiaomimimo.com", models: ["mimo-v2.6-pro", "mimo-v2.6-flash"] },
  { id: "xiaomi-token-plan-sgp", name: "Xiaomi MiMo Token Plan (SGP)", endpoint: "https://token-plan-sgp.xiaomimimo.com/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://platform.xiaomimimo.com", models: ["mimo-v2.6-pro", "mimo-v2.6-flash"] },
  { id: "ollama", name: "Ollama (Local)", endpoint: "http://127.0.0.1:11434/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "", models: ["qwen2.5-coder:7b", "deepseek-r1:8b", "llama3.2:latest"] },
  { id: "lmstudio", name: "LM Studio (Local)", endpoint: "http://127.0.0.1:1234/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "", models: ["local-model"] },
  { id: "free-gemini-api", name: "Free Gemini Web API (Gemini 4)", endpoint: "http://127.0.0.1:8080/v1", type: "openai", apiType: "openai-chat-completions", keyUrl: "https://github.com/kodelyx/free-gemini-api", models: ["gemini-4-hydrogen", "gemini-4-hydrogen-task", "gemini-4-neon", "gemini-4-neon-task", "gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-auto"] },
];

function byokPresetById(id) {
  for (var i = 0; i < BYOK_PRESETS.length; i++) {
    if (BYOK_PRESETS[i].id === id) return BYOK_PRESETS[i];
  }
  return null;
}

/**
 * patches/byok/ui.js - provider manager overlay (plain DOM, no React deps).
 *
 * Views: list (default) and form (add/edit). Active provider is highlighted;
 * activating syncs the provider to the Android host and offers an engine
 * restart so the AGY_LLM_GATEWAY_* environment takes effect.
 */
function byokPalette() {
  var dark = false;
  try { dark = window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (_) {}
  return dark ? {
    bg: '#161618', sheet: '#1f1f23', border: '#3a3a40', text: '#ececf1',
    dim: '#9a9aa3', input: '#28282e', accent: '#7c9cff', danger: '#ff6b6b',
    chip: '#2a2a31'
  } : {
    bg: 'rgba(0,0,0,0.45)', sheet: '#ffffff', border: '#d8d8de', text: '#1a1a1f',
    dim: '#6b6b74', input: '#f2f2f5', accent: '#3b5bdb', danger: '#d64545',
    chip: '#ececf1'
  };
}

function byokEnsureOverlay() {
  if (document.getElementById('ag-byok-overlay')) return;
  var c = byokPalette();
  var wrap = document.createElement('div');
  wrap.id = 'ag-byok-overlay';
  wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:none;' +
    'background:' + c.bg + ';align-items:flex-start;justify-content:center;overflow-y:auto;';
  wrap.addEventListener('click', function (e) {
    if (e.target === wrap) byokCloseOverlay();
  });
  var sheet = document.createElement('div');
  sheet.id = 'ag-byok-sheet';
  sheet.style.cssText = 'width:min(560px,94vw);margin:4vh auto;background:' + c.sheet +
    ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:14px;' +
    'padding:16px;font:13px/1.45 system-ui,-apple-system,sans-serif;' +
    'box-shadow:0 18px 60px rgba(0,0,0,.4);';
  wrap.appendChild(sheet);
  document.body.appendChild(wrap);
}

function byokCloseOverlay() {
  var o = document.getElementById('ag-byok-overlay');
  if (o) o.style.display = 'none';
  byokState.overlayOpen = false;
}

function byokOpenOverlay() {
  byokEnsureOverlay();
  byokState.overlayOpen = true;
  byokRenderList();
  var o = document.getElementById('ag-byok-overlay');
  o.style.display = 'flex';
}

function byokH(text) {
  var d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

function byokField(label, inputHtml, hint) {
  var c = byokPalette();
  return '<div style="margin:10px 0">' +
    '<div style="font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:' + c.dim +
    ';margin-bottom:4px">' + byokH(label) + '</div>' + inputHtml +
    (hint ? '<div style="font-size:11px;color:' + c.dim + ';margin-top:4px">' + byokH(hint) + '</div>' : '') +
    '</div>';
}

function byokInput(attrs, value) {
  var c = byokPalette();
  return '<input id="' + attrs.id + '" type="' + (attrs.type || 'text') +
    '" placeholder="' + byokH(attrs.placeholder || '') + '" value="' + byokH(value || '') +
    '" autocomplete="off" spellcheck="false" style="width:100%;box-sizing:border-box;background:' + c.input +
    ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:13px">';
}

function byokBtn(label, action, kind) {
  var c = byokPalette();
  var style = kind === 'primary'
    ? 'background:' + c.accent + ';color:#fff'
    : kind === 'danger'
      ? 'background:transparent;color:' + c.danger + ';border:1px solid ' + c.danger
      : 'background:' + c.chip + ';color:' + c.text + ';border:1px solid ' + c.border;
  return '<button data-byok-action="' + action + '" style="' + style +
    ';border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer;border:none;' + (kind === 'ghost' ? 'border:1px solid ' + c.border : '') + '">' +
    byokH(label) + '</button>';
}

function byokMsg(text, isError) {
  var c = byokPalette();
  var el = document.getElementById('ag-byok-msg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = isError ? c.danger : c.dim;
  el.style.display = text ? 'block' : 'none';
}

/**
 * Registers the active provider's models in the upstream custom-models store
 * so the selector can resolve their ModelInfo for request routing (labels
 * "<provider> · <model id>" are looked up via customModelInfoOverride).
 * Pass a provider to register its models; pass one with an empty models
 * array to remove that provider's synthetic entries.
 *
 * The ModelInfo shape mirrors the upstream "Add Custom Model" dialog
 * verbatim, INCLUDING maxTokens semantics: the upstream dialog stores 0
 * when the field is left empty and the engine then applies per-model
 * defaults. A hardcoded large value (e.g. 128000) gets forwarded to
 * strict providers which reject max_tokens above the model limit and the
 * agent dies with "Agent execution terminated due to error". A per-provider
 * override can be set in the Advanced section of the form.
 *
 * Routing: request traffic flows engine -> local loopback gateway proxy
 * (GatewayProxy) -> provider, so the engine-side ModelInfo stays BYOM/
 * EVERGREEN for every provider type; the proxy handles the endpoint path
 * and the openai/anthropic/gemini wire translation.
 */
function byokSyncCustomStore(p) {
  var cm = window.__agCustomModels;
  var prov = (cm && cm._lastProvider) ? cm._lastProvider : null;
  if (!prov || typeof prov.pushUpdate !== 'function') return false;
  var pname = (p && p.name) || 'Custom provider';
  var prefix = pname + ' \u00b7 ';
  var maxTokens = (p && Number(p.maxTokens) > 0) ? Math.floor(Number(p.maxTokens)) : 0;
  var wanted = {};
  var models = (p && Array.isArray(p.models)) ? p.models : [];
  for (var i = 0; i < models.length; i++) {
    var id = String(models[i] || '').trim();
    if (!id) continue;
    var label = prefix + id;
    wanted[label] = true;
    prov.pushUpdate({ type: 'addCustomModel', label: label, modelInfo: {
      modelId: AG_BYOM_MODEL,
      apiProvider: AG_API_EVERGREEN,
      chatModelName: label,
      modelName: id,
      maxTokens: maxTokens,
      modelFeatures: { zeroShotCapable: true, supportsImages: true,
        supportsToolCalls: true, supportsThinking: true }
    }});
  }
  // Drop this provider's stale synthetic entries (e.g. models removed).
  var st = (typeof prov.getState === 'function') ? prov.getState() : null;
  var existing = (st && st.customModels) || {};
  for (var k in existing) {
    if (Object.prototype.hasOwnProperty.call(existing, k) &&
        k.indexOf(prefix) === 0 && !wanted[k]) {
      prov.pushUpdate({ type: 'removeCustomModel', label: k });
    }
  }
  return true;
}

function byokClearCustomStore(p) {
  return byokSyncCustomStore({ name: p ? p.name : '', models: [] });
}

/** Prefixes ("<name> · ") of every provider currently in the list. */
function byokKnownPrefixes() {
  var out = [];
  for (var i = 0; i < byokState.providers.length; i++) {
    out.push((byokState.providers[i].name || 'Custom provider') + ' \u00b7 ');
  }
  return out;
}

/**
 * Removes every synthetic entry registered under the given provider name.
 * Used when a provider is RENAMED: the entries under the old name would
 * otherwise linger and the model selector would show the same provider
 * twice (old name + new name) while the provider list shows it once.
 */
function byokPurgeCustomStoreName(name) {
  var cm = window.__agCustomModels;
  var prov = (cm && cm._lastProvider) ? cm._lastProvider : null;
  if (!prov || typeof prov.pushUpdate !== 'function') return 0;
  var prefix = (name || 'Custom provider') + ' \u00b7 ';
  var st = (typeof prov.getState === 'function') ? prov.getState() : null;
  var existing = (st && st.customModels) || {};
  var removed = 0;
  for (var k in existing) {
    if (Object.prototype.hasOwnProperty.call(existing, k) && k.indexOf(prefix) === 0) {
      prov.pushUpdate({ type: 'removeCustomModel', label: k });
      removed++;
    }
  }
  return removed;
}

/**
 * Removes synthetic custom-model entries that no longer match ANY current
 * provider name (leftovers after a provider rename or delete). Only entries
 * this bundle owns are considered: modelId === AG_BYOM_MODEL (326) AND the
 * "<name> · <model>" label format. User-added custom models from the
 * upstream dialog are never touched.
 */
function byokReconcileCustomStore() {
  var cm = window.__agCustomModels;
  var prov = (cm && cm._lastProvider) ? cm._lastProvider : null;
  if (!prov || typeof prov.pushUpdate !== 'function' ||
      typeof prov.getState !== 'function') return 0;
  var st = prov.getState();
  var existing = (st && st.customModels) || {};
  var prefixes = byokKnownPrefixes();
  var removed = 0;
  for (var k in existing) {
    if (!Object.prototype.hasOwnProperty.call(existing, k)) continue;
    var info = existing[k];
    if (!info || info.modelId !== AG_BYOM_MODEL) continue;
    if (k.indexOf(' \u00b7 ') < 0) continue; // not our naming scheme
    var owned = false;
    for (var i = 0; i < prefixes.length; i++) {
      if (k.indexOf(prefixes[i]) === 0) { owned = true; break; }
    }
    if (!owned) {
      prov.pushUpdate({ type: 'removeCustomModel', label: k });
      removed++;
    }
  }
  return removed;
}

function byokDeactivateActive() {
  var p = byokGet(byokState.activeId);
  if (!p) return null;
  byokState.activeId = null;
  byokPersist();
  byokClearCustomStore(p);
  return byokSyncActive(null);
}

function byokRenderList() {
  var c = byokPalette();
  var sheet = document.getElementById('ag-byok-sheet');
  var rows = byokState.providers.map(function (p) {
    var active = p.id === byokState.activeId;
    return '<div data-byok-row="' + byokH(p.id) + '" style="border:1px solid ' +
      (active ? c.accent : c.border) + ';border-radius:10px;padding:10px 12px;margin:8px 0">' +
      '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
      '<div style="min-width:0"><div style="font-weight:600">' + byokH(p.name || '(unnamed)') +
      (active ? ' <span style="color:' + c.accent + ';font-size:11px">ACTIVE</span>' : '') + '</div>' +
      '<div style="color:' + c.dim + ';font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
      byokH(p.endpoint || '') + '</div>' +
      '<div style="color:' + c.dim + ';font-size:11px;margin-top:2px">' + byokH(p.type || 'auto') +
      ' · ' + ((p.models && p.models.length) || 0) + ' model(s)</div></div>' +
      '<div style="display:flex;gap:6px;flex-shrink:0">' +
      byokBtn(active ? 'Deactivate' : 'Activate', 'toggle:' + p.id) +
      byokBtn('Edit', 'edit:' + p.id) +
      byokBtn('Delete', 'delete:' + p.id, 'danger') +
      '</div></div></div>';
  }).join('');

  var activeBar = byokState.activeId
    ? '<div style="border:1px solid ' + c.accent + ';border-radius:10px;padding:10px 12px;margin:8px 0;display:flex;justify-content:space-between;align-items:center;gap:8px">' +
      '<div style="font-size:12px;color:' + c.dim + '"><strong>Coexistence Mode Active:</strong> Both Antigravity native models and your BYOK models are enabled together in the model selector. Picking any native model routes to Antigravity; picking any BYOK model routes to its provider automatically.</div>' +
      byokBtn('Deactivate BYOK', 'builtin') + '</div>'
    : '';

  sheet.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">' +
    '<div style="font-size:15px;font-weight:700">AI Providers (BYOK)</div>' +
    byokBtn('Close', 'close') + '</div>' +
    '<div style="color:' + c.dim + ';font-size:12px">Custom endpoints route through the in-app local gateway: ' +
    'the app builds correct request paths (no more /v4/v1 404s), translates openai/anthropic/gemini wire formats and streams replies. ' +
    'The active provider is applied to the engine on the next restart.</div>' +
    '<div id="ag-byok-msg" style="display:none;font-size:12px;margin-top:8px"></div>' +
    activeBar +
    '<div style="border:1px solid ' + c.accent + ';border-radius:10px;padding:10px 12px;margin-bottom:8px">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">' +
    '<div style="min-width:0;flex:1">' +
    '<div style="font-weight:600;font-size:13px">Antigravity Native</div>' +
    '<div style="font-size:11px;color:' + c.accent + '">ENABLED (Coexistence)</div>' +
    '<div style="font-size:11px;color:' + c.dim + '">Built-in Gemini 2.5 &amp; Claude 4.5 models</div></div>' +
    '<div style="display:flex;gap:6px;flex-shrink:0">' +
    (byokState.activeId ? byokBtn('Route Native', 'builtin') : '') +
    '</div></div></div>' +
    (rows || '<div style="color:' + c.dim + ';padding:14px 0">No providers yet. Add one to get started.</div>') +
    '<div style="margin-top:12px;display:flex;gap:8px">' + byokBtn('+ Add provider', 'new', 'primary') + '</div>' +
    '<details style="margin-top:12px"><summary style="color:' + c.dim + ';cursor:pointer;font-size:12px">Import / Export providers</summary>' +
    '<div style="font-size:11px;color:' + c.dim + ';margin:6px 0">Export copies every provider (including keys) as JSON; ' +
    'import merges a previously exported JSON. Handle exported keys with care.</div>' +
    '<textarea id="ag-byok-io" rows="4" spellcheck="false" style="width:100%;box-sizing:border-box;background:' + c.input +
    ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:12px;font-family:ui-monospace,monospace" ' +
    'placeholder="paste exported providers JSON here, then press Import"></textarea>' +
    '<div style="display:flex;gap:8px;margin-top:6px">' +
    byokBtn('Export to clipboard', 'export') + byokBtn('Import from above', 'import') + '</div></details>';

  sheet.querySelectorAll('[data-byok-action]').forEach(function (btn) {
    btn.addEventListener('click', function () { byokDispatch(btn.getAttribute('data-byok-action')); });
  });
}

function byokRenderForm(provider) {
  var c = byokPalette();
  var p = provider || { name: '', endpoint: '', type: 'auto', apiKey: '', models: [], wireProtocol: '', headers: null, caCert: '', proxyUrl: '', maxTokens: 0 };
  // The ENGINE speaks "openai" wire to the in-process loopback gateway
  // proxy, which translates to the provider's real protocol: openai,
  // anthropic and gemini endpoint types are all activatable.
  var typeOpts = [
    { v: 'auto', l: 'auto (probe endpoint)' },
    { v: 'openai', l: 'openai (OpenAI-compatible)' },
    { v: 'anthropic', l: 'anthropic (translated via local gateway)' },
    { v: 'gemini', l: 'gemini (Google GenAI, translated via local gateway)' }
  ].map(function (t) {
    return '<option value="' + t.v + '"' + ((p.type || 'auto') === t.v ? ' selected' : '') + '>' + t.l + '</option>';
  }).join('');
  var headerJson = '';
  if (p.headers && typeof p.headers === 'object') {
    try { headerJson = JSON.stringify(p.headers, null, 0); } catch (_) {}
  }
  var sheet = document.getElementById('ag-byok-sheet');
  sheet.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">' +
    '<div style="font-size:15px;font-weight:700">' + (provider ? 'Edit provider' : 'Add provider') + '</div>' +
    byokBtn('Back', 'list') + '</div>' +
    '<div id="ag-byok-msg" style="display:none;font-size:12px;margin-top:8px"></div>' +
    byokField('Preset (built-in catalog)', '<select id="ag-byok-preset" style="width:100%;box-sizing:border-box;background:' + c.input +
      ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:13px">' +
      '<option value="">\u2014 choose a preset (fills the form) \u2014</option>' +
      BYOK_PRESETS.map(function (pr) {
        return '<option value="' + byokH(pr.id) + '">' + byokH(pr.name) + '</option>';
      }).join('') + '</select>',
      'Pre-fills name, endpoint, endpoint type and model IDs from the built-in provider catalog \u2014 you only add your API key.') +
    byokField('Provider name', byokInput({ id: 'ag-byok-name', placeholder: 'My Provider' }, p.name)) +
    byokField('Endpoint', byokInput({ id: 'ag-byok-endpoint', placeholder: 'https://api.example.com/v1' }, p.endpoint),
      'Base URL exactly as your provider documents it, version segment included or not — the app routes requests through a local gateway that builds the right paths (e.g. https://api.openai.com/v1, https://api.anthropic.com, https://open.bigmodel.cn/api/paas/v4).') +
    byokField('Endpoint type', '<select id="ag-byok-type" style="width:100%;box-sizing:border-box;background:' + c.input +
      ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:13px">' + typeOpts + '</select>',
      'Anthropic- and Gemini-native endpoints work natively: the local gateway translates requests and streams automatically.') +
    byokField('Key / token', byokInput({ id: 'ag-byok-key', type: 'password', placeholder: 'sk-...' }, p.apiKey)) +
    byokField('Model IDs (one per line)', '<textarea id="ag-byok-models" rows="5" spellcheck="false" style="width:100%;box-sizing:border-box;background:' + c.input +
      ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:12px;font-family:ui-monospace,monospace">' +
      byokH((p.models || []).join('\n')) + '</textarea>') +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    byokBtn('Fetch models', 'fetch') +
    byokBtn('Send test request', 'test') +
    byokBtn('Save', 'save', 'primary') + '</div>' +
    '<details style="margin-top:12px"><summary style="color:' + c.dim + ';cursor:pointer;font-size:12px">Advanced</summary>' +
    byokField('Wire protocol override', byokInput({ id: 'ag-byok-wire', placeholder: 'leave empty to derive from endpoint type (openai | anthropic | gemini)' }, p.wireProtocol),
      'Advanced: forces the wire the LOCAL GATEWAY speaks to your provider. The engine itself always talks openai to the gateway.') +
    byokField('Extra headers (JSON)', '<textarea id="ag-byok-headers" rows="2" spellcheck="false" style="width:100%;box-sizing:border-box;background:' + c.input +
      ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:12px;font-family:ui-monospace,monospace" ' +
      'placeholder=\'{"X-Custom":"value"}\'>' + byokH(headerJson) + '</textarea>') +
    byokField('CA cert path', byokInput({ id: 'ag-byok-cacert', placeholder: 'device path to a PEM bundle for self-signed gateways (optional)' }, p.caCert)) +
    byokField('Proxy URL', byokInput({ id: 'ag-byok-proxy', placeholder: 'http://proxy:port (optional)' }, p.proxyUrl)) +
    byokField('Max output tokens', byokInput({ id: 'ag-byok-maxtok', placeholder: 'leave empty for engine default (recommended)' },
      (p.maxTokens && Number(p.maxTokens) > 0) ? String(p.maxTokens) : ''),
      'Only set this if your provider rejects large max_tokens values; the engine default is safest.') +
    '</details>';

  sheet.querySelectorAll('[data-byok-action]').forEach(function (btn) {
    btn.addEventListener('click', function () { byokDispatch(btn.getAttribute('data-byok-action')); });
  });
  var presetSel = document.getElementById('ag-byok-preset');
  if (presetSel) {
    presetSel.addEventListener('change', function () { byokApplyPreset(presetSel.value); });
  }
}

/** Fills the provider form from a built-in catalog preset. */
function byokApplyPreset(id) {
  var pr = byokPresetById(id);
  if (!pr) return;
  function setVal(elId, v) {
    var el = document.getElementById(elId);
    if (el) el.value = v;
  }
  setVal('ag-byok-name', pr.name);
  setVal('ag-byok-endpoint', pr.endpoint);
  setVal('ag-byok-type', pr.type);
  setVal('ag-byok-models', (pr.models || []).join('\n'));
  var hint = 'Preset "' + pr.name + '" loaded (' + (pr.models || []).length + ' model IDs).';
  if (pr.keyUrl) hint += ' Get an API key at ' + pr.keyUrl;
  if (pr.type === 'anthropic') {
    byokMsg(hint + ' Anthropic-native endpoint — the local gateway translates requests automatically.');
  } else {
    byokMsg(hint);
  }
}

function byokCollectForm() {
  function val(id) {
    var el = document.getElementById(id);
    return el ? el.value : '';
  }
  var headers = {};
  var headerRaw = val('ag-byok-headers').trim();
  if (headerRaw) {
    try {
      headers = JSON.parse(headerRaw);
    } catch (_) {
      byokMsg('Extra headers must be valid JSON, e.g. {"X-Custom":"v"}', true);
      return null;
    }
  }
  var models = val('ag-byok-models').split('\n')
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s.length > 0; });
  var maxTok = parseInt(val('ag-byok-maxtok'), 10);
  return {
    id: byokState.editingId || '',
    name: val('ag-byok-name').trim() || 'Unnamed provider',
    endpoint: val('ag-byok-endpoint').trim(),
    type: (document.getElementById('ag-byok-type') || {}).value || 'auto',
    apiKey: val('ag-byok-key'),
    models: models,
    wireProtocol: val('ag-byok-wire').trim(),
    headers: headers,
    caCert: val('ag-byok-cacert').trim(),
    proxyUrl: val('ag-byok-proxy').trim(),
    maxTokens: (maxTok > 0) ? maxTok : 0
  };
}

function byokDispatch(action) {
  if (action === 'close') { byokCloseOverlay(); return; }
  if (action === 'list') { byokRenderList(); return; }
  if (action === 'builtin') {
    // One-tap switch back to built-in Antigravity mode.
    var res = byokDeactivateActive();
    byokRenderList();
    byokAfterApply(res, 'deactivated — built-in Antigravity models restored');
    return;
  }
  if (action === 'export') {
    try {
      var payload = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(),
        providers: byokState.providers });
      var ta = document.getElementById('ag-byok-io');
      if (ta) ta.value = payload;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(payload).then(function () {
          byokMsg('Exported ' + byokState.providers.length + ' provider(s) to the textarea and clipboard.');
        }, function () {
          byokMsg('Exported ' + byokState.providers.length + ' provider(s) to the textarea (clipboard unavailable).');
        });
      } else {
        byokMsg('Exported ' + byokState.providers.length + ' provider(s) to the textarea.');
      }
    } catch (e) { byokMsg('Export failed: ' + e, true); }
    return;
  }
  if (action === 'import') {
    var ta2 = document.getElementById('ag-byok-io');
    var raw = ta2 ? (ta2.value || '').trim() : '';
    if (!raw) { byokMsg('Paste an exported JSON above first.', true); return; }
    try {
      var parsed = JSON.parse(raw);
      var list = Array.isArray(parsed) ? parsed : (parsed && parsed.providers);
      if (!Array.isArray(list)) throw new Error('no providers array in JSON');
      var added = 0;
      for (var i = 0; i < list.length; i++) {
        var q = list[i];
        if (!q || !q.endpoint) continue;
        if (q.id && byokGet(q.id)) continue; // keep existing ids
        byokUpsert({
          id: '', name: String(q.name || 'Imported provider'),
          endpoint: String(q.endpoint), type: String(q.type || 'auto'),
          apiKey: String(q.apiKey || ''), models: Array.isArray(q.models) ? q.models.map(String) : [],
          wireProtocol: String(q.wireProtocol || ''),
          headers: (q.headers && typeof q.headers === 'object') ? q.headers : {},
          caCert: String(q.caCert || ''), proxyUrl: String(q.proxyUrl || ''),
          maxTokens: Number(q.maxTokens) > 0 ? Math.floor(Number(q.maxTokens)) : 0
        });
        added++;
      }
      byokRenderList();
      byokMsg('Imported ' + added + ' new provider(s).');
    } catch (e) { byokMsg('Import failed: ' + (e && e.message ? e.message : String(e)), true); }
    return;
  }
  if (action === 'new') {
    byokState.editingId = null;
    byokRenderForm(null);
    return;
  }
  if (action.indexOf('edit:') === 0) {
    var id = action.slice(5);
    byokState.editingId = id;
    byokRenderForm(byokGet(id));
    return;
  }
  if (action.indexOf('delete:') === 0) {
    var delId = action.slice(7);
    var delP = byokGet(delId);
    if (delP && window.confirm('Delete provider "' + (delP.name || delId) + '"?')) {
      var wasActive = (byokState.activeId === delId);
      if (wasActive) {
        byokClearCustomStore(delP);
        byokSyncActive(null);
      }
      byokRemove(delId);
      // Clean up any synthetic entries this provider left behind (e.g. under
      // a name it had before a rename).
      try { byokPurgeCustomStoreName(delP.name); } catch (_) {}
      try { byokReconcileCustomStore(); } catch (_) {}
      // agy8: scrub gateway-flavoured entries out of the native cache and
      // re-run the store cleanup once the custom-models store hydrates late.
      try { window.__agByokModels.scrubCache(); } catch (_) {}
      setTimeout(function () {
        try { byokPurgeCustomStoreName(delP.name); } catch (_) {}
        try { byokReconcileCustomStore(); } catch (_) {}
      }, 2500);
      byokRenderList();
      if (wasActive) {
        // The RUNNING engine still holds the deleted provider's gateway
        // environment; without a restart its model calls hit the gateway with
        // no provider behind it and fail against the native backend (the
        // "not found" crash seen after delete + close). Same contract as
        // activate/deactivate: restart the engine automatically.
        byokAfterApply({ ok: true }, 'deactivated — provider deleted');
      }
    }
    return;
  }
  if (action.indexOf('toggle:') === 0) {
    var tid = action.slice(7);
    if (byokState.activeId === tid) {
      var res = byokDeactivateActive();
      byokRenderList();
      byokAfterApply(res, 'deactivated');
      return;
    }
    var p = byokGet(tid);
    if (!p) return;
    if (!p.endpoint) {
      byokMsg('Provider has no endpoint configured.', true);
      return;
    }
    // Snapshot the engine's BUILT-IN catalog BEFORE activating: this is the
    // one moment the engine still serves its native model list, and caching
    // it lets the selector keep showing Antigravity's own models afterwards.
    var cmSnap = window.__agByokModels;
    var snapOk = false;
    if (cmSnap && typeof cmSnap.snapshotNative === 'function') {
      try { snapOk = cmSnap.snapshotNative(); } catch (_) { snapOk = false; }
    }
    // Deactivate any previously active provider first so its synthetic
    // custom-model entries do not linger in the selector.
    var prevActive = byokGet(byokState.activeId);
    if (prevActive) byokClearCustomStore(prevActive);
    byokState.activeId = tid;
    byokPersist();
    byokSyncCustomStore(p);
    var res = byokSyncActive(p);
    byokRenderList();
    byokMsg('Provider ' + (snapOk ? 'activated (built-in model list captured).' : 'activated…'));
    byokAfterApply(res, 'activated');
    return;
  }
  if (action === 'fetch') {
    var fp = byokCollectForm();
    if (!fp) return;
    if (!fp.endpoint) { byokMsg('Enter an endpoint first.', true); return; }
    byokMsg('Probing endpoint…');
    byokFetchModels(fp.type, fp.endpoint, fp.apiKey).then(function (res) {
      var ta = document.getElementById('ag-byok-models');
      if (ta) ta.value = res.models.join('\n');
      var sel = document.getElementById('ag-byok-type');
      if (sel) sel.value = res.type;
      if (res.type === 'anthropic') {
        byokMsg('Detected ANTHROPIC endpoint · ' + res.models.length + ' model(s) fetched. Fully activatable — the local gateway translates the wire protocol automatically.');
      } else {
        byokMsg('Detected ' + res.type.toUpperCase() + ' endpoint · ' + res.models.length + ' model(s) fetched.');
      }
    }).catch(function (e) {
      byokMsg('Fetch failed: ' + (e && e.message ? e.message : String(e)) +
        ' — CORS may block browser access; enter model IDs manually.', true);
    });
    return;
  }
  if (action === 'test') {
    var tp = byokCollectForm();
    if (!tp) return;
    if (!tp.endpoint) { byokMsg('Enter an endpoint first.', true); return; }
    if (!tp.models.length) { byokMsg('Fetch or enter at least one model ID first.', true); return; }

    // Auto mode: probe every wire and use the first one that actually works.
    // Forcing "openai" used to send /v1/chat/completions to Anthropic-native
    // endpoints (e.g. Z.ai Coding Plan https://api.z.ai/api/anthropic) and
    // returned HTTP 404 even though the provider was reachable.
    function runTest(testType) {
      byokMsg('Sending ' + testType.toUpperCase() + ' test request to ' + tp.models[0] + '…');
      byokTestChat(testType, tp.endpoint, tp.apiKey, tp.models[0], tp.headers).then(function (res) {
        if (res.ok) {
          byokMsg('SUCCESS · ' + res.detail + ' — ' + testType.toUpperCase() +
            ' wire works. Save with endpoint type ' + testType + ' to use this provider.');
        } else {
          byokMsg('FAILED · ' + res.detail +
            ' — check the endpoint path, key and model ID. Probes may be blocked by CORS in the WebView; the local gateway used at runtime is not.', true);
        }
      });
    }
    if ((tp.type || 'auto') === 'auto') {
      byokMsg('Auto-detecting wire protocol…');
      byokFetchModels('auto', tp.endpoint, tp.apiKey).then(function (detected) {
        var t = detected.type || 'openai';
        var sel = document.getElementById('ag-byok-type');
        if (sel) sel.value = t;
        byokMsg('Detected ' + t.toUpperCase() + ' endpoint (' + detected.models.length +
          ' models). Re-running test request…');
        runTest(t);
      }).catch(function () {
        // Models endpoint often unavailable on Anthropic-native gateways.
        // Fall back to trying the three chat wire formats directly.
        var order = ['anthropic', 'openai', 'gemini'];
        var i = 0;
        (function tryNext() {
          if (i >= order.length) {
            byokMsg('FAILED · auto-detect could not reach the endpoint with any wire protocol.', true);
            return;
          }
          var t = order[i++];
          byokTestChat(t, tp.endpoint, tp.apiKey, tp.models[0], tp.headers).then(function (res) {
            if (res.ok) {
              var sel = document.getElementById('ag-byok-type');
              if (sel) sel.value = t;
              byokMsg('SUCCESS · ' + t.toUpperCase() + ' wire works: ' + res.detail +
                '. Save with endpoint type ' + t + '.');
            } else {
              tryNext();
            }
          });
        })();
      });
      return;
    }
    runTest(tp.type);
    return;
  }
  if (action === 'save') {
    var sp = byokCollectForm();
    if (!sp) return;
    if (!sp.endpoint) { byokMsg('Endpoint is required.', true); return; }
    // Never persist "auto" — the host gateway needs a concrete wire protocol.
    // Infer from common endpoint paths, or probe if the path is ambiguous.
    if (!sp.type || sp.type === 'auto') {
      var guess = /anthropic/i.test(sp.endpoint) ? 'anthropic'
        : (/generativelanguage|gemini/i.test(sp.endpoint) ? 'gemini' : 'openai');
      sp.type = guess;
      var sel = document.getElementById('ag-byok-type');
      if (sel) sel.value = guess;
      byokMsg('Resolved endpoint type to ' + guess.toUpperCase() +
        ' (auto is not persisted). Change it above if wrong.');
    }
    // Remember the previous document BEFORE upserting so a RENAME can purge
    // the synthetic entries registered under the old name (bug: renaming a
    // provider made the models list show the provider twice while the
    // provider list showed it once).
    var prevDoc = (sp.id && byokGet(sp.id)) ? byokGet(sp.id) : null;
    var prevName = prevDoc ? prevDoc.name : null;
    var wasActive = sp.id && sp.id === byokState.activeId;
    byokUpsert(sp);
    if (prevName && prevName !== sp.name) {
      try { byokPurgeCustomStoreName(prevName); } catch (_) {}
    }
    if (wasActive) byokSyncCustomStore(sp); // keep synthetic entries in sync
    try { byokReconcileCustomStore(); } catch (_) {}
    byokState.editingId = null;
    byokRenderList();
    byokMsg('Saved.');
  }
}

function byokAfterApply(res, what) {
  if (res && res.ok) {
    // Restart the engine AUTOMATICALLY: without the restart the new gateway
    // environment is not exported and BYOK model requests fail with
    // "Agent execution terminated due to error". The confirm() dialog this
    // replaces was too easy to dismiss, which left the app in exactly that
    // broken state.
    byokMsg('Provider ' + what + ' — restarting the engine to apply the AI gateway…');
    if (!byokRestartEngine()) {
      window.alert('Provider ' + what + ', but the engine could not be restarted from here — ' +
        'close and reopen the app now to apply it. Sending messages before that will fail.');
    }
  } else if (res) {
    window.alert('Failed to apply provider: ' + res.reason);
  }
}

/**
 * patches/byok/models.js - model selector availability guard.
 *
 * Architecture note (v3): custom-provider requests flow engine -> in-app
 * loopback gateway proxy (GatewayProxy.java) -> provider. The engine still
 * builds its catalog via Tier 3 "gateway discovery" (verified in the
 * language_server binary: "[ModelConfig] Resolving models from Tier 3
 * (Gateway discovery at %s, wireProtocol: %s)") which REPLACES the built-in
 * catalog while a provider is active. Depending on discovery results the
 * upstream selector may render "No models available" or hide the native
 * Antigravity models:
 *   - clientModelSorts whose modelLabels do not match any clientModelConfigs
 *     label (Dka() then yields groups with zero options while its outer array
 *     is non-empty, so the upstream Cka() fallback never fires),
 *   - an empty / all-disabled clientModelConfigs list,
 *   - usable but gateway-only data (native models gone by construction).
 *
 * Safety nets (all no-ops while the engine data is healthy AND no provider
 * is active):
 *   1. patch_main.py rewrites the two selector memo sites so a sort/config
 *      mismatch falls back to "show every config flat" (Cka()).
 *   2. augment(userStatus): merges the rendered list while a provider is
 *      active:
 *        native (cached catalog > static seed - ALWAYS present)
 *        + live engine entries (gateway-discovered models)
 *        + the active BYOK provider's models as selectable entries
 *      so the selector ALWAYS shows both Antigravity's built-in models and
 *      the custom provider's models. The static seed is the unconditional
 *      native base when no cache exists: gateway discovery makes the live
 *      engine data "usable" but gateway-only, so using it as the native
 *      layer (the old precedence) hid every built-in model whenever the
 *      cache was missing (selector never rendered before activation).
 *      Synthetic entries whose model id is already served by the engine
 *      are skipped to avoid duplicates - the engine's own entry is
 *      preferred because it routes natively.
 *   3. snapshotNative(): captures the built-in catalog into localStorage at
 *      provider-activation time (the last moment the engine still serves
 *      its native catalog) even if the selector dropdown was never opened.
 *   4. nativePickGuard(): picking a BUILT-IN model while a provider is
 *      active proceeds WITHOUT deactivating anything (v4): the built-in
 *      model name is sent through the local gateway like every other
 *      request, so it responds whenever the provider serves that model and
 *      fails fast with a clear error otherwise. Switching back to
 *      built-in-only mode stays available in the BYOK manager.
 *
 * Synthetic BYOK entries are ModelInfo-routed: the label is registered in the
 * custom models store (ui.js on activation), the value is Model 326
 * (GOOGLE_GEMINI_INTERNAL_BYOM) and the engine resolves the model info via
 * the label - exactly what the upstream "Add Custom Model" dialog ships
 * (verified against the web bundle), so picking one routes a request.
 */
// v2: versioned cache payload {v:2,configs,sorts}. v1 caches written by older
// builds could contain gateway-flavoured data (poisoned while a provider was
// active); the version bump makes every stale v1 cache untrusted.
var AG_MODEL_CACHE_KEY = 'ag_model_cache_v2';
// I.Model.GOOGLE_GEMINI_INTERNAL_BYOM / I.APIProvider.API_PROVIDER_GOOGLE_EVERGREEN
// (values verified against the web bundle)
var AG_BYOM_MODEL = 326;
var AG_API_EVERGREEN = 30;
var AG_CACHE_MAX_BYTES = 400000;

/**
 * Static seed of Antigravity's BUILT-IN models (label + Model enum value
 * extracted from this bundle). Used when no native catalog cache exists
 * (e.g. installs where a provider was activated before the selector ever
 * rendered) so built-in models always appear in the selector. The live
 * engine catalog is preferred wherever usable - the seed only fills gaps
 * and every entry routes through its native Model enum, so picking one
 * works as soon as the engine serves its built-in catalog again.
 */
var AG_NATIVE_SEED = [
  { label: 'Gemini 2.5 Pro', value: 246 },
  { label: 'Gemini 2.5 Flash', value: 312 },
  { label: 'Gemini 2.5 Flash (Thinking)', value: 313 },
  { label: 'Gemini 2.5 Flash Lite', value: 330 },
  { label: 'Claude Opus 4', value: 290 },
  { label: 'Claude Opus 4 (Thinking)', value: 291 },
  { label: 'Claude Sonnet 4', value: 281 },
  { label: 'Claude Sonnet 4 (Thinking)', value: 282 },
  { label: 'Claude Sonnet 4.5', value: 333 },
  { label: 'Claude Sonnet 4.5 (Thinking)', value: 334 },
  { label: 'Claude Haiku 4.5', value: 340 },
  { label: 'Claude Haiku 4.5 (Thinking)', value: 341 },
  { label: 'GPT-OSS 120B', value: 342 }
];

/**
 * Fills the fields the upstream selector mapper (kwa) dereferences without
 * a guard: `contextWindowOptions.length` and `Object.entries(supportedMimeTypes)`
 * both throw on undefined and took the whole React tree down (black screen).
 */
function agSanitizeConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  if (!cfg.modelOrAlias || typeof cfg.modelOrAlias !== 'object') return null;
  if (!cfg.modelOrAlias.choice || typeof cfg.modelOrAlias.choice !== 'object') return null;
  if (!cfg.label) return null;
  if (!Array.isArray(cfg.contextWindowOptions)) cfg.contextWindowOptions = [];
  if (!cfg.supportedMimeTypes || typeof cfg.supportedMimeTypes !== 'object') {
    cfg.supportedMimeTypes = {};
  }
  if (!cfg.quotaInfo || typeof cfg.quotaInfo !== 'object') cfg.quotaInfo = {};
  if (typeof cfg.disabled !== 'boolean') cfg.disabled = false;
  return cfg;
}

function agSeedConfigs() {
  var configs = [];
  var labels = [];
  for (var i = 0; i < AG_NATIVE_SEED.length; i++) {
    var m = AG_NATIVE_SEED[i];
    labels.push(m.label);
    configs.push(agSanitizeConfig({
      label: m.label,
      modelOrAlias: { choice: { case: 'model', value: m.value } },
      disabled: false,
      supportedMimeTypes: {},
      modelFeatures: { zeroShotCapable: true, supportsImages: true,
        supportsToolCalls: true, supportsThinking: true },
      tagTitle: 'Antigravity',
      tagDescription: 'Built-in model'
    }));
  }
  return {
    configs: configs,
    sorts: [{ name: 'Antigravity', groups: [{ groupName: '', modelLabels: labels }] }]
  };
}

function agModelUsable(cd) {
  if (!cd) return false;
  var configs = cd.clientModelConfigs || [];
  var any = false;
  for (var i = 0; i < configs.length; i++) {
    var c = configs[i];
    if (c && c.modelOrAlias && !c.disabled) { any = true; break; }
  }
  if (!any) return false;
  var sorts = cd.clientModelSorts || [];
  if (!sorts.length) return true; // flat Cka() path shows every config
  var labels = {};
  for (var j = 0; j < configs.length; j++) {
    if (configs[j] && configs[j].label) labels[configs[j].label] = true;
  }
  for (var k = 0; k < sorts.length; k++) {
    var groups = sorts[k] && sorts[k].groups || [];
    for (var g = 0; g < groups.length; g++) {
      var ml = groups[g] && groups[g].modelLabels || [];
      for (var l = 0; l < ml.length; l++) {
        if (labels[ml[l]]) return true;
      }
    }
  }
  return false; // sorts exist but reference unknown labels: selector renders empty
}

function agModelCacheLoad() {
  try {
    var raw = window.localStorage.getItem(AG_MODEL_CACHE_KEY);
    if (!raw) return null;
    var p = JSON.parse(raw);
    // Strict v2 validation: older/foreign payloads are discarded so a
    // poisoned cache can never hide the built-in Antigravity models again.
    if (!p || p.v !== 2 || !Array.isArray(p.configs) || !p.configs.length) return null;
    // agy8 self-heal: drop gateway-flavoured entries an older build cached
    // (they made provider models appear before any provider was added) and
    // keep only labels that still exist among the surviving configs.
    var clean = [];
    var keep = {};
    for (var i = 0; i < p.configs.length; i++) {
      var c = p.configs[i];
      if (agIsGatewayFlavouredConfig(c)) continue;
      c = agSanitizeConfig(c);
      if (c && c.label) { clean.push(c); keep[c.label] = true; }
    }
    if (clean.length === p.configs.length) return p;
    var sorts = [];
    var slist = Array.isArray(p.sorts) ? p.sorts : [];
    for (var s = 0; s < slist.length; s++) {
      var so = slist[s];
      if (!so) continue;
      var groups = [];
      var glist = so.groups || [];
      for (var g = 0; g < glist.length; g++) {
        var gr = glist[g];
        var ml = (gr && gr.modelLabels) || [];
        var nl = [];
        for (var l = 0; l < ml.length; l++) { if (keep[ml[l]]) nl.push(ml[l]); }
        groups.push({ groupName: (gr && gr.groupName) || '', modelLabels: nl });
      }
      sorts.push({ name: so.name || '', groups: groups });
    }
    if (!clean.length) {
      try { window.localStorage.removeItem(AG_MODEL_CACHE_KEY); } catch (_) {}
      return null;
    }
    var out = { v: 2, configs: clean, sorts: sorts };
    try { window.localStorage.setItem(AG_MODEL_CACHE_KEY, JSON.stringify(out)); } catch (_) {}
    return out;
  } catch (_) { return null; }
}

/**
 * Persists a NATIVE catalog snapshot (v2). Cache writes ONLY happen through
 * this helper or the guarded no-provider refresh path in agAugmentUserStatus,
 * so gateway-flavoured data can never enter the cache.
 */
/**
 * True for selector entries that only exist while a custom provider is
 * active (synthetic BYOK entries or gateway-discovered copies of them).
 * Such entries must NEVER enter the native catalog cache: the cache is what
 * the selector falls back to while NO provider is active, so a poisoned
 * cache lists provider models (e.g. GLM ids) forever - even before any
 * provider is added, and picking one then routes the id to the native
 * backend, which answers with an HTML 404 page (trajectory d1bae5ba, agy8).
 */
function agIsGatewayFlavouredConfig(cfg) {
  if (!cfg) return false;
  try {
    var v = cfg.modelOrAlias && cfg.modelOrAlias.choice && cfg.modelOrAlias.choice.value;
    if (v === AG_BYOM_MODEL) return true;
    var url = String(cfg.modelUrl || '');
    if (/127\.0\.0\.1|localhost|agapp:/i.test(url)) return true;
    var label = String(cfg.label || '');
    if (label.indexOf(' \u00b7 ') !== -1) return true;
    var tag = String(cfg.tagDescription || '');
    if (tag.indexOf(' \u00b7 ') !== -1) return true;
  } catch (_) {}
  return false;
}

function agModelCacheSave(configs, sorts) {
  try {
    configs = configs || [];
    for (var i = 0; i < configs.length; i++) {
      if (agIsGatewayFlavouredConfig(configs[i])) return false; // never cache gateway data
    }
    var next = JSON.stringify({ v: 2, configs: configs, sorts: sorts || [] });
    if (next.length > AG_CACHE_MAX_BYTES) return false;
    window.localStorage.setItem(AG_MODEL_CACHE_KEY, next);
    return true;
  } catch (_) { return false; }
}

/**
 * Unions the static seed into a native layer so EVERY built-in Antigravity
 * model is always selectable, even when the cached catalog predates a seed
 * update or lost individual entries. Dedupe by label; seed configs win over
 * cache entries with the same label (the seed is curated and routes via its
 * native Model enum). Ensures a sort group covering the seed labels exists.
 */
function agSeedUnion(native) {
  var seed = agSeedConfigs();
  var configs = (native && Array.isArray(native.configs)) ? native.configs.slice() : [];
  var seen = {};
  var i;
  for (i = 0; i < configs.length; i++) {
    if (configs[i] && configs[i].label) seen[configs[i].label] = true;
  }
  var added = false;
  for (i = 0; i < seed.configs.length; i++) {
    var sc = seed.configs[i];
    if (!sc.label) continue;
    if (seen[sc.label]) {
      // Prefer the curated seed entry for a known built-in label.
      for (var j = 0; j < configs.length; j++) {
        if (configs[j] && configs[j].label === sc.label) { configs[j] = sc; break; }
      }
    } else {
      configs.push(sc); seen[sc.label] = true; added = true;
    }
  }
  var sorts = (native && Array.isArray(native.sorts) && native.sorts.length)
    ? native.sorts.slice()
    : [];
  // A sort group must reference the seed labels so Dka() groups them.
  var covered = {};
  for (var s = 0; s < sorts.length; s++) {
    var groups = (sorts[s] && sorts[s].groups) || [];
    for (var g = 0; g < groups.length; g++) {
      var ml = (groups[g] && groups[g].modelLabels) || [];
      for (var l = 0; l < ml.length; l++) covered[ml[l]] = true;
    }
  }
  var missing = [];
  for (i = 0; i < seed.configs.length; i++) {
    var lbl = seed.configs[i].label;
    if (lbl && !covered[lbl]) missing.push(lbl);
  }
  if (missing.length) {
    sorts.push({ name: 'Antigravity', groups: [{ groupName: '', modelLabels: missing }] });
  } else if (!sorts.length && configs.length) {
    sorts.push({ name: 'All', groups: [{ groupName: '', modelLabels: configs.map(function (c) { return c.label; }) }] });
  }
  return { configs: configs, sorts: sorts, addedFromSeed: added };
}

function agModelCacheClear() {
  try { window.localStorage.removeItem(AG_MODEL_CACHE_KEY); } catch (_) {}
  // The next augment must rebuild from the emptied cache.
  try { agAugmentMemo = { input: null, sig: null, output: null, ready: false }; } catch (_) {}
}

/**
 * True when an engine-served config already represents the given model id
 * (gateway discovery returned it), so a synthetic duplicate would be noise.
 * Matched against the config label (exact or trailing segment) and modelUrl.
 */
function agConfigMatchesModel(cfg, id) {
  if (!cfg) return false;
  var label = String(cfg.label || '');
  if (label === id) return true;
  if (label.length > id.length + 3 && label.slice(-id.length) === id) return true;
  var url = String(cfg.modelUrl || '');
  if (url && url.indexOf(id) !== -1) return true;
  var tag = String(cfg.tagDescription || '');
  return !!(tag && tag.indexOf(id) !== -1 && tag.indexOf('/') !== -1 && tag.slice(-id.length) === id);
}

/** Synthetic clientModelConfigs + sorts for the active BYOK provider. */
function agByokSynthetic(skipIds) {
  var p = (typeof byokGet === 'function') ? byokGet(byokState.activeId) : null;
  if (!p || !Array.isArray(p.models) || !p.models.length) return null;
  var pname = p.name || 'Custom provider';
  var skip = skipIds || {};
  var configs = [];
  var labels = [];
  var skipped = [];
  for (var i = 0; i < p.models.length; i++) {
    var id = String(p.models[i] || '').trim();
    if (!id) continue;
    if (skip[id]) { skipped.push(id); continue; }
    var label = pname + ' \u00b7 ' + id;
    labels.push(label);
    configs.push(agSanitizeConfig({
      label: label,
      modelOrAlias: { choice: { case: 'model', value: AG_BYOM_MODEL } },
      disabled: false,
      supportedMimeTypes: {},
      modelFeatures: { zeroShotCapable: true, supportsImages: true,
        supportsToolCalls: true, supportsThinking: true },
      tagTitle: pname,
      tagDescription: p.endpoint || ''
    }));
  }
  if (!configs.length && !skipped.length) return null;
  if (!configs.length) return { configs: [], sorts: [], skipped: skipped };
  return {
    configs: configs,
    sorts: [{ name: pname, groups: [{ groupName: '', modelLabels: labels }] }],
    skipped: skipped
  };
}

function agByokRegisteredLabels() {
  var p = (typeof byokGet === 'function') ? byokGet(byokState.activeId) : null;
  if (!p || !Array.isArray(p.models)) return [];
  var pname = p.name || 'Custom provider';
  var out = [];
  for (var i = 0; i < p.models.length; i++) {
    var id = String(p.models[i] || '').trim();
    if (id) out.push(pname + ' \u00b7 ' + id);
  }
  return out;
}

/**
 * Wraps the userStatus object consumed by the model selector memos.
 * Called from patch_main.py-injected hooks on every render of the two
 * selector hosts. Never throws; returns the input untouched on any doubt.
 */
/**
 * Memoisation guard for agAugmentUserStatus.
 *
 * q3a feeds reselect selectors (ID/s3a) that are read through
 * useSyncExternalStoreWithSelector with `===` equality. A selector that
 * returns a fresh object on every call makes that hook schedule a render on
 * every store check - an infinite render loop that paints nothing (the
 * reported black screen). So the augmented catalog MUST keep the same object
 * identity for the same input status + provider state.
 */
var agAugmentMemo = { input: null, sig: null, output: null, ready: false };

function agAugmentSignature() {
  try {
    var p = (typeof byokGet === 'function') ? byokGet(byokState.activeId) : null;
    if (!p) return '';
    var models = Array.isArray(p.models) ? p.models.join('\u0001') : '';
    return String(p.id || p.name || '') + '\u0002' + models + '\u0002' + String(p.endpoint || '');
  } catch (_) {
    return '';
  }
}

function agAugmentUserStatus(us) {
  try {
    if (!us || typeof us !== 'object') return us;
    var sig = agAugmentSignature();
    var memo = agAugmentMemo;
    if (memo.ready && memo.input === us && memo.sig === sig) return memo.output;
    var out = agAugmentUserStatusCompute(us);
    agAugmentMemo = { input: us, sig: sig, output: out, ready: true };
    return out;
  } catch (_) {
    return us;
  }
}

function agAugmentUserStatusCompute(us) {
  try {
    if (!us || typeof us !== 'object') return us;
    // Remember the raw engine status so activation-time snapshotting can
    // capture the built-in catalog even if the selector dropdown was never
    // opened (see agSnapshotNative below).
    window.__agByokModels._lastRawStatus = us;
    var cd = us.cascadeModelConfigData;
    var activeP = (typeof byokGet === 'function') ? byokGet(byokState.activeId) : null;
    var liveUsable = agModelUsable(cd);

    // Refresh the NATIVE catalog cache ONLY while no BYOK provider is
    // active. Gateway-flavoured data is "usable" in the structural sense,
    // and caching it while a provider is active would poison the cache and
    // permanently hide the built-in Antigravity models. Runs on every
    // selector render; compare payloads before writing.
    if (liveUsable && !activeP) {
      // Strict native refresh: snapshot ONLY while no provider is active, via
      // the versioned writer (v2). Gateway data can never enter the cache.
      try { agModelCacheSave(cd.clientModelConfigs || [], cd.clientModelSorts || []); }
      catch (_) { /* storage unavailable: cache is best-effort */ }
      return us;
    }

    if (!activeP) {
      // No provider active: restore the native catalog when the engine data
      // is unusable (transient gateway restart state). Cache + seed union so
      // built-in models never disappear (and seed additions always appear).
      var cacheOnly = agModelCacheLoad();
      var nat = agSeedUnion(cacheOnly || { configs: [], sorts: [] });
      return Object.assign({}, us, { cascadeModelConfigData: {
        clientModelConfigs: nat.configs,
        clientModelSorts: nat.sorts
      }});
    }

    // Provider active: ALWAYS merge so the selector shows both the native
    // Antigravity models and the custom provider's models. The native layer
    // is unconditional: cached catalog first, static seed as the guaranteed
    // fallback (never the live gateway data - that would hide the built-ins).
    // Native layer: validated v2 cache UNION the static seed - every
    // built-in Antigravity model is unconditionally present. A stale,
    // poisoned or pre-seed cache can no longer hide built-ins.
    var cache = agModelCacheLoad();
    var native = agSeedUnion(cache || { configs: [], sorts: [] });
    var liveConfigs = liveUsable ? (cd.clientModelConfigs || []) : [];

    // Skip synthetic entries the engine already serves (gateway discovery).
    var skipIds = {};
    for (var m = 0; m < (activeP.models || []).length; m++) {
      var mid = String(activeP.models[m] || '').trim();
      if (!mid) continue;
      for (var n = 0; n < liveConfigs.length; n++) {
        if (!agIsGatewayFlavouredConfig(liveConfigs[n]) &&
            agConfigMatchesModel(liveConfigs[n], mid)) { skipIds[mid] = true; break; }
      }
    }
    var synth = agByokSynthetic(skipIds) || { configs: [], sorts: [] };

    var configs = native.configs.slice();
    var sorts = native.sorts.slice();

    // Live engine entries may add gateway models beyond the cached native
    // catalog; append configs whose label is not already present.
    var seen = {};
    for (var a = 0; a < configs.length; a++) {
      if (configs[a] && configs[a].label) seen[configs[a].label] = true;
    }
    if (liveUsable) {
      for (var b = 0; b < liveConfigs.length; b++) {
        var lc = liveConfigs[b];
        if (lc && lc.label && !seen[lc.label] && !agIsGatewayFlavouredConfig(lc)) {
          var lcs = agSanitizeConfig(lc);
          if (lcs) { configs.push(lcs); seen[lcs.label] = true; }
        }
      }
      for (var c2 = 0; c2 < (cd.clientModelSorts || []).length; c2++) {
        var ls = cd.clientModelSorts[c2];
        if (ls && !sorts.some(function (s) { return s && s.name === ls.name; })) sorts.push(ls);
      }
    }
    for (var d = 0; d < synth.configs.length; d++) {
      var sc = synth.configs[d];
      if (sc && sc.label && !seen[sc.label]) { configs.push(sc); seen[sc.label] = true; }
    }
    for (var e = 0; e < synth.sorts.length; e++) {
      var ss = synth.sorts[e];
      if (ss && !sorts.some(function (s) { return s && s.name === ss.name; })) sorts.push(ss);
    }

    if (!configs.length && !liveUsable) return us; // truly nothing known
    var merged = {
      clientModelConfigs: configs,
      clientModelSorts: sorts
    };
    if (cd && cd.defaultOverrideModelConfig) {
      merged.defaultOverrideModelConfig = cd.defaultOverrideModelConfig;
    }
    return Object.assign({}, us, { cascadeModelConfigData: merged });
  } catch (_) {
    return us;
  }
}

/**
 * Captures the current engine catalog into the native cache. Called from
 * ui.js right BEFORE a provider is activated - at that moment the engine is
 * still running on its built-in catalog, so this is the one deterministic
 * point where the native catalog can be persisted even if the model selector
 * dropdown was never opened.
 */
function agSnapshotNative() {
  try {
    var activeP = (typeof byokGet === 'function') ? byokGet(byokState.activeId) : null;
    if (activeP) return false; // too late: engine already gateway-flavoured
    var us = window.__agByokModels._lastRawStatus;
    var cd = us && us.cascadeModelConfigData;
    if (!agModelUsable(cd)) return false;
    return agModelCacheSave(cd.clientModelConfigs || [], cd.clientModelSorts || []);
  } catch (_) {
    return false;
  }
}

/**
 * Guard for the selector's pick handler (patch_main.py-injected).
 *
 * v4 behaviour: BOTH model groups stay usable while a provider is active —
 * this guard no longer deactivates the provider when a built-in model is
 * picked. Routing facts that make this safe:
 *   - Custom provider models ("<provider> · <id>") route through the local
 *     gateway proxy to the provider (unchanged).
 *   - Built-in models are sent to the same gateway with their native model
 *     names. They respond whenever the active provider can serve that model
 *     (e.g. a Z.ai provider serving GLM models), and fail fast with the
 *     provider's own error otherwise — GatewayProxy maps subscription/plan
 *     429s (z.ai code 1311) to a non-retryable 400 so the engine reports the
 *     error immediately instead of retrying forever.
 * The one-tap switch back to built-in-only mode remains available in the
 * BYOK manager ("Use built-in models"). Always returns true.
 */
function agNativePickGuard(label) {
  try {
    return true;
  } catch (_) {
    return true;
  }
}

window.__agByokModels = {
  augment: agAugmentUserStatus,
  clearCache: agModelCacheClear,
  /** agy8: re-reads the cache through the scrubbing loader (self-heal). */
  scrubCache: function () { agModelCacheLoad(); },
  snapshotNative: agSnapshotNative,
  nativePickGuard: agNativePickGuard,
  cacheInfo: function () {
    var c = agModelCacheLoad();
    var u = agSeedUnion(c || { configs: [], sorts: [] });
    return { models: c ? c.configs.length : 0, version: c ? c.v : 0,
      mergedModels: u.configs.length };
  },
  /** Diagnostics: forces the next refresh to rebuild the cache from scratch. */
  resetCache: function () { agModelCacheClear(); },
  /** Diagnostics: labels the active BYOK provider contributes. */
  syntheticLabels: agByokRegisteredLabels,
  /** Diagnostics: labels the static built-in seed contributes. */
  seedLabels: function () {
    return AG_NATIVE_SEED.map(function (m) { return m.label; });
  }
};

/**
 * patches/byok/install.js - arm the observer and inject launcher UI.
 *
 * OpenCode-style provider manager with three always-available entry points:
 *   1. Model selector panel — "AI Providers (BYOK)" bar (top + bottom)
 *   2. Next to the model-selector-trigger in the composer
 *   3. Settings sidebar — "AI Providers (BYOK)" item
 *
 * React owns those trees and wipes appended children on re-render. We never
 * mark the host as "done"; we look for our node by data attr and re-append.
 */
function byokMakeLauncherButton() {
  var c = byokPalette();
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-byok-launcher', '1');
  btn.textContent = 'AI Providers (BYOK)';
  btn.style.cssText = 'background:' + c.chip + ';color:' + c.text +
    ';border:1px solid ' + c.border + ';border-radius:8px;padding:6px 12px;' +
    'font-size:11px;cursor:pointer;width:100%';
  btn.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    byokOpenOverlay();
  }, true);
  return btn;
}

function byokInstallLauncher(panel) {
  if (!panel || panel.nodeType !== 1) return false;
  var changed = false;
  // React keeps the panel node and wipes children on re-render. Re-append
  // whenever our marker is missing. Never gate on a panel flag.
  if (!panel.querySelector(':scope > [data-byok-bar-top]')) {
    var top = document.createElement('div');
    top.setAttribute('data-byok-bar-top', '1');
    top.style.cssText = 'display:flex;justify-content:center;padding:6px 8px;' +
      'border-bottom:1px solid ' + byokPalette().border + ';position:sticky;top:0;z-index:2;background:inherit;';
    top.appendChild(byokMakeLauncherButton());
    panel.insertBefore(top, panel.firstChild);
    changed = true;
  }
  if (!panel.querySelector(':scope > [data-byok-bar-bottom]')) {
    var bar = document.createElement('div');
    bar.setAttribute('data-byok-bar-bottom', '1');
    bar.style.cssText = 'display:flex;justify-content:center;padding:6px 8px 8px;' +
      'border-top:1px solid ' + byokPalette().border + ';';
    bar.appendChild(byokMakeLauncherButton());
    panel.appendChild(bar);
    changed = true;
  }
  return changed;
}

function byokInstallTriggerChip(trigger) {
  if (!trigger || trigger.nodeType !== 1) return false;
  var parent = trigger.parentElement;
  if (!parent) return false;
  if (parent.querySelector(':scope > [data-byok-trigger-chip]')) return false;
  var c = byokPalette();
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-byok-trigger-chip', '1');
  btn.textContent = 'Providers';
  btn.title = 'Custom AI providers (BYOK)';
  btn.style.cssText = 'background:' + c.chip + ';color:' + c.text +
    ';border:1px solid ' + c.border + ';border-radius:999px;padding:2px 7px;' +
    'font-size:10.5px;cursor:pointer;margin-left:4px;white-space:nowrap;flex-shrink:0;';
  btn.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    byokOpenOverlay();
  }, true);
  parent.insertBefore(btn, trigger.nextSibling);
  return true;
}

function byokInstallSettings(sidebar) {
  if (!sidebar || sidebar.nodeType !== 1) return false;
  if (sidebar.querySelector(':scope > [data-byok-settings-item]')) return false;
  var c = byokPalette();
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-byok-settings-item', '1');
  btn.textContent = 'AI Providers (BYOK)';
  btn.style.cssText = 'display:flex;align-items:center;gap:8px;width:calc(100% - 16px);' +
    'margin:4px 8px;padding:8px 10px;border-radius:8px;text-align:left;' +
    'background:' + c.chip + ';color:' + c.text + ';border:1px solid ' + c.border +
    ';font-size:13px;cursor:pointer;';
  btn.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    byokOpenOverlay();
  }, true);
  sidebar.insertBefore(btn, sidebar.firstChild);
  return true;
}

function byokScan() {
  var changed = false;
  try {
    var panels = document.querySelectorAll(CONFIG.selectorPanel);
    for (var i = 0; i < panels.length; i++) {
      if (byokState && byokState.activeId && byokInstallLauncher(panels[i])) changed = true;
    }
  } catch (_) {}
  try {
    var triggers = document.querySelectorAll(CONFIG.selectorTrigger);
    for (var t = 0; t < triggers.length; t++) {
      if (byokInstallTriggerChip(triggers[t])) changed = true;
    }
  } catch (_) {}
  try {
    var sidebars = document.querySelectorAll(CONFIG.settingsSidebar);
    for (var s = 0; s < sidebars.length; s++) {
      if (byokInstallSettings(sidebars[s])) changed = true;
    }
  } catch (_) {}
  return changed;
}

function byokScheduleScan() {
  if (byokState.scanTimer) return;
  byokState.scanTimer = setTimeout(function () {
    byokState.scanTimer = 0;
    byokScan();
  }, 180);
}

/**
 * Black-screen rescue. If the React tree still has not painted 12s after
 * boot while a BYOK provider is active, offer a one-tap recovery instead of
 * a permanent black screen. Never fires on a healthy boot, never clears
 * state without an explicit tap.
 */
function byokArmBlackScreenRescue() {
  if (byokState.rescueArmed) return;
  byokState.rescueArmed = true;
  setTimeout(function () {
    try {
      var root = document.getElementById('root');
      if (root && root.childElementCount > 0) return; // UI painted
      if (!byokGet(byokState.activeId)) return; // not a provider issue
      var bar = document.createElement('div');
      bar.setAttribute('data-byok-rescue', '1');
      bar.style.cssText = 'position:fixed;left:12px;right:12px;bottom:18px;z-index:2147483647;' +
        'display:flex;gap:10px;align-items:center;justify-content:space-between;' +
        'padding:12px 14px;border-radius:12px;background:#1c1c1e;color:#fff;' +
        'font:13px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.45)';
      var msg = document.createElement('span');
      msg.textContent = 'UI did not start. Clear the saved AI provider?';
      msg.style.cssText = 'flex:1';
      var yes = document.createElement('button');
      yes.type = 'button';
      yes.textContent = 'Clear and reload';
      yes.style.cssText = 'background:#0a84ff;color:#fff;border:0;border-radius:8px;' +
        'padding:8px 12px;font-size:13px;cursor:pointer';
      yes.addEventListener('click', function (e) {
        e.preventDefault();
        try {
          byokState.activeId = null;
          byokPersist();
          var and = byokAndroid();
          if (and && typeof and.byokClearActive === 'function') and.byokClearActive();
        } catch (_) {}
        try { window.location.reload(); } catch (_) {}
      }, true);
      bar.appendChild(msg);
      bar.appendChild(yes);
      (document.body || document.documentElement).appendChild(bar);
    } catch (_) { /* never throw from the rescue path */ }
  }, 12000);
}

function install() {
  if (byokState.installed) return;
  byokState.installed = true;
  byokLoad();
  // agy8: drop any gateway-flavoured entries an older build cached (they made
  // provider models appear in the selector before any provider was added).
  try { if (window.__agByokModels && window.__agByokModels.scrubCache) window.__agByokModels.scrubCache(); } catch (_) {}

  // Restore the active marker from the host if the native side is authoritative.
  var android = byokAndroid();
  if (android && typeof android.byokReadActive === 'function') {
    try {
      var raw = android.byokReadActive();
      if (raw) {
        var doc = JSON.parse(raw);
        for (var i = 0; i < byokState.providers.length; i++) {
          if (byokState.providers[i].endpoint === doc.endpoint &&
              byokState.providers[i].name === doc.name) {
            byokState.activeId = byokState.providers[i].id;
            byokPersist();
            break;
          }
        }
      }
    } catch (_) { /* non-fatal */ }
  }

  // Re-register the active provider's models in the custom-models store so
  // the model selector can always resolve them (idempotent). The store only
  // exists after the app bootstrap builds the features object, so retry
  // briefly until it appears. Also reconcile stale synthetic entries left
  // behind by renamed/deleted providers (e.g. the duplicated-provider bug).
  var activeP = byokGet(byokState.activeId);
  var retries = 40;
  var resync = function () {
    var cm = window.__agCustomModels;
    if (cm && cm._lastProvider) {
      try { byokReconcileCustomStore(); } catch (_) { /* non-fatal */ }
      if (activeP) {
        try { byokSyncCustomStore(activeP); } catch (_) { /* non-fatal */ }
      }
      return;
    }
    if (retries-- > 0) setTimeout(resync, 500);
  };
  resync();

  byokScan();
  byokArmBlackScreenRescue();
  var root = document.querySelector(CONFIG.root) || document.body || document.documentElement;
  if (window.MutationObserver && root) {
    byokState.observer = new MutationObserver(byokScheduleScan);
    byokState.observer.observe(root, { childList: true, subtree: true });
  }
}

/**
 * patches/byok/public-api.js - expose the manager API and boot.
 */
window.__agByok = {
  __installed: true,
  open: byokOpenOverlay,
  close: byokCloseOverlay,
  list: function () { return byokState.providers.slice(); },
  active: function () { return byokGet(byokState.activeId); },
  add: function (p) { return byokUpsert(p); },
  remove: byokRemove,
  activate: function (id) {
    var p = byokGet(id);
    if (!p) return { ok: false, reason: 'unknown provider' };
    byokState.activeId = id;
    byokPersist();
    return byokSyncActive(p);
  },
  deactivate: function () {
    byokState.activeId = null;
    byokPersist();
    return byokSyncActive(null);
  },
  fetchModels: function (type, endpoint, key) { return byokFetchModels(type, endpoint, key); },
  // Low-level probe passthrough (desktop: main-process HTTP via
  // byokHttpProbe, no CORS; Android: renderer fetch). Used by the
  // "Send test request" flow and by the headless probe-bridge test.
  probe: function (url, options) { return byokFetch(url, options); },
  testChat: function (type, base, key, model, extraHeaders) {
    return byokTestChat(type, base, key, model, extraHeaders);
  },
  restartEngine: byokRestartEngine,
  /** agy8 diagnostic: drive UI actions headlessly (e.g. 'delete:<id>'). */
  dispatch: byokDispatch
};

/**
 * Unified Native + BYOK Model List:
 * Injects all configured BYOK provider models directly into the model-selector
 * panel alongside native Antigravity models, and auto-switches the backend
 * seamlessly when selecting a BYOK model or returning to a native model.
 */
function byokInstallUnifiedModels(panel) {
  if (!panel || panel.nodeType !== 1) return;
  if (panel.querySelector(':scope > [data-byok-unified-list]')) return;
  var providers = [];
  try {
    if (typeof byokLoad === 'function' && (!byokState.providers || !byokState.providers.length)) byokLoad();
    providers = (byokState && byokState.providers) ? byokState.providers : [];
  } catch (e) { providers = []; }
  if (!providers || !providers.length) return;

  var c = byokPalette();
  var wrap = document.createElement('div');
  wrap.setAttribute('data-byok-unified-list', '1');
  wrap.style.cssText = 'padding:6px 8px;border-top:1px solid ' + c.border + ';';

  var activeId = (typeof byokState !== 'undefined' && byokState && byokState.activeId) ? byokState.activeId : '';

  if (activeId) {
    var natHdr = document.createElement('div');
    natHdr.textContent = 'Antigravity Native Models (Auto-Switch)';
    natHdr.style.cssText = 'font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:' + c.muted + ';padding:4px 4px 6px;';
    wrap.appendChild(natHdr);

    var nativeModels = [
      'Gemini 4 Hydrogen (Low)',
      'Gemini 4 Hydrogen (Medium)',
      'Gemini 4 Hydrogen (High)',
      'Gemini 4 Neon',
      'Gemini 2.5 Pro',
      'Gemini 2.5 Flash',
      'Gemini 2.5 Flash-Lite',
      'Claude Sonnet 4.5',
      'Claude Opus 4.5'
    ];
    nativeModels.forEach(function (nm) {
      var nbtn = document.createElement('button');
      nbtn.type = 'button';
      nbtn.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;text-align:left;padding:10px 10px;margin-bottom:4px;border:none;border-radius:8px;background:transparent;color:' + c.text + ';font-size:13px;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:rgba(59,130,246,0.25);pointer-events:auto;position:relative;z-index:10;';
      nbtn.innerHTML = '<span>' + nm + '</span><span style="font-size:10px;color:' + c.muted + ';margin-left:6px;">Antigravity</span>';
      var fired = false;
      var startY = 0;
      nbtn.addEventListener('touchstart', function (e) {
        if (e.touches && e.touches[0]) startY = e.touches[0].clientY;
        e.stopPropagation();
      }, { passive: true, capture: true });
      nbtn.addEventListener('pointerdown', function (e) { e.stopPropagation(); }, true);
      function onNatPick(e) {
        if (e && e.type === 'touchend' && e.changedTouches && e.changedTouches[0]) {
          if (Math.abs(e.changedTouches[0].clientY - startY) > 12) return;
        }
        if (fired) return;
        fired = true;
        setTimeout(function () { fired = false; }, 500);
        if (e) { e.preventDefault(); e.stopPropagation(); }
        nbtn.style.background = c.accent;
        nbtn.style.color = '#fff';
        try {
          if (typeof byokToast === 'function') byokToast('Switching to ' + nm + ' (Antigravity)...');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          if (window.Android && typeof window.Android.byokClearActive === 'function') {
            window.Android.byokClearActive();
          }
          if (typeof byokState !== 'undefined') byokState.activeId = null;
          localStorage.setItem('ag_last_selected_model', JSON.stringify({ model: nm, provider: 'antigravity-native', ts: Date.now() }));
          var okNat = !(window.Android && typeof window.Android.byokHasActive === 'function' && window.Android.byokHasActive());
          localStorage.setItem('ag_last_selected_model', JSON.stringify({ model: m, provider: p.id, ts: Date.now() }));
          var okByok = !!(window.Android && typeof window.Android.byokHasActive === 'function' && window.Android.byokHasActive());
          if (typeof byokRestartEngine === 'function') byokRestartEngine();
          if (typeof byokToast === 'function') {
            byokToast(okByok ? ('Verified: Routed to ' + m + ' (' + (p.name || p.id) + ')') : 'Error: Failed to persist BYOK state');
          }
          if (typeof byokToast === 'function') {
            byokToast(okNat ? ('Verified: Routed to ' + nm + ' (Antigravity Native)') : 'Error: Failed to clear BYOK state');
          }
        } catch (err) {}
      }
      nbtn.addEventListener('touchend', onNatPick, { passive: false, capture: true });
      nbtn.addEventListener('pointerup', onNatPick, true);
      nbtn.addEventListener('click', onNatPick, true);
      wrap.appendChild(nbtn);
    });
  }

  var hdr = document.createElement('div');
  hdr.textContent = 'BYOK Models (Auto-Switch)';
  hdr.style.cssText = 'font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:' + c.muted + ';padding:6px 4px 6px;';
  wrap.appendChild(hdr);

  providers.forEach(function (p) {
    if (!p || !p.models || !p.models.length) return;
    p.models.forEach(function (m) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;text-align:left;padding:10px 10px;margin-bottom:4px;border:none;border-radius:8px;background:' + (activeId === p.id ? c.chip : 'transparent') + ';color:' + c.text + ';font-size:13px;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:rgba(59,130,246,0.25);pointer-events:auto;position:relative;z-index:10;';
      btn.innerHTML = '<span>' + m + '</span><span style="font-size:10px;color:' + c.muted + ';margin-left:6px;">' + (p.name || p.id) + '</span>';
      var bFired = false;
      var bStartY = 0;
      btn.addEventListener('touchstart', function (e) {
        if (e.touches && e.touches[0]) bStartY = e.touches[0].clientY;
        e.stopPropagation();
      }, { passive: true, capture: true });
      btn.addEventListener('pointerdown', function (e) { e.stopPropagation(); }, true);
      function onByokPick(e) {
        if (e && e.type === 'touchend' && e.changedTouches && e.changedTouches[0]) {
          if (Math.abs(e.changedTouches[0].clientY - bStartY) > 12) return;
        }
        if (bFired) return;
        bFired = true;
        setTimeout(function () { bFired = false; }, 500);
        if (e) { e.preventDefault(); e.stopPropagation(); }
        btn.style.background = c.accent;
        btn.style.color = '#fff';
        try {
          if (typeof byokToast === 'function') byokToast('Switching to ' + m + ' (' + (p.name || p.id) + ')...');
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          var wasByokActive = !!(typeof byokState !== 'undefined' && byokState && byokState.activeId);
          if (typeof byokState !== 'undefined') byokState.activeId = p.id;
          if (typeof byokSave === 'function') byokSave();
          if (window.Android && typeof window.Android.byokWriteActive === 'function') {
            var orderedModels = [m].concat((p.models || []).filter(function (x) { return x !== m; }));
            window.Android.byokWriteActive(JSON.stringify({
              id: p.id, name: p.name, endpoint: p.endpoint, type: p.type,
              apiType: p.apiType, apiKey: p.apiKey || '', models: orderedModels
            }));
          }
          localStorage.setItem('ag_last_selected_model', JSON.stringify({ model: m, provider: p.id, ts: Date.now() }));
          var okByok = !!(window.Android && typeof window.Android.byokHasActive === 'function' && window.Android.byokHasActive());
          if (!wasByokActive && typeof byokRestartEngine === 'function') byokRestartEngine();
          if (typeof byokToast === 'function') {
            byokToast(okByok ? ('Switched to ' + m + ' (' + (p.name || p.id) + ')') : 'Error: Failed to persist BYOK state');
          }
        } catch (err) {}
      }
      btn.addEventListener('touchend', onByokPick, { passive: false, capture: true });
      btn.addEventListener('pointerup', onByokPick, true);
      btn.addEventListener('click', onByokPick, true);
      wrap.appendChild(btn);
    });
  });

  if (wrap.children.length > 1) {
    panel.appendChild(wrap);
  }
  if (!panel.getAttribute('data-byok-native-hook')) {
    panel.setAttribute('data-byok-native-hook', '1');
    panel.addEventListener('click', function (e) {
      var target = e.target;
      if (!target || target.closest('[data-byok-unified-list]') || target.closest('[data-byok-bar-top]') || target.closest('[data-byok-bar-bottom]')) return;
      if (byokState && byokState.activeId && window.Android && typeof window.Android.byokClearActive === 'function') {
        window.Android.byokClearActive();
        byokState.activeId = null;
        if (typeof byokRestartEngine === 'function') byokRestartEngine();
      }
    }, true);
  }
}

  if (typeof window !== 'undefined' && window.MutationObserver) {
  var _byokUnifiedObs = new MutationObserver(function () {
    var trig = document.querySelector('[data-byok-trigger-chip]');
    if (!trig || !trig.parentElement || trig.parentElement.querySelector('[data-ag-byok-models-chip]')) return;
    var c = byokPalette();
    var isByokNow = !!(window.Android && typeof window.Android.byokHasActive === 'function' && window.Android.byokHasActive());
    var sw = document.createElement('button');
    sw.type = 'button';
    sw.setAttribute('data-ag-mode-toggle', '1');
    sw.textContent = isByokNow ? '⚡ BYOK' : '✦ Native';
    sw.title = 'Toggle between Antigravity Native and BYOK';
    sw.style.cssText = 'background:' + (isByokNow ? c.accent : c.chip) + ';color:' + (isByokNow ? '#fff' : c.text) + ';border:1px solid ' + c.border + ';border-radius:999px;padding:2px 7px;font-size:10.5px;font-weight:600;cursor:pointer;margin-left:4px;white-space:nowrap;touch-action:manipulation;flex-shrink:0;';
    sw.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      var currentlyByok = !!(window.Android && typeof window.Android.byokHasActive === 'function' && window.Android.byokHasActive());
      if (currentlyByok) {
        if (window.Android && typeof window.Android.byokClearActive === 'function') window.Android.byokClearActive();
        if (typeof byokState !== 'undefined') byokState.activeId = null;
        if (typeof byokSave === 'function') byokSave();
        if (typeof byokRestartEngine === 'function') byokRestartEngine();
      } else {
        if (typeof byokLoad === 'function' && (!byokState.providers || !byokState.providers.length)) byokLoad();
        var provs = (typeof byokState !== 'undefined' && byokState && byokState.providers) ? byokState.providers : [];
        if (!provs.length) { if (typeof byokOpenOverlay === 'function') byokOpenOverlay(); return; }
        var pr = provs[0];
        byokState.activeId = pr.id;
        if (typeof byokSave === 'function') byokSave();
        if (window.Android && typeof window.Android.byokWriteActive === 'function') {
          window.Android.byokWriteActive(JSON.stringify({
            id: pr.id, name: pr.name, endpoint: pr.endpoint, type: pr.type,
            apiType: pr.apiType, apiKey: pr.apiKey || '', models: pr.models || []
          }));
        }
        if (typeof byokRestartEngine === 'function') byokRestartEngine();
      }
    }, true);
    trig.parentElement.insertBefore(sw, trig);
    var bbtn = document.createElement('button');
    bbtn.type = 'button';
    bbtn.setAttribute('data-ag-byok-models-chip', '1');
    bbtn.textContent = 'Models';
    bbtn.title = 'Select BYOK Model';
    bbtn.style.cssText = 'background:' + c.chip + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:999px;padding:2px 7px;font-size:10.5px;cursor:pointer;margin-left:4px;white-space:nowrap;touch-action:manipulation;flex-shrink:0;';
    bbtn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      var ex = document.getElementById('ag-byok-models-modal');
      if (ex) { ex.remove(); return; }
      if (typeof byokLoad === 'function' && (!byokState.providers || !byokState.providers.length)) byokLoad();
      var provs = (typeof byokState !== 'undefined' && byokState && byokState.providers) ? byokState.providers : [];
      var ov = document.createElement('div');
      ov.id = 'ag-byok-models-modal';
      ov.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.68);display:flex;align-items:center;justify-content:center;padding:14px;';
      var card = document.createElement('div');
      card.style.cssText = 'width:100%;max-width:460px;max-height:82vh;display:flex;flex-direction:column;background:' + c.bg + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:14px;overflow:hidden;';
      var hdr = document.createElement('div');
      hdr.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:12px 14px;border-bottom:1px solid ' + c.border + ';font-weight:700;font-size:14px;';
      hdr.innerHTML = '<span>BYOK Models</span>';
      var x = document.createElement('button');
      x.type = 'button'; x.textContent = '✕';
      x.style.cssText = 'background:transparent;border:none;color:' + c.dim + ';font-size:16px;cursor:pointer;padding:4px 8px;';
      x.onclick = function () { ov.remove(); };
      hdr.appendChild(x);
      var body = document.createElement('div');
      body.style.cssText = 'overflow-y:auto;padding:8px;';
      if (!provs.length) {
        body.innerHTML = '<div style="padding:14px;color:' + c.dim + ';font-size:12px;">No BYOK providers configured. Tap AI Providers to add one.</div>';
      } else {
        provs.forEach(function (pr) {
          if (!pr || !pr.models || !pr.models.length) return;
          var pHdr = document.createElement('div');
          pHdr.textContent = pr.name || pr.id;
          pHdr.style.cssText = 'font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:' + c.dim + ';padding:6px 6px 4px;';
          body.appendChild(pHdr);
          pr.models.forEach(function (m) {
            var mbtn = document.createElement('button');
            mbtn.type = 'button';
            mbtn.style.cssText = 'display:flex;align-items:center;justify-content:space-between;width:100%;text-align:left;padding:10px;margin-bottom:3px;border:none;border-radius:8px;background:transparent;color:' + c.text + ';font-size:13px;cursor:pointer;touch-action:manipulation;';
            mbtn.textContent = m;
            mbtn.addEventListener('click', function (ev) {
              ev.preventDefault(); ev.stopPropagation();
              var wasActive = !!(byokState && byokState.activeId);
              byokState.activeId = pr.id;
              if (typeof byokSave === 'function') byokSave();
              if (window.Android && typeof window.Android.byokWriteActive === 'function') {
                var ord = [m].concat((pr.models || []).filter(function (y) { return y !== m; }));
                window.Android.byokWriteActive(JSON.stringify({
                  id: pr.id, name: pr.name, endpoint: pr.endpoint, type: pr.type,
                  apiType: pr.apiType, apiKey: pr.apiKey || '', models: ord
                }));
              }
              ov.remove();
              if (!wasActive && typeof byokRestartEngine === 'function') byokRestartEngine();
            }, true);
            body.appendChild(mbtn);
          });
        });
      }
      card.appendChild(hdr);
      card.appendChild(body);
      ov.appendChild(card);
      ov.onclick = function (ev) { if (ev.target === ov) ov.remove(); };
      document.body.appendChild(ov);
    }, true);
    trig.parentElement.insertBefore(bbtn, trig);
  });
  if (document.body) {
    _byokUnifiedObs.observe(document.body, { childList: true, subtree: true });
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      _byokUnifiedObs.observe(document.body, { childList: true, subtree: true });
    });
  }
}

function byokSeedDefaultWebModels() {
  try {
    if (localStorage.getItem('ag_byok_seeded_web_gemini4_v2')) return;
    if (typeof byokLoad === 'function') byokLoad();
    var list = (byokState && byokState.providers) ? byokState.providers : [];
    var has = false;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === 'free-gemini-api') { has = true; break; }
    }
    if (!has && typeof byokPresetById === 'function') {
      var preset = byokPresetById('free-gemini-api');
      if (preset) {
        list.push({
          id: preset.id,
          name: preset.name,
          endpoint: preset.endpoint,
          type: preset.type,
          apiType: preset.apiType,
          apiKey: 'free-gemini-web',
          models: preset.models.slice()
        });
        if (typeof byokSave === 'function') byokSave();
      }
    }
    localStorage.setItem('ag_byok_seeded_web_gemini4_v2', '1');
  } catch (e) {}
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () { byokSeedDefaultWebModels(); install(); });
} else {
  byokSeedDefaultWebModels();
  install();
}


})();

