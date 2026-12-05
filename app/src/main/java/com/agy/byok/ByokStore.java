package com.agy.byok;

import android.content.Context;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Map;

/**
 * Persists the active BYOK (Bring Your Own Key) AI provider chosen in the web
 * UI and maps it onto the engine's generic LLM gateway environment variables
 * (AGY_LLM_GATEWAY_URL / _API_KEY / _MODELS / _WIRE_PROTOCOL), discovered in
 * the language_server binary.
 *
 * Storage: files/byok/active_provider.json — a single JSON object:
 * {
 *   "name": "My Provider",
 *   "endpoint": "https://api.example.com/v1",
 *   "type": "openai|anthropic|gemini",
 *   "apiKey": "sk-...",
 *   "models": ["model-a", "model-b"],
 *   "wireProtocol": "",              // optional engine-side wire override
 *   "headers": {"X-Custom": "v"}     // optional extra headers
 * }
 *
 * The engine never talks to the provider directly: AGY_LLM_GATEWAY_URL points
 * at the in-process loopback GatewayProxy, which owns the real endpoint, the
 * key, custom headers, TLS trust material and wire translation
 * (openai/anthropic/gemini). The key/token lives in app-private storage
 * (files/ is sandboxed to the app UID) and is never logged.
 */
public final class ByokStore {

    private static final String TAG = "ByokStore";
    private static final String DIR = "byok";
    private static final String ACTIVE_FILE = "active_provider.json";

    private ByokStore() {
    }

    private static File dir(Context ctx) {
        return new File(ctx.getFilesDir(), DIR);
    }

    private static File activeFile(Context ctx) {
        return new File(dir(ctx), ACTIVE_FILE);
    }

    /** Atomically writes the active provider document (tmp file + rename). */
    public static boolean writeActive(Context ctx, String json) {
        try {
            // Validate before persisting; rejects garbage early.
            new JSONObject(json);
        } catch (Exception e) {
            Log.w(TAG, "writeActive: invalid JSON rejected");
            return false;
        }
        try {
            File d = dir(ctx);
            if (!d.exists() && !d.mkdirs()) {
                return false;
            }
            File target = activeFile(ctx);
            File tmp = new File(d, ACTIVE_FILE + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(json.getBytes(StandardCharsets.UTF_8));
            }
            if (!tmp.renameTo(target)) {
                target.delete();
                if (!tmp.renameTo(target)) {
                    return false;
                }
            }
            Log.i(TAG, "active provider stored (name="
                    + safeName(json) + ")");
            return true;
        } catch (Exception e) {
            Log.w(TAG, "writeActive failed: " + e.getClass().getSimpleName());
            return false;
        }
    }

    /** Returns the active provider JSON document, or null. */
    public static String readActive(Context ctx) {
        try {
            File f = activeFile(ctx);
            if (!f.isFile()) {
                return null;
            }
            byte[] raw = java.nio.file.Files.readAllBytes(f.toPath());
            String json = new String(raw, StandardCharsets.UTF_8).trim();
            return json.isEmpty() ? null : json;
        } catch (Exception e) {
            return null;
        }
    }

    public static void clearActive(Context ctx) {
        try {
            activeFile(ctx).delete();
        } catch (Exception ignored) {
        }
        Log.i(TAG, "active provider cleared");
    }

    /**
     * Copies the active provider onto the core process environment using the
     * engine's generic LLM gateway variables. Missing fields are skipped so a
     * partially configured provider degrades gracefully.
     *
     * v3 architecture (local gateway proxy): the engine always talks OpenAI
     * wire to an in-process loopback proxy (GatewayProxy). The proxy fixes the
     * engine's hard-coded "/v1/chat/completions" request path (providers whose
     * API lives under a versioned path like ".../api/paas/v4" previously 404ed
     * as "/v4/v1/chat/completions") and translates openai<->anthropic/gemini
     * wire protocols, so every provider preset is activatable.
     */
    public static void applyToEnvironment(Context ctx, Map<String, String> env) {
        String json = readActive(ctx);
        if (json == null) {
            return;
        }
        try {
            JSONObject o = new JSONObject(json);
            String endpoint = optString(o, "endpoint", null);
            if (endpoint == null || endpoint.trim().isEmpty()) {
                return;
            }

            // Start (or reuse) the loopback proxy and export its address.
            int port = GatewayProxy.get().ensureStarted(
                    new File(ctx.getFilesDir(), DIR + "/" + ACTIVE_FILE).getAbsolutePath());
            if (port <= 0) {
                Log.w(TAG, "gateway proxy failed to start; BYOK disabled for this run");
                return;
            }
            env.put("AGY_LLM_GATEWAY_URL", "http://127.0.0.1:" + port);

            String key = optString(o, "apiKey", null);
            if (key != null && !key.isEmpty()) {
                env.put("AGY_LLM_GATEWAY_API_KEY", key);
            }

            JSONArray models = o.optJSONArray("models");
            if (models != null && models.length() > 0) {
                StringBuilder sb = new StringBuilder();
                for (int i = 0; i < models.length(); i++) {
                    String id = models.optString(i, "").trim();
                    if (id.isEmpty()) continue;
                    if (sb.length() > 0) sb.append(',');
                    sb.append(id);
                }
                if (sb.length() > 0) {
                    env.put("AGY_LLM_GATEWAY_MODELS", sb.toString());
                }
            }

            // The proxy speaks engine-side OpenAI wire exclusively; provider
            // side translation (openai/anthropic/gemini) happens in the proxy.
            env.put("AGY_LLM_GATEWAY_WIRE_PROTOCOL", "openai");

            Log.i(TAG, "gateway env applied: proxy=127.0.0.1:" + port
                    + " upstream=" + endpoint.trim()
                    + " models=" + (models == null ? 0 : models.length()));
        } catch (Exception e) {
            Log.w(TAG, "applyToEnvironment failed: " + e.getClass().getSimpleName());
        }
    }

    private static String safeName(String json) {
        try {
            return new JSONObject(json).optString("name", "?");
        } catch (Exception e) {
            return "?";
        }
    }

    private static String optString(JSONObject o, String key, String fallback) {
        String v = o.optString(key, fallback);
        return (v == null || v.equals("null")) ? fallback : v;
    }

    /** True if an active provider is configured (used for diagnostics). */
    public static boolean hasActive(Context ctx) {
        return readActive(ctx) != null;
    }
}
