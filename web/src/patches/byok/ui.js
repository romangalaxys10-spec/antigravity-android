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
    ? '<div style="border:1px dashed ' + c.accent + ';border-radius:10px;padding:10px 12px;margin:8px 0;display:flex;justify-content:space-between;align-items:center;gap:8px">' +
      '<div style="font-size:12px;color:' + c.dim + '">A custom provider is active. The model selector shows ' +
      'BOTH groups: your provider\u2019s models and the built-in Antigravity models, and both are pickable — ' +
      'built-in model names are sent through the same gateway, so they respond whenever your provider ' +
      'serves that model. Use the button to switch back to built-in-only mode.</div>' +
      byokBtn('Use built-in models', 'builtin') + '</div>'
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
    byokField('Preset (ZCode catalog)', '<select id="ag-byok-preset" style="width:100%;box-sizing:border-box;background:' + c.input +
      ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:8px;padding:9px 10px;font-size:13px">' +
      '<option value="">\u2014 choose a preset (fills the form) \u2014</option>' +
      BYOK_PRESETS.map(function (pr) {
        return '<option value="' + byokH(pr.id) + '">' + byokH(pr.name) + '</option>';
      }).join('') + '</select>',
      'Pre-fills name, endpoint, endpoint type and model IDs from the ZCode provider catalog \u2014 you only add your API key.') +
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

/** Fills the provider form from a ZCode catalog preset. */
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

    // Auto mode: probe every wire and use the first that works. Forcing
    // "openai" sent /v1/chat/completions to Anthropic-native endpoints
    // (e.g. Z.ai Coding Plan) and returned HTTP 404 falsely.
    function runTest(testType) {
      byokMsg('Sending ' + testType.toUpperCase() + ' test request to ' + tp.models[0] + '\u2026');
      byokTestChat(testType, tp.endpoint, tp.apiKey, tp.models[0], tp.headers).then(function (res) {
        if (res.ok) {
          byokMsg('SUCCESS \u00b7 ' + res.detail + ' \u2014 ' + testType.toUpperCase() +
            ' wire works. Save with endpoint type ' + testType + ' to use this provider.');
        } else {
          byokMsg('FAILED \u00b7 ' + res.detail +
            ' \u2014 check the endpoint path, key and model ID. Probes may be blocked by CORS in the WebView; the local gateway used at runtime is not.', true);
        }
      });
    }
    if ((tp.type || 'auto') === 'auto') {
      byokMsg('Auto-detecting wire protocol\u2026');
      byokFetchModels('auto', tp.endpoint, tp.apiKey).then(function (detected) {
        var t2 = detected.type || 'openai';
        var sel = document.getElementById('ag-byok-type');
        if (sel) sel.value = t2;
        byokMsg('Detected ' + t2.toUpperCase() + ' endpoint (' + detected.models.length +
          ' models). Re-running test request\u2026');
        runTest(t2);
      }).catch(function () {
        var order = ['anthropic', 'openai', 'gemini'];
        var i = 0;
        (function tryNext() {
          if (i >= order.length) {
            byokMsg('FAILED \u00b7 auto-detect could not reach the endpoint with any wire protocol.', true);
            return;
          }
          var t2 = order[i++];
          byokTestChat(t2, tp.endpoint, tp.apiKey, tp.models[0], tp.headers).then(function (res) {
            if (res.ok) {
              var sel = document.getElementById('ag-byok-type');
              if (sel) sel.value = t2;
              byokMsg('SUCCESS \u00b7 ' + t2.toUpperCase() + ' wire works: ' + res.detail +
                '. Save with endpoint type ' + t2 + '.');
            } else { tryNext(); }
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
