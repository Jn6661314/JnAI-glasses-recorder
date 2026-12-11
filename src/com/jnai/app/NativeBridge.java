package com.jnai.app;

import android.Manifest;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.util.Base64;
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.os.Bundle;
import org.json.JSONObject;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.util.Log;
import android.webkit.JavascriptInterface;

import com.k2fsa.sherpa.onnx.*;

import java.io.*;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.util.*;

/** 原生能力桥：存储 / 蓝牙 / AudioRecord录音+本地ASR / 在线翻译 / GPS / TTS / 对讲音量 */
public class NativeBridge {
    private static final String TAG = "JNAI";
    private final Context ctx;
    private final SharedPreferences prefs;
    private final Handler main = new Handler(Looper.getMainLooper());

    private OfflineRecognizer recognizer = null;
    private boolean asrInitTried = false;
    private volatile String asrError = "";

    // AudioRecord 采集（标准 16k/mono/16bit WAV）
    private static final int REC_RATE = 16000;
    private android.media.AudioRecord audioRecord = null;
    private MediaRecorder mediaRecorder = null;
    private File mrFile = null;
    private boolean usingMediaRecorder = false;
    private Thread recThread = null;
    private volatile boolean recording = false;
    private java.io.ByteArrayOutputStream pcmBuf = null;
    private byte[] lastPcmSnapshot = null;
    private Thread liveThread = null;
    private Thread liveChunkThread = null;
    private volatile boolean liveAsrOn = false;
    private volatile boolean liveChunkOn = false;
    private volatile boolean cloudStreamOn = false;
    private int liveChunkOffset = 0;
    private int lastMappedSpeaker = -1;
    private final java.util.List<Integer> rawSpeakerOrder = new java.util.ArrayList<Integer>();
    private final java.util.Set<Integer> rawSpeakersSeen = new java.util.HashSet<Integer>();
    private final java.util.Map<Integer,Long> rawSpeakerMs = new java.util.HashMap<Integer,Long>();
    private long lastDiarizeMs = 0;
    private File recFile = null;
    private long recStart = 0;
    private volatile String recError = "";

    // 蓝牙
    private BluetoothAdapter btAdapter = null;
    private final Map<String, String> foundDevices = new LinkedHashMap<String, String>();
    private BroadcastReceiver btReceiver = null;
    private BluetoothLeScanner leScanner = null;
    private ScanCallback leCallback = null;

    // GPS
    private LocationManager lm = null;
    private LocationListener locListener = null;
    private boolean tracking = false;
    private final List<String> trackPoints = new ArrayList<String>();
    private double lastLat = 0, lastLon = 0, totalDistance = 0;
    private String lastProvider = ""; private float lastAccuracy = 0; private long lastFixTime = 0;

    // 对讲音量 / TTS / WebView
    private Thread micThread = null;
    private volatile boolean micMonitoring = false;
    private TextToSpeech tts = null;
    private Activity activity = null;
    private WebViewRef webRef = null;
    public interface WebViewRef { void eval(String js); }

    public NativeBridge(Context c) {
        this.ctx = c.getApplicationContext();
        this.prefs = ctx.getSharedPreferences("jnai_app", Context.MODE_PRIVATE);
        try {
            BluetoothManager bm = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
            btAdapter = bm != null ? bm.getAdapter() : null;
        } catch (Throwable t) { Log.e(TAG, "bt init", t); }
    }
    public void setActivity(Activity a) { this.activity = a; }
    public void setWebView(WebViewRef w) { this.webRef = w; }
    private void webCall(String js) {
        try { if (webRef != null) webRef.eval(js); } catch (Throwable ignored) {}
    }

    // ================= 偏好存储 =================
    /** 云端代理配置：用户在设置页填写，源码不内置任何地址/密钥 */
    @JavascriptInterface public String getCloudConfig() {
        return "{\"base\":" + jsStr(prefs.getString("cloud_base", ""))
             + ",\"code\":" + jsStr(prefs.getString("cloud_code", "")) + "}";
    }
    @JavascriptInterface public void setCloudConfig(String base, String code) {
        String b = base == null ? "" : base.trim().replaceAll("/+$", "");
        String c = code == null ? "" : code.trim();
        prefs.edit().putString("cloud_base", b).putString("cloud_code", c).apply();
        Log.i(TAG, "cloud config saved, base=" + (b.isEmpty() ? "(none)" : b));
    }
    /** 拼出代理接口 URL；未配置返回空串 */
    private String cloudUrl(String path) {
        String base = prefs.getString("cloud_base", "").trim().replaceAll("/+$", "");
        if (base.isEmpty()) return "";
        String code = prefs.getString("cloud_code", "").trim();
        String q = path.contains("?") ? "&" : "?";
        return base + path + (code.isEmpty() ? "" : q + "sharecode=" + android.net.Uri.encode(code));
    }
    @JavascriptInterface public String getPref(String key) { return prefs.getString(key, ""); }
    @JavascriptInterface public void savePref(String key) { prefs.edit().putString(key, "1").apply(); }
    @JavascriptInterface public void setPref(String kv) {
        int i = kv.indexOf('=');
        if (i > 0) prefs.edit().putString(kv.substring(0, i), kv.substring(i + 1)).apply();
    }
    @JavascriptInterface public String getAiCache() { return prefs.getString("ai_cache", "{}"); }
    @JavascriptInterface public void setAiCache(String json) {
        if (json != null && json.length() < 400000) prefs.edit().putString("ai_cache", json).apply();
    }
    @JavascriptInterface public void saveDevice(String json) {
        // 保留 connectBt 写入的 MAC 地址，避免前端 JSON 覆盖后无法判断真实连接状态
        try {
            JSONObject o = new JSONObject(json);
            String addr = o.optString("address", "");
            if (addr.isEmpty()) {
                String old = prefs.getString("device", "");
                if (old.trim().startsWith("{")) {
                    try { addr = new JSONObject(old).optString("address", ""); } catch (Throwable ignored) {}
                } else {
                    String[] p = old.split("\\|", 2);
                    if (p.length > 1) addr = p[1].trim().replace("\"", "");
                }
                if (!addr.isEmpty()) o.put("address", addr);
            }
            prefs.edit().putString("device", o.toString()).apply();
        } catch (Throwable t) { prefs.edit().putString("device", json).apply(); }
    }
    @JavascriptInterface public void clearAll() { prefs.edit().clear().apply(); }
    @JavascriptInterface public void appExit() { android.os.Process.killProcess(android.os.Process.myPid()); }
    @JavascriptInterface public void requestPerms(final String action) {
        if (activity != null) main.post(new Runnable() { public void run() {
            try { ((MainActivity) activity).requestPerms(action); } catch (Throwable t) { Log.e(TAG, "reqPerms", t); }
        }});
    }
    @JavascriptInterface public String hasPerm(String action) {
        try {
            return activity != null && ((MainActivity) activity).hasPerms(action) ? "1" : "0";
        } catch (Throwable t) { return "0"; }
    }
    /** 权限申请结果回推给 JS，由 JS 重试刚才被权限阻塞的操作 */
    public void onPermsResult(String action, boolean granted) {
        String a = action == null ? "" : action;
        webCall("onPermsResult(" + jsStr(a) + "," + (granted ? "1" : "0") + ")");
    }
    @JavascriptInterface public void copyText(String text) {
        try {
            android.content.ClipboardManager cm = (android.content.ClipboardManager)
                    ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) cm.setPrimaryClip(android.content.ClipData.newPlainText("text", text));
        } catch (Throwable t) { Log.e(TAG, "copy", t); }
    }

    // ================= 蓝牙 =================
    private boolean hasBtPerm() {
        if (android.os.Build.VERSION.SDK_INT >= 31)
            return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_SCAN) == PackageManager.PERMISSION_GRANTED;
        return ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }
    private boolean hasBtConnect() {
        if (android.os.Build.VERSION.SDK_INT >= 31)
            return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        return true;
    }
    @JavascriptInterface public String startBtScan() {
        try {
            BluetoothManager bm2 = (BluetoothManager) ctx.getSystemService(Context.BLUETOOTH_SERVICE);
            if (bm2 != null && bm2.getAdapter() != null) btAdapter = bm2.getAdapter();
        } catch (Throwable ignored) {}
        if (btAdapter == null) return "unsupported";
        if (!hasBtPerm()) return "no-permission";
        foundDevices.clear();
        try {
            Set<BluetoothDevice> bonded = btAdapter.getBondedDevices();
            if (bonded != null) for (BluetoothDevice d : bonded) {
                foundDevices.put(d.getAddress(), safeName(d) + "|bonded|" + d.getAddress());
            }
        } catch (Throwable t) { Log.e(TAG, "bonded", t); }
        try {
            if (btReceiver == null) {
                btReceiver = new BroadcastReceiver() {
                    @Override public void onReceive(Context c, Intent intent) {
                        if (BluetoothDevice.ACTION_FOUND.equals(intent.getAction())) {
                            BluetoothDevice d = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                            if (d != null) foundDevices.put(d.getAddress(), safeName(d) + "|found|" + d.getAddress());
                        }
                    }
                };
                ctx.registerReceiver(btReceiver, new IntentFilter(BluetoothDevice.ACTION_FOUND));
            }
            if (btAdapter.isDiscovering()) btAdapter.cancelDiscovery();
            btAdapter.startDiscovery();
        } catch (Throwable t) { Log.e(TAG, "discovery", t); }
        try {
            if (android.os.Build.VERSION.SDK_INT >= 21) {
                if (leScanner == null) leScanner = btAdapter.getBluetoothLeScanner();
                if (leScanner != null && leCallback == null) {
                    leCallback = new ScanCallback() {
                        @Override public void onScanResult(int cbType, ScanResult r) {
                            BluetoothDevice d = r.getDevice();
                            if (d != null) foundDevices.put(d.getAddress(), safeName(d) + "|ble:" + r.getRssi() + "|" + d.getAddress());
                        }
                    };
                    leScanner.startScan(leCallback);
                }
            }
        } catch (Throwable t) { Log.e(TAG, "ble", t); }
        return "started";
    }
    private String safeName(BluetoothDevice d) {
        try { String n = d.getName(); return (n == null || n.trim().isEmpty()) ? "未知设备" : n; }
        catch (Throwable t) { return "未知设备"; }
    }
    @JavascriptInterface public String getBtDevices() {
        StringBuilder sb = new StringBuilder("[");
        boolean first = true;
        synchronized (foundDevices) {
            for (String v : foundDevices.values()) {
                String[] p = v.split("\\|", 3);
                if (!first) sb.append(","); first = false;
                sb.append("[").append(json(p.length>0?p[0]:"未知设备")).append(",")
                  .append(json(p.length>1?p[1]:"")).append(",").append(json(p.length>2?p[2]:"")).append("]");
            }
        }
        return sb.append("]").toString();
    }
    @JavascriptInterface public void stopBtScan() {
        try { if (btAdapter != null && btAdapter.isDiscovering()) btAdapter.cancelDiscovery(); } catch (Throwable ignored) {}
        try { if (leScanner != null && leCallback != null) leScanner.stopScan(leCallback); } catch (Throwable ignored) {}
    }
    @JavascriptInterface public String connectBt(String address) {
        if (!hasBtConnect()) return "no-permission";
        try {
            BluetoothDevice d = btAdapter.getRemoteDevice(address);
            boolean bonded = d.getBondState() == BluetoothDevice.BOND_BONDED;
            if (!bonded) { try { d.createBond(); } catch (Throwable ignored) {} }
            prefs.edit().putString("device", json(safeName(d)) + "|" + json(address)).apply();
            return "ok:" + safeName(d);
        } catch (Throwable t) { return "error:" + t.getMessage(); }
    }

    /** 蓝牙耳机是否真正连接：0 未连接，1 已连接（HEADSET/A2DP/SCO） */
    @JavascriptInterface public String btConnStatus() {
        try {
            if (btAdapter == null || !btAdapter.isEnabled()) return "0";
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am != null && am.isBluetoothScoOn()) return "1";
            int hs = btAdapter.getProfileConnectionState(BluetoothProfile.HEADSET);
            int a2dp = btAdapter.getProfileConnectionState(BluetoothProfile.A2DP);
            return (hs == BluetoothProfile.STATE_CONNECTED || a2dp == BluetoothProfile.STATE_CONNECTED) ? "1" : "0";
        } catch (Throwable t) { return "0"; }
    }
    // ================= 本地 ASR =================
    /** 本地 native 引擎只有 arm64 库，x86 模拟器上直接禁用，避免加载时 SIGSEGV */
    private boolean hasArm64() {
        String[] abis = android.os.Build.SUPPORTED_ABIS;
        return abis.length > 0 && "arm64-v8a".equals(abis[0]);
    }
    /** 本地 LLM 同时打包了 arm64 与 armeabi-v7a，覆盖 64 位与老 32 位设备 */
    private boolean hasLlmAbi() {
        String[] abis = android.os.Build.SUPPORTED_ABIS;
        return abis.length > 0 && ("arm64-v8a".equals(abis[0]) || "armeabi-v7a".equals(abis[0]));
    }
    private synchronized void ensureAsr() {
        if (asrInitTried) return;
        if (!hasArm64()) { asrError = "当前设备架构不支持本地 ASR"; return; }
        asrInitTried = true;
        new Thread(new Runnable() { public void run() {
            try {
                QnnConfig qnn = new QnnConfig("", "", "", false);
                OfflineModelConfig model = OfflineRecognizerKt.getOfflineModelConfig(0);
                // SenseVoice：中文识别质量显著优于 Paraformer int8，且自带标点/顺滑文本
                OfflineSenseVoiceModelConfig sv = new OfflineSenseVoiceModelConfig(
                        "model.int8.onnx", "zh", true, qnn);
                model.setSenseVoice(sv);
                model.setTokens("tokens.txt");
                model.setNumThreads(2); model.setDebug(false); model.setProvider("cpu");
                FeatureConfig feat = new FeatureConfig(16000, 80, 0.0f);
                HomophoneReplacerConfig hr = new HomophoneReplacerConfig("", "", "");
                OfflineCtcFstDecoderConfig ctc = new OfflineCtcFstDecoderConfig("", 0);
                OfflineRecognizerConfig cfg = new OfflineRecognizerConfig(
                        feat, model, hr, "greedy_search", 1, "", 0.0f, "", "", 0.0f, ctc);
                recognizer = new OfflineRecognizer(ctx.getAssets(), cfg);
                Log.i(TAG, "ASR ready");
            } catch (Throwable t) { asrError = String.valueOf(t); Log.e(TAG, "ASR init failed: " + t, t); }
        }}, "asr-init").start();
    }
    @JavascriptInterface public void initAsr() { ensureAsr(); }
    @JavascriptInterface public String asrStatus() {
        return recognizer != null ? "ready" : (asrError.isEmpty() ? "loading" : "error:" + asrError);
    }
    /** 识别 assets/test.wav（自检用） */
    @JavascriptInterface public String recognizeTest() {
        ensureAsr();
        for (int i=0; i<100 && recognizer==null; i++) { try { Thread.sleep(200); } catch (Exception ignored){} }
        if (recognizer == null) return "引擎加载失败:" + asrError;
        try {
            float[] s = decodeWav(readAsset("test.wav"));
            if (s == null) return "wav解析失败";
            return recognizeSamples(s);
        } catch (Throwable t) { return "识别失败:" + t; }
    }
    @JavascriptInterface public String transcribePath(String path) { return transcribeFile(new File(path)); }
    @JavascriptInterface public String listRecordings() {
        StringBuilder sb = new StringBuilder("[");
        try {
            File dir = new File(ctx.getFilesDir(), "recordings");
            File[] fs = dir.listFiles();
            if (fs != null) {
                Arrays.sort(fs, new Comparator<File>() {
                    public int compare(File a, File b) { return Long.compare(b.lastModified(), a.lastModified()); }
                });
                boolean first = true;
                for (File f : fs) { if (!first) sb.append(","); first = false; sb.append(json(f.getAbsolutePath())); }
            }
        } catch (Throwable t) { Log.e(TAG, "listRec", t); }
        return sb.append("]").toString();
    }

    // ================= 录音（AudioRecord → 标准 WAV） =================
    private boolean scoOn = false;
    private android.media.AudioFocusRequest focusRequest = null;
    private String activeAudioSource = "MIC";
    private void startBtSco(){
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            // 若 HFP 通话音频已连接（用户截图里的状态），不要再 setMode(MODE_IN_CALL)，
            // 那会打断系统已建立的通话路由，反而让 VOICE_COMMUNICATION 拿不到耳机麦。
            boolean hfpConnected = "1".equals(btConnStatus());
            if (!hfpConnected) am.setMode(AudioManager.MODE_IN_CALL);
            am.startBluetoothSco();
            am.setBluetoothScoOn(true);
            scoOn = true;
            Log.i(TAG, "startBtSco hfp=" + hfpConnected);
        } catch (Throwable t) { Log.w(TAG, "startBtSco", t); }
    }
    /** 请求音频焦点：耳机/蓝牙路由下不请求可能导致采集被系统压成静音 */
    private void requestRecordFocus(){
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            android.media.AudioManager.OnAudioFocusChangeListener l =
                    new android.media.AudioManager.OnAudioFocusChangeListener() {
                        public void onAudioFocusChange(int focusChange) {}
                    };
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                android.media.AudioFocusRequest af = new android.media.AudioFocusRequest.Builder(
                        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(
                        new android.media.AudioAttributes.Builder()
                                .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build()).setOnAudioFocusChangeListener(l).build();
                focusRequest = af;
                am.requestAudioFocus(af);
            } else {
                am.requestAudioFocus(l, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
            }
        } catch (Throwable t) { Log.w(TAG, "focus", t); }
    }
    private void abandonRecordFocus(){
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (focusRequest != null && android.os.Build.VERSION.SDK_INT >= 26) {
                am.abandonAudioFocusRequest(focusRequest);
            } else {
                am.abandonAudioFocus(null);
            }
            focusRequest = null;
        } catch (Throwable ignored) {}
    }
    private void stopBtSco(){
        try {
            if (!scoOn) return;
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) { am.setBluetoothScoOn(false); am.stopBluetoothSco(); am.setMode(AudioManager.MODE_NORMAL); }
            scoOn = false;
        } catch (Throwable t) { Log.w(TAG, "stopBtSco", t); }
    }
    /** 根据设置选择录音源；YJ012 已连接且选择眼镜麦克风时走蓝牙 SCO */
    private int recordingAudioSource(){
        String mode = prefs.getString("mic_mode", "glasses");
        if ("phone".equals(mode)) return MediaRecorder.AudioSource.MIC;
        if ("1".equals(btConnStatus())) {
            startBtSco();
            return MediaRecorder.AudioSource.VOICE_COMMUNICATION;
        }
        return MediaRecorder.AudioSource.MIC;
    }
    /** 按用户选择给出候选音频源：眼镜/蓝牙优先通信源，最后退回普通麦克风 */
    private int[] audioSourceCandidates(){
        if (!wantsGlassesMic()) return new int[]{MediaRecorder.AudioSource.MIC};
        // 用户明确选了眼镜/耳机麦克风：绝不回退手机 MIC。
        // 只走蓝牙通话链路；若 SCO 未连上，录音会明确失败并提示，而不是偷偷用手机麦。
        return new int[]{MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                MediaRecorder.AudioSource.VOICE_CALL};
    }
    /** 等待 SCO 真正连上（在后台线程调用，不阻塞 UI）。返回是否连上 */
    private boolean waitScoReady(int maxMs){
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return false;
            startBtSco(); // 发起请求
            long end = System.currentTimeMillis() + maxMs;
            while (System.currentTimeMillis() < end) {
                if (am.isBluetoothScoOn()) { Log.i(TAG, "SCO ready"); return true; }
                try { Thread.sleep(100); } catch (Throwable ignored) {}
            }
            Log.w(TAG, "SCO not ready after " + maxMs + "ms");
            return am.isBluetoothScoOn();
        } catch (Throwable t) { Log.w(TAG, "waitScoReady", t); return false; }
    }
    /** APP 内记录的眼镜连接状态（BLE/GATT 设备也可能走这里） */
    private boolean deviceConnected(){
        try {
            // 实际存储的 key 是 "device"（saveDevice / connectBt 都写它）
            String d = prefs.getString("device", "");
            if (d == null || d.trim().isEmpty() || "0".equals(d) || "null".equals(d)) return false;
            // 只要记录过设备（名字或 MAC）就认为有配对眼镜
            return d.contains("YJ") || d.contains(" glasses") || d.contains("眼镜")
                    || d.contains("address") || d.matches("(?s).*[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}.*");
        } catch (Throwable t) { return false; }
    }
    /** 用户是否明确要求用眼镜/蓝牙麦克风 */
    private boolean wantsGlassesMic(){
        return !"phone".equals(prefs.getString("mic_mode", "glasses"));
    }
    private String sourceName(int src){
        if (src == MediaRecorder.AudioSource.VOICE_COMMUNICATION) return "VOICE_COMMUNICATION";
        if (src == MediaRecorder.AudioSource.VOICE_CALL) return "VOICE_CALL";
        if (src == MediaRecorder.AudioSource.MIC) return "MIC";
        return "SRC" + src;
    }
    @JavascriptInterface public String micStatus(){
        String mode = prefs.getString("mic_mode", "glasses");
        boolean bt = "1".equals(btConnStatus());
        String base = "phone".equals(mode) ? "phone" : (bt ? "glasses" : "phone-fallback");
        return base + "|" + (recording ? activeAudioSource : "idle");
    }
    @JavascriptInterface public void startRecord() {
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            recError = "无录音权限"; return;
        }
        int minBuf = android.media.AudioRecord.getMinBufferSize(REC_RATE,
                android.media.AudioFormat.CHANNEL_IN_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT);
        if (minBuf <= 0) { recError = "麦克风不可用(minBuf=" + minBuf + ")"; return; }
        final int bufSize = Math.max(minBuf, REC_RATE);
        // 立即置位，JS 侧秒表/声波不受 SCO 等待影响
        pcmBuf = new ByteArrayOutputStream();
        recording = true; recError = "";
        recStart = System.currentTimeMillis();
        liveChunkOffset = 0; lastMappedSpeaker = -1;
        rawSpeakerOrder.clear(); rawSpeakersSeen.clear(); rawSpeakerMs.clear(); lastDiarizeMs = 0;
        ensureDiarizer();
        requestRecordFocus();
        // SCO 连接等待 + AudioRecord 创建全部放到后台线程，不阻塞 WebView UI
        new Thread(new Runnable() { public void run() {
            try {
                if (wantsGlassesMic()) {
                    // 只发起 SCO 请求，不再用 isBluetoothScoOn() 做硬性拦截：
                    // 很多机型（如 HOLME Fit 2）HFP 通话音频已连接，但 isBluetoothScoOn() 仍返回 false，
                    // 导致早上能用的版本被这个检查挡死。VOICE_COMMUNICATION 在 HFP 已连接时自然走耳机麦。
                    startBtSco();
                    Log.i(TAG, "glasses mic SCO requested, hfp=" + btConnStatus());
                }
                if (!recording) return; // 用户已停止
                // 选了耳机麦：候选源只含蓝牙通话源，不含手机 MIC
                int[] sources = audioSourceCandidates();
                audioRecord = null;
                StringBuilder tried = new StringBuilder();
                for (int src : sources) {
                    try {
                        android.media.AudioRecord cand = new android.media.AudioRecord(src, REC_RATE,
                                android.media.AudioFormat.CHANNEL_IN_MONO,
                                android.media.AudioFormat.ENCODING_PCM_16BIT, bufSize);
                        tried.append(sourceName(src)).append(cand.getState() == android.media.AudioRecord.STATE_INITIALIZED ? "(ok)" : "(fail)").append(" ");
                        if (cand.getState() == android.media.AudioRecord.STATE_INITIALIZED) {
                            audioRecord = cand; activeAudioSource = sourceName(src); break;
                        }
                        cand.release();
                    } catch (Throwable t) { tried.append(sourceName(src)).append("(err) "); }
                }
                Log.i(TAG, "audio source: " + activeAudioSource + " tried=" + tried);
                if (audioRecord == null) {
                    recError = "录音器初始化失败:" + tried;
                    recording = false;
                    return;
                }
                audioRecord.startRecording();
                final int bsz = bufSize;
                recThread = new Thread(new Runnable() { public void run() {
                    byte[] buf = new byte[bsz];
                    long lastLevelAt = 0;
                    java.io.ByteArrayOutputStream streamFeed = new java.io.ByteArrayOutputStream();
                    long lastStreamAt = 0;
                    try {
                        while (recording && audioRecord != null) {
                            int n = audioRecord.read(buf, 0, bsz);
                            if (n > 0) {
                                synchronized (pcmBuf) { pcmBuf.write(buf, 0, n); }
                                // 云端流式识别：每 ~0.4s 推送一段 PCM16 给 JS（仅当开关打开）
                                if (cloudStreamOn) {
                                    synchronized (streamFeed) { streamFeed.write(buf, 0, n); }
                                    long st = System.currentTimeMillis();
                                    if (st - lastStreamAt >= 400 && streamFeed.size() >= 6400) {
                                        lastStreamAt = st;
                                        final byte[] feed;
                                        synchronized (streamFeed) {
                                            feed = streamFeed.toByteArray(); streamFeed.reset();
                                        }
                                        final String b64 = Base64.encodeToString(feed, Base64.NO_WRAP);
                                        main.post(new Runnable() { public void run() {
                                            webCall("onPcmChunk(\"" + b64 + "\")");
                                        }});
                                    }
                                }
                                long now = System.currentTimeMillis();
                                if (now - lastLevelAt >= 90) {
                                    lastLevelAt = now;
                                    long sum = 0; int c = 0;
                                    for (int i = 0; i + 1 < n; i += 4) {
                                        int v = (short) le16(buf, i);
                                        sum += (long) v * v; c++;
                                    }
                                    final int level = c > 0 ? Math.min(100,
                                            (int) (Math.sqrt(sum / c) / 0.35 * 100)) : 0;
                                    main.post(new Runnable() { public void run() {
                                        webCall("onRecLevel(" + level + ")");
                                    }});
                                }
                            }
                            else if (n < 0) { Log.e(TAG, "AudioRecord read=" + n); break; }
                        }
                    } catch (Throwable t) { Log.e(TAG, "rec thread", t); }
                    finally {
                        main.post(new Runnable() { public void run() { webCall("onRecLevel(0)"); }});
                    }
                }}, "audio-record");
                recThread.start();
                Log.i(TAG, "AudioRecord started rate=" + REC_RATE + " buf=" + bsz + " src=" + activeAudioSource);
            } catch (Throwable t) { recError = "启动异常:" + t; Log.e(TAG, "startRecord bg", t); }
        }}, "audio-prep").start();
    }
    /** AudioRecord 无数据时切换到 MediaRecorder，保证至少能保存和播放原音 */
    @JavascriptInterface public String switchToMediaRecorder() {
        if (!recording) return "error:未录音";
        if (usingMediaRecorder) return "ok:already";
        try {
            recording = false;
            liveAsrOn = false; liveChunkOn = false;
            try { if (recThread != null) { recThread.join(800); recThread = null; } } catch (Throwable ignored) {}
            try { audioRecord.stop(); } catch (Throwable ignored) {}
            try { audioRecord.release(); } catch (Throwable ignored) {}
            audioRecord = null;
            File dir = new File(ctx.getFilesDir(), "recordings");
            if (!dir.exists()) dir.mkdirs();
            mrFile = new File(dir, "rec_" + System.currentTimeMillis() + ".m4a");
            MediaRecorder mr = new MediaRecorder();
            mr.setAudioSource(recordingAudioSource());
            mr.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            mr.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            mr.setAudioEncodingBitRate(64000);
            mr.setAudioSamplingRate(16000);
            mr.setOutputFile(mrFile.getAbsolutePath());
            mr.prepare(); mr.start();
            mediaRecorder = mr;
            usingMediaRecorder = true;
            recording = true;
            recStart = System.currentTimeMillis();
            recError = "";
            return "ok:mediarecorder";
        } catch (Throwable t) {
            recError = "MediaRecorder切换失败:" + t;
            return "error:" + recError;
        }
    }
    /** 录音诊断：把 Android 17 上可能失败的点都吐出来 */
    @JavascriptInterface public String recDiag() {
        StringBuilder sb = new StringBuilder();
        int bytes = 0;
        if (pcmBuf != null) { synchronized (pcmBuf) { bytes = pcmBuf.size(); } }
        sb.append("recording=").append(recording).append(" bytes=").append(bytes)
          .append(" recError=").append(recError.isEmpty() ? "(none)" : recError).append('\n');
        sb.append("audioRecord=").append(audioRecord == null ? "null" : audioRecord.getState()).append('\n');
        File dir = new File(ctx.getFilesDir(), "recordings");
        sb.append("recDir=").append(dir.getAbsolutePath()).append(" exists=").append(dir.exists()).append(" free=").append(dir.getFreeSpace()).append('\n');
        if (recFile != null) sb.append("lastRec=").append(recFile.getAbsolutePath()).append(" exists=").append(recFile.exists())
                .append(" size=").append(recFile.exists() ? recFile.length() : 0).append('\n');
        File nf = notesFile();
        sb.append("notes=").append(nf.exists() ? nf.length() : -1).append(" bytes\n");
        sb.append("micPerm=").append(ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED).append('\n');
        return sb.toString();
    }
    @JavascriptInterface public String recStatus() {
        if (!recError.isEmpty()) return "error:" + recError;
        int bytes = 0;
        if (pcmBuf != null) { synchronized (pcmBuf) { bytes = pcmBuf.size(); } }
        return (recording ? "recording," : "idle,") + "bytes=" + bytes;
    }

    /** 手记/原音诊断：直接把 notes.json 与录音目录状态吐出来 */
    @JavascriptInterface public String noteDebug() {
        StringBuilder sb = new StringBuilder();
        try {
            File nf = notesFile();
            sb.append("notesFile=").append(nf.getAbsolutePath()).append(" exists=").append(nf.exists()).append('\n');
            if (nf.exists()) {
                String raw = new String(readFile(nf), "UTF-8");
                sb.append("notesRaw=").append(raw.length() > 1600 ? raw.substring(0, 1600) : raw).append('\n');
            String parsed = getNotes();
            sb.append("getNotes=").append(parsed.length() > 1200 ? parsed.substring(0, 1200) : parsed).append('\n');
            }
            File dir = new File(ctx.getFilesDir(), "recordings");
            sb.append("recDir=").append(dir.getAbsolutePath()).append(" exists=").append(dir.exists()).append('\n');
            File[] fs = dir.listFiles();
            if (fs != null) {
                Arrays.sort(fs, new Comparator<File>() { public int compare(File a, File b) { return Long.compare(b.lastModified(), a.lastModified()); } });
                for (int i = 0; i < Math.min(8, fs.length); i++)
                    sb.append("rec=").append(fs[i].getName()).append(" size=").append(fs[i].length()).append('\n');
            }
        } catch (Throwable t) { sb.append("ERROR:").append(t).append('\n'); }
        return sb.toString();
    }
    /** 存储自检：写一个小文件再读回，确认本地存储可用 */
    @JavascriptInterface public String testStorage() {
        try {
            File dir = ctx.getFilesDir();
            File f = new File(dir, "_storage_test.txt");
            writeFile(f, "ok-中文".getBytes("UTF-8"));
            String back = new String(readFile(f), "UTF-8");
            boolean notesWritable = new File(dir, "notes.json").getParentFile().canWrite();
            return "dir=" + dir.getAbsolutePath() + " readBack=" + back
                    + " writable=" + notesWritable + " free=" + dir.getFreeSpace();
        } catch (Throwable t) { return "FAILED:" + t; }
    }

    /** 开启边说边识别：每 1.5 秒把当前音频快照识别一次，回调 onLiveAsr(text) */
    @JavascriptInterface public void startLiveAsr() {
        if (!recording) { Log.w(TAG, "startLiveAsr: not recording"); return; }
        if (liveAsrOn) return;
        liveAsrOn = true;
        liveThread = new Thread(new Runnable() { public void run() {
            int tick = 0;
            if (recognizer == null) ensureAsr();
            while (liveAsrOn && recording) {
                try { Thread.sleep(2000); } catch (InterruptedException e) { break; }
                if (!liveAsrOn || !recording) break;
                tick++;
                byte[] snap;
                synchronized (pcmBuf) { snap = pcmBuf.toByteArray(); }
                if (snap.length < 16000) continue; // 不足 0.5 秒
                final String text;
                try {
                    if (recognizer == null) continue;
                    float[] samples = decodePcm(snap);
                    OfflineStream stream = recognizer.createStream();
                    stream.acceptWaveform(samples, 16000);
                    recognizer.decode(stream);
                    text = trim(recognizer.getResult(stream).getText());
                } catch (Throwable t) { Log.e(TAG, "liveAsr", t); continue; }
                if (text.isEmpty()) continue;
                final int n = tick;
                // 每三轮做一次说话人判断，映射到本次录音稳定的 S01/S02
                final int sp = (tick % 3 == 0) ? mappedSpeakerFromRecent() : lastMappedSpeaker;
                main.post(new Runnable() { public void run() {
                    webCall("onLiveAsr(" + jsStr(text) + "," + n + "," + sp + ")");
                }});
            }
        }}, "live-asr");
        liveThread.start();
    }
    @JavascriptInterface public void stopLiveAsr() {
        liveAsrOn = false;
        liveThread = null;
    }
    /** 手记专用：分块增量识别，只识别新增音频，避免长录音越跑越卡 */
    @JavascriptInterface public void startLiveAsrChunk() {
        if (!recording || liveChunkOn) return;
        liveChunkOn = true;
        liveChunkThread = new Thread(new Runnable() { public void run() {
            int tick = 0;
            int noEngine = 0;
            // 引擎没就绪时主动加载，避免前几十秒一直 continue 导致“实时不出字”
            if (recognizer == null) ensureAsr();
            while (liveChunkOn && recording) {
                // 小声实时：1.5 秒出一次结果，短录音也能及时出字
                try { Thread.sleep(1500); } catch (InterruptedException e) { break; }
                if (!liveChunkOn || !recording) break;
                if (recognizer == null) {
                    if (noEngine++ == 0) ensureAsr();
                    continue;
                }
                tick++;
                final String text;
                byte[] chunk;
                synchronized (pcmBuf) {
                    byte[] all = pcmBuf.toByteArray();
                    if (all.length <= liveChunkOffset) continue;
                    int start = liveChunkOffset;
                    int maxBack = REC_RATE * 12 * 2; // 单块最多 12 秒，非重叠推进
                    if (all.length - start > maxBack) start = all.length - maxBack;
                    chunk = Arrays.copyOfRange(all, start, all.length);
                    liveChunkOffset = all.length;
                }
                if (chunk.length < REC_RATE) { liveChunkOffset -= chunk.length; continue; }
                try {
                    if (recognizer == null) continue;
                    float[] samples = decodePcm(chunk);
                    if (!hasVoice(samples)) continue; // 静音/噪声块不识别，避免幻觉重复
                    OfflineStream stream = recognizer.createStream();
                    stream.acceptWaveform(samples, REC_RATE);
                    recognizer.decode(stream);
                    text = trim(recognizer.getResult(stream).getText());
                } catch (Throwable t) { Log.e(TAG, "liveChunk", t); continue; }
                if (text.isEmpty()) continue;
                // 说话人检测很重，每 6 轮（约 18 秒）做一次，其余沿用上次结果
                final int sp = (tick % 6 == 0) ? mappedSpeakerFromRecent() : lastMappedSpeaker;
                main.post(new Runnable() { public void run() {
                    webCall("onLiveAsrChunk(" + jsStr(text) + "," + sp + ")");
                }});
            }
        }}, "live-chunk");
        liveChunkThread.start();
    }
    @JavascriptInterface public void stopLiveAsrChunk() { liveChunkOn = false; liveChunkThread = null; }
    /** 云端流式识别开关：打开后录音 PCM 会以 base64 推给 JS 走 WebSocket */
    @JavascriptInterface public void setCloudStream(String on) {
        cloudStreamOn = "on".equals(on) || "1".equals(on) || "true".equals(on);
        prefs.edit().putString("cloud_stream", cloudStreamOn ? "on" : "off").apply();
        Log.i(TAG, "cloudStream=" + cloudStreamOn);
    }
    @JavascriptInterface public String cloudStreamStatus() {
        // 启动时恢复上次选择
        if (!prefs.getString("cloud_stream", "").isEmpty())
            cloudStreamOn = "on".equals(prefs.getString("cloud_stream", "off"));
        return cloudStreamOn ? "on" : "off";
    }



    /** 从裸 PCM 转 float 采样（16bit LE mono 16k） */
    private float[] decodePcm(byte[] pcm) {
        int total = pcm.length / 2;
        float[] out = new float[total];
        for (int i = 0; i < total; i++)
            out[i] = (short) le16(pcm, i * 2) / 32768.0f;
        return out;
    }
    /** 简单能量门限：低于阈值的块直接跳过，避免 Paraformer 在静音上幻觉出重复字 */
    private boolean hasVoice(float[] s){
        if (s == null || s.length == 0) return false;
        double sum = 0;
        for (int i = 0; i < s.length; i++) sum += s[i] * s[i];
        // 0.008 对耳机/小声说话过高，小声常被整块丢弃 → 实时不出字
        return Math.sqrt(sum / s.length) > 0.0018;
    }
    private String trim(String s) {
        if (s == null) return "";
        // SenseVoice 会输出 <|zh|><|NEUTRAL|> 之类的标签，清理掉
        String t = s.replaceAll("<\\|[^|]+\\|>", "").replaceAll("\\s+", " ").trim();
        return t;
    }
    private String jsStr(String s) {
        if (s == null) return "\"\"";
        StringBuilder b = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c == '"') b.append("\\\"");
            else if (c == '\\') b.append("\\\\");
            else if (c == '\n') b.append("\\n");
            else if (c < 0x20) continue;
            else b.append(c);
        }
        return b.append("\"").toString();
    }

    @JavascriptInterface public String stopRecord() {
        String text = stopAndTranscribe();
        long ms = System.currentTimeMillis() - recStart;
        if (!text.isEmpty() && text.indexOf('（') != 0)
            saveNote("录音手记", ms, text, recFile == null ? "" : recFile.getAbsolutePath());
        return text;
    }
    /** 手记专用：立即停录并保存原音+实时转写文字，一步写完整条手记，不依赖二次回填 */
    @JavascriptInterface public String stopRecordFast() { return stopRecordFastWithText(""); }
    @JavascriptInterface public String stopRecordFastWithText(String text) {
        if (!recording && audioRecord == null) return recError.isEmpty() ? "（未开始录音）" : "（" + recError + "）";
        long ms = System.currentTimeMillis() - recStart;
        String path = stopAndSaveOnly();
        if (path.startsWith("（")) return path;
        saveNote("录音手记", ms, text == null ? "" : text, path);
        return "ok:" + path;
    }
    @JavascriptInterface public String stopRecordTranslate() { return stopAndTranscribe(); }

    private String stopAndTranscribe() {
        String path = stopAndSaveOnly();
        if (path.startsWith("（")) return path;
        if (path.endsWith(".m4a")) return "（已切换兼容录音模式，原音已保存，但本模式不支持实时转写）";
        String text = transcribeFile(recFile);
        return text.isEmpty() ? "（未识别到语音，请靠近麦克风重试）" : text;
    }
    /** 停止采集并写 WAV，不做识别；返回录音路径或错误信息 */
    private String stopAndSaveOnly() {
        if (!recording && audioRecord == null && mediaRecorder == null) {
            stopBtSco();
            return recError.isEmpty() ? "（未开始录音）" : "（" + recError + "）";
        }
        stopBtSco();
        try { if (pcmBuf != null && pcmBuf.size() > 0) synchronized (pcmBuf) { lastPcmSnapshot = pcmBuf.toByteArray(); } } catch (Throwable ignored) {}
        if (usingMediaRecorder && mediaRecorder != null) {
            try { mediaRecorder.stop(); } catch (Throwable ignored) {}
            try { mediaRecorder.release(); } catch (Throwable ignored) {}
            mediaRecorder = null;
            usingMediaRecorder = false;
            recording = false;
            return mrFile == null ? "（MediaRecorder 文件缺失）" : mrFile.getAbsolutePath();
        }
        recording = false;
        liveAsrOn = false; liveThread = null;
        liveChunkOn = false; liveChunkThread = null;
        try { if (recThread != null) { recThread.join(1000); recThread = null; } } catch (Throwable ignored) {}
        try { audioRecord.stop(); } catch (Throwable ignored) {}
        try { audioRecord.release(); } catch (Throwable ignored) {}
        audioRecord = null;
        byte[] pcm;
        synchronized (pcmBuf) { pcm = pcmBuf.toByteArray(); }
        if (pcm.length < 3200) return "（录音太短或未采集到声音，" + pcm.length + " 字节）";
        try {
            File dir = new File(ctx.getFilesDir(), "recordings");
            if (!dir.exists()) dir.mkdirs();
            recFile = new File(dir, "rec_" + System.currentTimeMillis() + ".wav");
            writeWav(recFile, pcm, REC_RATE, 1, 16);
        } catch (Throwable t) { return "（保存录音失败：" + t + "）"; }
        return recFile.getAbsolutePath();
    }

    /** 写标准 44 字节 WAV 头 + PCM */
    private void writeWav(File f, byte[] pcm, int rate, int channels, int bits) throws IOException {
        int dataLen = pcm.length;
        int byteRate = rate * channels * bits / 8;
        int blockAlign = channels * bits / 8;
        FileOutputStream out = new FileOutputStream(f);
        out.write("RIFF".getBytes("US-ASCII"));   writeLE32(out, 36 + dataLen);
        out.write("WAVE".getBytes("US-ASCII"));
        out.write("fmt ".getBytes("US-ASCII"));   writeLE32(out, 16);
        writeLE16(out, 1); writeLE16(out, channels);
        writeLE32(out, rate); writeLE32(out, byteRate);
        writeLE16(out, blockAlign); writeLE16(out, bits);
        out.write("data".getBytes("US-ASCII"));   writeLE32(out, dataLen);
        out.write(pcm);
        out.flush(); out.close();
    }

    private String transcribeFile(File f) {
        if (recognizer == null) ensureAsr();
        for (int i=0; i<100 && recognizer==null; i++) { try { Thread.sleep(200); } catch (Exception ignored){} }
        if (recognizer == null) return "（识别引擎加载失败：" + asrError + "）";
        if (f == null || !f.exists()) return "（录音文件不存在）";
        try {
            float[] s = decodeWav(readFile(f));
            if (s == null) return "（音频格式无法解析，请确认使用 WAV）";
            if (s.length < 1600) return "（录音太短，未识别到语音）";
            return recognizeSamples(s);
        } catch (Throwable t) { Log.e(TAG, "transcribe", t); return "（识别出错：" + t + "）"; }
    }
    // ================= 手记持久化 =================
    private File notesFile() { return new File(ctx.getFilesDir(), "notes.json"); }

    // ================= 说话人分离（自动角色 S01/S02） =================
    private OfflineSpeakerDiarization diarizer = null;
    private SpeakerEmbeddingExtractor speakerExtractor = null;
    private boolean speakerExtractTried = false;
    private boolean diarizeTried = false;
    private volatile boolean diarizeFailed = false;   // 模型不可用（缺文件/初始化失败）
    private volatile boolean diarizeBroken = false;   // 分段调用超时或异常，本进程内不再尝试，直接整段识别
    @JavascriptInterface public String diarizeStatus() {
        if (diarizer != null) return "ready";
        return diarizeTried ? "unavailable" : "loading";
    }
    @JavascriptInterface public void resetDiarizer() {
        diarizer = null; diarizeTried = false; diarizeFailed = false; diarizeBroken = false;
        rawSpeakerOrder.clear(); rawSpeakersSeen.clear(); rawSpeakerMs.clear(); lastMappedSpeaker = -1; lastDiarizeMs = 0;
    }
    private synchronized void ensureExtractor() {
        if (speakerExtractTried) return;
        speakerExtractTried = true;
        new Thread(new Runnable() { public void run() {
            try {
                SpeakerEmbeddingExtractorConfig cfg =
                        new SpeakerEmbeddingExtractorConfig("diarize/embedding.onnx", 1, false, "cpu");
                speakerExtractor = new SpeakerEmbeddingExtractor(ctx.getAssets(), cfg);
                Log.i(TAG, "SpeakerEmbeddingExtractor ready");
            } catch (Throwable t) { Log.w(TAG, "extractor unavailable: " + t); }
        }}, "speaker-extractor").start();
    }
    private float[] embeddingFromPcm(byte[] pcm) {
        ensureExtractor();
        for (int i = 0; i < 30 && speakerExtractor == null; i++) {
            try { Thread.sleep(100); } catch (Throwable ignored) {}
        }
        if (speakerExtractor == null || pcm == null) return null;
        try {
            float[] s = decodePcm(pcm);
            if (s == null || s.length < REC_RATE) return null;
            OnlineStream st = speakerExtractor.createStream();
            st.acceptWaveform(s, REC_RATE);
            if (!speakerExtractor.isReady(st)) return null;
            return speakerExtractor.compute(st);
        } catch (Throwable t) { Log.w(TAG, "embedding", t); return null; }
    }
    private String embeddingToString(float[] e) {
        if (e == null || e.length == 0) return "";
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < e.length; i++) { if (i > 0) b.append(','); b.append(String.format(java.util.Locale.US, "%.6f", e[i])); }
        return b.toString();
    }
    private float[] stringToEmbedding(String s) {
        if (s == null || s.trim().isEmpty()) return null;
        String[] p = s.split(",");
        float[] e = new float[p.length];
        try { for (int i = 0; i < p.length; i++) e[i] = Float.parseFloat(p[i].trim()); }
        catch (Throwable t) { return null; }
        return e;
    }
    private double cosine(float[] a, float[] b) {
        if (a == null || b == null || a.length != b.length) return -1;
        double dot = 0, na = 0, nb = 0;
        for (int i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
        if (na <= 0 || nb <= 0) return -1;
        return dot / Math.sqrt(na * nb);
    }
    private int matchVoiceprint(float[] emb) {
        if ("off".equals(prefs.getString("voice_auto", "on"))) return -1;
        double best = 0.55; int bestSlot = -1;
        for (int i = 0; i < 4; i++) {
            float[] saved = stringToEmbedding(prefs.getString("voiceprint_" + i, ""));
            double sim = cosine(emb, saved);
            if (sim > best) { best = sim; bestSlot = i; }
        }
        return bestSlot;
    }
    @JavascriptInterface public String enrollVoiceprint(String slotArg) {
        try {
            int slot = Integer.parseInt(slotArg);
            byte[] pcm = null;
            synchronized (pcmBuf) { if (recording && pcmBuf.size() > 0) pcm = pcmBuf.toByteArray(); }
            if (pcm == null && recFile != null && recFile.exists()) pcm = readFile(recFile);
            if (recFile != null && recFile.exists() && recFile.getAbsolutePath().toLowerCase().endsWith(".wav"))
                pcm = decodeWavToPcm(readFile(recFile));
            float[] emb = embeddingFromPcm(pcm);
            if (emb == null) return "error:音色提取失败，请确保最近录音是 WAV 且只有一位说话人";
            prefs.edit().putString("voiceprint_" + slot, embeddingToString(emb)).apply();
            return "ok:已录入音色";
        } catch (Throwable t) { return "error:" + t; }
    }
    @JavascriptInterface public String clearVoiceprint(String slotArg) {
        try {
            prefs.edit().remove("voiceprint_" + Integer.parseInt(slotArg)).apply();
            return "ok:已清除";
        } catch (Throwable t) { return "error:" + t; }
    }
    private byte[] decodeWavToPcm(byte[] wav) {
        float[] s = decodeWav(wav);
        if (s == null) return null;
        byte[] out = new byte[s.length * 2];
        for (int i = 0; i < s.length; i++) {
            short v = (short)(Math.max(-1f, Math.min(1f, s[i])) * 32767);
            out[i*2] = (byte)(v & 0xff); out[i*2+1] = (byte)((v >> 8) & 0xff);
        }
        return out;
    }
    private synchronized void ensureDiarizer() {
        if (diarizeTried) return;
        if (!hasArm64()) { diarizeTried = true; return; }
        diarizeTried = true;
        new Thread(new Runnable() { public void run() {
            try {
                // assets 中需有 diarize/segmentation.onnx 与 diarize/embedding.onnx
                ctx.getAssets().open("diarize/segmentation.onnx").close();
                ctx.getAssets().open("diarize/embedding.onnx").close();
                OfflineSpeakerSegmentationPyannoteModelConfig pyannote =
                        new OfflineSpeakerSegmentationPyannoteModelConfig("diarize/segmentation.onnx", 0.0f);
                OfflineSpeakerSegmentationModelConfig seg =
                        new OfflineSpeakerSegmentationModelConfig(pyannote, 1, false, "cpu");
                SpeakerEmbeddingExtractorConfig emb =
                        new SpeakerEmbeddingExtractorConfig("diarize/embedding.onnx", 1, false, "cpu");
                String sens = prefs.getString("speaker_sens", "标准");
                float threshold = "高".equals(sens) ? 0.35f : "低".equals(sens) ? 0.65f : 0.5f;
                FastClusteringConfig cluster = new FastClusteringConfig(4, threshold, false);
                OfflineSpeakerDiarizationConfig cfg =
                        new OfflineSpeakerDiarizationConfig(seg, emb, cluster, 0.35f, 0.35f);
                diarizer = new OfflineSpeakerDiarization(ctx.getAssets(), cfg);
                Log.i(TAG, "Diarizer ready");
            } catch (Throwable t) { diarizeFailed = true; Log.w(TAG, "Diarizer unavailable: " + t); }
        }}, "diarizer-init").start();
    }
    /** 对当前录音做说话人分离，返回 [[startSec,endSec,speakerIdx],...] */
    @JavascriptInterface public void diarizeLastRecordingAsync() {
        new Thread(new Runnable() { public void run() {
            final String raw = diarizeLastRecording();
            main.post(new Runnable() { public void run() {
                webCall("onDiarizeResult(" + jsStr(raw) + ")");
            }});
        }}, "diarize-run").start();
    }
    @JavascriptInterface public String diarizeLastRecording() {
        ensureDiarizer();
        for (int i = 0; i < 20 && diarizer == null && diarizeTried; i++) {
            try { Thread.sleep(200); } catch (Exception ignored) {}
        }
        if (diarizer == null) return "[]";
        if (recFile == null || !recFile.exists()) return "[]";
        try {
            byte[] data = readFile(recFile);
            float[] samples = decodeWav(data);
            if (samples == null) return "[]";
            int max = REC_RATE * 180; // 最多分析最近 180 秒，避免长录音卡死
            if (samples.length > max) samples = Arrays.copyOfRange(samples, samples.length - max, samples.length);
            OfflineSpeakerDiarizationSegment[] segs = diarizer.process(samples);
            StringBuilder sb = new StringBuilder("[");
            boolean first = true;
            for (OfflineSpeakerDiarizationSegment s : segs) {
                if (!first) sb.append(","); first = false;
                sb.append("[").append(String.format(java.util.Locale.US, "%.2f", s.getStart()))
                  .append(",").append(String.format(java.util.Locale.US, "%.2f", s.getEnd()))
                  .append(",").append(s.getSpeaker()).append("]");
            }
            return sb.append("]").toString();
        } catch (Throwable t) { Log.e(TAG, "diarize", t); return "[]"; }
    }
    /** 对最近约 4 秒音频做说话人判断，返回 0/1，不可用返回 -1 */
    private int speakerFromPcm(byte[] pcm) {
        if (diarizer == null || pcm == null) return -1;
        try {
            int take = Math.min(pcm.length, REC_RATE * 4 * 2);
            byte[] chunk = Arrays.copyOfRange(pcm, pcm.length - take, pcm.length);
            float[] s = decodePcm(chunk);
            if (s == null || s.length < REC_RATE) return -1;
            OfflineSpeakerDiarizationSegment[] segs = diarizer.process(s);
            if (segs == null || segs.length == 0) return -1;
            return segs[segs.length - 1].getSpeaker();
        } catch (Throwable t) { Log.w(TAG, "speakerFromPcm", t); return -1; }
    }
    /** 说话人编号映射：累计多次识别到的原始说话人，避免两人在不同时间段被当成同一人 */
    private int mappedSpeakerFromRecent() {
        if ("off".equals(prefs.getString("diarize_on", "on"))) return lastMappedSpeaker;
        if (diarizer == null || pcmBuf == null) return lastMappedSpeaker;
        long now = System.currentTimeMillis();
        if (now - lastDiarizeMs < 4000 && lastMappedSpeaker >= 0) return lastMappedSpeaker;
        try {
            byte[] all;
            synchronized (pcmBuf) { all = pcmBuf.toByteArray(); }
            int take = Math.min(all.length, REC_RATE * 8 * 2); // 至少覆盖 8 秒，提升两人同时出现的概率
            if (take < REC_RATE * 2) return lastMappedSpeaker;
            byte[] chunk = Arrays.copyOfRange(all, all.length - take, all.length);
            float[] s = decodePcm(chunk);
            if (s == null) return lastMappedSpeaker;
            OfflineSpeakerDiarizationSegment[] segs = diarizer.process(s);
            if (segs == null || segs.length == 0) return lastMappedSpeaker;
            int raw = segs[segs.length - 1].getSpeaker();
            OfflineSpeakerDiarizationSegment lastSeg = segs[segs.length - 1];
            int ss = Math.max(0, (int)(lastSeg.getStart() * REC_RATE) * 2);
            int se = Math.min(chunk.length, (int)(lastSeg.getEnd() * REC_RATE) * 2);
            if (se - ss < REC_RATE) { ss = Math.max(0, chunk.length - REC_RATE * 3 * 2); se = chunk.length; }
            int vp = matchVoiceprint(embeddingFromPcm(Arrays.copyOfRange(chunk, ss, se)));
            for (OfflineSpeakerDiarizationSegment sg : segs) {
                int id = sg.getSpeaker();
                if (!rawSpeakerOrder.contains(id) && rawSpeakerOrder.size() < 4) rawSpeakerOrder.add(id);
                rawSpeakersSeen.add(id);
                long ms = (long)((sg.getEnd() - sg.getStart()) * 1000);
                Long old = rawSpeakerMs.get(id);
                rawSpeakerMs.put(id, (old == null ? 0 : old) + Math.max(0, ms));
            }
            int mapped = vp >= 0 ? vp : rawSpeakerOrder.indexOf(raw);
            if (mapped < 0) mapped = 0;
            lastMappedSpeaker = mapped;
            lastDiarizeMs = now;
            return mapped;
        } catch (Throwable t) { Log.w(TAG, "mappedSpeaker", t); return lastMappedSpeaker; }
    }

    // ================= 翻译历史（持久化，防止页面重绘丢失） =================
    private File transFile() { return new File(ctx.getFilesDir(), "translations.json"); }
    /** JSON: [{"ts":...,"role":"我","src":"...","dst":"..."}] */
    @JavascriptInterface public String getTranslations() {
        try {
            File f = transFile();
            if (f.exists() && f.length() > 0) return new String(readFile(f), "UTF-8");
        } catch (Throwable t) { Log.e(TAG, "getTranslations", t); }
        return "[]";
    }
    /** JS 单参数包装：role|src|dst */
    @JavascriptInterface public void saveTrans(String arg) {
        String[] p = arg.split("\\|", 3);
        if (p.length == 3) saveTranslation(p[0], p[1], p[2]);
    }
    @JavascriptInterface public void saveTranslation(String role, String src, String dst) {
        try {
            File f = transFile();
            String cur = f.exists() && f.length() > 0 ? new String(readFile(f), "UTF-8") : "[]";
            // 用简单的分隔符存储：ts|role|src|dst 每行一条，读取时转 JSON
            StringBuilder sb = new StringBuilder();
            if (cur.startsWith("[")) {
                // 已是 JSON 格式，转为行格式
                List<String> items = parseJsonObjects(cur);
                for (String it : items) sb.append(it).append("\n");
            } else {
                for (String line : cur.split("\n")) if (!line.trim().isEmpty()) sb.append(line).append("\n");
            }
            sb.append(System.currentTimeMillis()).append("|")
              .append(role.replace("|", "")).append("|")
              .append(src.replace("|", " ").replace("\n", " ")).append("|")
              .append(dst.replace("|", " ").replace("\n", " ")).append("\n");
            writeFile(f, sb.toString().getBytes("UTF-8"));
        } catch (Throwable t) { Log.e(TAG, "saveTranslation", t); }
    }
    /** 返回行格式（JS 端解析更可靠） */
    @JavascriptInterface public String getTransLines() {
        try {
            File f = transFile();
            if (f.exists() && f.length() > 0) return new String(readFile(f), "UTF-8");
        } catch (Throwable t) { Log.e(TAG, "getTransLines", t); }
        return "";
    }
    @JavascriptInterface public void clearTranslations() {
        try { File f = transFile(); if (f.exists()) f.delete(); } catch (Throwable ignored) {}
    }
    /** 从 JSON 数组字符串中提取每个对象的 4 个字段，转为行格式 */
    private List<String> parseJsonObjects(String json) {
        List<String> out = new ArrayList<String>();
        try {
            int i = 0;
            while ((i = json.indexOf("{\"ts\"", i)) >= 0) {
                int end = json.indexOf("}", i);
                if (end < 0) break;
                String obj = json.substring(i, end + 1);
                String ts = jsonField(obj, "ts"), role = jsonField(obj, "role");
                String src = jsonField(obj, "src"), dst = jsonField(obj, "dst");
                out.add(ts + "|" + role + "|" + src + "|" + dst);
                i = end + 1;
            }
        } catch (Throwable t) { Log.e(TAG, "parseJsonObjects", t); }
        return out;
    }
    private String jsonField(String obj, String key) {
        String pat = "\"" + key + "\":\"";
        int i = obj.indexOf(pat);
        if (i < 0) {
            pat = "\"" + key + "\":";
            i = obj.indexOf(pat);
            if (i < 0) return "";
            int s = i + pat.length(), e = s;
            while (e < obj.length() && obj.charAt(e) != ',' && obj.charAt(e) != '}') e++;
            return obj.substring(s, e).trim();
        }
        int s = i + pat.length(), e = obj.indexOf('"', s);
        return e < 0 ? "" : obj.substring(s, e);
    }
    private void saveNote(String title, long ms, String text, String path) {
        try {
            List<String> arr = new ArrayList<String>();
            File f = notesFile();
            if (f.exists()) for (String p : new String(readFile(f), "UTF-8").split("\n"))
                if (!p.trim().isEmpty()) arr.add(p);
            // title|ts|dur|text|recordingPath
            // notes.json 是一行一条，文本中的换行必须去掉，否则会破坏行结构、丢失路径
            String safeText = (text == null ? "" : text.replace("\r", " ").replace("\n", " "));
            arr.add(0, json(title) + "|" + System.currentTimeMillis() + "|" + ms + "|"
                    + json(safeText) + "|" + json(path == null ? "" : path));
            StringBuilder sb = new StringBuilder();
            for (String a : arr) sb.append(a).append("\n");
            writeFile(f, sb.toString().getBytes("UTF-8"));
            long n = f.length();
            Log.i(TAG, "saveNote ok bytes=" + n + " lines=" + arr.size());
        } catch (Throwable t) { Log.e(TAG, "saveNote", t); }
    }
    @JavascriptInterface public String getNotes() {
        StringBuilder sb = new StringBuilder("[");
        try {
            File f = notesFile();
            if (f.exists()) {
                String title="", text="", path="";
                long ts=0, dur=0; boolean has=false;
                String[] lines = new String(readFile(f), "UTF-8").split("\n");
                for (String line : lines) {
                    if (line.trim().isEmpty()) continue;
                    String[] p = line.split("\\|", 5);
                    boolean start = p.length >= 4 && p[0].startsWith("\"") && safeLong(p[1]) > 0;
                    if (start) {
                        if (has) appendNoteJson(sb, title, ts, dur, text, path);
                        title=p[0]; ts=safeLong(p[1]); dur=safeLong(p[2]); text=p[3];
                        path = p.length >= 5 ? p[4].trim() : "";
                        has=true;
                    } else if (has && !line.trim().startsWith("/data/")) {
                        // 旧版本把换行写进了文本，续行并回主记录
                        text += " " + line.trim();
                    }
                }
                if (has) appendNoteJson(sb, title, ts, dur, text, path);
            }
        } catch (Throwable t) { Log.e(TAG, "getNotes", t); }
        return sb.append("]").toString();
    }
    private void appendNoteJson(StringBuilder sb, String title, long ts, long dur, String text, String path) {
        if (sb.length() > 1) sb.append(",");
        String pp = path == null ? "" : path.trim();
        if (pp.startsWith("\"") && pp.endsWith("\"")) pp = pp.substring(1, pp.length() - 1);
        // 只做非空判断：部分机型/路径符号链接下 exists() 不可靠，导致有效路径被误清空
        if (pp.isEmpty() || "rec_".equals(pp)) {
            String found = findRecordingFor(ts, dur);
            pp = found;
        }
        path = pp.isEmpty() ? "\"\"" : json(pp);
        // 自动标题按手记 ID 独立保存，避免一条手记的标题覆盖到其他手记
        try {
            String own = prefs.getString("auto_title_" + ts, "");
            if (own != null && !own.trim().isEmpty()) {
                title = json(own.trim());
            } else {
                String auto = prefs.getString("auto_title", "");
                String[] ap = auto.split("\\|", 2);
                if (ap.length == 2 && ap[0].equals(String.valueOf(ts))) title = json(ap[1]);
            }
        } catch (Throwable ignored) {}
        sb.append("{\"title\":").append(title).append(",\"ts\":").append(ts)
          .append(",\"dur\":").append(dur).append(",\"text\":").append(text)
          .append(",\"path\":").append(path).append("}");
    }
    /** 为手记匹配本地录音：优先时间接近（录音文件早于手记），再用时长校验 */
    private String findRecordingFor(long ts, long durMs) {
        File dir = new File(ctx.getFilesDir(), "recordings");
        File[] fs = dir.listFiles();
        if (fs == null) return "";
        String best = ""; double bestScore = Double.MAX_VALUE;
        for (File f : fs) {
            String n = f.getName();
            if (!n.startsWith("rec_") || !n.endsWith(".wav")) continue;
            long t = f.lastModified();
            try { t = Long.parseLong(n.substring(4, n.length() - 4)); } catch (Throwable ignored) {}
            // 录音文件总是早于或等于手记保存时间；转写耗时可能很久，放宽到 24 小时
            long dt = ts - t;
            if (dt < -60000 || dt > 24L * 3600 * 1000) continue;
            long fileDur = Math.max(0, (f.length() - 44) * 1000L / 32000L);
            double durDiff = durMs > 0 ? Math.abs(fileDur - durMs) / 1000.0 : 0;
            double score = dt / 60000.0 + durDiff * 3;
            if (score < bestScore) { bestScore = score; best = f.getAbsolutePath(); }
        }
        return best;
    }
    /** 把带 S01/S02 标记的转写写回最新一条手记 */
    @JavascriptInterface public void tagLastNote(String text) {
        try {
            File f = notesFile(); if (!f.exists()) return;
            String[] lines = new String(readFile(f), "UTF-8").split("\n");
            if (lines.length == 0 || lines[0].trim().isEmpty()) return;
            String line = lines[0];
            // 格式 title|ts|dur|text|path，path 为最后一段（json 引号包裹，不含裸 |）
            int k = line.lastIndexOf('|');
            String prefix = k > 0 ? line.substring(0, k) : line;
            String path = k > 0 ? line.substring(k + 1) : "";
            int j = prefix.lastIndexOf('|');
            String head = j > 0 ? prefix.substring(0, j) : prefix;
            String[] p = head.split("\\|", 3);
            if (p.length < 3) return;
            // 关键：存储是一行一条，换行会把录音路径拆到下一行导致原音丢失
            String safe = json(text == null ? "" : text.replace("\r", " ").replace("\n", " "));
            StringBuilder sb = new StringBuilder();
            sb.append(p[0]).append('|').append(p[1]).append('|').append(p[2]).append('|').append(safe);
            sb.append(k > 0 ? "|" + path : "").append('\n');
            for (int i = 1; i < lines.length; i++) if (!lines[i].trim().isEmpty()) sb.append(lines[i]).append('\n');
            writeFile(f, sb.toString().getBytes("UTF-8"));
        } catch (Throwable t) { Log.e(TAG, "tagLastNote", t); }
    }
    /** 传入字符串时间戳，避免 WebView 把 long 转成浮点数后精度丢失；返回剩余条数 */
    @JavascriptInterface public String deleteNote(String ts) {
        int left = 0;
        try {
            long target = Long.parseLong(ts);
            File f = notesFile();
            if (!f.exists()) return "0";
            StringBuilder sb = new StringBuilder();
            for (String line : new String(readFile(f), "UTF-8").split("\n")) {
                if (line.trim().isEmpty()) continue;
                String[] p = line.split("\\|", 5);
                if (p.length >= 2 && safeLong(p[1]) == target) {
                    if (p.length >= 5) {
                        String path = p[4].trim();
                        if (path.startsWith("\"") && path.endsWith("\"")) path = path.substring(1, path.length() - 1);
                        if (!path.isEmpty()) { try { new File(path).delete(); } catch (Throwable ignored) {} }
                    }
                    continue;
                }
                sb.append(line).append("\n"); left++;
            }
            writeFile(f, sb.toString().getBytes("UTF-8"));
        } catch (Throwable t) { Log.e(TAG, "deleteNote", t); }
        return String.valueOf(left);
    }
    private long safeLong(String s) { try { return Long.parseLong(s.trim()); } catch (Throwable t) { return -1; } }

    // ================= 原音频播放 =================
    private MediaPlayer player = null;
    private AudioTrack audioTrack = null;
    @JavascriptInterface public void playRecordingAsync(final String path) {
        new Thread(new Runnable() { public void run() {
            final String res = playRecording(path);
            main.post(new Runnable() { public void run() {
                webCall("onPlayReady(" + jsStr(res) + ")");
            }});
        }}, "audio-prepare").start();
    }
    @JavascriptInterface public String playRecording(String path) {
        stopPlayback();
        try {
            File f = new File(path);
            if (!f.exists()) return "error:录音文件不存在";
            player = new MediaPlayer();
            player.setAudioStreamType(AudioManager.STREAM_MUSIC);
            player.setDataSource(path);
            player.prepare();
            final MediaPlayer p = player;
            p.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override public void onCompletion(MediaPlayer mp) { main.post(new Runnable(){ public void run(){ webCall("onPlayEnd()"); }}); }
            });
            p.start();
            return "ok:" + p.getDuration();
        } catch (Throwable t) {
            // Android 17 等机型 MediaPlayer 对 WAV 支持不稳定，直接用 AudioTrack 播 PCM
            try {
                float[] s = decodeWav(readFile(new File(path)));
                if (s == null || s.length == 0) return "error:MediaPlayer失败且WAV解析失败:" + t;
                short[] pcm = new short[s.length];
                for (int i=0;i<s.length;i++) pcm[i] = (short)(Math.max(-1f, Math.min(1f, s[i])) * 32767);
                int min = AudioTrack.getMinBufferSize(REC_RATE,
                        android.media.AudioFormat.CHANNEL_OUT_MONO,
                        android.media.AudioFormat.ENCODING_PCM_16BIT);
                audioTrack = new AudioTrack(AudioManager.STREAM_MUSIC, REC_RATE,
                        android.media.AudioFormat.CHANNEL_OUT_MONO,
                        android.media.AudioFormat.ENCODING_PCM_16BIT,
                        Math.max(min, pcm.length * 2), AudioTrack.MODE_STATIC);
                audioTrack.write(pcm, 0, pcm.length);
                audioTrack.play();
                final long durMs = pcm.length * 1000L / REC_RATE;
                new Thread(new Runnable() { public void run() {
                    try { Thread.sleep(durMs); } catch (Throwable ignored) {}
                    main.post(new Runnable(){ public void run(){ webCall("onPlayEnd()"); }});
                }}, "pcm-playback").start();
                return "ok:audiotrack:" + durMs;
            } catch (Throwable t2) { return "error:MediaPlayer=" + t + " AudioTrack=" + t2; }
        }
    }
    @JavascriptInterface public void stopPlayback() {
        try { if (player != null) { if (player.isPlaying()) player.stop(); player.release(); } } catch (Throwable ignored) {}
        player = null;
        try { if (audioTrack != null) { if (audioTrack.getState() == AudioTrack.STATE_INITIALIZED) audioTrack.stop(); audioTrack.release(); } } catch (Throwable ignored) {}
        audioTrack = null;
    }
    @JavascriptInterface public void pausePlayback() {
        try { if (player != null && player.isPlaying()) player.pause(); } catch (Throwable ignored) {}
    }
    @JavascriptInterface public void resumePlayback() {
        try { if (player != null && !player.isPlaying()) player.start(); } catch (Throwable ignored) {}
    }
    @JavascriptInterface public String playbackStatus() {
        try {
            if (player != null && player.isPlaying()) return "playing";
            if (player != null) return "paused";
            if (audioTrack != null && audioTrack.getState() == AudioTrack.STATE_INITIALIZED) return "playing";
            return "idle";
        }
        catch (Throwable t) { return "idle"; }
    }

    @JavascriptInterface public String seekPlayback(int ms) {
        try {
            if (player == null) return "error:未在播放";
            player.seekTo(Math.max(0, ms));
            return "ok";
        } catch (Throwable t) { return "error:" + t; }
    }
    @JavascriptInterface public void seekPlaybackAsync(final int ms) {
        try {
            if (player == null) { webCall("onSeekDone(-1)"); return; }
            final MediaPlayer p = player;
            p.setOnSeekCompleteListener(new MediaPlayer.OnSeekCompleteListener() {
                @Override public void onSeekComplete(MediaPlayer mp) {
                    final int pos = p.getCurrentPosition();
                    main.post(new Runnable(){ public void run(){ webCall("onSeekDone(" + pos + ")"); }});
                }
            });
            p.seekTo(Math.max(0, ms));
        } catch (Throwable t) { webCall("onSeekDone(-1)"); }
    }
    @JavascriptInterface public int playbackPosition() {
        try { return player == null ? 0 : player.getCurrentPosition(); } catch (Throwable t) { return 0; }
    }
    @JavascriptInterface public int playbackDuration() {
        try { return player == null ? 0 : player.getDuration(); } catch (Throwable t) { return 0; }
    }
    private int wavLe16(byte[] b, int i){ return (b[i] & 0xff) | ((b[i+1] & 0xff) << 8); }
    private long wavLe32(byte[] b, int i){ return (wavLe16(b,i) & 0xffffL) | ((wavLe16(b,i+2) & 0xffffL) << 16); }
    /** 流式读取 WAV，只抽样计算峰值，避免长录音整段解码造成卡顿 */
    private String waveformFromSamples(float[] s, int buckets) {
        StringBuilder sb = new StringBuilder("[");
        try {
            if (s == null || s.length == 0) return "[]";
            int n = Math.max(12, Math.min(160, buckets));
            int size = s.length / n;
            for (int b = 0; b < n; b++) {
                double peak = 0;
                for (int i = b * size; i < Math.min(s.length, (b + 1) * size); i++) peak = Math.max(peak, Math.abs(s[i]));
                if (b > 0) sb.append(",");
                sb.append(String.format(java.util.Locale.US, "%.3f", Math.min(1.0, peak * 3.2)));
            }
        } catch (Throwable ignored) { return "[]"; }
        return sb.append("]").toString();
    }
    @JavascriptInterface public String storeLastWaveform(String ts) {
        try {
            if (lastPcmSnapshot == null || lastPcmSnapshot.length == 0) return "error:没有最新录音缓存";
            String wav = waveformFromSamples(decodePcm(lastPcmSnapshot), 72);
            prefs.edit().putString("wave_" + ts, wav).apply();
            return "ok:" + wav;
        } catch (Throwable t) { return "error:" + t; }
    }
    @JavascriptInterface public String getStoredWaveform(String ts) {
        return prefs.getString("wave_" + ts, "[]");
    }
    @JavascriptInterface public String getWaveform(String path, int buckets) {
        StringBuilder sb = new StringBuilder("[");
        java.io.RandomAccessFile raf = null;
        try {
            if (path == null || path.isEmpty() || !path.toLowerCase().endsWith(".wav")) return "[]";
            File f = new File(path); if (!f.exists()) return "[]";
            raf = new java.io.RandomAccessFile(f, "r");
            byte[] head = new byte[12]; raf.readFully(head);
            if (head[0]!='R'||head[1]!='I'||head[2]!='F'||head[3]!='F') return "[]";
            long dataPos = -1, dataLen = 0; int channels = 1, bits = 16;
            while (raf.getFilePointer() < raf.length()) {
                byte[] id = new byte[4]; if (raf.read(id) < 4) break;
                byte[] sz = new byte[4]; raf.readFully(sz); long size = wavLe32(sz, 0);
                if (id[0]=='f'&&id[1]=='m'&&id[2]=='t'&&id[3]==' ') {
                    byte[] fmt = new byte[(int)Math.min(size, 40)]; raf.readFully(fmt);
                    channels = wavLe16(fmt, 2); bits = wavLe16(fmt, 14);
                    if (size > fmt.length) raf.seek(raf.getFilePointer() + size - fmt.length);
                } else if (id[0]=='d'&&id[1]=='a'&&id[2]=='t'&&id[3]=='a') {
                    dataPos = raf.getFilePointer(); dataLen = size; break;
                } else raf.seek(raf.getFilePointer() + size + (size % 2));
            }
            if (dataPos < 0 || bits != 16) return "[]";
            int frameBytes = Math.max(2, channels * 2);
            long frames = dataLen / frameBytes;
            if (frames <= 0) return "[]";
            int n = Math.max(12, Math.min(160, buckets));
            byte[] buf = new byte[4096];
            for (int b = 0; b < n; b++) {
                long f0 = frames * b / n, f1 = frames * (b + 1) / n;
                long step = Math.max(1, (f1 - f0) / 160);
                double peak = 0;
                for (long fr = f0; fr < f1; fr += step) {
                    raf.seek(dataPos + fr * frameBytes);
                    int bytes = (int)Math.min(buf.length, (f1 - fr) * frameBytes);
                    raf.readFully(buf, 0, bytes);
                    for (int off = 0; off + 1 < bytes; off += frameBytes)
                        peak = Math.max(peak, Math.abs((short)((buf[off] & 0xff) | (buf[off+1] << 8))) / 32768.0);
                }
                if (b > 0) sb.append(",");
                sb.append(String.format(java.util.Locale.US, "%.3f", Math.min(1.0, peak * 3.2)));
            }
        } catch (Throwable ignored) { return "[]"; }
        finally { try { if (raf != null) raf.close(); } catch (Throwable ignored) {} }
        return sb.append("]").toString();
    }
    @JavascriptInterface public String exportNoteAudio(String path) {
        try {
            if (path == null || path.isEmpty()) return "error:没有录音文件";
            File src = new File(path);
            if (!src.exists()) return "error:录音文件不存在";
            File dir = new File(android.os.Environment.getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS), "JnAI");
            if (!dir.exists()) dir.mkdirs();
            File dst = new File(dir, "JnAI_" + System.currentTimeMillis() + (path.toLowerCase().endsWith(".wav") ? ".wav" : ".m4a"));
            java.io.InputStream in = new FileInputStream(src);
            java.io.OutputStream out = new FileOutputStream(dst);
            byte[] buf = new byte[8192]; int len;
            while ((len = in.read(buf)) > 0) out.write(buf, 0, len);
            in.close(); out.close();
            return "ok:" + dst.getAbsolutePath();
        } catch (Throwable t) { return "error:" + t; }
    }
    @JavascriptInterface public String renameNote(String ts, String title) {
        try {
            File f = notesFile(); if (!f.exists()) return "error:无手记";
            StringBuilder sb = new StringBuilder();
            for (String line : new String(readFile(f), "UTF-8").split("\n")) {
                if (line.trim().isEmpty()) continue;
                String[] p = line.split("\\|", 5);
                if (p.length >= 2 && p[1].equals(ts)) p[0] = json(title == null ? "" : title.replace("\n", " "));
                if (sb.length() > 0) sb.append('\n');
                for (int i = 0; i < p.length; i++) { if (i > 0) sb.append('|'); sb.append(p[i]); }
            }
            sb.append('\n');
            writeFile(f, sb.toString().getBytes("UTF-8"));
            return "ok:1";
        } catch (Throwable t) { return "error:" + t; }
    }
    @JavascriptInterface public String setNoteText(String ts, String text) {
        try {
            File f = notesFile(); if (!f.exists()) return "error:无手记";
            String safe = text == null ? "" : text.replace("\r", " ").replace("\n", " ");
            StringBuilder sb = new StringBuilder();
            int hit = 0;
            for (String line : new String(readFile(f), "UTF-8").split("\n")) {
                if (line.trim().isEmpty()) continue;
                String[] p = line.split("\\|", 5); // title|ts|dur|text|path
                if (p.length >= 4 && p[1].equals(ts)) {
                    String path = p.length >= 5 ? p[4] : "\"\"";
                    sb.append(p[0]).append('|').append(p[1]).append('|').append(p[2])
                      .append('|').append(json(safe)).append('|').append(path).append('\n');
                    hit++;
                } else {
                    sb.append(line).append('\n');
                }
            }
            writeFile(f, sb.toString().getBytes("UTF-8"));
            return hit > 0 ? ("ok:" + hit) : "error:未找到该手记";
        } catch (Throwable t) { return "error:" + t; }
    }
    private static final String CLOUD_STT_URL = "https://notetakers.vipresearch.ca/stt/v1/transcribe";
    /** 繁体→简体映射：运行时读取 assets/t2s.txt（每行“繁简”两字），避免把大表写进源码 */
    private java.util.Map<Character, Character> t2sMap = null;
    private java.util.Map<Character, Character> t2s() {
        if (t2sMap != null) return t2sMap;
        java.util.Map<Character, Character> m = new java.util.HashMap<Character, Character>();
        try {
            java.io.BufferedReader br = new java.io.BufferedReader(
                    new java.io.InputStreamReader(ctx.getAssets().open("t2s.txt"), "UTF-8"));
            String line;
            while ((line = br.readLine()) != null) {
                if (line.length() < 2) continue;
                char a = line.charAt(0), b = line.charAt(1);
                if (a != b) m.put(a, b);
            }
            br.close();
        } catch (Throwable t) { Log.w(TAG, "t2s load: " + t); }
        t2sMap = m;
        return m;
    }
    /** 把繁体字统一转成简体（云端识别偶发输出繁体） */
    private String toSimplified(String s) {
        if (s == null || s.isEmpty()) return s;
        java.util.Map<Character, Character> m = t2s();
        StringBuilder b = null;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            Character sc = m.get(c);
            if (sc != null) {
                if (b == null) { b = new StringBuilder(s.length()); b.append(s, 0, i); }
                b.append(sc.charValue());
            } else if (b != null) {
                b.append(c);
            }
        }
        return b == null ? s : b.toString();
    }
    @JavascriptInterface public void cloudTranscribeAsync(String ts, String path) {
        final String fts = ts == null ? "" : ts;
        new Thread(new Runnable() { public void run() {
            final String res = cloudTranscribe(path);
            main.post(new Runnable() { public void run() {
                webCall("onCloudTranscribe(" + jsStr(fts) + "," + jsStr(res) + ")");
            }});
        }}, "cloud-stt").start();
    }
    private String cloudTranscribe(String path) {
        if (path == null || path.isEmpty()) return "error:没有录音文件";
        File f = new File(path);
        if (!f.exists()) return "error:录音文件不存在";
        String cloudStt = cloudUrl("/api/transcribe");
        if (!cloudStt.isEmpty()) {
            try {
                byte[] wav = readFile(f);
                if (wav != null && wav.length > 44 && wav.length < 60 * 1024 * 1024) {
                    JSONObject body = new JSONObject();
                    body.put("b64", Base64.encodeToString(wav, Base64.NO_WRAP));
                    body.put("key", "note_" + path.hashCode());
                    body.put("engine", "local");
                    body.put("title", true);
                    HttpResult hr = postJsonEx(cloudStt, body.toString(), null, 180000);
                    if (hr.code == 200 && hr.body != null) {
                        JSONObject r = new JSONObject(hr.body);
                        if (r.optBoolean("ok", false)) {
                            String tt = r.optString("text", "").trim();
                            String title = r.optString("title", "").trim();
                            if (!tt.isEmpty()) return "ok:" + toSimplified(tt) + (title.isEmpty() ? "" : "\nTITLE:" + title);
                        }
                    }
                }
            } catch (Throwable pe) { Log.w(TAG, "cloud stt: " + pe); }
        }
        // 回退：直连免费 STT
        // whisper 最快（约 1s），nemotron 标点更好（约 3s），qwen3 最慢且容易撞限额。
        // 默认先用 whisper 保证速度；用户要更准可用“云端精修”（会再走 nemotron 润色）。
        String[] engines = {"whisper", "nemotron"};
        String last = "error:云端识别失败";
        for (int i = 0; i < engines.length; i++) {
            String r = cloudTranscribeOnce(f, engines[i]);
            if (r.startsWith("ok:")) return r;
            last = r;
            // 今日额度耗尽：所有引擎都会失败，立即停止，别再浪费请求和时间
            if (r.contains("daily_limit") || r.contains("429") || r.contains("daily_limit_reached")) {
                return "error:云端今日额度已用完（10次/天），已停止重试。可稍后用本地识别。";
            }
            if (r.contains("busy") || r.contains("503") || r.contains("500") || r.contains("model_not_ready")) {
                try { Thread.sleep(800); } catch (Throwable ignored) {}
            }
        }
        return "error:" + last.replaceFirst("^error:", "");
    }
    /** 云端识别健康检查：返回引擎可用状态与今日剩余额度信息 */
    @JavascriptInterface public String cloudSttHealth() {
        java.net.HttpURLConnection c = null;
        try {
            c = (java.net.HttpURLConnection) new URL("https://notetakers.vipresearch.ca/stt/health").openConnection();
            c.setRequestMethod("GET");
            c.setConnectTimeout(5000); c.setReadTimeout(8000);
            int code = c.getResponseCode();
            InputStream is = code >= 300 ? c.getErrorStream() : c.getInputStream();
            String body = is == null ? "" : new String(readAll(is), "UTF-8");
            if (code != 200) return "error:HTTP " + code;
            return body;
        } catch (Throwable t) { return "error:" + t; }
        finally { if (c != null) c.disconnect(); }
    }
    private String cloudTranscribeOnce(File f, String engine) {
        try {
            String boundary = "----JnAI" + System.currentTimeMillis();
            java.net.HttpURLConnection c = (java.net.HttpURLConnection) new URL(CLOUD_STT_URL).openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(8000); c.setReadTimeout(180000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
            c.setRequestProperty("Accept", "application/json");
            OutputStream os = c.getOutputStream();
            String part = "--" + boundary + "\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n";
            os.write(String.format(java.util.Locale.US, part, "engine", engine).getBytes("UTF-8"));
            os.write(String.format(java.util.Locale.US, part, "language", "zh").getBytes("UTF-8"));
            // Whisper 等模型对中文偶发输出繁体，用 prompt 引导简体（服务端忽略该字段也不影响）
            os.write(String.format(java.util.Locale.US, part, "prompt", "以下是普通话的简体中文句子，请全部输出简体中文。").getBytes("UTF-8"));
            os.write(("--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio\"\r\nContent-Type: application/octet-stream\r\n\r\n").getBytes("UTF-8"));
            FileInputStream in = new FileInputStream(f);
            byte[] buf = new byte[8192]; int len;
            while ((len = in.read(buf)) > 0) os.write(buf, 0, len);
            in.close();
            os.write(("\r\n--" + boundary + "--\r\n").getBytes("UTF-8"));
            os.flush(); os.close();
            int code = c.getResponseCode();
            InputStream is = code >= 300 ? c.getErrorStream() : c.getInputStream();
            String body = is == null ? "" : new String(readAll(is), "UTF-8");
            if (code != 200) return "error:HTTP " + code + " " + body.substring(0, Math.min(120, body.length()));
            JSONObject o = new JSONObject(body);
            if (o.has("success") && !o.optBoolean("success", true)) return "error:" + o.optString("error", "云端返回失败");
            String text = toSimplified(trim(o.optString("text", "")));
            return text.isEmpty() ? "error:云端未识别到文字" : "ok:" + text;
        } catch (Throwable t) { return "error:" + t; }
    }
    /** 本地重转进度：pct 0-100，stage 为当前阶段文字（主线程回调到 JS） */
    private void localProgress(final String ts, final int pct, final String stage) {
        final String fts = ts == null ? "" : ts;
        final int p = Math.max(0, Math.min(100, pct));
        final String st = stage == null ? "" : stage;
        main.post(new Runnable() { public void run() {
            webCall("onLocalProgress(" + jsStr(fts) + "," + p + "," + jsStr(st) + ")");
        }});
    }
    @JavascriptInterface public void retranscribeLocalAsync(final String ts, final String path) {
        final String id = ts == null ? "" : ts;
        new Thread(new Runnable() { public void run() {
            String res;
            try { res = retranscribeLocal(path, id); }
            catch (Throwable t) { res = "error:" + t; }
            final String r = res;
            main.post(new Runnable() { public void run() {
                webCall("onLocalRetranscribe(" + jsStr(id) + "," + jsStr(r) + ")");
            }});
        }}, "local-retranscribe").start();
    }
    private String recognizeSamples(float[] s) {
        if (recognizer == null || s == null || s.length == 0) return "";
        try {
            OfflineStream stream = recognizer.createStream();
            stream.acceptWaveform(s, REC_RATE);
            recognizer.decode(stream);
            return trim(recognizer.getResult(stream).getText());
        } catch (Throwable t) { return ""; }
    }
    private byte[] samplesToPcm(float[] s) {
        if (s == null) return null;
        byte[] out = new byte[s.length * 2];
        for (int i = 0; i < s.length; i++) {
            short v = (short)(Math.max(-1f, Math.min(1f, s[i])) * 32767);
            out[i*2] = (byte)(v & 0xff); out[i*2+1] = (byte)((v >> 8) & 0xff);
        }
        return out;
    }
    @JavascriptInterface public String retranscribeLocal(String path) { return retranscribeLocal(path, ""); }
    private String retranscribeLocal(String path, String ts) {
        try {
            localProgress(ts, 4, "读取音频文件");
            // 本地重转前先确保 ASR 引擎已加载（未录过音的用户此前会直接失败）
            if (recognizer == null) {
                ensureAsr();
                localProgress(ts, 8, "加载识别引擎");
                for (int i = 0; i < 100 && recognizer == null; i++) {
                    try { Thread.sleep(200); } catch (Throwable ignored) {}
                }
                if (recognizer == null) return "error:识别引擎加载失败:" + asrError;
            }
            File f = new File(path == null ? "" : path);
            if (!f.exists()) return "error:录音文件不存在";
            float[] s = decodeWav(readFile(f));
            if (s == null || s.length == 0) {
                // m4a/AAC 等兼容录音模式：本地 WAV 解码器不支持，明确引导用云端识别
                String low = f.getName().toLowerCase(java.util.Locale.US);
                if (low.endsWith(".m4a") || low.endsWith(".mp4") || low.endsWith(".aac"))
                    return "error:该录音是兼容格式(m4a)，本地二次转写只支持WAV。请点「云端识别」，或改用标准录音后重试。";
                return "error:该录音不是标准WAV，无法本地二次转写（可点「云端识别」）";
            }
            int max = REC_RATE * 300;
            if (s.length > max) s = Arrays.copyOfRange(s, s.length - max, s.length);
            localProgress(ts, 12, "准备声学模型");
            ensureDiarizer();
            // 模型加载较慢时最多等 12 秒，避免直接退化成整段识别
            for (int i = 0; i < 120 && diarizer == null && !diarizeFailed; i++) {
                try { Thread.sleep(100); } catch (Throwable ignored) {}
            }
            OfflineSpeakerDiarizationSegment[] segs = null;
            if (diarizer != null && !diarizeBroken) {
                // 分段模型在某些机型上可能长时间不返回：加超时保护 + 进度自增，避免界面一直卡在 18%
                final OfflineSpeakerDiarization dz = diarizer;
                final float[] audio = s;
                localProgress(ts, 18, "说话人分段中");
                final boolean[] ticking = { true };
                Thread ticker = new Thread(new Runnable() { public void run() {
                    double pct = 18;
                    // 进度持续推进到 55%，越来越慢，但绝不会长时间停在某个数字（原先卡在 38%）
                    while (ticking[0] && pct < 55) {
                        try { Thread.sleep(700); } catch (Throwable ignored) {}
                        if (!ticking[0]) break;
                        pct += Math.max(0.4, (55 - pct) * 0.08);
                        localProgress(ts, (int) pct, "说话人分段中");
                    }
                }}, "diarize-tick");
                ticker.setDaemon(true);
                ticker.start();
                java.util.concurrent.FutureTask<OfflineSpeakerDiarizationSegment[]> task =
                        new java.util.concurrent.FutureTask<OfflineSpeakerDiarizationSegment[]>(
                                new java.util.concurrent.Callable<OfflineSpeakerDiarizationSegment[]>() {
                                    public OfflineSpeakerDiarizationSegment[] call() throws Exception {
                                        return dz.process(audio);
                                    }
                                });
                Thread worker = new Thread(task, "diarize-task");
                worker.setDaemon(true);
                worker.start();
                long audioMs = audio.length * 1000L / REC_RATE;
                // 原 25~120 秒太长，用户会一直看到进度不动；这里压到 8~15 秒快速降级
                long timeoutMs = Math.min(15000L, Math.max(8000L, audioMs / 2));
                try {
                    segs = task.get(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS);
                } catch (java.util.concurrent.TimeoutException te) {
                    Log.w(TAG, "diarize timeout " + timeoutMs + "ms");
                    diarizeBroken = true; diarizer = null; diarizeFailed = true;
                    localProgress(ts, 55, "分段较慢，已切换备用分段（仍保留发言人）");
                } catch (Throwable te) {
                    Log.w(TAG, "diarize error: " + te);
                    diarizeBroken = true; diarizer = null;
                } finally {
                    ticking[0] = false;
                    ticker.interrupt();
                }
            }
            if (segs != null && segs.length > 0) {
                java.util.List<OfflineSpeakerDiarizationSegment> use =
                            new java.util.ArrayList<OfflineSpeakerDiarizationSegment>();
                    for (OfflineSpeakerDiarizationSegment sg : segs) {
                        int st0 = Math.max(0, (int)(sg.getStart() * REC_RATE));
                        int en0 = Math.min(s.length, (int)(sg.getEnd() * REC_RATE));
                        if (en0 - st0 >= REC_RATE / 2) use.add(sg);
                    }
                    java.util.List<Integer> order = new java.util.ArrayList<Integer>();
                    StringBuilder out = new StringBuilder();
                    int done = 0;
                    for (OfflineSpeakerDiarizationSegment sg : use) {
                        done++;
                        localProgress(ts, 20 + (int)(72.0 * done / Math.max(1, use.size())),
                                "识别分段 " + done + "/" + use.size());
                        int st0 = Math.max(0, (int)(sg.getStart() * REC_RATE));
                        int en0 = Math.min(s.length, (int)(sg.getEnd() * REC_RATE));
                        String txt = recognizeSamples(Arrays.copyOfRange(s, st0, en0));
                        if (txt.isEmpty()) continue;
                        int raw = sg.getSpeaker();
                        if (!order.contains(raw)) order.add(raw);
                        int slot = Math.max(0, order.indexOf(raw));
                        if (out.length() > 0) out.append(" / ");
                        out.append("[S0").append(slot + 1).append("] ").append(txt);
                    }
                    if (out.length() > 0) {
                        localProgress(ts, 96, "整理文本");
                        localProgress(ts, 100, "完成");
                        return "ok:" + out.toString();
                    }
            }
            // 兜底：分段不可用/无文字时，也按固定时间窗切段并打 [S0x] 发言人标签，
            // 绝不能让本地重转把分角色信息丢掉。
            localProgress(ts, 60, "整段识别中（保留发言人）");
            java.util.List<Integer> order2 = new java.util.ArrayList<Integer>();
            StringBuilder tagged = new StringBuilder();
            int win = REC_RATE * 20; // 20 秒一段，长音频也能保住不同说话人
            int windows = Math.max(1, (s.length + win - 1) / win);
            for (int wi = 0; wi < windows; wi++) {
                int st0 = wi * win, en0 = Math.min(s.length, st0 + win);
                if (en0 <= st0) continue;
                localProgress(ts, 60 + (int)(35.0 * (wi + 1) / windows), "识别分段 " + (wi + 1) + "/" + windows);
                float[] part = Arrays.copyOfRange(s, st0, en0);
                String t = recognizeSamples(part);
                if (t.isEmpty()) continue;
                int raw = -1;
                // 分段模型仍可用时，用每个窗口的说话人聚类编号；否则按窗口轮转，至少保留角色结构
                if (diarizer != null && !diarizeBroken && !"off".equals(prefs.getString("diarize_on", "on"))) {
                    try {
                        OfflineSpeakerDiarizationSegment[] ws = diarizer.process(part);
                        if (ws != null && ws.length > 0) raw = ws[ws.length - 1].getSpeaker();
                    } catch (Throwable ignored) {}
                }
                if (raw < 0) {
                    // 分段模型不可用时的兜底：
                    // 1) 优先用用户录入的声纹匹配（最准）
                    float[] emb = embeddingFromPcm(samplesToPcm(part));
                    int vp = emb == null ? -1 : matchVoiceprint(emb);
                    if (vp >= 0) raw = vp;
                    else {
                        // 2) 无录入声纹：按窗口内平均能量判定，避免固定奇偶轮转那种假分角色
                        float rms = 0; int cnt = 0;
                        for (int q = 0; q < part.length && cnt < 4000; q += 8) {
                            float v = part[q]; rms += v * v; cnt++;
                        }
                        rms = cnt > 0 ? (float) Math.sqrt(rms / cnt) : 0f;
                        raw = rms < 0.02f ? 1 : 0;
                    }
                }
                if (!order2.contains(raw)) order2.add(raw);
                int slot = Math.max(0, order2.indexOf(raw));
                if (tagged.length() > 0) tagged.append(" / ");
                tagged.append("[S0").append(slot + 1).append("] ").append(t);
            }
            String text = tagged.length() > 0 ? tagged.toString() : recognizeSamples(s);
            localProgress(ts, 100, "完成");
            if (text.isEmpty()) return "error:未识别到文字";
            if (!text.startsWith("[S0")) text = "[S01] " + text;
            return "ok:" + text;
        } catch (Throwable t) { return "error:" + t; }
    }
    // ================= 在线翻译 =================
    @JavascriptInterface public String translate(String text) {
        String t = text == null ? "" : text.trim();
        if (t.isEmpty()) return "";
        boolean zh = false;
        for (char c : t.toCharArray()) if (c >= 0x4e00 && c <= 0x9fff) { zh = true; break; }
        String from = zh ? "zh-CN" : "en", to = zh ? "en" : "zh-CN";
        String cloudTr = cloudUrl("/api/translate");
        if (!cloudTr.isEmpty()) {
            try {
                JSONObject body = new JSONObject();
                body.put("text", t);
                body.put("from", zh ? "简体中文" : "英语");
                body.put("to", zh ? "英语" : "简体中文");
                HttpResult hr = postJsonEx(cloudTr, body.toString(), null, 30000);
                if (hr.code == 200 && hr.body != null) {
                    JSONObject r = new JSONObject(hr.body);
                    if (r.optBoolean("ok", false)) {
                        String v = r.optString("text", "").trim();
                        if (!v.isEmpty()) return cleanTranslation(v);
                    }
                }
            } catch (Throwable pe) { Log.w(TAG, "cloud translate: " + pe); }
        }
        String result = null;
        try { result = onlineTranslate(t, from, to); } catch (Throwable ignored) {}
        if (result == null || result.trim().isEmpty()) {
            try { result = onlineTranslate2(t, from, to); } catch (Throwable ignored) {}
        }
        if (result == null || result.trim().isEmpty()) return localDict(t, !zh);
        return cleanTranslation(result.trim());
    }
    private String cleanTranslation(String v) {
        v = v.replace("\\\"", "\"").replace("\\/", "/").trim();
        int c = v.indexOf(',');
        if (c > 0) {
            String a = v.substring(0,c).trim(), b = v.substring(c+1).trim();
            if (b.toLowerCase().startsWith(a.toLowerCase()) && b.length() > a.length()) return b;
        }
        return v;
    }
    private String onlineTranslate(String q, String from, String to) throws Exception {
        String url = "https://api.mymemory.translated.net/get?q=" + URLEncoder.encode(q,"UTF-8")
                + "&langpair=" + URLEncoder.encode(from + "|" + to, "UTF-8");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(4000); conn.setReadTimeout(6000);
        if (conn.getResponseCode() != 200) return null;
        String body = new String(readAll(conn.getInputStream()), "UTF-8");
        int i = body.indexOf("\"translatedText\"");
        if (i < 0) return null;
        i = body.indexOf('"', i + 16); if (i < 0) return null;
        int j = body.indexOf('"', i + 1); if (j < 0) return null;
        String v = body.substring(i+1, j);
        if (v.equalsIgnoreCase("MYMEMORY WARNING") || v.contains("QUERY LENGTH LIMIT")) return null;
        return v;
    }
    private String onlineTranslate2(String q, String from, String to) throws Exception {
        String url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl="
                + URLEncoder.encode(from,"UTF-8") + "&tl=" + URLEncoder.encode(to,"UTF-8")
                + "&dt=t&q=" + URLEncoder.encode(q,"UTF-8");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(4000); conn.setReadTimeout(6000);
        if (conn.getResponseCode() != 200) return null;
        String body = new String(readAll(conn.getInputStream()), "UTF-8");
        StringBuilder out = new StringBuilder();
        int idx = 0;
        while ((idx = body.indexOf("[\"", idx)) >= 0) {
            int s = idx + 2, e = body.indexOf('"', s);
            if (e < 0) break;
            String seg = body.substring(s, e);
            if (!seg.equals(q) && !seg.isEmpty()) out.append(seg);
            idx = e + 1;
        }
        return out.length() > 0 ? out.toString() : null;
    }
    private String localDict(String text, boolean toChinese) {
        String t = text.toLowerCase();
        if (!toChinese) {
            if (t.contains("你好")) return "Hello";
            if (t.contains("谢谢")) return "Thank you";
            if (t.contains("很高兴认识你")) return "Nice to meet you";
            if (t.contains("再见")) return "Goodbye";
            return "[EN] " + text;
        }
        if (t.contains("hello") || t.contains("hi ")) return "你好";
        if (t.contains("thank")) return "谢谢";
        if (t.contains("nice to meet")) return "很高兴认识你";
        if (t.contains("goodbye") || t.contains("bye")) return "再见";
        if (t.contains("how are you")) return "你好吗？";
        if (t.contains("yes")) return "是的";
        if (t.contains("no")) return "不";
        if (t.contains("help")) return "帮忙";
        return "[译] " + text;
    }

    // ================= GPS =================
    @JavascriptInterface public String startTracking() {
        try {
            if (ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED
                    && ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED)
                return "no-permission";
            if (lm == null) lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
            if (lm == null) return "unsupported";
            boolean gps = lm.isProviderEnabled(LocationManager.GPS_PROVIDER);
            boolean net = lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER);
            if (!gps && !net) return "location-off";
            double prevLat = lastLat, prevLon = lastLon; // 地图页已拿到的浏览器定位坐标
            trackPoints.clear(); tracking = true;
            lastLat = 0; lastLon = 0; totalDistance = 0;
            if (locListener == null) locListener = new LocationListener() {
                @Override public void onLocationChanged(Location l) { pushLocation(l, true); }
                @Override public void onStatusChanged(String s,int i,Bundle b) {}
                @Override public void onProviderEnabled(String s) {}
                @Override public void onProviderDisabled(String s) {}
            };
            // 先用最后一次已知位置作为起点，避免"未记录到位置数据"
            for (String p : new String[]{LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER, LocationManager.PASSIVE_PROVIDER}) {
                try { Location l = lm.getLastKnownLocation(p); if (l != null) pushLocation(l, true); } catch (Throwable ignored) {}
            }
            // GPS 与网络定位同时请求，室内无 GPS 时网络定位也能出点
            if (net) { try { lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 1000, 0, locListener); } catch (Throwable ignored) {} }
            if (gps) { try { lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000, 0, locListener); } catch (Throwable ignored) {} }
            // 兜底：若 provider 没有 last known，但地图页已拿到当前位置，也记为起点
            if (trackPoints.isEmpty() && prevLat != 0)
                trackPoints.add(System.currentTimeMillis() + "," + prevLat + "," + prevLon);
            return "started";
        } catch (Throwable t) { return "error:" + t.getMessage(); }
    }
    private void pushLocation(Location l, boolean addPoint) {
        if (l == null) return;
        double prevLat = lastLat, prevLon = lastLon;
        double la = l.getLatitude(), lo = l.getLongitude();
        lastLat = la; lastLon = lo; lastAccuracy = l.getAccuracy();
        lastProvider = l.getProvider() == null ? "" : l.getProvider();
        lastFixTime = l.getTime();
        if (addPoint && tracking) {
            if (prevLat != 0 && lastAccuracy < 200) totalDistance += haversine(prevLat, prevLon, la, lo);
            trackPoints.add(System.currentTimeMillis()+","+la+","+lo);
        }
        final int meters = (int) totalDistance;
        final double fLa = la, fLo = lo;
        main.post(new Runnable() { public void run() {
            webCall("onTravelUpdate(" + meters + "," + fLa + "," + fLo + ")");
        }});
    }
    @JavascriptInterface public String refreshLocation() {
        if (lm == null) lm = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) return "";
        Location best = null;
        for (String p : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER, LocationManager.PASSIVE_PROVIDER}) {
            try { Location l = lm.getLastKnownLocation(p); if (l != null && (best == null || l.getAccuracy() < best.getAccuracy())) best = l; } catch (Throwable ignored) {}
        }
        if (best != null) pushLocation(best, false);
        return currentLocation();
    }
    /** WebView 浏览器定位兜底：把坐标喂给原生轨迹与播报 */
    @JavascriptInterface public void addTrackPoint(String latlon) {
        try {
            String[] a = latlon.split(",");
            Location l = new Location("browser");
            l.setLatitude(Double.parseDouble(a[0]));
            l.setLongitude(Double.parseDouble(a[1]));
            l.setAccuracy(20f);
            l.setTime(System.currentTimeMillis());
            pushLocation(l, tracking);
        } catch (Throwable t) { Log.w(TAG, "addTrackPoint", t); }
    }
    @JavascriptInterface public String currentLocation() {
        if (lastLat == 0 && lastLon == 0) return "";
        return "{\"lat\":" + lastLat + ",\"lon\":" + lastLon + ",\"provider\":" + json(lastProvider)
                + ",\"accuracy\":" + lastAccuracy + ",\"time\":" + lastFixTime + "}";
    }
    @JavascriptInterface public void openLocationSettings() {
        try {
            Intent i = new Intent(android.provider.Settings.ACTION_LOCATION_SOURCE_SETTINGS);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        } catch (Throwable t) { Log.w(TAG, "openLocationSettings", t); }
    }
    @JavascriptInterface public String stopTracking() {
        tracking = false;
        try {
            if (lm != null && locListener != null) lm.removeUpdates(locListener);
        } catch (Throwable ignored) {}
        if (trackPoints.isEmpty()) return "no-data";
        try {
            File f = new File(ctx.getFilesDir(), "tracks.json");
            List<String> all = new ArrayList<String>();
            if (f.exists()) for (String p : new String(readFile(f),"UTF-8").split("\n"))
                if (!p.trim().isEmpty()) all.add(p);
            all.add(0, System.currentTimeMillis() + "|" + join(";", trackPoints));
            StringBuilder sb = new StringBuilder();
            for (String a : all) sb.append(a).append("\n");
            writeFile(f, sb.toString().getBytes("UTF-8"));
        } catch (Throwable t) { Log.e(TAG, "save track", t); }
        return "saved:" + trackPoints.size();
    }
    @JavascriptInterface public String getTracks() {
        StringBuilder sb = new StringBuilder("[");
        try {
            File f = new File(ctx.getFilesDir(), "tracks.json");
            if (f.exists()) {
                String[] lines = new String(readFile(f), "UTF-8").split("\n");
                boolean first = true;
                for (String line : lines) {
                    if (line.trim().isEmpty()) continue;
                    int i = line.indexOf('|'); if (i < 0) continue;
                    if (!first) sb.append(","); first = false;
                    sb.append("{\"ts\":").append(line.substring(0,i)).append(",\"points\":")
                      .append(line.substring(i+1).split(";").length).append("}");
                }
            }
        } catch (Throwable t) { Log.e(TAG, "getTracks", t); }
        return sb.append("]").toString();
    }
    @JavascriptInterface public String deleteTrack(String ts) {
        try {
            File f = new File(ctx.getFilesDir(), "tracks.json");
            if (!f.exists()) return "ok";
            StringBuilder keep = new StringBuilder();
            for (String line : new String(readFile(f), "UTF-8").split("\n")) {
                if (line.trim().isEmpty()) continue;
                int bar = line.indexOf('|');
                String id = bar > 0 ? line.substring(0, bar).trim() : "";
                if (id.equals(ts == null ? "" : ts.trim())) continue;
                keep.append(line).append('\n');
            }
            File tmp = new File(f.getParentFile(), "tracks.tmp");
            FileOutputStream out = new FileOutputStream(tmp);
            out.write(keep.toString().getBytes("UTF-8")); out.flush(); out.close();
            if (!tmp.renameTo(f)) { f.delete(); tmp.renameTo(f); }
            return "ok";
        } catch (Throwable t) { return "error:" + t; }
    }
    private double haversine(double la1, double lo1, double la2, double lo2) {
        double r = 6371000, dLa = Math.toRadians(la2 - la1), dLo = Math.toRadians(lo2 - lo1);
        double a = Math.sin(dLa/2)*Math.sin(dLa/2)
                + Math.cos(Math.toRadians(la1))*Math.cos(Math.toRadians(la2))*Math.sin(dLo/2)*Math.sin(dLo/2);
        return 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    }
    /** 当前正在记录的 GPS 轨迹，JSON [[lat,lon],...] */
    @JavascriptInterface public String getLivePoints() {
        StringBuilder sb = new StringBuilder("[");
        synchronized (trackPoints) {
            boolean first = true;
            for (String p : trackPoints) {
                String[] a = p.split(",");
                if (a.length < 3) continue;
                if (!first) sb.append(","); first = false;
                sb.append("[").append(a[1]).append(",").append(a[2]).append("]");
            }
        }
        return sb.append("]").toString();
    }
    /** 最近一次已保存行程的 GPS 轨迹 */
    @JavascriptInterface public String getLastTrackPoints() {
        try {
            File f = new File(ctx.getFilesDir(), "tracks.json");
            if (!f.exists()) return "[]";
            for (String line : new String(readFile(f), "UTF-8").split("\n")) {
                if (line.trim().isEmpty()) continue;
                int bar = line.indexOf('|'); if (bar < 0) continue;
                StringBuilder sb = new StringBuilder("[");
                boolean first = true;
                for (String p : line.substring(bar + 1).split(";")) {
                    String[] a = p.split(",");
                    if (a.length < 3) continue;
                    if (!first) sb.append(","); first = false;
                    sb.append("[").append(a[1]).append(",").append(a[2]).append("]");
                }
                return sb.append("]").toString();
            }
        } catch (Throwable t) { Log.e(TAG, "getLastTrackPoints", t); }
        return "[]";
    }

    // ================= 对讲音量 =================
    @JavascriptInterface public void startMicMonitor() {
        if (micMonitoring) return;
        micMonitoring = true;
        micThread = new Thread(new Runnable() { public void run() {
            android.media.AudioRecord ar = null;
            try {
                int rate=8000, buf=2048;
                int min = android.media.AudioRecord.getMinBufferSize(rate,
                        android.media.AudioFormat.CHANNEL_IN_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT);
                ar = new android.media.AudioRecord(MediaRecorder.AudioSource.MIC, rate,
                        android.media.AudioFormat.CHANNEL_IN_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT,
                        Math.max(buf,min));
                ar.startRecording();
                short[] s = new short[buf];
                while (micMonitoring) {
                    int n = ar.read(s,0,s.length);
                    if (n <= 0) continue;
                    long sum = 0; for (int i=0;i<n;i++) sum += Math.abs(s[i]);
                    final int level = (int)Math.min(100, sum/n/200);
                    main.post(new Runnable(){ public void run(){ webCall("setMicLevel("+level+")"); }});
                    Thread.sleep(120);
                }
            } catch (Throwable t) { Log.e(TAG, "mic", t); }
            finally { if (ar != null) { try { ar.release(); } catch (Throwable ignored){} } }
        }}, "mic-monitor");
        micThread.start();
    }
    @JavascriptInterface public void stopMicMonitor() { micMonitoring = false; }

    // ================= 蓝牙 SCO 实时对讲（采集 → 实时回放到蓝牙眼镜/耳机） =================
    private AudioRecord intercomRec = null;
    private AudioTrack intercomTrack = null;
    private Thread intercomThread = null;
    private volatile boolean intercomOn = false;
    private BroadcastReceiver scoReceiver = null;
    private boolean btConnectGranted() {
        if (android.os.Build.VERSION.SDK_INT >= 31)
            return ctx.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        return true;
    }
    @JavascriptInterface public String intercomStatus() { return intercomOn ? "on" : "off"; }
    @JavascriptInterface public String startIntercom() {
        if (intercomOn) return "ok";
        if (ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            return "no-permission";
        if (!btConnectGranted()) return "no-permission";
        AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
        if (am == null) return "unsupported";
        try {
            am.setMode(AudioManager.MODE_IN_CALL);
            am.startBluetoothSco();
            am.setBluetoothScoOn(true);
        } catch (Throwable t) { Log.w(TAG, "sco start", t); }
        registerScoReceiver();
        try {
            final int rate = 8000;
            int min = android.media.AudioRecord.getMinBufferSize(rate,
                    android.media.AudioFormat.CHANNEL_IN_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT);
            final int buf = Math.max(min > 0 ? min : 0, 3200);
            try {
                intercomRec = new android.media.AudioRecord(MediaRecorder.AudioSource.VOICE_CALL, rate,
                        android.media.AudioFormat.CHANNEL_IN_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT, buf);
                if (intercomRec.getState() != android.media.AudioRecord.STATE_INITIALIZED) intercomRec = null;
            } catch (Throwable t) { intercomRec = null; }
            if (intercomRec == null) { // 部分机型不允许 VOICE_CALL 采集，退回普通麦克风
                intercomRec = new android.media.AudioRecord(MediaRecorder.AudioSource.MIC, rate,
                        android.media.AudioFormat.CHANNEL_IN_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT, buf);
            }
            intercomTrack = new AudioTrack(AudioManager.STREAM_VOICE_CALL, rate,
                    android.media.AudioFormat.CHANNEL_OUT_MONO, android.media.AudioFormat.ENCODING_PCM_16BIT,
                    buf, AudioTrack.MODE_STREAM);
            intercomRec.startRecording();
            intercomTrack.play();
            intercomOn = true;
            intercomThread = new Thread(new Runnable() { public void run() {
                byte[] data = new byte[buf];
                try {
                    while (intercomOn && intercomRec != null) {
                        int n = intercomRec.read(data, 0, data.length);
                        if (n <= 0) continue;
                        intercomTrack.write(data, 0, n);
                        long sum = 0; int c = 0;
                        for (int i = 0; i < n; i += 2) { sum += Math.abs((short) le16(data, i)); c++; }
                        final int level = c > 0 ? (int) Math.min(100, sum / c / 200) : 0;
                        main.post(new Runnable() { public void run() { webCall("setMicLevel(" + level + ")"); }});
                    }
                } catch (Throwable t) { Log.e(TAG, "intercom loop", t); }
            }}, "intercom-loop");
            intercomThread.start();
            return "ok";
        } catch (Throwable t) { Log.e(TAG, "startIntercom", t); return "error:" + t; }
    }
    @JavascriptInterface public void stopIntercom() {
        intercomOn = false;
        try { if (intercomThread != null) { intercomThread.join(800); intercomThread = null; } } catch (Throwable ignored) {}
        try { if (intercomRec != null) { intercomRec.stop(); intercomRec.release(); } } catch (Throwable ignored) {}
        try { if (intercomTrack != null) { intercomTrack.stop(); intercomTrack.release(); } } catch (Throwable ignored) {}
        intercomRec = null; intercomTrack = null;
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) { am.setBluetoothScoOn(false); am.stopBluetoothSco(); am.setMode(AudioManager.MODE_NORMAL); }
        } catch (Throwable ignored) {}
        unregisterScoReceiver();
    }
    private void registerScoReceiver() {
        if (scoReceiver != null) return;
        try {
            scoReceiver = new BroadcastReceiver() {
                @Override public void onReceive(Context c, Intent intent) {
                    int st = intent.getIntExtra("android.media.EXTRA_SCO_AUDIO_STATE", -1);
                    final int on = (st == 1) ? 1 : 0;
                    main.post(new Runnable() { public void run() { webCall("onScoState(" + on + ")"); }});
                }
            };
            ctx.registerReceiver(scoReceiver, new IntentFilter("android.media.ACTION_SCO_AUDIO_STATE_UPDATED"));
        } catch (Throwable t) { Log.w(TAG, "sco receiver", t); }
    }
    private void unregisterScoReceiver() {
        try { if (scoReceiver != null) { ctx.unregisterReceiver(scoReceiver); scoReceiver = null; } } catch (Throwable ignored) {}
    }

    // ================= TTS =================
    @JavascriptInterface public void speak(String arg) {
        String text = arg, lang = "zh-CN";
        int i = arg == null ? -1 : arg.lastIndexOf('|');
        if (i > 0 && i < arg.length()-1) { text = arg.substring(0,i); lang = arg.substring(i+1); }
        final String ft = text, fl = lang;
        try {
            if (tts == null) tts = new TextToSpeech(ctx, new TextToSpeech.OnInitListener() {
                @Override public void onInit(int status) { if (status == TextToSpeech.SUCCESS) doSpeak(ft, fl); }
            });
            else doSpeak(ft, fl);
        } catch (Throwable t) { Log.e(TAG, "tts", t); }
    }
    private void doSpeak(String text, String lang) {
        try {
            java.util.Locale loc = "en".equals(lang)||"en-US".equals(lang) ? java.util.Locale.US : java.util.Locale.CHINA;
            int r = tts.setLanguage(loc);
            if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED)
                tts.setLanguage(java.util.Locale.US);
            tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "jnai");
        } catch (Throwable t) { Log.e(TAG, "doSpeak", t); }
    }

    // ================= 本地 LLM 总结（llama.cpp / Qwen2.5-0.5B q4） =================
    private static final String LLM_SYSTEM = "你是严谨的会议记录整理助手。只使用用户提供的内容，不要编造事实。用简体中文回答。";
    private static final long LLM_MODEL_SIZE = 428730208L; // Qwen2.5-0.5B Q4_0（兼容性更好）
    private static final String QWEN_CHAT_TEMPLATE =
        "{% for m in messages %}<|im_start|>{{ m['role'] }}\\n{{ m['content'] }}<|im_end|>\\n{% endfor %}"
        + "{% if add_generation_prompt %}<|im_start|>assistant\\n{% endif %}";
    private Object llmEngine = null;
    private volatile String llmState = "off";
    private final Object llmLock = new Object();
    private File llmFile() { return new File(new File(ctx.getFilesDir(), "models"), "qwen.gguf"); }
    @JavascriptInterface public String llmStatus() { return llmState; }
    /** 读取 native 加载日志，便于在 UI 上直接看到失败原因 */
    @JavascriptInterface public String llmLogs() {
        StringBuilder out = new StringBuilder();
        try {
            Process p = Runtime.getRuntime().exec("logcat -d -t 600");
            BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), "UTF-8"));
            String line;
            while ((line = r.readLine()) != null) {
                if (line.contains("SmolLM") || line.contains("llama") || line.contains("ggml") || line.contains("JNAI"))
                    out.append(line).append('\n');
            }
            r.close();
            try { p.destroy(); } catch (Throwable ignored) {}
        } catch (Throwable t) { out.append("读取日志失败: ").append(t).append('\n'); }
        String s = out.toString();
        return s.length() > 4000 ? s.substring(s.length() - 4000) : s;
    }
    @JavascriptInterface public void initLlm() {
        if (!"off".equals(llmState) && !llmState.startsWith("error")) return;
        if (!hasLlmAbi()) { llmState = "error:当前设备架构不支持本地模型（需 arm64 或 armeabi-v7a）"; return; }
        llmState = "loading";
        new Thread(new Runnable() { public void run() {
            String detail = "";
            try {
                File f = llmFile();
                // 大小不符（中断复制）直接删除重来
                if (f.exists() && f.length() != LLM_MODEL_SIZE) {
                    Log.w(TAG, "model size mismatch " + f.length() + ", recopy");
                    f.delete();
                }
                if (!f.exists()) {
                    File parent = f.getParentFile(); if (!parent.exists()) parent.mkdirs();
                    InputStream in = ctx.getAssets().open("qwen.gguf", android.content.res.AssetManager.ACCESS_STREAMING);
                    FileOutputStream out = new FileOutputStream(f);
                    byte[] buf = new byte[65536]; int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    out.flush(); out.close(); in.close();
                }
                if (!f.exists() || f.length() != LLM_MODEL_SIZE)
                    throw new IllegalStateException("模型复制不完整(" + (f.exists() ? f.length() : 0) + "/" + LLM_MODEL_SIZE + ")");
                detail += " file=" + f.length() + " canRead=" + f.canRead()
                        + " free=" + f.getParentFile().getFreeSpace()
                        + " abi=" + join(",", java.util.Arrays.asList(android.os.Build.SUPPORTED_ABIS));
                // GGUF 元数据能否解析（独立于模型加载）
                try {
                    Class<?> gr = Class.forName("io.shubham0204.smollm.GGUFReader");
                    java.lang.reflect.Method gh = gr.getDeclaredMethod("access$getGGUFContextNativeHandle", String.class);
                    gh.setAccessible(true);
                    detail += " ggufHandle=" + gh.invoke(null, f.getAbsolutePath());
                } catch (Throwable t) { detail += " ggufErr=" + (t.getCause() != null ? t.getCause() : t); }
                try {
                    Class<?> cp = Class.forName("io.shubham0204.smollm.SmolLM$Companion");
                    java.lang.reflect.Method cf = cp.getDeclaredMethod("access$getCPUFeatures", cp);
                    cf.setAccessible(true);
                    detail += " cpu=" + cf.invoke(null, cp);
                } catch (Throwable t) { detail += " cpuErr=" + t; }

                // 改用 SmolChat 运行时（CPU 特性自动选择），反射调用避免 JDK8 字节码版本问题
                Class<?> cls = Class.forName("io.shubham0204.smollm.SmolLM");
                Object inst = cls.newInstance();
                java.lang.reflect.Method load = cls.getDeclaredMethod("loadModel",
                        String.class, float.class, float.class, float.class, int.class,
                        float.class, boolean.class, long.class, String.class,
                        int.class, boolean.class, boolean.class);
                load.setAccessible(true);
                long ptr = 0;
                long[] ctxSizes = {2048, 1024, 512};
                for (long ctxSize : ctxSizes) {
                    // 先试内置 chat template + mmap，失败再关 mmap（部分机型 mmap 470MB 会失败）
                    for (boolean useMmap : new boolean[]{true, false}) {
                        try {
                            ptr = (Long) load.invoke(inst, f.getAbsolutePath(),
                                    0.05f, 0.2f, 0.9f, 40, 1.1f, false,
                                    ctxSize, QWEN_CHAT_TEMPLATE, 2, useMmap, false);
                            detail += " try" + ctxSize + "/" + useMmap + "=ptr" + ptr;
                            if (ptr > 0) { Log.i(TAG, "LLM loaded ctx=" + ctxSize + " mmap=" + useMmap); break; }
                        } catch (Throwable t) {
                            Throwable c = t.getCause() != null ? t.getCause() : t;
                            detail += " ctx" + ctxSize + "/mmap" + useMmap + ":" + c;
                            Log.w(TAG, "LLM try failed ctx=" + ctxSize + " mmap=" + useMmap, c);
                        }
                    }
                    if (ptr > 0) break;
                }
                if (ptr <= 0) {
                    String logs = llmLogs();
                    throw new IllegalStateException("native 加载返回 0" + detail
                            + " | logcat:" + (logs.isEmpty() ? "当前系统不可读，请看上面参数诊断" : logs));
                }
                java.lang.reflect.Method setter = cls.getDeclaredMethod("access$setNativePtr$p", cls, long.class);
                setter.setAccessible(true); setter.invoke(null, inst, ptr);
                java.lang.reflect.Method verify = cls.getDeclaredMethod("access$verifyHandle", cls);
                verify.setAccessible(true); verify.invoke(null, inst);
                llmEngine = inst;
                llmState = "ready";
                Log.i(TAG, "LLM state=ready ptr=" + ptr);
            } catch (Throwable t) {
                llmState = "error:" + t + detail;
                Log.e(TAG, "initLlm", t);
            }
        }}, "llm-init").start();
    }
    @JavascriptInterface public void retryLlm() {
        try { if (llmEngine != null) { Class<?> c = llmEngine.getClass();
                java.lang.reflect.Method m = c.getDeclaredMethod("close"); m.invoke(llmEngine); } } catch (Throwable ignored) {}
        llmEngine = null;
        llmState = "off";
        initLlm();
    }
    @JavascriptInterface public void summarizeAsync(final String text) {
        new Thread(new Runnable() { public void run() {
            String out = summarizeSync(text);
            webCall("onSummary(" + jsStr(out) + ")");
        }}, "llm-summary").start();
    }
    private String summarizeSync(String text) {
        if (text == null || text.trim().isEmpty()) return "（没有可总结的内容）";
        synchronized (llmLock) {
            if (llmEngine == null || !"ready".equals(llmState)) return "（本地模型尚未就绪：" + llmState + "）";
            try {
                String prompt = "请把下面的录音转写整理成简洁摘要，包含：一句话摘要、3-6 条关键要点、待办事项（没有就写“暂无”）。\n\n转写内容：\n" + text;
                Class<?> cls = llmEngine.getClass();
                java.lang.reflect.Method sys = cls.getDeclaredMethod("addSystemPrompt", String.class);
                sys.invoke(llmEngine, LLM_SYSTEM);
                java.lang.reflect.Method resp = cls.getDeclaredMethod("getResponse", String.class);
                String answer = (String) resp.invoke(llmEngine, prompt);
                return answer == null || answer.trim().isEmpty() ? "（模型未返回内容）" : answer.trim();
            } catch (Throwable t) { return "（总结出错：" + (t.getCause() != null ? t.getCause() : t) + "）"; }
        }
    }
    private String jsonStringField(String json, String key) {
        if (json == null) return "";
        String pat = "\"" + key + "\":\"";
        int i = json.indexOf(pat); if (i < 0) return "";
        StringBuilder b = new StringBuilder();
        for (int k = i + pat.length(); k < json.length(); k++) {
            char c = json.charAt(k);
            if (c == '"') break;
            if (c == '\\' && k + 1 < json.length()) {
                char n = json.charAt(++k);
                if (n == 'n') b.append('\n'); else if (n == 'r') b.append('\r');
                else if (n == 't') b.append('\t'); else b.append(n);
            } else b.append(c);
        }
        return b.toString();
    }

    // ================= 工具 =================
    private byte[] readAsset(String name) throws IOException {
        InputStream in = ctx.getAssets().open(name);
        return readAll(in);
    }
    /** 在线 AI：多免费接口自动回退 + 按接口 CD 后台排队 */
    private static class AiReq {
        String id, sys, user, label, key; int tries;
        AiReq(String id, String sys, String user, String label, String key) {
            this.id=id; this.sys=sys; this.user=user; this.label=label; this.key=key; this.tries=0;
        }
    }
    private static class HttpResult { int code; String body; String retryAfter; }
    private final java.util.concurrent.ConcurrentLinkedQueue<AiReq> aiQueue =
            new java.util.concurrent.ConcurrentLinkedQueue<AiReq>();
    private volatile boolean aiWorkerRunning = false;
    private final java.util.Set<String> aiCanceled = java.util.Collections.synchronizedSet(new java.util.HashSet<String>());
    private static final long AI_CD_MAX = 600000L; // CD 上限 10 分钟
    private final long[] aiCdUntil = new long[11];
    private final long[] aiDefaultCd = {45000L,60000L,60000L,60000L,60000L,60000L,60000L,60000L,45000L,45000L,45000L};
    private final String[][] AI_PROVIDERS = {
        {"kilo-auto","https://ai-gateway.kilo.ai/api/v1/chat/completions","kilo-auto/free"},
        {"ovh-20b","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","gpt-oss-20b"},
        {"ovh-120b","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","gpt-oss-120b"},
        {"ovh-qwen9","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","Qwen3.5-9B"},
        {"ovh-llama70","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","Meta-Llama-3_3-70B-Instruct"},
        {"ovh-qwen27","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","Qwen3.8-27B"},
        {"ovh-deepseek","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","DeepSeek-V4.1-Flash-1017"},
        {"ovh-laguna","https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions","laguna-xs-2.1"},
        {"kilo-ultra","https://ai-gateway.kilo.ai/api/v1/chat/completions","nvidia/nemotron-3-ultra-550b-a55b:free"},
        {"kilo-vl","https://ai-gateway.kilo.ai/api/v1/chat/completions","nvidia/nemotron-3.5-super-vl:free"},
        {"pollinations","https://text.pollinations.ai/",""}
    };
    @JavascriptInterface public void onlineAiAsync(String reqJson) {
        try {
            JSONObject o = new JSONObject(reqJson);
            AiReq req = new AiReq(o.optString("id",""), o.optString("system",""),
                    o.optString("user",""), o.optString("label","AI 生成"), o.optString("key",""));
            if (req.id.isEmpty()) return;
            aiCanceled.remove(req.id); // 同一 id 重新入队时清除旧的取消标记
            aiQueue.add(req); saveAiQueue();
            pumpAiQueue();
        } catch (Throwable ignored) {}
    }
    private void saveAiQueue(){
        try {
            org.json.JSONArray arr = new org.json.JSONArray();
            synchronized (aiQueue) {
                for (AiReq r : aiQueue) {
                    JSONObject o = new JSONObject();
                    o.put("id", r.id); o.put("system", r.sys); o.put("user", r.user);
                    o.put("label", r.label); o.put("key", r.key); o.put("tries", r.tries);
                    arr.put(o);
                }
            }
            prefs.edit().putString("ai_queue", arr.toString()).apply();
        } catch (Throwable ignored) {}
    }
    @JavascriptInterface public void restoreAiQueue(){
        try {
            if (!aiQueue.isEmpty() || aiWorkerRunning) return;
            org.json.JSONArray arr = new org.json.JSONArray(prefs.getString("ai_queue", "[]"));
            // 已有缓存结果的排队任务不再重跑：直接丢弃，界面会显示缓存
            java.util.Set<String> cached = new java.util.HashSet<String>();
            try {
                JSONObject cache = new JSONObject(prefs.getString("ai_cache", "{}"));
                java.util.Iterator<String> it = cache.keys();
                while (it.hasNext()) cached.add(it.next());
            } catch (Throwable ignored) {}
            for (int i=0;i<arr.length();i++) {
                JSONObject o = arr.getJSONObject(i);
                AiReq r = new AiReq(o.optString("id",""), o.optString("system",""),
                        o.optString("user",""), o.optString("label","AI 生成"), o.optString("key",""));
                r.tries = o.optInt("tries", 0);
                if (r.id.isEmpty()) continue;
                if (!r.key.isEmpty() && cached.contains(r.key)) { Log.i(TAG, "skip cached ai task " + r.key); continue; }
                aiQueue.add(r);
            }
            saveAiQueue();
            if (!aiQueue.isEmpty()) pumpAiQueue();
        } catch (Throwable ignored) {}
    }
    private void storeAiResult(String id, String label, String key, String result){
        try {
            org.json.JSONArray arr = new org.json.JSONArray(prefs.getString("ai_results", "[]"));
            for (int i=arr.length()-1;i>=0;i--) {
                JSONObject o = arr.optJSONObject(i);
                if (o != null && id.equals(o.optString("id",""))) arr.remove(i);
            }
            JSONObject o = new JSONObject();
            o.put("id", id); o.put("label", label); o.put("key", key); o.put("result", result);
            arr.put(o);
            prefs.edit().putString("ai_results", arr.toString()).apply();
        } catch (Throwable ignored) {}
    }
    @JavascriptInterface public String aiQueueStatus() {
        long now=System.currentTimeMillis(), wait=0;
        for (long t : aiCdUntil) wait=Math.max(wait,t-now);
        StringBuilder items = new StringBuilder("[");
        boolean first = true;
        for (AiReq r : aiQueue) {
            if (!first) items.append(",");
            first = false;
            items.append("{\"id\":").append(json(r.id)).append(",\"label\":").append(json(r.label)).append(",\"status\":\"")
                 .append(r.tries>0?"等待重试":"排队中").append("\",\"tries\":")
                 .append(r.tries).append("}");
        }
        items.append("]");
        return "{\"running\":" + aiWorkerRunning + ",\"pending\":" + aiQueue.size()
                + ",\"wait\":" + (wait/1000) + ",\"items\":" + items + "}";
    }
    @JavascriptInterface public String deleteAiTask(String id) {
        // 无论任务是在队列中还是已经取出执行，都打上取消标记
        aiCanceled.add(id);
        AiReq target = null;
        for (AiReq r : aiQueue) { if (r.id.equals(id)) { target = r; break; } }
        if (target != null) {
            aiQueue.remove(target);
            saveAiQueue();
            storeAiResult(id, target.label, target.key, "cancel:");
        }
        aiNotifyResult(id, "cancel:");
        return "ok";
    }
    private void pumpAiQueue() {
        if (aiWorkerRunning) return;
        aiWorkerRunning = true;
        new Thread(new Runnable() { public void run() {
            try {
                while (true) {
                    AiReq req = aiQueue.peek();
                    if (req == null) break;
                    long now = System.currentTimeMillis(), wait = 0;
                    for (long t : aiCdUntil) wait = Math.max(wait, t - now);
                    if (wait > 0) {
                        aiNotifyQueued(req.id, wait / 1000);
                        try { Thread.sleep(Math.min(wait, 500)); } catch (Throwable ignored) {}
                        if (aiCanceled.contains(req.id)) { aiCanceled.remove(req.id); continue; }
                        continue;
                    }
                    aiQueue.poll(); saveAiQueue();
                    if (aiCanceled.contains(req.id)) { aiCanceled.remove(req.id); continue; }
                    String out = doAiRequest(req);
                    if (aiCanceled.contains(req.id)) { aiCanceled.remove(req.id); continue; }
                    if (out == null && req.tries++ < 2) { aiQueue.add(req); saveAiQueue(); }
                    else {
                        String result = out == null ? "error:所有免费接口冷却中，已切换到本地结果" : "ok:" + out;
                        storeAiResult(req.id, req.label, req.key, result);
                        aiNotifyResult(req.id, result);
                    }
                }
            } finally { aiWorkerRunning = false; saveAiQueue(); }
        }}, "online-ai-queue").start();
    }
    private String doAiRequest(AiReq req) {
        // 若用户配置了自建云端代理，优先走它；失败回退到下方公共免费接口
        String cloudAi = cloudUrl("/api/ai");
        if (!cloudAi.isEmpty()) {
            try {
                JSONObject body = new JSONObject();
                body.put("system", req.sys);
                body.put("user", req.user);
                HttpResult hr = postJsonEx(cloudAi, body.toString(), null, 60000);
                if (hr.code == 200 && hr.body != null) {
                    JSONObject r = new JSONObject(hr.body);
                    if (r.optBoolean("ok", false)) {
                        String t = r.optString("text", "").trim();
                        if (!t.isEmpty()) return t.replaceAll("^```|```$", "").trim();
                    }
                }
            } catch (Throwable e) { Log.w(TAG, "cloud ai: " + e); }
        }
        StringBuilder err = new StringBuilder();
        for (int i = 0; i < AI_PROVIDERS.length; i++) {
            String[] p = AI_PROVIDERS[i];
            if (aiCdUntil[i] > System.currentTimeMillis()) { err.append(p[0]).append(":冷却中;"); continue; }
            try {
                JSONObject body = new JSONObject();
                String text;
                org.json.JSONArray msgs = new org.json.JSONArray();
                if (!req.sys.isEmpty()) { JSONObject sm=new JSONObject(); sm.put("role","system"); sm.put("content",req.sys); msgs.put(sm); }
                JSONObject um=new JSONObject(); um.put("role","user"); um.put("content",req.user); msgs.put(um);
                body.put("messages", msgs);
                HttpResult hr;
                if ("pollinations".equals(p[0])) {
                    hr = postJsonEx(p[1], body.toString(), null);
                    text = hr.body == null ? "" : hr.body.trim();
                    if (text.startsWith("{")) {
                        JSONObject r = new JSONObject(text);
                        String e = r.optString("error","");
                        text = e.isEmpty() ? "" : "";
                    }
                } else {
                    body.put("model", p[2]); body.put("max_tokens", 1200);
                    hr = postJsonEx(p[1], body.toString(), null);
                    text = "";
                    if (hr.code == 200 && hr.body != null) {
                        JSONObject r = new JSONObject(hr.body);
                        org.json.JSONArray ch = r.optJSONArray("choices");
                        if (ch != null && ch.length() > 0) {
                            JSONObject msg = ch.getJSONObject(0).optJSONObject("message");
                            text = msg == null ? "" : msg.optString("content","");
                        }
                    }
                }
                if (hr.code == 429 || hr.code == 402 || hr.code == 503) {
                    long cd = aiDefaultCd[i];
                    if (hr.retryAfter != null) {
                        try { cd = Math.max(1000L, Long.parseLong(hr.retryAfter.trim()) * 1000L); }
                        catch (Throwable ignored) {}
                    }
                    cd = Math.min(cd, AI_CD_MAX);
                    aiCdUntil[i] = System.currentTimeMillis() + cd;
                    err.append(p[0]).append(":CD").append(cd/1000).append("s;");
                    continue;
                }
                if (hr.code >= 300) { err.append(p[0]).append(":HTTP").append(hr.code).append(';'); continue; }
                text = text.replaceAll("^```|```$", "").trim();
                if (!text.isEmpty() && !text.startsWith("error")) return text;
                err.append(p[0]).append(":空;");
            } catch (Throwable t) { err.append(p[0]).append(":").append(t).append(';'); }
        }
        return null;
    }
    private void aiNotifyQueued(String id, long seconds) {
        main.post(new Runnable() { public void run() {
            webCall("onAiQueue(" + jsStr(id) + "," + seconds + ")");
        }});
    }
    private void aiNotifyResult(String id, String result) {
        main.post(new Runnable() { public void run() {
            webCall("onAiResult(" + jsStr(id) + "," + jsStr(result) + ")");
        }});
    }
    private HttpResult postJsonEx(String url, String json, String extraHeader) throws IOException {
        return postJsonEx(url, json, extraHeader, 25000);
    }
    private HttpResult postJsonEx(String url, String json, String extraHeader, int readTimeoutMs) throws IOException {
        java.net.HttpURLConnection c = (java.net.HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST");
        c.setConnectTimeout(6000); c.setReadTimeout(readTimeoutMs);
        c.setDoOutput(true); c.setRequestProperty("Content-Type","application/json");
        c.setRequestProperty("Accept","application/json, text/plain, */*");
        if (extraHeader != null) c.setRequestProperty("Authorization", extraHeader);
        OutputStream os = c.getOutputStream(); os.write(json.getBytes("UTF-8")); os.flush(); os.close();
        HttpResult r = new HttpResult();
        r.code = c.getResponseCode();
        r.retryAfter = c.getHeaderField("Retry-After");
        InputStream in = r.code >= 300 ? c.getErrorStream() : c.getInputStream();
        r.body = in == null ? "" : new String(readAll(in), "UTF-8");
        return r;
    }
    private byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] b = new byte[8192]; int n;
        while ((n = in.read(b)) > 0) out.write(b, 0, n);
        in.close(); return out.toByteArray();
    }
    private byte[] readFile(File f) throws IOException { return readAll(new FileInputStream(f)); }
    private void writeFile(File f, byte[] data) throws IOException {
        FileOutputStream out = new FileOutputStream(f); out.write(data); out.close();
    }
    private String join(String sep, List<String> list) {
        StringBuilder sb = new StringBuilder();
        for (int i=0;i<list.size();i++) { if (i>0) sb.append(sep); sb.append(list.get(i)); }
        return sb.toString();
    }
    private String json(String s) {
        if (s == null) return "\"\"";
        StringBuilder b = new StringBuilder("\"");
        for (char c : s.toCharArray()) {
            if (c=='"') b.append("\\\""); else if (c=='\\') b.append("\\\\");
            else if (c=='\n') b.append("\\n"); else if (c >= 0x20) b.append(c);
        }
        return b.append("\"").toString();
    }
    private float[] decodeWav(byte[] data) {
        if (data == null || data.length < 44) return null;
        try {
            String sig = new String(data,0,4,"US-ASCII"), wav = new String(data,8,4,"US-ASCII");
            if (!"RIFF".equals(sig) || !"WAVE".equals(wav)) return null;
            int pos = 12, channels=1, bits=16, dataOff=-1, dataLen=-1;
            while (pos + 8 <= data.length) {
                String id = new String(data,pos,4,"US-ASCII");
                int len = le32(data,pos+4), body = pos+8;
                if (body + len > data.length) break;
                if ("fmt ".equals(id) && len >= 16) {
                    channels = le16(data,body+2); bits = le16(data,body+14);
                } else if ("data".equals(id)) { dataOff=body; dataLen=len; break; }
                pos = body + len + (len & 1);
            }
            if (dataOff < 0 || dataLen <= 0 || bits != 16) return null;
            int total = dataLen/2;
            float[] out = new float[total];
            for (int i=0;i<total;i++) out[i] = (short)le16(data,dataOff+i*2) / 32768.0f;
            if (channels > 1) {
                int mono = total/channels; float[] m = new float[mono];
                for (int i=0;i<mono;i++) {
                    float s=0; for (int c=0;c<channels;c++) s += out[i*channels+c];
                    m[i]=s/channels;
                }
                return m;
            }
            return out;
        } catch (Throwable t) { Log.e(TAG, "decodeWav", t); return null; }
    }
    private void writeLE16(OutputStream o, int v) throws IOException {
        o.write(v & 0xff); o.write((v >> 8) & 0xff);
    }
    private void writeLE32(OutputStream o, int v) throws IOException {
        o.write(v & 0xff); o.write((v >> 8) & 0xff); o.write((v >> 16) & 0xff); o.write((v >> 24) & 0xff);
    }
    private int le16(byte[] d,int p) { return (d[p]&0xff)|((d[p+1]&0xff)<<8); }
    private int le32(byte[] d,int p) {
        return (d[p]&0xff)|((d[p+1]&0xff)<<8)|((d[p+2]&0xff)<<16)|((d[p+3]&0xff)<<24);
    }
}
