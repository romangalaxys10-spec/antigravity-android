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

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', install);
} else {
  install();
}
