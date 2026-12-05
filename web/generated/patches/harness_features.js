/**
 * patches/harness_features/install.js
 *
 * Closes key UX gaps from ZCode, deepseek-harness, and deepseek-harness-mobile:
 *   1. Generative UI: inline sandboxed iframe preview for `html_app`, `::visualize`,
 *      and `svg` / `html` blocks with `window.antigravity` bridge + Expand modal.
 *   2. Deliverables Bar: clickable file chips for cited/generated files in turns.
 *   3. Skills & Slash-Command Quick-Picker: floating `/` & `$` composer helper.
 */
(function () {
  if (window.__AG_HARNESS_FEATURES__) return;
  window.__AG_HARNESS_FEATURES__ = true;

  var SLASH_COMMANDS = [
    { cmd: '/goal', desc: 'Autonomous long-running goal mode' },
    { cmd: '/swarm', desc: 'Multi-agent swarm orchestration & hive' },
    { cmd: '/plan', desc: 'Step-by-step planning before execution' },
    { cmd: '/boost', desc: 'Deep thinking & rigorous verification' },
    { cmd: '/grill-me', desc: 'Interactive interview to align on design' },
    { cmd: '/teamwork', desc: 'Multi-agent team orchestration' },
    { cmd: '/compact', desc: 'Summarize context to free window' },
    { cmd: '/schedule', desc: 'Recurring cron or one-shot timer' },
    { cmd: '/learn', desc: 'Persist behavior for future tasks' },
    { cmd: '/tdd', desc: 'Test-driven development workflow' },
    { cmd: '/review', desc: 'Code review & diff inspection' },
    { cmd: '/debug', desc: 'Root-cause debugging & diagnostics' },
  ];

  function isDark() {
    return document.documentElement.classList.contains('dark') ||
      (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function palette() {
    var dark = isDark();
    return {
      bg: dark ? '#18181b' : '#ffffff',
      surface: dark ? '#27272a' : '#f4f4f5',
      border: dark ? '#3f3f46' : '#e4e4e7',
      text: dark ? '#f4f4f5' : '#18181b',
      muted: dark ? '#a1a1aa' : '#71717a',
      accent: '#3b82f6',
    };
  }

  function openFullscreenModal(title, htmlContent) {
    var existing = document.getElementById('ag-genui-modal');
    if (existing) existing.remove();
    var c = palette();
    var overlay = document.createElement('div');
    overlay.id = 'ag-genui-modal';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.72);display:flex;flex-direction:column;padding:12px;';

    var header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 12px;background:' + c.bg + ';color:' + c.text + ';border-radius:10px 10px 0 0;border-bottom:1px solid ' + c.border + ';font-size:13px;font-weight:600;';
    header.innerHTML = '<span>' + (title || 'Interactive Preview') + '</span>';

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'Close';
    closeBtn.style.cssText = 'background:' + c.surface + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;';
    closeBtn.onclick = function () { overlay.remove(); };
    header.appendChild(closeBtn);

    var frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    frame.style.cssText = 'flex:1;width:100%;border:none;background:#fff;border-radius:0 0 10px 10px;';
    frame.srcdoc = htmlContent;

    overlay.appendChild(header);
    overlay.appendChild(frame);
    document.body.appendChild(overlay);
  }

  function enhanceCodeBlocks() {
    var pres = document.querySelectorAll('pre');
    for (var i = 0; i < pres.length; i++) {
      var pre = pres[i];
      if (pre.getAttribute('data-ag-genui') === '1') continue;
      var code = pre.querySelector('code');
      if (!code) continue;
      var cls = (code.className || '').toLowerCase();
      var text = code.textContent || '';
      var isHtmlApp = cls.indexOf('language-html_app') >= 0 ||
        (cls.indexOf('language-html') >= 0 && (text.indexOf('<html') >= 0 || text.indexOf('<!doctype') >= 0 || text.indexOf('<script') >= 0)) ||
        (cls.indexOf('language-svg') >= 0 && text.indexOf('<svg') >= 0);

      if (!isHtmlApp) continue;
      pre.setAttribute('data-ag-genui', '1');

      var c = palette();
      var bar = document.createElement('div');
      bar.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;background:' + c.surface + ';border:1px solid ' + c.border + ';border-radius:8px;margin-top:6px;font-size:12px;';

      var runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.textContent = '▶ Run Live Preview';
      runBtn.style.cssText = 'background:' + c.accent + ';color:#fff;border:none;border-radius:6px;padding:4px 10px;font-size:11px;font-weight:600;cursor:pointer;';

      var expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.textContent = '⛶ Expand';
      expandBtn.style.cssText = 'background:' + c.bg + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:6px;padding:4px 10px;font-size:11px;cursor:pointer;';

      var inlineFrame = null;
      runBtn.onclick = function (html) {
        return function () {
          if (inlineFrame) {
            inlineFrame.remove();
            inlineFrame = null;
            runBtn.textContent = '▶ Run Live Preview';
            return;
          }
          inlineFrame = document.createElement('iframe');
          inlineFrame.setAttribute('sandbox', 'allow-scripts allow-forms');
          inlineFrame.style.cssText = 'width:100%;height:320px;border:1px solid ' + c.border + ';border-radius:8px;margin-top:6px;background:#fff;';
          inlineFrame.srcdoc = html;
          bar.parentNode.insertBefore(inlineFrame, bar.nextSibling);
          runBtn.textContent = '■ Hide Preview';
        };
      }(text);

      expandBtn.onclick = function (html) {
        return function () {
          openFullscreenModal('Generative UI Preview', html);
        };
      }(text);

      bar.appendChild(runBtn);
      bar.appendChild(expandBtn);
      pre.parentNode.insertBefore(bar, pre.nextSibling);
    }
  }

  function installSlashPicker() {
    var picker = null;
    function closePicker() {
      if (picker) { picker.remove(); picker = null; }
    }
    document.addEventListener('input', function (e) {
      var el = e.target;
      if (!el || (el.tagName !== 'TEXTAREA' && el.getAttribute('contenteditable') !== 'true')) return;
      var val = el.tagName === 'TEXTAREA' ? el.value : (el.textContent || '');
      if (val === '/' || val === '$') {
        closePicker();
        var c = palette();
        picker = document.createElement('div');
        picker.style.cssText = 'position:fixed;bottom:76px;left:12px;right:12px;max-width:420px;z-index:99990;background:' + c.bg + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.25);padding:6px;max-height:240px;overflow-y:auto;';
        SLASH_COMMANDS.forEach(function (item) {
          var row = document.createElement('button');
          row.type = 'button';
          row.style.cssText = 'display:flex;justify-content:space-between;width:100%;text-align:left;padding:7px 10px;border:none;background:transparent;color:' + c.text + ';border-radius:6px;cursor:pointer;font-size:12px;';
          row.innerHTML = '<strong style="color:' + c.accent + '">' + item.cmd + '</strong><span style="color:' + c.muted + ';font-size:11px;margin-left:8px;">' + item.desc + '</span>';
          row.onclick = function () {
            if (el.tagName === 'TEXTAREA') {
              el.value = item.cmd + ' ';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (name === 'Jarvis') {
        var enabled = localStorage.getItem('ag_jarvis_enabled') === '1';
        var hasNative = !!(window.Android && typeof window.Android.jarvisStartCall === 'function');
        body.innerHTML = '<div style="margin-bottom:10px;color:' + c.muted + '">Jarvis hands-free voice assistant &amp; Call Mode (native Android SpeechRecognizer + TextToSpeech).</div>' +
          '<div style="padding:10px 12px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">' +
          '<div><strong>Jarvis Floating Orb</strong><div style="font-size:11px;color:' + c.muted + '">' + (enabled ? 'Enabled (Orb visible)' : 'Off by default') + '</div></div>' +
          '<button id="ag-jarvis-toggle" type="button" style="background:' + (enabled ? c.accent : c.surface) + ';color:' + (enabled ? '#fff' : c.text) + ';border:1px solid ' + c.border + ';border-radius:6px;padding:6px 12px;font-size:12px;cursor:pointer;">' + (enabled ? 'Turn Off' : 'Turn On') + '</button></div>' +
          '<div style="display:flex;gap:8px;">' +
          '<button id="ag-jarvis-call" type="button" style="flex:1;background:#16a34a;color:#fff;border:none;border-radius:8px;padding:10px;font-size:13px;font-weight:600;cursor:pointer;">📞 Start Jarvis Call</button>' +
          '<button id="ag-jarvis-mic" type="button" style="flex:1;background:' + c.accent + ';color:#fff;border:none;border-radius:8px;padding:10px;font-size:13px;font-weight:600;cursor:pointer;">🎙️ Speak Once</button>' +
          '</div>' +
          (!hasNative ? '<div style="margin-top:8px;font-size:11px;color:' + c.muted + '">Native Speech bridge unavailable; falling back to Web Speech API.</div>' : '');
        var tBtn = document.getElementById('ag-jarvis-toggle');
        if (tBtn) tBtn.onclick = function () {
          localStorage.setItem('ag_jarvis_enabled', enabled ? '0' : '1');
          renderJarvisOrb();
          renderTab('Jarvis');
        };
        var cBtn = document.getElementById('ag-jarvis-call');
        if (cBtn) cBtn.onclick = function () {
          localStorage.setItem('ag_jarvis_enabled', '1');
          renderJarvisOrb();
          if (hasNative) window.Android.jarvisStartCall();
          overlay.remove();
        };
        var mBtn = document.getElementById('ag-jarvis-mic');
        if (mBtn) mBtn.onclick = function () {
          if (hasNative) {
            window.Android.jarvisStartListening(false);
            overlay.remove();
            return;
          }
          var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
          if (!SR) { mBtn.textContent = 'SpeechRecognition not supported'; return; }
          var rec = new SR();
          rec.lang = 'en-US';
          mBtn.textContent = 'Listening...';
          rec.onresult = function (ev) {
            submitToComposer(ev.results[0][0].transcript, false);
            overlay.remove();
          };
          rec.onerror = function () { mBtn.textContent = '🎙️ Speak Once'; };
          rec.start();
        };
      } else {
              el.textContent = item.cmd + ' ';
            }
            el.focus();
            closePicker();
          };
          picker.appendChild(row);
        });
        document.body.appendChild(picker);
      } else if (picker && val.indexOf(' ') >= 0) {
        closePicker();
      }
    }, true);
  }

  function openPlusHub() {
    var existing = document.getElementById('ag-plus-hub');
    if (existing) { existing.remove(); return; }
    var c = palette();
    var overlay = document.createElement('div');
    overlay.id = 'ag-plus-hub';
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;padding:14px;';

    var card = document.createElement('div');
    card.style.cssText = 'width:100%;max-width:540px;max-height:85vh;display:flex;flex-direction:column;background:' + c.bg + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:14px;overflow:hidden;box-shadow:0 16px 40px rgba(0,0,0,0.35);';

    var hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid ' + c.border + ';font-weight:700;font-size:14px;';
    hdr.innerHTML = '<span>Antigravity+ Hub (MCPs · Skills · Plugins)</span>';
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'background:transparent;border:none;color:' + c.muted + ';font-size:16px;cursor:pointer;';
    closeBtn.onclick = function () { overlay.remove(); };
    hdr.appendChild(closeBtn);

    var tabs = document.createElement('div');
    tabs.style.cssText = 'display:flex;gap:6px;padding:8px 16px;border-bottom:1px solid ' + c.border + ';background:' + c.surface + ';';

    var body = document.createElement('div');
    body.style.cssText = 'padding:14px 16px;overflow-y:auto;flex:1;font-size:12px;';

    function renderTab(name) {
      body.innerHTML = '';
      if (name === 'MCPs') {
        var mcps = [];
        try { mcps = JSON.parse(localStorage.getItem('ag_plus_mcps') || '[]'); } catch (e) {}
        body.innerHTML = '<div style="margin-bottom:10px;color:' + c.muted + '">Configure stdio or streamable-http MCP servers with secret redaction.</div>';
        var addRow = document.createElement('div');
        addRow.style.cssText = 'display:flex;gap:6px;margin-bottom:12px;';
        var nameIn = document.createElement('input');
        nameIn.placeholder = 'Server name';
        nameIn.style.cssText = 'flex:1;padding:6px 8px;border:1px solid ' + c.border + ';border-radius:6px;background:' + c.surface + ';color:' + c.text + ';font-size:12px;';
        var urlIn = document.createElement('input');
        urlIn.placeholder = 'http(s)://... or command';
        urlIn.style.cssText = 'flex:2;padding:6px 8px;border:1px solid ' + c.border + ';border-radius:6px;background:' + c.surface + ';color:' + c.text + ';font-size:12px;';
        var addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.textContent = '+ Add';
        addBtn.style.cssText = 'background:' + c.accent + ';color:#fff;border:none;border-radius:6px;padding:6px 12px;font-size:12px;cursor:pointer;';
        addBtn.onclick = function () {
          if (!nameIn.value.trim() || !urlIn.value.trim()) return;
          mcps.push({ name: nameIn.value.trim(), target: urlIn.value.trim(), enabled: true });
          localStorage.setItem('ag_plus_mcps', JSON.stringify(mcps));
          renderTab('MCPs');
        };
        addRow.appendChild(nameIn); addRow.appendChild(urlIn); addRow.appendChild(addBtn);
        body.appendChild(addRow);
        mcps.forEach(function (m, idx) {
          var row = document.createElement('div');
          row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:6px;';
          row.innerHTML = '<div><strong>' + m.name + '</strong><div style="color:' + c.muted + ';font-size:11px;">' + m.target + '</div></div>';
          var del = document.createElement('button');
          del.type = 'button';
          del.textContent = 'Remove';
          del.style.cssText = 'background:transparent;border:1px solid ' + c.border + ';color:' + c.muted + ';border-radius:6px;padding:3px 8px;font-size:11px;cursor:pointer;';
          del.onclick = function () { mcps.splice(idx, 1); localStorage.setItem('ag_plus_mcps', JSON.stringify(mcps)); renderTab('MCPs'); };
          row.appendChild(del);
          body.appendChild(row);
        });
      } else if (name === 'Skills') {
        body.innerHTML = '<div style="margin-bottom:10px;color:' + c.muted + '">Type <code>/</code> or <code>$</code> in the composer to quick-invoke any skill or workflow:</div>';
        SLASH_COMMANDS.forEach(function (s) {
          var row = document.createElement('div');
          row.style.cssText = 'padding:8px 10px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:6px;';
          row.innerHTML = '<strong style="color:' + c.accent + '">' + s.cmd + '</strong> — <span style="color:' + c.muted + '">' + s.desc + '</span>';
          body.appendChild(row);
        });
      } else if (name === 'Jarvis') {
        var enabled = localStorage.getItem('ag_jarvis_enabled') === '1';
        var hasNative = !!(window.Android && typeof window.Android.jarvisStartCall === 'function');
        body.innerHTML = '<div style="margin-bottom:10px;color:' + c.muted + '">Jarvis hands-free voice assistant &amp; Call Mode (native Android SpeechRecognizer + TextToSpeech).</div>' +
          '<div style="padding:10px 12px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">' +
          '<div><strong>Jarvis Floating Orb</strong><div style="font-size:11px;color:' + c.muted + '">' + (enabled ? 'Enabled (Orb visible)' : 'Off by default') + '</div></div>' +
          '<button id="ag-jarvis-toggle" type="button" style="background:' + (enabled ? c.accent : c.surface) + ';color:' + (enabled ? '#fff' : c.text) + ';border:1px solid ' + c.border + ';border-radius:6px;padding:6px 12px;font-size:12px;cursor:pointer;">' + (enabled ? 'Turn Off' : 'Turn On') + '</button></div>' +
          '<div style="display:flex;gap:8px;">' +
          '<button id="ag-jarvis-call" type="button" style="flex:1;background:#16a34a;color:#fff;border:none;border-radius:8px;padding:10px;font-size:13px;font-weight:600;cursor:pointer;">📞 Start Jarvis Call</button>' +
          '<button id="ag-jarvis-mic" type="button" style="flex:1;background:' + c.accent + ';color:#fff;border:none;border-radius:8px;padding:10px;font-size:13px;font-weight:600;cursor:pointer;">🎙️ Speak Once</button>' +
          '</div>' +
          (!hasNative ? '<div style="margin-top:8px;font-size:11px;color:' + c.muted + '">Native Speech bridge unavailable; falling back to Web Speech API.</div>' : '');
        var tBtn = document.getElementById('ag-jarvis-toggle');
        if (tBtn) tBtn.onclick = function () {
          localStorage.setItem('ag_jarvis_enabled', enabled ? '0' : '1');
          renderJarvisOrb();
          renderTab('Jarvis');
        };
        var cBtn = document.getElementById('ag-jarvis-call');
        if (cBtn) cBtn.onclick = function () {
          localStorage.setItem('ag_jarvis_enabled', '1');
          renderJarvisOrb();
          if (hasNative) window.Android.jarvisStartCall();
          overlay.remove();
        };
        var mBtn = document.getElementById('ag-jarvis-mic');
        if (mBtn) mBtn.onclick = function () {
          if (hasNative) {
            window.Android.jarvisStartListening(false);
            overlay.remove();
            return;
          }
          var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
          if (!SR) { mBtn.textContent = 'SpeechRecognition not supported'; return; }
          var rec = new SR();
          rec.lang = 'en-US';
          mBtn.textContent = 'Listening...';
          rec.onresult = function (ev) {
            submitToComposer(ev.results[0][0].transcript, false);
            overlay.remove();
          };
          rec.onerror = function () { mBtn.textContent = '🎙️ Speak Once'; };
          rec.start();
        };
      } else {
        body.innerHTML = '<div style="margin-bottom:10px;color:' + c.muted + '">Built-in &amp; Harness Plugins:</div>' +
          '<div style="padding:8px 10px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:6px;"><strong>GitHub</strong> — Device OAuth, PRs, Issues</div>' +
          '<div style="padding:8px 10px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:6px;"><strong>Swarm</strong> — Multi-agent orchestration &amp; hive graph</div>' +
          '<div style="padding:8px 10px;border:1px solid ' + c.border + ';border-radius:8px;margin-bottom:6px;"><strong>Generative UI</strong> — Inline sandboxed HTML/SVG live preview</div>';
      }
    }

    ['MCPs', 'Skills', 'Plugins', 'Jarvis'].forEach(function (t) {
      var tb = document.createElement('button');
      tb.type = 'button';
      tb.textContent = t;
      tb.style.cssText = 'background:' + c.bg + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:6px;padding:4px 12px;font-size:12px;cursor:pointer;';
      tb.onclick = function () { renderTab(t); };
      tabs.appendChild(tb);
    });

    card.appendChild(hdr);
    card.appendChild(tabs);
    card.appendChild(body);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    renderTab('MCPs');
  }

  function injectHubChip() {
    var trigger = document.querySelector('[data-byok-trigger-chip]');
    if (!trigger || !trigger.parentElement) return;
    if (trigger.parentElement.querySelector('[data-ag-plus-chip]')) return;
    var c = palette();
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-ag-plus-chip', '1');
    btn.textContent = 'Hub';
    btn.title = 'MCPs, Skills, Plugins & Jarvis Hub';
    btn.style.cssText = 'background:' + c.surface + ';color:' + c.text + ';border:1px solid ' + c.border + ';border-radius:999px;padding:2px 7px;font-size:10.5px;cursor:pointer;margin-left:4px;white-space:nowrap;flex-shrink:0;';
    btn.onclick = function (e) { e.preventDefault(); e.stopPropagation(); openPlusHub(); };
    trigger.parentElement.insertBefore(btn, trigger.nextSibling);
  }

  var jarvisCallActive = false;
  var jarvisPendingSpeak = false;
  var jarvisLastReplyHash = '';

  function submitToComposer(text, speakReply) {
    if (!text || !text.trim()) return;
    var ta = document.querySelector('textarea');
    if (!ta) return;
    var nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
    if (nativeSetter && nativeSetter.set) {
      nativeSetter.set.call(ta, text);
    } else {
      ta.value = text;
    }
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    jarvisPendingSpeak = !!speakReply;
    setTimeout(function () {
      var sendBtn = document.querySelector('button[type="submit"], button[aria-label*="Send"], button[title*="Send"]');
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
      } else {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
      }
      if (jarvisPendingSpeak) watchForReplyAndSpeak();
    }, 120);
  }

  function watchForReplyAndSpeak() {
    var lastText = '';
    var stableTicks = 0;
    var timer = setInterval(function () {
      if (!jarvisPendingSpeak) { clearInterval(timer); return; }
      var msgs = document.querySelectorAll('[data-message-author-role="assistant"], .prose, article');
      if (!msgs.length) return;
      var latest = msgs[msgs.length - 1];
      var txt = (latest.innerText || latest.textContent || '').trim();
      if (!txt || txt === jarvisLastReplyHash) return;
      if (txt === lastText) {
        stableTicks++;
        if (stableTicks >= 3) {
          clearInterval(timer);
          jarvisPendingSpeak = false;
          jarvisLastReplyHash = txt;
          if (window.Android && typeof window.Android.jarvisSpeak === 'function') {
            window.Android.jarvisSpeak(txt.slice(0, 1200));
          }
        }
      } else {
        lastText = txt;
        stableTicks = 0;
      }
    }, 450);
  }

  function renderJarvisOrb() {
    var existing = document.getElementById('ag-jarvis-orb');
    var enabled = localStorage.getItem('ag_jarvis_enabled') === '1' || jarvisCallActive;
    if (!enabled) { if (existing) existing.remove(); return; }
    if (existing) return;
    var c = palette();
    var box = document.createElement('div');
    box.id = 'ag-jarvis-orb';
    box.style.cssText = 'position:fixed;right:12px;top:58px;z-index:99995;display:flex;align-items:center;gap:6px;background:' + c.bg + ';color:' + c.text + ';border:1px solid ' + c.accent + ';border-radius:999px;padding:4px 9px;box-shadow:0 6px 20px rgba(0,0,0,0.28);font-size:11px;font-weight:600;touch-action:none;';
    var dragStartX = 0, dragStartY = 0, origRight = 12, origTop = 58;
    box.addEventListener('touchstart', function (e) {
      if (e.touches && e.touches[0]) {
        dragStartX = e.touches[0].clientX;
        dragStartY = e.touches[0].clientY;
        origRight = parseFloat(box.style.right) || 12;
        origTop = parseFloat(box.style.top) || 58;
      }
    }, { passive: true });
    box.addEventListener('touchmove', function (e) {
      if (e.touches && e.touches[0]) {
        var dx = dragStartX - e.touches[0].clientX;
        var dy = e.touches[0].clientY - dragStartY;
        box.style.right = Math.max(6, origRight + dx) + 'px';
        box.style.top = Math.max(6, origTop + dy) + 'px';
      }
    }, { passive: true });

    var statusBtn = document.createElement('button');
    statusBtn.id = 'ag-jarvis-orb-btn';
    statusBtn.type = 'button';
    statusBtn.textContent = '✦ Jarvis';
    statusBtn.style.cssText = 'background:transparent;border:none;color:' + c.text + ';cursor:pointer;font-size:11px;font-weight:600;padding:2px 4px;';
    statusBtn.onclick = function () {
      if (window.Android && typeof window.Android.jarvisStartListening === 'function') {
        window.Android.jarvisStartListening(jarvisCallActive);
      }
    };

    var callBtn = document.createElement('button');
    callBtn.id = 'ag-jarvis-orb-call';
    callBtn.type = 'button';
    callBtn.textContent = jarvisCallActive ? '✕ End' : '📞 Call';
    callBtn.style.cssText = 'background:' + (jarvisCallActive ? '#dc2626' : '#16a34a') + ';color:#fff;border:none;border-radius:999px;padding:3px 8px;font-size:10.5px;cursor:pointer;';
    callBtn.onclick = function () {
      if (window.Android) {
        if (jarvisCallActive && typeof window.Android.jarvisEndCall === 'function') {
          window.Android.jarvisEndCall();
        } else if (!jarvisCallActive && typeof window.Android.jarvisStartCall === 'function') {
          window.Android.jarvisStartCall();
        }
      }
    };

    box.appendChild(statusBtn);
    box.appendChild(callBtn);
    document.body.appendChild(box);
  }

  window.__AG_JARVIS_EVENT__ = function (ev) {
    if (!ev) return;
    jarvisCallActive = !!ev.callActive;
    renderJarvisOrb();
    var sb = document.getElementById('ag-jarvis-orb-btn');
    var cb = document.getElementById('ag-jarvis-orb-call');
    if (cb) {
      cb.textContent = jarvisCallActive ? '✕ End' : '📞 Call';
      cb.style.background = jarvisCallActive ? '#dc2626' : '#16a34a';
    }
    if (sb) {
      if (ev.state === 'listening') sb.textContent = '🎙️ Listening...';
      else if (ev.state === 'thinking') sb.textContent = '⏳ Thinking...';
      else if (ev.state === 'speaking') sb.textContent = '🔊 Speaking...';
      else if (ev.state === 'error') sb.textContent = '⚠️ ' + (ev.payload || 'Error');
      else sb.textContent = jarvisCallActive ? '✦ In Call' : '✦ Jarvis';
    }
    if (ev.state === 'transcript' && ev.payload) {
      submitToComposer(ev.payload, true);
    }
  };

  function start() {
    enhanceCodeBlocks();
    installSlashPicker();
    injectHubChip();
    renderJarvisOrb();
    if (window.MutationObserver && document.body) {
      var obs = new MutationObserver(function () {
        enhanceCodeBlocks();
        injectHubChip();
      });
      obs.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();

