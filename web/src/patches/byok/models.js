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

function agSeedConfigs() {
  var configs = [];
  var labels = [];
  for (var i = 0; i < AG_NATIVE_SEED.length; i++) {
    var m = AG_NATIVE_SEED[i];
    labels.push(m.label);
    configs.push({
      label: m.label,
      modelOrAlias: { choice: { case: 'model', value: m.value } },
      disabled: false,
      supportedMimeTypes: {},
      modelFeatures: { zeroShotCapable: true, supportsImages: true,
        supportsToolCalls: true, supportsThinking: true },
      tagTitle: 'Antigravity',
      tagDescription: 'Built-in model'
    });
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
    configs.push({
      label: label,
      modelOrAlias: { choice: { case: 'model', value: AG_BYOM_MODEL } },
      disabled: false,
      supportedMimeTypes: {},
      modelFeatures: { zeroShotCapable: true, supportsImages: true,
        supportsToolCalls: true, supportsThinking: true },
      tagTitle: pname,
      tagDescription: p.endpoint || ''
    });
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
function agAugmentUserStatus(us) {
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
        if (lc && lc.label && !seen[lc.label] && !agIsGatewayFlavouredConfig(lc)) { configs.push(lc); seen[lc.label] = true; }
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
