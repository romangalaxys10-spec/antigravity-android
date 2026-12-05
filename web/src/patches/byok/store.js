/**
 * patches/byok/store.js - provider persistence (localStorage) + native sync.
 */
var byokState = {
  providers: [],
  activeId: null,
  overlayOpen: false,
  observer: null,
  scanTimer: 0,
  rescueArmed: false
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
