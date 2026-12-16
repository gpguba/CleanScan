package com.gerf.cleanscan;

import android.Manifest;
import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.Rect;
import android.graphics.pdf.PdfRenderer;
import android.database.Cursor;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.MediaStore;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.Scope;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Hosts the scanner UI (assets/) in a WebView served from a private https origin,
 * and gives it the few native things a web page can't do on its own:
 * picking photos, saving/sharing files, on-device OCR and Google Drive sign-in.
 */
public class MainActivity extends Activity {
    static final String TAG = "CleanScan";
    static final String HOST = "appassets.androidplatform.net";
    static final String ORIGIN = "https://" + HOST;
    static final String[] SCOPES = {
            "https://www.googleapis.com/auth/drive.appdata",
            "https://www.googleapis.com/auth/drive.file"
    };

    private static final int REQ_PICK = 11;
    private static final int REQ_CAPTURE = 12;
    private static final int REQ_PERM_WEB = 13;
    private static final int REQ_PERM_CAPTURE = 14;
    private static final int REQ_AUTH = 15;
    private static final int REQ_PDF = 16;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private Uri captureUri;
    private File captureFile;
    private PermissionRequest pendingWebPermission;
    private String pendingAuthCb;
    private volatile boolean pageReady;
    // imported files waiting for the page: groups of {kind: images|pdf, name, src, files[]}
    private final ArrayList<JSONObject> incoming = new ArrayList<>();
    private final Map<String, OutputStream> writers = new HashMap<>();
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private TextRecognizer recognizer;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        applyBars(0xFFFFFFFF, true);
        if (0 != (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE)) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        cleanDir("cap");
        cleanDir("work");

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setBackgroundColor(Color.WHITE);
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());
        setContentView(web);

        handleIncoming(getIntent());
        web.loadUrl(ORIGIN + "/index.html");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIncoming(intent);
    }

    @Override
    protected void onPause() {
        super.onPause();
        js("window.CSApp&&CSApp.onPause()");
    }

    @Override
    protected void onResume() {
        super.onResume();
        js("window.CSApp&&CSApp.onResume()");
    }

    @Override
    protected void onDestroy() {
        if (recognizer != null) recognizer.close();
        io.shutdown();
        if (web != null) web.destroy();
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (web == null) {
            finish();
            return;
        }
        web.evaluateJavascript("window.CSApp?CSApp.back():false", v -> {
            if (!"true".equals(v)) finish();
        });
    }

    // ------------------------------------------------------------------ web client

    private class Client extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (!HOST.equals(u.getHost())) return null;
            String path = u.getPath();
            if (path == null || path.isEmpty() || path.equals("/")) path = "/index.html";
            try {
                InputStream in;
                if (path.startsWith("/_in/")) {
                    File f = new File(FilesProvider.dir(MainActivity.this, "in"), new File(path).getName());
                    in = new FileInputStream(f);
                } else {
                    in = getAssets().open(path.substring(1));
                }
                String mime = mimeOf(path);
                boolean text = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json");
                WebResourceResponse r = new WebResourceResponse(mime, text ? "utf-8" : null, in);
                Map<String, String> h = new HashMap<>();
                h.put("Cache-Control", "no-cache");
                r.setResponseHeaders(h);
                return r;
            } catch (IOException e) {
                return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found",
                        new HashMap<>(), new ByteArrayInputStream(new byte[0]));
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (HOST.equals(u.getHost())) return false;
            openExternal(u.toString());
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // The page crashed (usually out of memory); start fresh rather than close.
            web = null;
            recreate();
            return true;
        }
    }

    private class Chrome extends WebChromeClient {
        @Override
        public void onPermissionRequest(final PermissionRequest request) {
            runOnUiThread(() -> {
                Uri origin = request.getOrigin();
                boolean video = false;
                for (String r : request.getResources()) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) video = true;
                }
                if (origin == null || !HOST.equals(origin.getHost()) || !video) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else {
                    if (pendingWebPermission != null) pendingWebPermission.deny();
                    pendingWebPermission = request;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERM_WEB);
                }
            });
        }

        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = cb;
            if (params.isCaptureEnabled()) {
                if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    launchCapture();
                } else {
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_PERM_CAPTURE);
                }
            } else {
                pickImages(params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
            }
            return true;
        }

        @Override
        public boolean onConsoleMessage(ConsoleMessage m) {
            Log.d(TAG, m.message() + " @" + m.sourceId() + ":" + m.lineNumber());
            return true;
        }
    }

    // ------------------------------------------------------------------ photos in

    private void pickImages(boolean multiple) {
        Intent i;
        if (Build.VERSION.SDK_INT >= 33) {
            i = new Intent(MediaStore.ACTION_PICK_IMAGES);
            if (multiple) i.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit());
        } else {
            i = getContentIntent(multiple);
        }
        try {
            startActivityForResult(i, REQ_PICK);
        } catch (ActivityNotFoundException e) {
            try {
                startActivityForResult(getContentIntent(multiple), REQ_PICK);
            } catch (ActivityNotFoundException e2) {
                deliverFiles(null);
            }
        }
    }

    private Intent getContentIntent(boolean multiple) {
        Intent i = new Intent(Intent.ACTION_GET_CONTENT);
        i.setType("image/*");
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
        return i;
    }

    private void launchCapture() {
        try {
            String name = "cap_" + System.currentTimeMillis() + ".jpg";
            captureFile = new File(FilesProvider.dir(this, "cap"), name);
            captureUri = FilesProvider.uriFor("cap", name);
            Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            i.putExtra(MediaStore.EXTRA_OUTPUT, captureUri);
            i.setClipData(ClipData.newRawUri("capture", captureUri));
            i.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivityForResult(i, REQ_CAPTURE);
        } catch (Exception e) {
            Log.w(TAG, "capture failed", e);
            deliverFiles(null);
        }
    }

    private void deliverFiles(Uri[] uris) {
        if (fileCallback != null) fileCallback.onReceiveValue(uris);
        fileCallback = null;
    }

    private void handleIncoming(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        final ArrayList<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> l = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (l != null) uris.addAll(l);
        } else if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            uris.add(intent.getData());
        }
        if (uris.isEmpty() && intent.getClipData() != null && (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action))) {
            ClipData cd = intent.getClipData();
            for (int i = 0; i < cd.getItemCount(); i++) if (cd.getItemAt(i).getUri() != null) uris.add(cd.getItemAt(i).getUri());
        }
        if (uris.isEmpty()) return;
        intent.setAction(Intent.ACTION_MAIN); // don't import twice on rotation
        importUris(uris, intent.getType(), "share");
    }

    /** Copy images / render PDF pages into cache/in, then tell the page to pick them up. */
    private void importUris(final List<Uri> uris, final String typeHint, final String src) {
        io.execute(() -> {
            File dir = FilesProvider.dir(this, "in");
            JSONObject images = null;
            int failed = 0;
            for (Uri u : uris) {
                String name = displayName(u);
                String type = null;
                try { type = getContentResolver().getType(u); } catch (Exception ignored) { }
                if (type == null) type = typeHint;
                boolean pdf = "application/pdf".equals(type) || (name != null && name.toLowerCase().endsWith(".pdf"));
                try {
                    if (pdf) {
                        JSONObject g = renderPdf(u, name == null ? "Imported PDF" : name, dir, src);
                        if (g == null) {
                            failed++;
                        } else {
                            synchronized (incoming) {
                                incoming.add(g);
                            }
                        }
                    } else {
                        String n = "in_" + System.nanoTime() + ".img";
                        try (InputStream in = getContentResolver().openInputStream(u);
                             OutputStream out = new FileOutputStream(new File(dir, n))) {
                            if (in == null) { failed++; continue; }
                            copy(in, out);
                        }
                        if (images == null) {
                            images = new JSONObject();
                            images.put("kind", "images");
                            images.put("src", src);
                            images.put("files", new JSONArray());
                        }
                        images.getJSONArray("files").put(n);
                    }
                } catch (Exception e) {
                    Log.w(TAG, "import failed", e);
                    failed++;
                }
            }
            if (images != null) {
                synchronized (incoming) {
                    incoming.add(images);
                }
            }
            if (failed > 0) {
                final int f = failed;
                runOnUiThread(() -> Toast.makeText(this, f == 1 ? "1 file could not be imported" : f + " files could not be imported", Toast.LENGTH_LONG).show());
            }
            if (pageReady) js("window.CSApp&&CSApp.onIncoming()");
        });
    }

    private JSONObject renderPdf(Uri uri, String name, File dir, String src) throws Exception {
        // PdfRenderer needs a seekable file, so copy the PDF first
        File tmp = new File(dir, "src_" + System.nanoTime() + ".pdf");
        try (InputStream in = getContentResolver().openInputStream(uri); OutputStream out = new FileOutputStream(tmp)) {
            if (in == null) return null;
            copy(in, out);
        }
        ParcelFileDescriptor pfd = null;
        PdfRenderer r = null;
        JSONArray files = new JSONArray();
        try {
            pfd = ParcelFileDescriptor.open(tmp, ParcelFileDescriptor.MODE_READ_ONLY);
            r = new PdfRenderer(pfd); // throws for password-protected PDFs
            int n = r.getPageCount();
            for (int i = 0; i < n; i++) {
                status("Importing " + name + " — page " + (i + 1) + " of " + n);
                PdfRenderer.Page pg = r.openPage(i);
                try {
                    // ~200 dpi, at most 2600 px on the long side
                    float k = 200f / 72f;
                    int w = Math.round(pg.getWidth() * k), h = Math.round(pg.getHeight() * k);
                    float fit = Math.min(1f, 2600f / Math.max(w, h));
                    w = Math.max(1, Math.round(w * fit));
                    h = Math.max(1, Math.round(h * fit));
                    Bitmap bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
                    bmp.eraseColor(Color.WHITE);
                    Matrix m = new Matrix();
                    m.setScale((float) w / pg.getWidth(), (float) h / pg.getHeight());
                    pg.render(bmp, null, m, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                    String fn = "pdf_" + System.nanoTime() + "_" + i + ".jpg";
                    try (OutputStream out = new FileOutputStream(new File(dir, fn))) {
                        bmp.compress(Bitmap.CompressFormat.JPEG, 90, out);
                    }
                    bmp.recycle();
                    files.put(fn);
                } finally {
                    pg.close();
                }
            }
        } finally {
            if (r != null) r.close();
            if (pfd != null) pfd.close();
            tmp.delete();
        }
        if (files.length() == 0) return null;
        JSONObject g = new JSONObject();
        g.put("kind", "pdf");
        g.put("name", name);
        g.put("src", src);
        g.put("files", files);
        return g;
    }

    private String displayName(Uri u) {
        try (Cursor c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) return c.getString(0);
        } catch (Exception ignored) {
        }
        String last = u.getLastPathSegment();
        return last == null ? null : new File(last).getName();
    }

    private void status(String text) {
        if (pageReady) js("window.CSApp&&CSApp.onImportStatus(" + JSONObject.quote(text) + ")");
    }

    // ------------------------------------------------------------------ results

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_PICK) {
            Uri[] res = null;
            if (resultCode == RESULT_OK && data != null) {
                ClipData cd = data.getClipData();
                if (cd != null && cd.getItemCount() > 0) {
                    res = new Uri[cd.getItemCount()];
                    for (int i = 0; i < res.length; i++) res[i] = cd.getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    res = new Uri[]{data.getData()};
                }
            }
            deliverFiles(res);
        } else if (requestCode == REQ_CAPTURE) {
            boolean ok = resultCode == RESULT_OK && captureFile != null && captureFile.length() > 0;
            deliverFiles(ok ? new Uri[]{captureUri} : null);
        } else if (requestCode == REQ_PDF) {
            ArrayList<Uri> list = new ArrayList<>();
            if (resultCode == RESULT_OK && data != null) {
                ClipData cd = data.getClipData();
                if (cd != null) for (int i = 0; i < cd.getItemCount(); i++) list.add(cd.getItemAt(i).getUri());
                else if (data.getData() != null) list.add(data.getData());
            }
            if (!list.isEmpty()) {
                status("Importing PDF…");
                importUris(list, "application/pdf", "picker");
            }
        } else if (requestCode == REQ_AUTH) {
            String cb = pendingAuthCb;
            pendingAuthCb = null;
            if (cb == null) return;
            if (data == null) {
                callback(cb, authJson(null, "Sign-in was cancelled.", 16));
                return;
            }
            try {
                AuthorizationResult r = Identity.getAuthorizationClient(this).getAuthorizationResultFromIntent(data);
                callback(cb, authJson(r.getAccessToken(), null, 0));
            } catch (ApiException e) {
                callback(cb, authJson(null, describe(e), e.getStatusCode()));
            } catch (Exception e) {
                callback(cb, authJson(null, String.valueOf(e.getMessage()), -1));
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        boolean granted = results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;
        if (requestCode == REQ_PERM_WEB && pendingWebPermission != null) {
            if (granted) pendingWebPermission.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            else pendingWebPermission.deny();
            pendingWebPermission = null;
        } else if (requestCode == REQ_PERM_CAPTURE) {
            if (granted) launchCapture();
            else deliverFiles(null);
        }
    }

    // ------------------------------------------------------------------ Google Drive auth

    private void authorize(final boolean interactive, final String cb) {
        runOnUiThread(() -> {
            List<Scope> scopes = new ArrayList<>();
            for (String sc : SCOPES) scopes.add(new Scope(sc));
            AuthorizationRequest req = AuthorizationRequest.builder().setRequestedScopes(scopes).build();
            Identity.getAuthorizationClient(this).authorize(req)
                    .addOnSuccessListener(result -> {
                        if (result.hasResolution()) {
                            PendingIntent pi = result.getPendingIntent();
                            if (!interactive || pi == null) {
                                callback(cb, authJson(null, "consent_required", 4));
                                return;
                            }
                            if (pendingAuthCb != null) callback(pendingAuthCb, authJson(null, "superseded", -1));
                            pendingAuthCb = cb;
                            try {
                                startIntentSenderForResult(pi.getIntentSender(), REQ_AUTH, null, 0, 0, 0);
                            } catch (IntentSender.SendIntentException e) {
                                pendingAuthCb = null;
                                callback(cb, authJson(null, String.valueOf(e.getMessage()), -1));
                            }
                        } else {
                            callback(cb, authJson(result.getAccessToken(), null, 0));
                        }
                    })
                    .addOnFailureListener(e -> {
                        int code = (e instanceof ApiException) ? ((ApiException) e).getStatusCode() : -1;
                        callback(cb, authJson(null, describe(e), code));
                    });
        });
    }

    private static String describe(Exception e) {
        if (e instanceof ApiException) {
            int code = ((ApiException) e).getStatusCode();
            if (code == 10) {
                return "Google sign-in isn't set up for this app yet (DEVELOPER_ERROR 10). "
                        + "Register package com.gerf.cleanscan with the app's SHA-1 as an Android "
                        + "OAuth client in Google Cloud, and enable the Google Drive API.";
            }
            if (code == 16 || code == 12501) return "Sign-in was cancelled.";
            if (code == 7) return "No internet connection.";
            return "Google sign-in failed (code " + code + "): " + e.getMessage();
        }
        return String.valueOf(e.getMessage());
    }

    private static String authJson(String token, String error, int code) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", token != null);
            if (token != null) o.put("token", token);
            if (error != null) o.put("error", error);
            o.put("code", code);
        } catch (JSONException ignored) {
        }
        return o.toString();
    }

    // ------------------------------------------------------------------ OCR

    private void runOcr(final File f, final String cb) {
        final Bitmap bmp = BitmapFactory.decodeFile(f.getAbsolutePath());
        f.delete();
        if (bmp == null) {
            callback(cb, "{\"ok\":false,\"error\":\"Could not read image\"}");
            return;
        }
        if (recognizer == null) recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        final int w = bmp.getWidth();
        final int h = bmp.getHeight();
        recognizer.process(InputImage.fromBitmap(bmp, 0))
                .addOnSuccessListener(text -> {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("w", w);
                        o.put("h", h);
                        o.put("text", text.getText());
                        JSONArray lines = new JSONArray();
                        int bi = 0;
                        for (Text.TextBlock b : text.getTextBlocks()) {
                            for (Text.Line l : b.getLines()) {
                                Rect r = l.getBoundingBox();
                                if (r == null) continue;
                                JSONObject lo = new JSONObject();
                                lo.put("t", l.getText());
                                lo.put("x", r.left);
                                lo.put("y", r.top);
                                lo.put("w", r.width());
                                lo.put("h", r.height());
                                lo.put("b", bi);
                                lines.put(lo);
                            }
                            bi++;
                        }
                        o.put("lines", lines);
                        callback(cb, o.toString());
                    } catch (JSONException e) {
                        callback(cb, "{\"ok\":false,\"error\":\"json\"}");
                    }
                    bmp.recycle();
                })
                .addOnFailureListener(e -> {
                    callback(cb, errJson(e.getMessage()));
                    bmp.recycle();
                });
    }

    // ------------------------------------------------------------------ files out

    private void finishFile(String id, String name, String mime, String action, String cb) {
        File work = new File(FilesProvider.dir(this, "work"), safe(id));
        try {
            if ("ocr".equals(action)) {
                runOnUiThread(() -> runOcr(work, cb));
                return;
            }
            String clean = safe(name);
            if ("save".equals(action) || "saveImage".equals(action)) {
                String where = saveToMediaStore(work, clean, mime, "saveImage".equals(action));
                work.delete();
                callback(cb, okJson(where));
                return;
            }
            File out = new File(FilesProvider.dir(this, "out"), clean);
            if (out.exists()) out.delete();
            if (!work.renameTo(out)) throw new IOException("rename failed");
            if ("share".equals(action)) {
                ArrayList<Uri> one = new ArrayList<>();
                one.add(FilesProvider.uriFor("out", clean));
                shareUris(one, mime);
            } else if ("open".equals(action)) {
                Intent v = new Intent(Intent.ACTION_VIEW);
                v.setDataAndType(FilesProvider.uriFor("out", clean), mime);
                v.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    startActivity(v);
                } catch (ActivityNotFoundException e) {
                    callback(cb, errJson("No app found to open this file."));
                    return;
                }
            }
            callback(cb, okJson(clean));
        } catch (Exception e) {
            Log.w(TAG, "file action failed", e);
            callback(cb, errJson(e.getMessage()));
        }
    }

    private String saveToMediaStore(File src, String name, String mime, boolean image) throws IOException {
        String rel = (image ? Environment.DIRECTORY_PICTURES : Environment.DIRECTORY_DOWNLOADS) + "/CleanScan";
        ContentValues v = new ContentValues();
        v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
        v.put(MediaStore.MediaColumns.RELATIVE_PATH, rel);
        v.put(MediaStore.MediaColumns.IS_PENDING, 1);
        Uri coll = image
                ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                : MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
        ContentResolver cr = getContentResolver();
        Uri item = cr.insert(coll, v);
        if (item == null) throw new IOException("Could not create file in " + rel);
        try (InputStream in = new FileInputStream(src); OutputStream out = cr.openOutputStream(item)) {
            if (out == null) throw new IOException("Could not write file");
            copy(in, out);
        } catch (IOException e) {
            cr.delete(item, null, null);
            throw e;
        }
        v.clear();
        v.put(MediaStore.MediaColumns.IS_PENDING, 0);
        cr.update(item, v, null, null);
        return rel + "/" + name;
    }

    private void shareUris(ArrayList<Uri> uris, String mime) {
        if (uris.isEmpty()) return;
        Intent s;
        if (uris.size() == 1) {
            s = new Intent(Intent.ACTION_SEND);
            s.putExtra(Intent.EXTRA_STREAM, uris.get(0));
        } else {
            s = new Intent(Intent.ACTION_SEND_MULTIPLE);
            s.putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris);
        }
        s.setType(mime);
        ClipData clip = ClipData.newRawUri("", uris.get(0));
        for (int i = 1; i < uris.size(); i++) clip.addItem(new ClipData.Item(uris.get(i)));
        s.setClipData(clip);
        s.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        Intent chooser = Intent.createChooser(s, "Share");
        chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        runOnUiThread(() -> {
            try {
                startActivity(chooser);
            } catch (ActivityNotFoundException ignored) {
            }
        });
    }

    // ------------------------------------------------------------------ bridge

    private class Bridge {
        @JavascriptInterface
        public String info() {
            JSONObject o = new JSONObject();
            try {
                o.put("native", true);
                o.put("version", getPackageManager().getPackageInfo(getPackageName(), 0).versionName);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
                o.put("ocr", true);
                o.put("drive", true);
            } catch (Exception ignored) {
            }
            return o.toString();
        }

        @JavascriptInterface
        public void ready() {
            pageReady = true;
            boolean any;
            synchronized (incoming) {
                any = !incoming.isEmpty();
            }
            if (any) js("window.CSApp&&CSApp.onIncoming()");
        }

        @JavascriptInterface
        public String takeIncoming() {
            JSONArray a = new JSONArray();
            synchronized (incoming) {
                for (JSONObject g : incoming) a.put(g);
                incoming.clear();
            }
            return a.toString();
        }

        @JavascriptInterface
        public void pickPdfs() {
            runOnUiThread(() -> {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("application/pdf");
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(i, REQ_PDF);
                } catch (ActivityNotFoundException e) {
                    Toast.makeText(MainActivity.this, "No file picker found", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void removeIncoming(String namesJson) {
            io.execute(() -> {
                try {
                    JSONArray a = new JSONArray(namesJson);
                    File dir = FilesProvider.dir(MainActivity.this, "in");
                    for (int i = 0; i < a.length(); i++) new File(dir, new File(a.getString(i)).getName()).delete();
                } catch (JSONException e) {
                    Log.w(TAG, "removeIncoming", e);
                }
            });
        }

        @JavascriptInterface
        public void clearIncoming() {
            io.execute(() -> cleanDir("in"));
        }

        @JavascriptInterface
        public void fileBegin(String id) {
            synchronized (writers) {
                closeWriter(id);
                try {
                    writers.put(id, new FileOutputStream(new File(FilesProvider.dir(MainActivity.this, "work"), safe(id))));
                } catch (IOException e) {
                    Log.w(TAG, "fileBegin", e);
                }
            }
        }

        @JavascriptInterface
        public boolean fileChunk(String id, String b64) {
            synchronized (writers) {
                OutputStream o = writers.get(id);
                if (o == null) return false;
                try {
                    o.write(Base64.decode(b64, Base64.DEFAULT));
                    return true;
                } catch (Exception e) {
                    Log.w(TAG, "fileChunk", e);
                    return false;
                }
            }
        }

        @JavascriptInterface
        public void fileEnd(final String id, final String name, final String mime, final String action, final String cb) {
            synchronized (writers) {
                closeWriter(id);
            }
            io.execute(() -> finishFile(id, name, mime, action, cb));
        }

        @JavascriptInterface
        public void shareKept(String namesJson, String mime) {
            try {
                JSONArray a = new JSONArray(namesJson);
                ArrayList<Uri> uris = new ArrayList<>();
                for (int i = 0; i < a.length(); i++) uris.add(FilesProvider.uriFor("out", safe(a.getString(i))));
                shareUris(uris, mime);
            } catch (JSONException e) {
                Log.w(TAG, "shareKept", e);
            }
        }

        @JavascriptInterface
        public void clearOut() {
            io.execute(() -> cleanDir("out"));
        }

        @JavascriptInterface
        public void authorize(boolean interactive, String cb) {
            MainActivity.this.authorize(interactive, cb);
        }

        @JavascriptInterface
        public void openUrl(String url) {
            if (url != null && (url.startsWith("https://") || url.startsWith("http://"))) openExternal(url);
        }

        @JavascriptInterface
        public void vibrate(int ms) {
            Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
            if (v != null && v.hasVibrator()) {
                v.vibrate(VibrationEffect.createOneShot(Math.max(1, Math.min(ms, 500)), VibrationEffect.DEFAULT_AMPLITUDE));
            }
        }

        @JavascriptInterface
        public void keepAwake(final boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void setBars(final String color, final boolean darkIcons) {
            runOnUiThread(() -> {
                try {
                    applyBars(Color.parseColor(color), darkIcons);
                } catch (IllegalArgumentException ignored) {
                }
            });
        }

        @JavascriptInterface
        public void toast(final String msg) {
            runOnUiThread(() -> Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public void exitApp() {
            runOnUiThread(MainActivity.this::finish);
        }
    }

    // ------------------------------------------------------------------ helpers

    private void js(final String code) {
        runOnUiThread(() -> {
            if (web != null) web.evaluateJavascript(code, null);
        });
    }

    private void callback(String id, String json) {
        if (id == null) return;
        js("window.CSNative&&CSNative.cb(" + JSONObject.quote(id) + "," + json + ")");
    }

    private static String okJson(String detail) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("detail", detail);
        } catch (JSONException ignored) {
        }
        return o.toString();
    }

    private static String errJson(String msg) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("error", msg == null ? "Failed" : msg);
        } catch (JSONException ignored) {
        }
        return o.toString();
    }

    private void closeWriter(String id) {
        OutputStream o = writers.remove(id);
        if (o != null) {
            try {
                o.close();
            } catch (IOException ignored) {
            }
        }
    }

    private void openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (ActivityNotFoundException ignored) {
        }
    }

    private void applyBars(int color, boolean darkIcons) {
        Window w = getWindow();
        w.setStatusBarColor(color);
        w.setNavigationBarColor(color);
        int flags = 0;
        if (darkIcons) flags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        w.getDecorView().setSystemUiVisibility(flags);
    }

    private void cleanDir(String folder) {
        File[] files = FilesProvider.dir(this, folder).listFiles();
        if (files == null) return;
        for (File f : files) f.delete();
    }

    static String safe(String name) {
        if (name == null) name = "";
        String s = name.replaceAll("[^A-Za-z0-9 ._()\\-]", "_").trim();
        while (s.startsWith(".")) s = s.substring(1);
        if (s.isEmpty()) s = "file";
        if (s.length() > 120) s = s.substring(s.length() - 120);
        return s;
    }

    static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    static String mimeOf(String name) {
        String n = name == null ? "" : name.toLowerCase();
        if (n.endsWith(".html") || n.endsWith(".htm")) return "text/html";
        if (n.endsWith(".js")) return "application/javascript";
        if (n.endsWith(".css")) return "text/css";
        if (n.endsWith(".json")) return "application/json";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".pdf")) return "application/pdf";
        if (n.endsWith(".txt")) return "text/plain";
        if (n.endsWith(".zip")) return "application/zip";
        return "application/octet-stream";
    }
}
