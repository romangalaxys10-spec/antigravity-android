package com.agy.byok;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;

/**
 * Local LLM gateway proxy for BYOK providers.
 *
 * Why this exists: the engine's generic LLM gateway client hard-codes the
 * request path "/v1/chat/completions" (and "/v1/models?pageSize=..&pageToken=.."
 * for catalog discovery) against AGY_LLM_GATEWAY_URL. Providers whose real API
 * lives under a different path prefix (e.g. Z.ai / BigModel ".../api/paas/v4",
 * any endpoint that already includes a version segment) got
 * "<base>/v4/v1/chat/completions" -> 404, and Anthropic-/Gemini-native APIs
 * were unreachable entirely (the engine only speaks openai/genai wire).
 *
 * Fix: point AGY_LLM_GATEWAY_URL at this in-process proxy and keep the engine
 * on the "openai" wire. The proxy:
 *   GET  /v1/models                    -> provider catalog (translated to the
 *                                         OpenAI list format the engine's
 *                                         Tier 3 discovery accepts), merged
 *                                         with the configured model IDs so
 *                                         discovery NEVER returns empty
 *   POST /v1/chat/completions          -> forwarded:
 *         type=openai    -> {base}/chat/completions          (bytes verbatim, SSE passthrough)
 *         type=anthropic -> {base}/v1/messages               (translated both ways incl. SSE)
 *         type=gemini    -> {base}/v1beta/models/{m}:streamGenerateContent?alt=sse
 *                                                           (translated both ways incl. SSE)
 *
 * Provider configuration is re-read from active_provider.json on every
 * request, so activation/deactivation from the WebView never needs IPC with
 * the proxy. No Android imports: this class runs and is tested on a desktop
 * JVM (tools/gateway_proxy_test.sh).
 */
public final class GatewayProxy {

    private static final GatewayProxy INSTANCE = new GatewayProxy();

    public static GatewayProxy get() {
        return INSTANCE;
    }

    private volatile ServerSocket server;
    private volatile String providerFile; // absolute path to active_provider.json
    private final java.util.concurrent.atomic.AtomicBoolean starting =
            new java.util.concurrent.atomic.AtomicBoolean(false);

    private GatewayProxy() {
    }

    /** Starts the loopback listener once; returns the bound port (-1 on failure). */
    public synchronized int ensureStarted(String providerFilePath) {
        this.providerFile = providerFilePath;
        ServerSocket s = server;
        if (s != null && !s.isClosed()) {
            return s.getLocalPort();
        }
        try {
            s = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
            s.setReuseAddress(true);
            server = s;
            Thread t = new Thread(this::acceptLoop, "agy-byok-gateway");
            t.setDaemon(true);
            t.start();
            return s.getLocalPort();
        } catch (Exception e) {
            return -1;
        }
    }

    public int port() {
        ServerSocket s = server;
        return (s != null && !s.isClosed()) ? s.getLocalPort() : -1;
    }

    // ------------------------------------------------------------------ loop

    private void acceptLoop() {
        while (true) {
            ServerSocket s = server;
            if (s == null || s.isClosed()) {
                return;
            }
            try {
                Socket sock = s.accept();
                Thread h = new Thread(() -> handleConnection(sock), "agy-byok-conn");
                h.setDaemon(true);
                h.start();
            } catch (Exception e) {
                return; // server closed
            }
        }
    }

    // ----------------------------------------------------------- connection

    private void handleConnection(Socket sock) {
        try {
            sock.setSoTimeout(0);
            sock.setTcpNoDelay(true);
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();
            HttpRequest req = HttpRequest.parse(in);
            if (req == null) {
                writeSimple(out, 400, "text/plain", "bad request");
                return;
            }
            route(req, out);
        } catch (Exception e) {
            try {
                writeSimple(sock.getOutputStream(), 502, "application/json",
                        "{\"error\":{\"message\":\"gateway proxy failure: "
                                + escape(e.getClass().getSimpleName()) + "\"}}");
            } catch (Exception ignored) {
            }
        } finally {
            try {
                sock.close();
            } catch (Exception ignored) {
            }
        }
    }

    private void route(HttpRequest req, OutputStream out) throws IOException {
        String path = req.path;
        if ("/v1/models".equals(path) || "/models".equals(path)) {
            handleModels(out);
            return;
        }
        if ("/v1/chat/completions".equals(path) || "/chat/completions".equals(path)) {
            handleChat(req, out);
            return;
        }
        if ("/".equals(path) || "/health".equals(path)) {
            Map<String, Object> status = new LinkedHashMap<>();
            status.put("ok", true);
            status.put("proxy", "agy-byok-gateway");
            ProviderConfig p = loadProvider();
            status.put("provider", p == null ? null : p.name);
            status.put("type", p == null ? null : p.type);
            writeSimple(out, 200, "application/json", AgJson.write(status));
            return;
        }
        if (handleProductRpc(req, out)) {
            return;
        }
        writeSimple(out, 404, "application/json",
                "{\"error\":{\"message\":\"unknown gateway path: " + escape(path) + "\"}}");
    }

    // ------------------------------------------------------- product RPCs

    /**
     * Product-level RPCs the engine maps onto the gateway (plugins, nuxes,
     * credits, entitlements...). In BYOK mode there is no Google backend, so:
     *  - /v1internal/buildWithGooglePlugins answers with a valid, empty
     *    catalog JSON (proto field buildWithGooglePlugins). The web-layer
     *    market shim intercepts the UI call before it ever reaches here; this
     *    response keeps engine-internal callers (onboarding checks, upgrade
     *    sweeps) from hard-failing.
     *  - every other /v1internal/* path answers 200 {} (all proto fields are
     *    optional, so an empty document parses cleanly) instead of a 404 that
     *    used to surface as error banners across the UI.
     * Returns true when the request was handled.
     */
    private boolean handleProductRpc(HttpRequest req, OutputStream out) throws IOException {
        String path = req.path;
        if (path.startsWith("/v1internal/")) {
            if ("/v1internal/buildWithGooglePlugins".equals(path)) {
                writeSimple(out, 200, "application/json",
                        "{\"buildWithGooglePlugins\":[]}");
            } else {
                writeSimple(out, 200, "application/json", "{}");
            }
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------ provider

    /** Provider document loaded from active_provider.json (per request). */
    static final class ProviderConfig {
        String name = "";
        String endpoint = "";
        String type = "openai";     // openai | anthropic | gemini
        String apiKey = "";
        List<String> models = new ArrayList<>();
        Map<String, String> headers = new LinkedHashMap<>();
        String caCertPath = "";
        String proxyUrl = "";
        String wireOverride = "";   // optional explicit engine->provider flavor
    }

    private ProviderConfig loadProvider() {
        String f = providerFile;
        if (f == null) {
            return null;
        }
        try {
            File file = new File(f);
            if (!file.isFile()) {
                return null;
            }
            byte[] raw = readAll(file);
            String json = new String(raw, StandardCharsets.UTF_8).trim();
            if (json.isEmpty()) {
                return null;
            }
            Map<String, Object> o = AgJson.parseObject(json);
            ProviderConfig p = new ProviderConfig();
            p.name = AgJson.strOr(o, "name", "");
            String ep = AgJson.str(o, "endpoint");
            p.endpoint = ep == null ? "" : ep.trim().replaceAll("/+$", "");
            String type = AgJson.strOr(o, "type", "openai").trim().toLowerCase();
            if (!"anthropic".equals(type) && !"gemini".equals(type)) {
                type = "openai";
            }
            String wire = AgJson.str(o, "wireProtocol");
            p.wireOverride = wire == null ? "" : wire.trim().toLowerCase();
            p.type = type;
            String key = AgJson.str(o, "apiKey");
            p.apiKey = key == null ? "" : key;
            List<Object> models = AgJson.arr(o, "models");
            if (models != null) {
                for (Object m : models) {
                    if (m != null) {
                        String id = String.valueOf(m).trim();
                        if (!id.isEmpty()) {
                            p.models.add(id);
                        }
                    }
                }
            }
            Map<String, Object> headers = AgJson.obj(o, "headers");
            if (headers != null) {
                for (Map.Entry<String, Object> e : headers.entrySet()) {
                    if (e.getValue() != null) {
                        p.headers.put(e.getKey(), String.valueOf(e.getValue()));
                    }
                }
            }
            String ca = AgJson.str(o, "caCert");
            p.caCertPath = ca == null ? "" : ca.trim();
            String px = AgJson.str(o, "proxyUrl");
            p.proxyUrl = px == null ? "" : px.trim();
            return p;
        } catch (Exception e) {
            return null;
        }
    }

    // -------------------------------------------------------------- models

    private void handleModels(OutputStream out) throws IOException {
        ProviderConfig p = loadProvider();
        List<String> ids = new ArrayList<>();
        if (p != null) {
            try {
                List<String> discovered = fetchProviderModels(p);
                if (discovered != null) {
                    ids.addAll(discovered);
                }
            } catch (Exception ignored) {
                // discovery is best-effort; the configured list below always applies
            }
            for (String id : p.models) {
                if (!ids.contains(id)) {
                    ids.add(id);
                }
            }
        }
        StringBuilder data = new StringBuilder();
        for (int i = 0; i < ids.size(); i++) {
            if (i > 0) {
                data.append(',');
            }
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", ids.get(i));
            m.put("object", "model");
            m.put("owned_by", p == null || p.name.isEmpty() ? "byok" : p.name);
            data.append(AgJson.write(m));
        }
        String body = "{\"object\":\"list\",\"data\":[" + data + "]}";
        writeSimple(out, 200, "application/json", body);
    }

    /** Provider-native model discovery translated to plain IDs. */
    private List<String> fetchProviderModels(ProviderConfig p) throws IOException {
        if ("gemini".equals(p.type)) {
            String url = p.endpoint + "/v1beta/models";
            Map<String, String> h = new LinkedHashMap<>();
            if (!p.apiKey.isEmpty()) {
                h.put("x-goog-api-key", p.apiKey);
            }
            Map<String, Object> j = httpJson("GET", url, h, null, p, 8000);
            List<String> ids = new ArrayList<>();
            List<Object> models = AgJson.arr(j, "models");
            if (models != null) {
                for (Object o : models) {
                    if (!(o instanceof Map)) {
                        continue;
                    }
                    String name = AgJson.str((Map<String, Object>) o, "name");
                    if (name != null) {
                        ids.add(name.replaceFirst("^models/", ""));
                    }
                }
            }
            return ids;
        }
        if ("anthropic".equals(p.type)) {
            String url = p.endpoint + "/v1/models";
            Map<String, String> h = anthropicHeaders(p);
            Map<String, Object> j = httpJson("GET", url, h, null, p, 8000);
            return dataIds(j);
        }
        // openai: try {base}/models then {base}/v1/models
        String[] candidates = {p.endpoint + "/models", p.endpoint + "/v1/models"};
        IOException last = null;
        for (String url : candidates) {
            Map<String, String> h = new LinkedHashMap<>();
            h.put("Accept", "application/json");
            if (!p.apiKey.isEmpty()) {
                h.put("Authorization", "Bearer " + p.apiKey);
            }
            try {
                Map<String, Object> j = httpJson("GET", url, h, null, p, 8000);
                return dataIds(j);
            } catch (IOException e) {
                last = e;
            }
        }
        throw last != null ? last : new IOException("model discovery failed");
    }

    private static List<String> dataIds(Map<String, Object> j) {
        List<String> ids = new ArrayList<>();
        List<Object> data = AgJson.arr(j, "data");
        if (data != null) {
            for (Object o : data) {
                if (!(o instanceof Map)) {
                    continue;
                }
                String id = AgJson.str((Map<String, Object>) o, "id");
                if (id != null && !id.isEmpty()) {
                    ids.add(id);
                }
            }
        }
        return ids;
    }

    // --------------------------------------------------------------- chat

    private void handleChat(HttpRequest req, OutputStream out) throws IOException {
        ProviderConfig p = loadProvider();
        if (p == null || p.endpoint.isEmpty()) {
            writeSimple(out, 503, "application/json",
                    "{\"error\":{\"message\":\"no active BYOK provider\"}}");
            return;
        }
        String bodyText = new String(req.body, StandardCharsets.UTF_8);
        Map<String, Object> openaiReq;
        try {
            openaiReq = AgJson.parseObject(bodyText);
        } catch (Exception e) {
            writeSimple(out, 400, "application/json",
                    "{\"error\":{\"message\":\"invalid JSON body\"}}");
            return;
        }
        String model = AgJson.strOr(openaiReq, "model", "");
        boolean stream = Boolean.TRUE.equals(AgJson.bool(openaiReq, "stream"));

        String type = p.type;
        if (!p.wireOverride.isEmpty()) {
            if (p.wireOverride.contains("anthropic")) {
                type = "anthropic";
            } else if (p.wireOverride.contains("genai") || p.wireOverride.contains("gemini")) {
                type = "gemini";
            }
        }

        if ("anthropic".equals(type)) {
            translateAnthropicChat(p, openaiReq, stream, out);
        } else if ("gemini".equals(type)) {
            translateGeminiChat(p, openaiReq, stream, model, out);
        } else {
            passthroughOpenaiChat(p, req, out, stream);
        }
    }

    /** openai -> openai: forward verbatim to {base}/chat/completions. */
    private void passthroughOpenaiChat(ProviderConfig p, HttpRequest req, OutputStream out,
                                       boolean stream) throws IOException {
        String url = p.endpoint + "/chat/completions";
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "application/json");
        String accept = req.header("Accept");
        if (stream) {
            headers.put("Accept", "text/event-stream");
        } else if (accept != null) {
            headers.put("Accept", accept);
        } else {
            headers.put("Accept", "application/json");
        }
        if (!p.apiKey.isEmpty()) {
            headers.put("Authorization", "Bearer " + p.apiKey);
        } else {
            String auth = req.header("Authorization");
            if (auth != null) {
                headers.put("Authorization", auth);
            }
        }
        headers.putAll(p.headers);
        try {
            HttpURLConnection conn = openUpstream("POST", url, headers, p);
            conn.setFixedLengthStreamingMode(req.body.length);
            conn.getOutputStream().write(req.body);
            int status = conn.getResponseCode();
            if (status >= 400) {
                forwardError(out, conn, status);
                return;
            }
            String ctype = conn.getHeaderField("Content-Type");
            InputStream upstream = conn.getInputStream();
            writeHead(out, status, ctype != null ? ctype : "application/json");
            pump(upstream, out);
        } catch (IOException e) {
            writeSimple(out, 502, "application/json",
                    "{\"error\":{\"message\":\"provider unreachable: " + escape(String.valueOf(e.getMessage())) + "\"}}");
        }
    }

    /** openai -> anthropic /v1/messages with response + SSE translation. */
    private void translateAnthropicChat(ProviderConfig p, Map<String, Object> openaiReq,
                                        boolean stream, OutputStream out) throws IOException {
        String url = p.endpoint + "/v1/messages";
        Map<String, Object> body = WireTranslate.openaiToAnthropicRequest(openaiReq);
        Map<String, String> headers = anthropicHeaders(p);
        headers.put("Content-Type", "application/json");
        headers.put("Accept", stream ? "text/event-stream" : "application/json");
        headers.putAll(p.headers);
        byte[] bytes = AgJson.write(body).getBytes(StandardCharsets.UTF_8);
        try {
            HttpURLConnection conn = openUpstream("POST", url, headers, p);
            conn.setFixedLengthStreamingMode(bytes.length);
            conn.getOutputStream().write(bytes);
            int status = conn.getResponseCode();
            if (status >= 400) {
                forwardError(out, conn, status);
                return;
            }
            if (!stream) {
                String text = readAllText(conn.getInputStream());
                Map<String, Object> resp = AgJson.parseObject(text);
                writeSimple(out, 200, "application/json",
                        AgJson.write(WireTranslate.anthropicToOpenaiResponse(resp)));
                return;
            }
            WireTranslate.ToOpenaiChunks xlator =
                    new WireTranslate.ToOpenaiChunks("anthropic");
            xlator.setModel(AgJson.strOr(openaiReq, "model", "unknown"));
            writeHead(out, 200, "text/event-stream");
            BufferedReader br = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8), 16384);
            String line;
            while ((line = br.readLine()) != null) {
                for (String outLine : xlator.feed(line)) {
                    out.write((outLine + "\n\n").getBytes(StandardCharsets.UTF_8));
                    out.flush();
                }
            }
            for (String outLine : xlator.finish()) {
                out.write((outLine + "\n\n").getBytes(StandardCharsets.UTF_8));
            }
            out.flush();
        } catch (IOException e) {
            writeSimple(out, 502, "application/json",
                    "{\"error\":{\"message\":\"provider unreachable: " + escape(String.valueOf(e.getMessage())) + "\"}}");
        }
    }

    /** openai -> gemini :streamGenerateContent / :generateContent with translation. */
    private void translateGeminiChat(ProviderConfig p, Map<String, Object> openaiReq,
                                     boolean stream, String model, OutputStream out) throws IOException {
        String m = model == null || model.isEmpty() ? "gemini-2.5-flash" : model;
        String method = stream
                ? ":streamGenerateContent?alt=sse"
                : ":generateContent";
        String url = p.endpoint + "/v1beta/models/" + urlEncode(m) + method;
        Map<String, Object> body = WireTranslate.openaiToGeminiRequest(openaiReq);
        Map<String, String> headers = new LinkedHashMap<>();
        if (!p.apiKey.isEmpty()) {
            headers.put("x-goog-api-key", p.apiKey);
        }
        headers.put("Content-Type", "application/json");
        headers.put("Accept", stream ? "text/event-stream" : "application/json");
        headers.putAll(p.headers);
        byte[] bytes = AgJson.write(body).getBytes(StandardCharsets.UTF_8);
        try {
            HttpURLConnection conn = openUpstream("POST", url, headers, p);
            conn.setFixedLengthStreamingMode(bytes.length);
            conn.getOutputStream().write(bytes);
            int status = conn.getResponseCode();
            if (status >= 400) {
                forwardError(out, conn, status);
                return;
            }
            if (!stream) {
                String text = readAllText(conn.getInputStream());
                Map<String, Object> resp = normalizeGeminiResponse(text);
                writeSimple(out, 200, "application/json",
                        AgJson.write(WireTranslate.geminiToOpenaiResponse(resp)));
                return;
            }
            WireTranslate.ToOpenaiChunks xlator = new WireTranslate.ToOpenaiChunks("gemini");
            xlator.setModel(m);
            writeHead(out, 200, "text/event-stream");
            BufferedReader br = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8), 16384);
            String line;
            while ((line = br.readLine()) != null) {
                for (String outLine : xlator.feed(line)) {
                    out.write((outLine + "\n\n").getBytes(StandardCharsets.UTF_8));
                    out.flush();
                }
            }
            for (String outLine : xlator.finish()) {
                out.write((outLine + "\n\n").getBytes(StandardCharsets.UTF_8));
            }
            out.flush();
        } catch (IOException e) {
            writeSimple(out, 502, "application/json",
                    "{\"error\":{\"message\":\"provider unreachable: " + escape(String.valueOf(e.getMessage())) + "\"}}");
        }
    }

    /** Gemini without alt=sse returns a JSON array of response objects. */
    private static Map<String, Object> normalizeGeminiResponse(String text) throws IOException {
        String t = text.trim();
        if (t.startsWith("[")) {
            Object v = AgJson.parse(t);
            if (v instanceof List) {
                List<Object> arr = (List<Object>) v;
                Map<String, Object> merged = new LinkedHashMap<>();
                List<Object> candidates = new ArrayList<>();
                Map<String, Object> usage = new LinkedHashMap<>();
                for (Object o : arr) {
                    if (!(o instanceof Map)) {
                        continue;
                    }
                    Map<String, Object> r = (Map<String, Object>) o;
                    List<Object> c = AgJson.arr(r, "candidates");
                    if (c != null) {
                        candidates.addAll(c);
                    }
                    Map<String, Object> u = AgJson.obj(r, "usageMetadata");
                    if (u != null) {
                        usage.putAll(u);
                    }
                }
                merged.put("candidates", candidates);
                if (!usage.isEmpty()) {
                    merged.put("usageMetadata", usage);
                }
                return merged;
            }
        }
        return AgJson.parseObject(t);
    }

    private static Map<String, String> anthropicHeaders(ProviderConfig p) {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("x-api-key", p.apiKey);
        h.put("anthropic-version", "2023-06-01");
        h.put("Accept", "application/json");
        return h;
    }

    // ----------------------------------------------------------- upstream

    private SSLSocketFactory customSslFactory;
    private X509TrustManager customTrust;
    private String customSslFor; // endpoint the factory was built for

    private HttpURLConnection openUpstream(String method, String url,
                                           Map<String, String> headers, ProviderConfig p)
            throws IOException {
        HttpURLConnection conn;
        Proxy proxy = buildProxy(p);
        URL u = new URL(url);
        if ("https".equals(u.getProtocol())) {
            HttpsURLConnection c = (HttpsURLConnection) (proxy != null
                    ? u.openConnection(proxy) : u.openConnection());
            SSLSocketFactory f = sslFactoryFor(p);
            if (f != null) {
                c.setSSLSocketFactory(f);
            }
            conn = c;
        } else {
            conn = (HttpURLConnection) (proxy != null
                    ? u.openConnection(proxy) : u.openConnection());
        }
        conn.setRequestMethod(method);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(0); // streams stay open for the life of the response
        conn.setInstanceFollowRedirects(true);
        for (Map.Entry<String, String> e : headers.entrySet()) {
            conn.setRequestProperty(e.getKey(), e.getValue());
        }
        conn.setDoOutput("POST".equals(method) || "PUT".equals(method));
        return conn;
    }

    private Proxy buildProxy(ProviderConfig p) {
        String pu = p == null ? null : p.proxyUrl;
        if (pu == null || pu.isEmpty()) {
            return null;
        }
        try {
            String clean = pu.replaceFirst("^https?://", "");
            int colon = clean.lastIndexOf(':');
            String host = colon > 0 ? clean.substring(0, colon) : clean;
            int port = colon > 0 ? Integer.parseInt(clean.substring(colon + 1).replaceAll("/.*$", "")) : 8080;
            return new Proxy(Proxy.Type.HTTP, new java.net.InetSocketAddress(host, port));
        } catch (Exception e) {
            return null;
        }
    }

    /** Trust-on-first-use style custom CA support for self-hosted gateways. */
    private SSLSocketFactory sslFactoryFor(ProviderConfig p) {
        String path = p == null ? null : p.caCertPath;
        if (path == null || path.isEmpty()) {
            return null;
        }
        if (customSslFactory != null && path.equals(customSslFor)) {
            return customSslFactory;
        }
        try {
            CertificateFactory cf = CertificateFactory.getInstance("X.509");
            List<X509Certificate> certs = new ArrayList<>();
            try (InputStream in = new FileInputStream(path)) {
                for (java.security.cert.Certificate c : cf.generateCertificates(in)) {
                    if (c instanceof X509Certificate) {
                        certs.add((X509Certificate) c);
                    }
                }
            }
            KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
            ks.load(null, null);
            for (int i = 0; i < certs.size(); i++) {
                ks.setCertificateEntry("byok-ca-" + i, certs.get(i));
            }
            TrustManagerFactory tmf = TrustManagerFactory.getInstance(
                    TrustManagerFactory.getDefaultAlgorithm());
            tmf.init(ks);
            final X509TrustManager tm = pickTrustManager(tmf);
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new javax.net.ssl.TrustManager[]{tm}, null);
            customSslFactory = ctx.getSocketFactory();
            customTrust = tm;
            customSslFor = path;
            return customSslFactory;
        } catch (Exception e) {
            return null;
        }
    }

    private static X509TrustManager pickTrustManager(TrustManagerFactory tmf) {
        for (javax.net.ssl.TrustManager m : tmf.getTrustManagers()) {
            if (m instanceof X509TrustManager) {
                return (X509TrustManager) m;
            }
        }
        throw new IllegalStateException("no X509TrustManager");
    }

    // ------------------------------------------------------------ HTTP I/O

    private Map<String, Object> httpJson(String method, String url,
                                         Map<String, String> headers, byte[] body,
                                         ProviderConfig p, int timeoutMs) throws IOException {
        HttpURLConnection conn = openUpstream(method, url, headers, p);
        if (timeoutMs > 0) {
            conn.setReadTimeout(timeoutMs);
        }
        if (body != null) {
            conn.setFixedLengthStreamingMode(body.length);
            conn.getOutputStream().write(body);
        }
        int status = conn.getResponseCode();
        String text = readAllText(status >= 400 ? errorStreamOf(conn) : conn.getInputStream());
        if (status >= 400) {
            throw new IOException("HTTP " + status + ": " + truncate(text, 300));
        }
        return AgJson.parseObject(text);
    }

    private static InputStream errorStreamOf(HttpURLConnection conn) {
        try {
            InputStream e = conn.getErrorStream();
            return e != null ? e : conn.getInputStream();
        } catch (Exception ex) {
            return new java.io.ByteArrayInputStream(new byte[0]);
        }
    }

    private static String readAllText(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) {
            bos.write(buf, 0, n);
        }
        in.close();
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static byte[] readAll(File f) throws IOException {
        FileInputStream in = new FileInputStream(f);
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        } finally {
            in.close();
        }
    }

    private static void pump(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
            out.flush();
        }
        in.close();
    }

    private void forwardError(OutputStream out, HttpURLConnection conn, int status)
            throws IOException {
        String body = truncate(readAllText(errorStreamOf(conn)), 65536);
        // 429 with a subscription/permission code (e.g. z.ai code 1311
        // "plan does not include <model>") is NOT a rate limit: the engine's
        // runner would back off and retry forever, which the user experiences
        // as a hang/crash. Upgrade it to a non-retryable 400 with a clear,
        // user-facing message so the error surfaces immediately.
        int effective = status;
        String ctype = conn.getHeaderField("Content-Type");
        if (status == 429 && isPermissionLimitedBody(body)) {
            effective = 400;
            body = nonRetryableModelPlanError(body);
            ctype = "application/json";
        }
        writeSimple(out, effective, ctype != null ? ctype : "application/json", body);
    }

    /** True when a 4xx/429 body reports a plan/permission restriction, not throttling. */
    private static boolean isPermissionLimitedBody(String body) {
        if (body == null || body.isEmpty()) {
            return false;
        }
        String b = body.toLowerCase();
        return b.contains("\"1311\"")
                || b.contains("code\":1311")
                || b.contains("plan does not")
                || b.contains("暂时未开放")
                || b.contains("无权限")
                || (b.contains("permission") && b.contains("model"))
                || (b.contains("subscription") && b.contains("not"));
    }

    /** Builds an openai-style 400 error that names the blocked model. */
    private static String nonRetryableModelPlanError(String body) {
        String model = "";
        try {
            Map<String, Object> o = AgJson.parseObject(body);
            if (o != null) {
                Object err = o.get("error");
                if (err instanceof Map) {
                    Object msg = ((Map<String, Object>) err).get("message");
                    if (msg != null) {
                        String m = String.valueOf(msg);
                        java.util.regex.Matcher mo = java.util.regex.Pattern
                                .compile("([A-Za-z0-9][A-Za-z0-9._-]{2,60})")
                                .matcher(m);
                        // crude extraction: report the raw provider text instead
                        model = m;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        String detail = model == null ? "" : truncate(model, 300);
        return "{\"error\":{\"message\":\"Model not available on your current subscription plan. "
                + "Choose a different model or change your provider plan. Provider said: "
                + escape(detail).replace("+", " ")
                + "\",\"type\":\"invalid_request_error\",\"code\":\"model_not_in_plan\"}}";
    }

    private static void writeHead(OutputStream out, int status, String contentType)
            throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ')
                .append(statusText(status)).append("\r\n");
        head.append("Content-Type: ").append(contentType).append("\r\n");
        head.append("Cache-Control: no-store\r\n");
        head.append("Connection: close\r\n");
        head.append("X-Accel-Buffering: no\r\n");
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void writeSimple(OutputStream out, int status, String contentType,
                                    String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ')
                .append(statusText(status)).append("\r\n");
        head.append("Content-Type: ").append(contentType).append("\r\n");
        head.append("Content-Length: ").append(bytes.length).append("\r\n");
        head.append("Cache-Control: no-store\r\n");
        head.append("Connection: close\r\n");
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    private static String statusText(int code) {
        switch (code) {
            case 200: return "OK";
            case 400: return "Bad Request";
            case 404: return "Not Found";
            case 411: return "Length Required";
            case 500: return "Internal Server Error";
            case 502: return "Bad Gateway";
            case 503: return "Service Unavailable";
            default: return "Status";
        }
    }

    private static String urlEncode(String s) {
        try {
            return java.net.URLEncoder.encode(s, StandardCharsets.UTF_8.name())
                    .replace("+", "%20");
        } catch (Exception e) {
            return s;
        }
    }

    private static String truncate(String s, int max) {
        if (s == null) {
            return "";
        }
        return s.length() <= max ? s : s.substring(0, max);
    }

    private static String escape(String s) {
        return s == null ? "" : s.replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", " ").replace("\r", " ");
    }

    /** Minimal HTTP/1.1 request (Content-Length bodies; Connection: close). */
    static final class HttpRequest {
        String method;
        String path;
        final Map<String, String> headers = new HashMap<>();
        byte[] body = new byte[0];

        String header(String name) {
            return headers.get(name.toLowerCase());
        }

        static HttpRequest parse(InputStream in) throws IOException {
            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                return null;
            }
            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                return null;
            }
            HttpRequest r = new HttpRequest();
            r.method = parts[0];
            String target = parts[1];
            // strip query string for routing (discovery params are ignored)
            int q = target.indexOf('?');
            r.path = q >= 0 ? target.substring(0, q) : target;

            int contentLength = 0;
            boolean chunked = false;
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon <= 0) {
                    continue;
                }
                String name = line.substring(0, colon).trim().toLowerCase();
                String value = line.substring(colon + 1).trim();
                r.headers.put(name, value);
                if ("content-length".equals(name)) {
                    try {
                        contentLength = Integer.parseInt(value);
                    } catch (NumberFormatException ignored) {
                    }
                }
                if ("transfer-encoding".equals(name) && value.toLowerCase().contains("chunked")) {
                    chunked = true;
                }
            }
            if (chunked) {
                r.body = readChunkedBody(in);
            } else if (contentLength > 0) {
                r.body = readBytes(in, contentLength);
            }
            return r;
        }

        private static String readLine(InputStream in) throws IOException {
            StringBuilder sb = new StringBuilder();
            int prev = -1;
            int c;
            while ((c = in.read()) != -1) {
                if (prev == '\r' && c == '\n') {
                    return sb.length() > 0 && sb.charAt(sb.length() - 1) == '\r'
                            ? sb.substring(0, sb.length() - 1) : sb.toString();
                }
                sb.append((char) c);
                prev = c;
                if (sb.length() > 65536) {
                    throw new IOException("header line too long");
                }
            }
            return sb.length() == 0 ? null : sb.toString();
        }

        private static byte[] readBytes(InputStream in, int n) throws IOException {
            ByteArrayOutputStream bos = new ByteArrayOutputStream(n);
            byte[] buf = new byte[8192];
            int remaining = n;
            while (remaining > 0) {
                int read = in.read(buf, 0, Math.min(buf.length, remaining));
                if (read == -1) {
                    break;
                }
                bos.write(buf, 0, read);
                remaining -= read;
            }
            return bos.toByteArray();
        }

        private static byte[] readChunkedBody(InputStream in) throws IOException {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            while (true) {
                String sizeLine = readLine(in);
                if (sizeLine == null) {
                    break;
                }
                int semi = sizeLine.indexOf(';');
                String hex = (semi >= 0 ? sizeLine.substring(0, semi) : sizeLine).trim();
                int size;
                try {
                    size = Integer.parseInt(hex, 16);
                } catch (NumberFormatException e) {
                    break;
                }
                if (size == 0) {
                    // trailing headers / final CRLF
                    String t;
                    while ((t = readLine(in)) != null && !t.isEmpty()) {
                        // consume
                    }
                    break;
                }
                byte[] chunk = readBytes(in, size);
                bos.write(chunk, 0, chunk.length);
                readLine(in); // CRLF after each chunk
            }
            return bos.toByteArray();
        }
    }
}
