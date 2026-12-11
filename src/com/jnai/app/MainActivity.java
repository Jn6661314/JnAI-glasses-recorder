package com.jnai.app;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.webkit.ConsoleMessage;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

public class MainActivity extends Activity {
    private WebView web;
    private NativeBridge bridge;
    private static final int REQ = 1001;
    private String pendingAction = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        bridge = new NativeBridge(this);
        bridge.setActivity(this);

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setGeolocationEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setTextZoom(100);

        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient(){
            @Override public boolean onConsoleMessage(ConsoleMessage m){
                android.util.Log.d("JNAIJS", m.message() + " @" + m.lineNumber());
                return true;
            }
            @Override public void onGeolocationPermissionsShowPrompt(String origin,
                    GeolocationPermissions.Callback callback) {
                // 应用已申请定位权限，WebView 内 H5 定位直接放行
                callback.invoke(origin, true, false);
            }
        });
        web.addJavascriptInterface(bridge, "Native");
        web.addJavascriptInterface(new UI(), "UI");
        bridge.setWebView(new NativeBridge.WebViewRef() {
            @Override public void eval(String js) {
                try {
                    if (web != null && !isDestroyed() && web.isAttachedToWindow())
                        web.evaluateJavascript(js, null);
                } catch (Throwable ignored) {}
            }
        });
        String url = "file:///android_asset/index.html";
        if (getIntent() != null && getIntent().getDataString() != null) {
            String d = getIntent().getDataString();
            int h = d.indexOf('#');
            if (h >= 0) url += d.substring(h);
        }
        web.loadUrl(url);

        new Thread(new Runnable(){ public void run(){ bridge.initAsr(); } }, "asr-warmup").start();
    }

    /** 按功能点返回所需权限，避免一次申请全部被系统整体拒绝 */
    private String[] permsFor(String action) {
        if (action == null) action = "";
        if ("record".equals(action) || "f2f".equals(action)) {
            // 录音 + 读取音频文件权限（内部存储虽不需要授权，仍显式申请以访问系统录音）
            if (Build.VERSION.SDK_INT >= 33)
                return new String[]{ Manifest.permission.RECORD_AUDIO, Manifest.permission.READ_MEDIA_AUDIO };
            if (Build.VERSION.SDK_INT >= 21)
                return new String[]{ Manifest.permission.RECORD_AUDIO, Manifest.permission.READ_EXTERNAL_STORAGE };
            return new String[]{ Manifest.permission.RECORD_AUDIO };
        }
        if ("scan".equals(action)) {
            if (Build.VERSION.SDK_INT >= 31)
                return new String[]{ Manifest.permission.BLUETOOTH_SCAN,
                        Manifest.permission.BLUETOOTH_CONNECT,
                        Manifest.permission.ACCESS_FINE_LOCATION };
            return new String[]{ Manifest.permission.ACCESS_FINE_LOCATION };
        }
        if ("loc".equals(action) || "map".equals(action))
            return new String[]{ Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION };
        if ("intercom".equals(action)) {
            if (Build.VERSION.SDK_INT >= 31)
                return new String[]{ Manifest.permission.RECORD_AUDIO,
                        Manifest.permission.BLUETOOTH_CONNECT };
            return new String[]{ Manifest.permission.RECORD_AUDIO };
        }
        return new String[0];
    }

    public boolean hasPerms(String action) {
        for (String p : permsFor(action))
            if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) return false;
        return true;
    }

    /** 由 JS 在具体功能入口调用：申请权限，结果回调后 JS 自动重试原操作 */
    public void requestPerms(String action) {
        String[] ps = permsFor(action);
        if (ps.length == 0 || hasPerms(action)) {
            notifyBridge(action, true);
            return;
        }
        pendingAction = action;
        requestPermissions(ps, REQ);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ) return;
        boolean granted = grantResults.length > 0;
        for (int r : grantResults) if (r != PackageManager.PERMISSION_GRANTED) { granted = false; break; }
        notifyBridge(pendingAction, granted);
        pendingAction = null;
        if (!granted) Toast.makeText(this, "未获得权限，功能无法启动", Toast.LENGTH_SHORT).show();
    }

    private void notifyBridge(String action, boolean granted) {
        if (bridge != null) bridge.onPermsResult(action, granted);
    }

    @Override
    public void onBackPressed() {
        web.evaluateJavascript("if(typeof onBack==='function'){onBack();}", null);
    }

    public class UI {
        @JavascriptInterface public String ping() { return "pong"; }
        @JavascriptInterface public void goPage(final String page) {
            runOnUiThread(new Runnable(){ public void run(){
                web.evaluateJavascript("nav('" + page + "')", null);
            }});
        }
        @JavascriptInterface public void toast(final String msg) {
            runOnUiThread(new Runnable(){ public void run(){
                Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
            }});
        }
    }
}
