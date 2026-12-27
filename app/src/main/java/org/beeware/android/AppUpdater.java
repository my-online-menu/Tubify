package org.beeware.android;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.webkit.WebView;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/**
 * Downloads a published release and hands it to Android's installer, which asks
 * the user to confirm and only accepts an APK signed with this app's key.
 */
class AppUpdater {

    private static final String RELEASES =
            "https://github.com/my-online-menu/Tubify/releases/download/";

    private final Activity activity;
    private final WebView webView;
    private final File apk;
    private volatile boolean running = false;

    AppUpdater(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
        this.apk = new File(new File(activity.getCacheDir(), "shared"), "tubify-update.apk");
        deleteInstalledUpdate();
    }

    String currentVersion() {
        try {
            return activity.getPackageManager()
                    .getPackageInfo(activity.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "";
        }
    }

    /** Version of the verified update waiting to be installed, or "". */
    String downloadedVersion() {
        if (running || !apk.exists()) return "";
        PackageInfo info = activity.getPackageManager().getPackageArchiveInfo(apk.getPath(), 0);
        return info == null || info.versionName == null ? "" : info.versionName;
    }

    /** Free the ~50 MB once the downloaded version is no longer newer than this one. */
    @SuppressWarnings("deprecation")
    private void deleteInstalledUpdate() {
        try {
            PackageInfo update = activity.getPackageManager().getPackageArchiveInfo(apk.getPath(), 0);
            PackageInfo current = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
            if (update == null || update.versionCode <= current.versionCode) apk.delete();
        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    void download(String version, String sha256) {
        if (running || !version.matches("\\d+(\\.\\d+){1,3}") || !sha256.matches("[0-9a-f]{64}")) return;
        running = true;
        new Thread(() -> {
            try {
                fetch(RELEASES + "v" + version + "/tubify.apk", sha256);
                report("onUpdateReady()");
                install();
            } catch (Exception e) {
                e.printStackTrace();
                report("onUpdateFailed()");
            } finally {
                running = false;
            }
        }).start();
    }

    private void fetch(String url, String sha256) throws Exception {
        apk.getParentFile().mkdirs();
        // Only a complete, verified download ever gets the final name.
        File part = new File(apk.getPath() + ".part");
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(20000);
        try {
            if (connection.getResponseCode() != 200) {
                throw new Exception("HTTP " + connection.getResponseCode());
            }
            long total = connection.getContentLength(), done = 0;
            int shown = -1;
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            try (InputStream in = connection.getInputStream();
                 OutputStream out = new FileOutputStream(part)) {
                int n;
                while ((n = in.read(buffer)) != -1) {
                    out.write(buffer, 0, n);
                    digest.update(buffer, 0, n);
                    done += n;
                    int percent = total > 0 ? (int) (done * 100 / total) : 0;
                    if (percent != shown) report("onUpdateProgress(" + (shown = percent) + ")");
                }
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : digest.digest()) hex.append(String.format("%02x", b));
            if (!hex.toString().equals(sha256)) throw new Exception("Checksum mismatch");
            apk.delete();
            if (!part.renameTo(apk)) throw new Exception("Could not store the update");
        } finally {
            part.delete();
            connection.disconnect();
        }
    }

    void install() {
        if (!apk.exists()) {
            report("onUpdateFailed()");
            return;
        }
        Uri uri = FileProvider.getUriForFile(
                activity, "com.selvi.ytmp3.ytmp3.fileprovider", apk);
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(intent);
            } catch (Exception e) {
                e.printStackTrace();
                report("onUpdateFailed()");
            }
        });
    }

    private void report(String js) {
        webView.post(() -> webView.evaluateJavascript(js, null));
    }
}
