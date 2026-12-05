/**
 * patches/byok/install.js - arm observers and inject launcher UI.
 *
 * Three always-available entry points (OpenCode-style provider manager):
 *   1. Model selector panel — "AI Providers (BYOK)" bar
 *   2. Next to the model-selector-trigger in the composer
 *   3. Settings sidebar — "AI Providers (BYOK)" item
 *
 * React owns those trees and will wipe appended children on re-render.
 * We never mark the host as "done"; we check for our node by id/data attr
 * and re-append when missing. A single MutationObserver on #root covers all
 * three hosts.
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

/** Bar appended to the model-selector panel (top + bottom so it is visible
 *  without scrolling a long native list). */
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

/** Small chip next to the composer model-selector trigger. */
function byokInstallTriggerChip(trigger) {
  if (!trigger || trigger.nodeType !== 1) return false;
  var parent = trigger.parentElement;
  if (!parent) return false;
  if (parent.querySelector(':scope > [data-byok-trigger-chip]')) return false;
  var c = byokPalette();
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('data-byok-trigger-chip', '1');
  btn.textContent = 'AI Providers';
  btn.title = 'Custom AI providers (BYOK)';
  btn.style.cssText = 'background:' + c.chip + ';color:' + c.text +
    ';border:1px solid ' + c.border + ';border-radius:999px;padding:2px 8px;' +
    'font-size:11px;cursor:pointer;margin-left:6px;white-space:nowrap;';
  btn.addEventListener('click', function (e) {
    e.preventDefault();
    e.stopPropagation();
    byokOpenOverlay();
  }, true);
  parent.insertBefore(btn, trigger.nextSibling);
  return true;
}

/** Settings sidebar item, OpenCode-style. Re-appended if React wipes it. */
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
      if (byokInstallLauncher(panels[i])) changed = true;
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
  var root = document.querySelector(CONFIG.root) || document.body || document.documentElement;
  if (window.MutationObserver && root) {
    byokState.observer = new MutationObserver(byokScheduleScan);
    byokState.observer.observe(root, { childList: true, subtree: true });
  }
}
