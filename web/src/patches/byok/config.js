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
