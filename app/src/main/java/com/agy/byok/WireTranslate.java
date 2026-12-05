package com.agy.byok;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Wire protocol translation for the BYOK gateway proxy.
 *
 * The engine's LLM gateway client always speaks the OpenAI chat-completions
 * wire (AGY_LLM_GATEWAY_WIRE_PROTOCOL=openai; the proxy is the endpoint).
 * These helpers convert request bodies and response/SSE streams between the
 * OpenAI format and the Anthropic Messages / Google GenAI formats so
 * Anthropic- and Gemini-native providers (and provider presets that only
 * expose those APIs) work without an external bridge.
 *
 * Streaming: OpenAI "data: {...}\n\n" chunks are produced/consumed line-wise;
 * callers feed upstream SSE text lines into the ChunkTranslator and emit the
 * returned OpenAI lines verbatim.
 */
public final class WireTranslate {

    private WireTranslate() {
    }

    // -------- anthropic-compat request sanitizers --------------------------
    // Real Anthropic backends (z.ai included) answer 400 "Invalid API
    // parameter" (z.ai code 1210) when a /v1/messages request breaks shape
    // rules: empty text blocks, empty message content, non-alternating roles
    // (tool results arrive as several consecutive "user" messages on the
    // openai wire), tool names/ids outside ^[a-zA-Z0-9_-]{1,64}$, empty
    // stop_sequences, temperature > 1. Every anthropic-bound request passes
    // through the sanitizers below. Ref trajectory
    // cc28b1d3-8b29-4026-808d-33aa5bedc0f2 (400 code 1210).

    private static long anthropicSeq = 0;

    private static String sanitizeAnthropicToolName(Object raw) {
        String s = raw == null ? "" : String.valueOf(raw).replaceAll("[^A-Za-z0-9_-]", "_");
        return s.length() > 64 ? s.substring(0, 64) : s;
    }

    private static String anthropicId(Object raw) {
        String s = sanitizeAnthropicToolName(raw);
        return s.isEmpty() ? "toolu_agw" + Long.toString(++anthropicSeq, 36) : s;
    }

    private static String nonEmpty(String s, String fallback) {
        return (s == null || s.isEmpty()) ? fallback : s;
    }

    /**
     * Enforce the shape rules real Anthropic-compat backends enforce (z.ai
     * answers 400 "Invalid API parameter" code 1210 otherwise): non-empty
     * text blocks, non-empty message content, strict user/assistant
     * alternation (consecutive same-role messages merged, tool_result blocks
     * up front), well-formed tool_use/tool_result ids and tool names.
     */
    @SuppressWarnings("unchecked")
    public static List<Object> sanitizeAnthropicMessages(List<Object> msgs) {
        List<Object> out = new ArrayList<>();
        if (msgs == null) {
            return out;
        }
        for (Object o : msgs) {
            if (!(o instanceof Map)) {
                continue;
            }
            Map<String, Object> m = (Map<String, Object>) o;
            List<Object> src = m.get("content") instanceof List ? (List<Object>) m.get("content") : null;
            List<Object> blocks = new ArrayList<>();
            if (src != null) {
                for (Object bo : src) {
                    if (!(bo instanceof Map)) {
                        continue;
                    }
                    Map<String, Object> b = (Map<String, Object>) bo;
                    String type = AgJson.strOr(b, "type", "");
                    if ("text".equals(type)) {
                        String text = AgJson.strOr(b, "text", "");
                        if (!text.trim().isEmpty()) {
                            Map<String, Object> nb = new LinkedHashMap<>();
                            nb.put("type", "text");
                            nb.put("text", text);
                            blocks.add(nb);
                        }
                    } else if ("tool_use".equals(type)) {
                        Map<String, Object> nb = new LinkedHashMap<>();
                        nb.put("type", "tool_use");
                        nb.put("id", anthropicId(b.get("id")));
                        nb.put("name", nonEmpty(sanitizeAnthropicToolName(b.get("name")), "tool"));
                        nb.put("input", b.get("input") instanceof Map ? b.get("input") : new LinkedHashMap<String, Object>());
                        blocks.add(nb);
                    } else if ("tool_result".equals(type)) {
                        Map<String, Object> nb = new LinkedHashMap<>();
                        nb.put("type", "tool_result");
                        nb.put("tool_use_id", anthropicId(b.get("tool_use_id")));
                        nb.put("content", b.get("content") == null ? "" : b.get("content"));
                        blocks.add(nb);
                    } else {
                        blocks.add(b);
                    }
                }
            }
            if (blocks.isEmpty()) {
                continue; // drop messages carrying no valid blocks
            }
            String role = "assistant".equals(AgJson.strOr(m, "role", "")) ? "assistant" : "user";
            if (!out.isEmpty()) {
                Map<String, Object> prev = (Map<String, Object>) out.get(out.size() - 1);
                if (role.equals(AgJson.strOr(prev, "role", ""))) {
                    List<Object> merged = (List<Object>) prev.get("content");
                    List<Object> hoisted = new ArrayList<>();
                    List<Object> rest = new ArrayList<>();
                    for (Object b : merged) {
                        if ("tool_result".equals(AgJson.strOr((Map<String, Object>) b, "type", ""))) {
                            hoisted.add(b);
                        } else {
                            rest.add(b);
                        }
                    }
                    hoisted.addAll(rest);
                    hoisted.addAll(blocks);
                    prev.put("content", hoisted);
                    continue;
                }
            }
            Map<String, Object> nm = new LinkedHashMap<>();
            nm.put("role", role);
            nm.put("content", blocks);
            out.add(nm);
        }
        return out;
    }

    // ============================ Anthropic ================================

    /** OpenAI chat-completions request -> Anthropic /v1/messages request. */
    public static Map<String, Object> openaiToAnthropicRequest(Map<String, Object> req) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("model", AgJson.strOr(req, "model", "unknown"));
        Long maxTokens = AgJson.num(req, "max_tokens");
        out.put("max_tokens", maxTokens != null && maxTokens > 0 ? maxTokens : 8192L);

        Double temp = req.get("temperature") instanceof Number ? ((Number) req.get("temperature")).doubleValue() : null;
        if (temp != null) {
            // Anthropic-compat backends reject temperature > 1 (code 1210)
            out.put("temperature", Math.min(1.0, Math.max(0.0, temp)));
        }
        Double topP = req.get("top_p") instanceof Number ? ((Number) req.get("top_p")).doubleValue() : null;
        if (topP != null) {
            out.put("top_p", Math.min(1.0, Math.max(0.0, topP)));
        }
        Boolean stream = AgJson.bool(req, "stream");
        if (stream != null) {
            out.put("stream", stream);
        }

        // system: leading role=system messages
        StringBuilder system = new StringBuilder();
        List<Object> messages = AgJson.arr(req, "messages");
        List<Object> outMsgs = new ArrayList<>();
        if (messages != null) {
            // tool_call_id -> function name (needed for tool results downstream)
            Map<String, String> toolNames = new LinkedHashMap<>();
            for (Object o : messages) {
                if (!(o instanceof Map)) {
                    continue;
                }
                Map<String, Object> msg = (Map<String, Object>) o;
                String role = AgJson.strOr(msg, "role", "user");
                if ("system".equals(role)) {
                    if (system.length() > 0) {
                        system.append("\n\n");
                    }
                    system.append(contentToText(msg.get("content")));
                    continue;
                }
                Map<String, Object> om = new LinkedHashMap<>();
                if ("tool".equals(role)) {
                    // OpenAI tool result -> user message with tool_result block
                    om.put("role", "user");
                    List<Object> blocks = new ArrayList<>();
                    Map<String, Object> block = new LinkedHashMap<>();
                    block.put("type", "tool_result");
                    block.put("tool_use_id", anthropicId(AgJson.strOr(msg, "tool_call_id", "")));
                    // content as a plain string: an empty inner text block
                    // would be rejected by Anthropic-compat backends (1210)
                    block.put("content", contentToText(msg.get("content")));
                    blocks.add(block);
                    om.put("content", blocks);
                } else {
                    om.put("role", "assistant".equals(role) ? "assistant" : "user");
                    List<Object> blocks = new ArrayList<>();
                    String text = contentToText(msg.get("content"));
                    if (!text.isEmpty()) {
                        Map<String, Object> tb = new LinkedHashMap<>();
                        tb.put("type", "text");
                        tb.put("text", text);
                        blocks.add(tb);
                    }
                    List<Object> toolCalls = AgJson.arr(msg, "tool_calls");
                    if (toolCalls != null) {
                        for (Object tc : toolCalls) {
                            if (!(tc instanceof Map)) {
                                continue;
                            }
                            Map<String, Object> call = (Map<String, Object>) tc;
                            Map<String, Object> fn = AgJson.obj(call, "function");
                            if (fn == null) {
                                continue;
                            }
                            String id = AgJson.strOr(call, "id", "");
                            String name = AgJson.strOr(fn, "name", "");
                            if (!id.isEmpty()) {
                                toolNames.put(id, name);
                            }
                            Map<String, Object> ub = new LinkedHashMap<>();
                            ub.put("type", "tool_use");
                            ub.put("id", id);
                            ub.put("name", name);
                            Object input = parseArgs(AgJson.str(fn, "arguments"));
                            ub.put("input", input);
                            blocks.add(ub);
                        }
                    }
                    om.put("content", blocks);
                }
                outMsgs.add(om);
            }
        }
        if (system.length() > 0) {
            out.put("system", system.toString());
        }
        out.put("messages", sanitizeAnthropicMessages(outMsgs));

        // tools
        List<Object> tools = AgJson.arr(req, "tools");
        if (tools != null && !tools.isEmpty()) {
            List<Object> at = new ArrayList<>();
            for (Object o : tools) {
                if (!(o instanceof Map)) {
                    continue;
                }
                Map<String, Object> tool = (Map<String, Object>) o;
                Map<String, Object> fn = AgJson.obj(tool, "function");
                if (fn == null) {
                    continue;
                }
                String toolName = sanitizeAnthropicToolName(fn.get("name"));
                if (toolName.isEmpty()) {
                    continue;
                }
                Map<String, Object> t = new LinkedHashMap<>();
                t.put("name", toolName);
                String desc = AgJson.str(fn, "description");
                if (desc != null) {
                    t.put("description", desc);
                }
                Object params = fn.get("parameters");
                if (params instanceof Map) {
                    t.put("input_schema", stripSchemaKeywords((Map<String, Object>) params));
                } else {
                    Map<String, Object> empty = new LinkedHashMap<>();
                    empty.put("type", "object");
                    t.put("input_schema", empty);
                }
                at.add(t);
            }
            if (!at.isEmpty()) {
                out.put("tools", at);
            }
        }
        return out;
    }

    /** Anthropic /v1/messages response (non-streaming) -> OpenAI chat.completion. */
    public static Map<String, Object> anthropicToOpenaiResponse(Map<String, Object> resp) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", AgJson.strOr(resp, "id", "chatcmpl-anthropic"));
        out.put("object", "chat.completion");
        out.put("created", System.currentTimeMillis() / 1000);
        out.put("model", AgJson.strOr(resp, "model", "unknown"));

        StringBuilder text = new StringBuilder();
        List<Object> toolCalls = new ArrayList<>();
        int idx = 0;
        List<Object> content = AgJson.arr(resp, "content");
        if (content != null) {
            for (Object o : content) {
                if (!(o instanceof Map)) {
                    continue;
                }
                Map<String, Object> block = (Map<String, Object>) o;
                String type = AgJson.strOr(block, "type", "");
                if ("text".equals(type)) {
                    text.append(AgJson.strOr(block, "text", ""));
                } else if ("tool_use".equals(type)) {
                    Map<String, Object> tc = new LinkedHashMap<>();
                    tc.put("id", AgJson.strOr(block, "id", "toolu_" + idx));
                    tc.put("type", "function");
                    Map<String, Object> fn = new LinkedHashMap<>();
                    fn.put("name", AgJson.strOr(block, "name", ""));
                    fn.put("arguments", AgJson.write(block.get("input") == null ? new LinkedHashMap<>() : block.get("input")));
                    tc.put("function", fn);
                    toolCalls.add(tc);
                }
                idx++;
            }
        }

        Map<String, Object> message = new LinkedHashMap<>();
        message.put("role", "assistant");
        message.put("content", text.length() > 0 ? text.toString() : null);
        if (!toolCalls.isEmpty()) {
            message.put("tool_calls", toolCalls);
        }
        Map<String, Object> choice = new LinkedHashMap<>();
        choice.put("index", 0);
        choice.put("message", message);
        choice.put("finish_reason", anthropicFinish(AgJson.str(resp, "stop_reason")));
        List<Object> choices = new ArrayList<>();
        choices.add(choice);
        out.put("choices", choices);

        Map<String, Object> usageIn = AgJson.obj(resp, "usage");
        if (usageIn != null) {
            Map<String, Object> usage = new LinkedHashMap<>();
            usage.put("prompt_tokens", usageIn.get("input_tokens") == null ? 0 : usageIn.get("input_tokens"));
            usage.put("completion_tokens", usageIn.get("output_tokens") == null ? 0 : usageIn.get("output_tokens"));
            out.put("usage", usage);
        }
        return out;
    }

    private static String anthropicFinish(String stopReason) {
        if ("max_tokens".equals(stopReason)) {
            return "length";
        }
        if ("tool_use".equals(stopReason)) {
            return "tool_calls";
        }
        return "stop";
    }

    // ============================= Gemini ==================================

    /** OpenAI chat-completions request -> Gemini generateContent request. */
    public static Map<String, Object> openaiToGeminiRequest(Map<String, Object> req) {
        Map<String, Object> out = new LinkedHashMap<>();

        StringBuilder system = new StringBuilder();
        List<Object> contents = new ArrayList<>();
        List<Object> messages = AgJson.arr(req, "messages");
        if (messages != null) {
            Map<String, String> toolNames = new LinkedHashMap<>();
            for (Object o : messages) {
                if (!(o instanceof Map)) {
                    continue;
                }
                Map<String, Object> msg = (Map<String, Object>) o;
                String role = AgJson.strOr(msg, "role", "user");
                if ("system".equals(role)) {
                    if (system.length() > 0) {
                        system.append("\n\n");
                    }
                    system.append(contentToText(msg.get("content")));
                    continue;
                }
                Map<String, Object> content = new LinkedHashMap<>();
                content.put("role", "assistant".equals(role) ? "model" : "user");
                List<Object> parts = new ArrayList<>();
                if ("tool".equals(role)) {
                    String id = AgJson.strOr(msg, "tool_call_id", "");
                    Map<String, Object> fr = new LinkedHashMap<>();
                    fr.put("name", toolNames.containsKey(id) ? toolNames.get(id) : id);
                    String text = contentToText(msg.get("content"));
                    Map<String, Object> response = new LinkedHashMap<>();
                    Object parsed = tryParse(text);
                    response.put("result", parsed != null ? parsed : text);
                    fr.put("response", response);
                    Map<String, Object> part = new LinkedHashMap<>();
                    part.put("functionResponse", fr);
                    parts.add(part);
                } else {
                    // OpenAI content may be a plain string or an array of parts
                    String text = contentToText(msg.get("content"));
                    if (!text.isEmpty()) {
                        Map<String, Object> p = new LinkedHashMap<>();
                        p.put("text", text);
                        parts.add(p);
                    }
                    List<Object> toolCalls = AgJson.arr(msg, "tool_calls");
                    if (toolCalls != null) {
                        for (Object tc : toolCalls) {
                            if (!(tc instanceof Map)) {
                                continue;
                            }
                            Map<String, Object> call = (Map<String, Object>) tc;
                            Map<String, Object> fn = AgJson.obj(call, "function");
                            if (fn == null) {
                                continue;
                            }
                            String id = AgJson.strOr(call, "id", "");
                            String name = AgJson.strOr(fn, "name", "");
                            if (!id.isEmpty()) {
                                toolNames.put(id, name);
                            }
                            Map<String, Object> fc = new LinkedHashMap<>();
                            fc.put("name", name);
                            Object args = parseArgs(AgJson.str(fn, "arguments"));
                            fc.put("args", args == null ? new LinkedHashMap<>() : args);
                            Map<String, Object> part = new LinkedHashMap<>();
                            part.put("functionCall", fc);
                            parts.add(part);
                        }
                    }
                }
                content.put("parts", parts);
                contents.add(content);
            }
        }
        if (system.length() > 0) {
            Map<String, Object> si = new LinkedHashMap<>();
            List<Object> sp = new ArrayList<>();
            Map<String, Object> st = new LinkedHashMap<>();
            st.put("text", system.toString());
            sp.add(st);
            si.put("parts", sp);
            out.put("systemInstruction", si);
        }
        out.put("contents", contents);

        // generationConfig
        Map<String, Object> gc = new LinkedHashMap<>();
        Long maxTokens = AgJson.num(req, "max_tokens");
        if (maxTokens != null && maxTokens > 0) {
            gc.put("maxOutputTokens", maxTokens);
        }
        Double temp = req.get("temperature") instanceof Number ? ((Number) req.get("temperature")).doubleValue() : null;
        if (temp != null) {
            gc.put("temperature", temp);
        }
        Double topP = req.get("top_p") instanceof Number ? ((Number) req.get("top_p")).doubleValue() : null;
        if (topP != null) {
            gc.put("topP", topP);
        }
        if (!gc.isEmpty()) {
            out.put("generationConfig", gc);
        }

        // tools
        List<Object> tools = AgJson.arr(req, "tools");
        if (tools != null && !tools.isEmpty()) {
            List<Object> decls = new ArrayList<>();
            for (Object o : tools) {
                if (!(o instanceof Map)) {
                    continue;
                }
                Map<String, Object> tool = (Map<String, Object>) o;
                Map<String, Object> fn = AgJson.obj(tool, "function");
                if (fn == null) {
                    continue;
                }
                Map<String, Object> d = new LinkedHashMap<>();
                d.put("name", AgJson.strOr(fn, "name", ""));
                String desc = AgJson.str(fn, "description");
                if (desc != null) {
                    d.put("description", desc);
                }
                Object params = fn.get("parameters");
                if (params instanceof Map) {
                    d.put("parameters", stripSchemaKeywords((Map<String, Object>) params));
                }
                decls.add(d);
            }
            if (!decls.isEmpty()) {
                Map<String, Object> fd = new LinkedHashMap<>();
                fd.put("functionDeclarations", decls);
                List<Object> tl = new ArrayList<>();
                tl.add(fd);
                out.put("tools", tl);
            }
        }
        return out;
    }

    /**
     * Gemini generateContent response (non-streaming) -> OpenAI chat.completion.
     * A Gemini "response" may also arrive as a JSON array of such objects when
     * called without alt=sse; callers normalize before calling this.
     */
    public static Map<String, Object> geminiToOpenaiResponse(Map<String, Object> resp) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("id", "chatcmpl-gemini-" + Long.toHexString(System.currentTimeMillis()));
        out.put("object", "chat.completion");
        out.put("created", System.currentTimeMillis() / 1000);
        out.put("model", AgJson.strOr(resp, "modelVersion", "unknown"));

        StringBuilder text = new StringBuilder();
        List<Object> toolCalls = new ArrayList<>();
        String finish = "stop";
        List<Object> candidates = AgJson.arr(resp, "candidates");
        if (candidates != null && !candidates.isEmpty()) {
            Object c0 = candidates.get(0);
            if (c0 instanceof Map) {
                Map<String, Object> cand = (Map<String, Object>) c0;
                finish = geminiFinish(AgJson.str(cand, "finishReason"));
                Map<String, Object> content = AgJson.obj(cand, "content");
                List<Object> parts = content == null ? null : AgJson.arr(content, "parts");
                if (parts != null) {
                    for (Object p : parts) {
                        if (!(p instanceof Map)) {
                            continue;
                        }
                        Map<String, Object> part = (Map<String, Object>) p;
                        String t = AgJson.str(part, "text");
                        if (t != null) {
                            text.append(t);
                        }
                        Map<String, Object> fc = AgJson.obj(part, "functionCall");
                        if (fc != null) {
                            Map<String, Object> tc = new LinkedHashMap<>();
                            tc.put("id", "call_" + Integer.toHexString(System.identityHashCode(fc)) + "_" + toolCalls.size());
                            tc.put("type", "function");
                            Map<String, Object> fn = new LinkedHashMap<>();
                            fn.put("name", AgJson.strOr(fc, "name", ""));
                            fn.put("arguments", AgJson.write(fc.get("args") == null ? new LinkedHashMap<>() : fc.get("args")));
                            tc.put("function", fn);
                            toolCalls.add(tc);
                        }
                    }
                }
            }
        }

        Map<String, Object> message = new LinkedHashMap<>();
        message.put("role", "assistant");
        message.put("content", text.length() > 0 ? text.toString() : null);
        if (!toolCalls.isEmpty()) {
            message.put("tool_calls", toolCalls);
        }
        Map<String, Object> choice = new LinkedHashMap<>();
        choice.put("index", 0);
        choice.put("message", message);
        choice.put("finish_reason", finish);
        List<Object> choices = new ArrayList<>();
        choices.add(choice);
        out.put("choices", choices);

        Map<String, Object> um = AgJson.obj(resp, "usageMetadata");
        if (um != null) {
            Map<String, Object> usage = new LinkedHashMap<>();
            usage.put("prompt_tokens", um.get("promptTokenCount") == null ? 0 : um.get("promptTokenCount"));
            usage.put("completion_tokens", um.get("candidatesTokenCount") == null ? 0 : um.get("candidatesTokenCount"));
            out.put("usage", usage);
        }
        return out;
    }

    private static String geminiFinish(String reason) {
        if ("MAX_TOKENS".equals(reason)) {
            return "length";
        }
        return "stop";
    }

    // ========================= SSE translation =============================

    /**
     * Feeds upstream Anthropic/Gemini SSE lines, emits OpenAI chunk lines
     * ("data: {...}" / "data: [DONE]" / ""). Feed every upstream line
     * (including "event:"/"data:" and blank separators); the translator
     * buffers and emits only converted OpenAI lines.
     */
    public static class ToOpenaiChunks {
        private final String kind; // "anthropic" | "gemini"
        private String pendingData;
        private String chatcmplId = "chatcmpl-" + Long.toHexString(System.currentTimeMillis());
        private int toolIndex = 0;
        private boolean done = false;
        private String model = "unknown";

        public ToOpenaiChunks(String kind) {
            this.kind = kind;
        }

        public void setModel(String m) {
            this.model = m;
        }

        /** Returns converted OpenAI SSE lines (without trailing newlines). */
        public List<String> feed(String upstreamLine) {
            List<String> outLines = new ArrayList<>();
            if (done) {
                return outLines;
            }
            String line = upstreamLine == null ? "" : upstreamLine.trim();
            if (line.isEmpty()) {
                if (pendingData != null) {
                    translate(pendingData, outLines);
                    pendingData = null;
                }
                return outLines;
            }
            if (line.startsWith("data:")) {
                String payload = line.substring(5).trim();
                if (pendingData != null) {
                    // Two data lines in one event without a blank separator:
                    // flush the previous one first (rare but legal).
                    translate(pendingData, outLines);
                }
                pendingData = payload;
            }
            // "event:" lines carry no payload; ignore.
            return outLines;
        }

        /** Flush at end of stream (upstream may end without a blank line). */
        public List<String> finish() {
            List<String> outLines = new ArrayList<>();
            if (pendingData != null) {
                translate(pendingData, outLines);
                pendingData = null;
            }
            if (!done) {
                done = true;
                outLines.add("data: [DONE]");
            }
            return outLines;
        }

        private void translate(String payload, List<String> outLines) {
            if ("[DONE]".equals(payload)) {
                done = true;
                outLines.add("data: [DONE]");
                return;
            }
            Map<String, Object> j;
            try {
                j = AgJson.parseObject(payload);
            } catch (Exception e) {
                return; // ignore keep-alives / unparsable events
            }
            if ("anthropic".equals(kind)) {
                translateAnthropicEvent(j, outLines);
            } else {
                translateGeminiEvent(j, outLines);
            }
        }

        private Map<String, Object> chunk(Map<String, Object> delta, String finishReason) {
            Map<String, Object> choice = new LinkedHashMap<>();
            choice.put("index", 0);
            choice.put("delta", delta);
            choice.put("finish_reason", finishReason);
            List<Object> choices = new ArrayList<>();
            choices.add(choice);
            Map<String, Object> chunk = new LinkedHashMap<>();
            chunk.put("id", chatcmplId);
            chunk.put("object", "chat.completion.chunk");
            chunk.put("created", System.currentTimeMillis() / 1000);
            chunk.put("model", model);
            chunk.put("choices", choices);
            return chunk;
        }

        private void emit(Map<String, Object> chunk, List<String> outLines) {
            outLines.add("data: " + AgJson.write(chunk));
        }

        private void translateAnthropicEvent(Map<String, Object> j, List<String> outLines) {
            String type = AgJson.strOr(j, "type", "");
            if ("message_start".equals(type)) {
                Map<String, Object> message = AgJson.obj(j, "message");
                if (message != null) {
                    String m = AgJson.str(message, "model");
                    if (m != null) {
                        model = m;
                    }
                }
                Map<String, Object> delta = new LinkedHashMap<>();
                delta.put("role", "assistant");
                delta.put("content", "");
                emit(chunk(delta, null), outLines);
            } else if ("content_block_start".equals(type)) {
                Map<String, Object> block = AgJson.obj(j, "content_block");
                Long index = AgJson.num(j, "index");
                if (block != null && "tool_use".equals(AgJson.strOr(block, "type", ""))) {
                    Map<String, Object> fn = new LinkedHashMap<>();
                    fn.put("name", AgJson.strOr(block, "name", ""));
                    fn.put("arguments", "");
                    Map<String, Object> tc = new LinkedHashMap<>();
                    tc.put("index", index == null ? toolIndex : index);
                    tc.put("id", AgJson.strOr(block, "id", "toolu_" + toolIndex));
                    tc.put("type", "function");
                    tc.put("function", fn);
                    Map<String, Object> delta = new LinkedHashMap<>();
                    delta.put("tool_calls", java.util.Collections.singletonList(tc));
                    emit(chunk(delta, null), outLines);
                    toolIndex++;
                }
            } else if ("content_block_delta".equals(type)) {
                Map<String, Object> deltaIn = AgJson.obj(j, "delta");
                if (deltaIn == null) {
                    return;
                }
                String deltaType = AgJson.strOr(deltaIn, "type", "");
                if ("text_delta".equals(deltaType)) {
                    String text = AgJson.strOr(deltaIn, "text", "");
                    if (!text.isEmpty()) {
                        Map<String, Object> delta = new LinkedHashMap<>();
                        delta.put("content", text);
                        emit(chunk(delta, null), outLines);
                    }
                } else if ("input_json_delta".equals(deltaType)) {
                    String partial = AgJson.strOr(deltaIn, "partial_json", "");
                    if (!partial.isEmpty()) {
                        Map<String, Object> fn = new LinkedHashMap<>();
                        fn.put("arguments", partial);
                        Map<String, Object> tc = new LinkedHashMap<>();
                        tc.put("index", Math.max(0, toolIndex - 1));
                        tc.put("type", "function");
                        tc.put("function", fn);
                        Map<String, Object> delta = new LinkedHashMap<>();
                        delta.put("tool_calls", java.util.Collections.singletonList(tc));
                        emit(chunk(delta, null), outLines);
                    }
                }
            } else if ("message_delta".equals(type)) {
                Map<String, Object> deltaIn = AgJson.obj(j, "delta");
                String stopReason = deltaIn == null ? null : AgJson.str(deltaIn, "stop_reason");
                emit(chunk(new LinkedHashMap<>(), anthropicFinish(stopReason)), outLines);
            } else if ("message_stop".equals(type)) {
                done = true;
                outLines.add("data: [DONE]");
            }
            // ping / error / other events ignored
        }

        private void translateGeminiEvent(Map<String, Object> j, List<String> outLines) {
            List<Object> candidates = AgJson.arr(j, "candidates");
            if (candidates == null || candidates.isEmpty()) {
                return;
            }
            Object c0 = candidates.get(0);
            if (!(c0 instanceof Map)) {
                return;
            }
            Map<String, Object> cand = (Map<String, Object>) c0;
            Map<String, Object> content = AgJson.obj(cand, "content");
            List<Object> parts = content == null ? null : AgJson.arr(content, "parts");
            if (parts != null) {
                for (Object p : parts) {
                    if (!(p instanceof Map)) {
                        continue;
                    }
                    Map<String, Object> part = (Map<String, Object>) p;
                    String text = AgJson.str(part, "text");
                    if (text != null && !text.isEmpty()) {
                        Map<String, Object> delta = new LinkedHashMap<>();
                        delta.put("content", text);
                        emit(chunk(delta, null), outLines);
                    }
                    Map<String, Object> fc = AgJson.obj(part, "functionCall");
                    if (fc != null) {
                        Map<String, Object> fn = new LinkedHashMap<>();
                        fn.put("name", AgJson.strOr(fc, "name", ""));
                        fn.put("arguments", AgJson.write(fc.get("args") == null ? new LinkedHashMap<>() : fc.get("args")));
                        Map<String, Object> tc = new LinkedHashMap<>();
                        tc.put("index", toolIndex);
                        tc.put("id", "call_" + Integer.toHexString(System.identityHashCode(fc)) + "_" + toolIndex);
                        tc.put("type", "function");
                        tc.put("function", fn);
                        Map<String, Object> delta = new LinkedHashMap<>();
                        delta.put("tool_calls", java.util.Collections.singletonList(tc));
                        emit(chunk(delta, null), outLines);
                        toolIndex++;
                    }
                }
            }
            String finishReason = AgJson.str(cand, "finishReason");
            if (finishReason != null) {
                emit(chunk(new LinkedHashMap<>(), geminiFinish(finishReason)), outLines);
            }
        }
    }

    // =========================== helpers ===================================

    /** OpenAI "content" (string or parts array) flattened to text. */
    @SuppressWarnings("unchecked")
    static String contentToText(Object content) {
        if (content == null) {
            return "";
        }
        if (content instanceof String) {
            return (String) content;
        }
        if (content instanceof List) {
            StringBuilder sb = new StringBuilder();
            for (Object o : (List<Object>) content) {
                if (!(o instanceof Map)) {
                    continue;
                }
                Map<String, Object> part = (Map<String, Object>) o;
                String t = AgJson.strOr(part, "text", "");
                if (!t.isEmpty()) {
                    if (sb.length() > 0) {
                        sb.append("\n");
                    }
                    sb.append(t);
                }
            }
            return sb.toString();
        }
        return String.valueOf(content);
    }

    static Object parseArgs(String json) {
        if (json == null || json.isEmpty()) {
            return new LinkedHashMap<String, Object>();
        }
        try {
            return AgJson.parse(json);
        } catch (Exception e) {
            Map<String, Object> fallback = new LinkedHashMap<>();
            fallback.put("_raw", json);
            return fallback;
        }
    }

    private static Object tryParse(String s) {
        if (s == null || s.isEmpty()) {
            return null;
        }
        try {
            return AgJson.parse(s);
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * Keeps the OpenAPI-schema subset both Anthropic (input_schema) and Gemini
     * (parameters) accept; drops JSON-schema keywords they reject with 400s.
     */
    static Map<String, Object> stripSchemaKeywords(Map<String, Object> schema) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<String, Object> e : schema.entrySet()) {
            String k = e.getKey();
            if ("$schema".equals(k) || "additionalProperties".equals(k)
                    || "$defs".equals(k) || "definitions".equals(k)
                    || "$id".equals(k) || "examples".equals(k)) {
                continue;
            }
            Object v = e.getValue();
            if (v instanceof Map) {
                v = stripSchemaKeywords((Map<String, Object>) v);
            } else if (v instanceof List) {
                List<Object> copy = new ArrayList<>();
                for (Object o : (List<?>) v) {
                    if (o instanceof Map) {
                        copy.add(stripSchemaKeywords((Map<String, Object>) o));
                    } else {
                        copy.add(o);
                    }
                }
                v = copy;
            }
            out.put(k, v);
        }
        return out;
    }
}
