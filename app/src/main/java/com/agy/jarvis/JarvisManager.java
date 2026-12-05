package com.agy.jarvis;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.webkit.WebView;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Locale;
import java.util.UUID;

/**
 * End-to-end native Android Jarvis voice & continuous Call Mode manager.
 * Handles runtime RECORD_AUDIO permission, SpeechRecognizer, and TextToSpeech.
 */
public final class JarvisManager {

    private static final JarvisManager INSTANCE = new JarvisManager();

    public static JarvisManager get() {
        return INSTANCE;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Context appContext;
    private Activity hostActivity;
    private WebView webView;
    private SpeechRecognizer recognizer;
    private TextToSpeech tts;
    private volatile boolean ttsReady = false;
    private volatile boolean callActive = false;

    private JarvisManager() {}

    public synchronized void init(Context ctx, Activity act, WebView wv) {
        if (ctx != null) this.appContext = ctx.getApplicationContext();
        if (act != null) this.hostActivity = act;
        if (wv != null) this.webView = wv;
        if (tts == null && appContext != null) {
            tts = new TextToSpeech(appContext, new TextToSpeech.OnInitListener() {
                @Override
                public void onInit(int status) {
                    ttsReady = (status == TextToSpeech.SUCCESS);
                    if (ttsReady && tts != null) {
                        tts.setLanguage(Locale.getDefault());
                        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                            @Override
                            public void onStart(String utteranceId) {
                                emit("speaking", "");
                            }

                            @Override
                            public void onDone(String utteranceId) {
                                emit(callActive ? "call_idle" : "idle", "");
                                if (callActive) {
                                    mainHandler.postDelayed(new Runnable() {
                                        @Override
                                        public void run() {
                                            if (callActive) startListeningInternal();
                                        }
                                    }, 300);
                                }
                            }

                            @Override
                            public void onError(String utteranceId) {
                                emit(callActive ? "call_idle" : "idle", "");
                                if (callActive) {
                                    mainHandler.postDelayed(new Runnable() {
                                        @Override
                                        public void run() {
                                            if (callActive) startListeningInternal();
                                        }
                                    }, 300);
                                }
                            }
                        });
                    }
                }
            });
        }
    }

    public boolean isAvailable() {
        return appContext != null && SpeechRecognizer.isRecognitionAvailable(appContext);
    }

    private boolean ensureMicPermission() {
        if (appContext == null) return false;
        if (Build.VERSION.SDK_INT < 23) return true;
        if (appContext.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            return true;
        }
        if (hostActivity != null) {
            hostActivity.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 45159);
        }
        emit("error", "Mic permission required — please allow and tap again");
        return false;
    }

    public void startCall() {
        callActive = true;
        emit("call_started", "");
        if (!ensureMicPermission()) return;
        if (ttsReady) {
            speak("Jarvis connected.");
        } else {
            startListening(true);
        }
    }

    public void endCall() {
        callActive = false;
        stopListening();
        stopSpeaking();
        emit("call_ended", "");
    }

    public void startListening(final boolean inCall) {
        callActive = inCall;
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                startListeningInternal();
            }
        });
    }

    private void startListeningInternal() {
        if (appContext == null) return;
        if (!ensureMicPermission()) return;
        if (!SpeechRecognizer.isRecognitionAvailable(appContext)) {
            emit("error", "SpeechRecognizer unavailable");
            return;
        }
        stopSpeaking();
        if (recognizer != null) {
            try { recognizer.destroy(); } catch (Exception ignored) {}
            recognizer = null;
        }
        recognizer = SpeechRecognizer.createSpeechRecognizer(appContext);
        recognizer.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle params) {
                emit("listening", "");
            }
            @Override public void onBeginningOfSpeech() {}
            @Override public void onRmsChanged(float rmsdB) {}
            @Override public void onBufferReceived(byte[] buffer) {}
            @Override public void onEndOfSpeech() {
                emit("thinking", "");
            }
            @Override public void onError(int error) {
                String msg = "Speech error " + error;
                if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) msg = "Mic permission denied";
                else if (error == SpeechRecognizer.ERROR_NO_MATCH) msg = "Didn't catch that";
                else if (error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) msg = "No speech detected";
                emit("error", msg);
                if (callActive && (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)) {
                    mainHandler.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            if (callActive) startListeningInternal();
                        }
                    }, 500);
                }
            }
            @Override public void onResults(Bundle results) {
                ArrayList<String> matches = results != null
                        ? results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        : null;
                String text = (matches != null && !matches.isEmpty()) ? matches.get(0) : "";
                emit("transcript", text);
            }
            @Override public void onPartialResults(Bundle partialResults) {}
            @Override public void onEvent(int eventType, Bundle params) {}
        });

        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag());
        intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
        try {
            recognizer.startListening(intent);
        } catch (Exception e) {
            emit("error", e.getMessage() != null ? e.getMessage() : "Failed to start listening");
        }
    }

    public void stopListening() {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (recognizer != null) {
                    try { recognizer.stopListening(); } catch (Exception ignored) {}
                }
            }
        });
    }

    public void speak(final String text) {
        if (text == null || text.trim().isEmpty()) return;
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (tts != null && ttsReady) {
                    Bundle params = new Bundle();
                    tts.speak(text, TextToSpeech.QUEUE_FLUSH, params, UUID.randomUUID().toString());
                } else {
                    emit(callActive ? "call_idle" : "idle", "");
                    if (callActive) startListeningInternal();
                }
            }
        });
    }

    public void stopSpeaking() {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (tts != null) {
                    try { tts.stop(); } catch (Exception ignored) {}
                }
            }
        });
    }

    private void emit(final String state, final String payload) {
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (webView == null) return;
                try {
                    JSONObject obj = new JSONObject();
                    obj.put("state", state);
                    obj.put("payload", payload != null ? payload : "");
                    obj.put("callActive", callActive);
                    final String js = "if(window.__AG_JARVIS_EVENT__)window.__AG_JARVIS_EVENT__(" + obj.toString() + ");";
                    webView.evaluateJavascript(js, null);
                } catch (Exception ignored) {}
            }
        });
    }
}
