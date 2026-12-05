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
 * Note: runs from the WebView, so a CORS-blocking endpoint may report a
 * network failure here while the ENGINE (no CORS) still reaches it.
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
