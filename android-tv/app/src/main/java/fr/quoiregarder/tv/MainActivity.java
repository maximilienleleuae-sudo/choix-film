package fr.quoiregarder.tv;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.SearchManager;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;

/**
 * Coquille Android TV de « Quoi regarder » : une WebView plein écran sur le site, qui sait en
 * plus lancer les applis (VLC, Smarters, Prime Video…) que le site demande d'ouvrir.
 */
public class MainActivity extends Activity {

    private static final String HOME_URL = "https://choix-film.pages.dev/";

    // Pages qui restent dans l'appli (le site et la connexion Cloudflare Access / Google).
    // Toute autre adresse ouverte en pleine page part vers l'appli Android correspondante.
    private static final String[] INTERNAL_HOSTS = {
            "choix-film.pages.dev",
            "cloudflareaccess.com",
            "accounts.google.com",
            "google.com",
            "gstatic.com",
            "googleusercontent.com",
    };

    // Le fournisseur IPTV filtre certains user-agents : mêmes essais que le script Home Assistant.
    private static final String[] IPTV_USER_AGENTS = {
            "IPTVSmarters",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
            "okhttp/4.9.3",
    };

    private static final int REQUEST_VLC = 4242;

    private WebView web;
    private volatile String currentHost = "";
    private String pendingPlayId = null;
    private FrameLayout root;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(16, 18, 26));
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(16, 18, 26));
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        // Le site détecte l'appli TV grâce à ce suffixe (sélecteur Max / Mathieu, mode TV…).
        s.setUserAgentString(s.getUserAgentString() + " QuoiRegarderTV/2");
        web.addJavascriptInterface(new Bridge(), "QuoiRegarderTV");

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (Build.VERSION.SDK_INT >= 21) cm.setAcceptThirdPartyCookies(web, true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(request.getUrl().toString());
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(url);
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                Uri u = Uri.parse(url);
                currentHost = u.getHost() == null ? "" : u.getHost().toLowerCase();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline();
            }
        });

        // Plein écran des bandes-annonces YouTube.
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (fullscreenView != null) { callback.onCustomViewHidden(); return; }
                fullscreenView = view;
                fullscreenCallback = callback;
                root.addView(view, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
                web.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen();
            }
        });

        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(HOME_URL);
    }

    /**
     * Pont réservé au site : lit l'API Xtream du fournisseur IPTV (liste des épisodes d'une
     * série) depuis la TV, donc depuis l'IP de la maison — impossible depuis le navigateur
     * (CORS + contenu http dans une page https). Réponse rendue via window.__tvHttpCb(id, ok, corps).
     */
    private class Bridge {
        /**
         * Lance VLC en attendant son résultat : à la fermeture, VLC renvoie la position atteinte et
         * la durée (déjà vu automatique, reprise). positionMs : reprise ("0" = depuis le début).
         */
        @JavascriptInterface
        public void playInVlc(final String id, final String url, final String title, final String positionMs) {
            playInVlcMode(id, url, title, positionMs, "player");
        }

        /**
         * Prime Video : fiche du titre si on a son lien (JustWatch), sinon recherche du titre, sinon
         * simple ouverture de l'appli — sans jamais passer par le Play Store ni le navigateur.
         */
        @JavascriptInterface
        public void openPrime(final String url, final String title) {
            if (!"choix-film.pages.dev".equals(currentHost)) return;
            runOnUiThread(() -> launchPrime(url, title));
        }

        /**
         * Netflix : fiche du titre (lien JustWatch « netflix.com/title/… ») dans l'appli Netflix,
         * sinon simple ouverture de l'appli.
         */
        @JavascriptInterface
        public void openNetflix(final String url, final String title) {
            if (!"choix-film.pages.dev".equals(currentHost)) return;
            runOnUiThread(() -> launchNetflix(url, title));
        }

        /** mode : "player" (lecteur VLC direct), "start" (VLC choisit), "notype" (sans type MIME). */
        // Niveau du pont : 3 = VLC gère seul la reprise (aucun extra par défaut, « +fs » = depuis le début).
        @JavascriptInterface
        public int apiLevel() {
            return 4;
        }

        // Niveau 4 : ouvre un titre dans l'appli LoveMarcel (lien de sa fiche lovemarcel.fr).
        @JavascriptInterface
        public void openLoveMarcel(final String url, final String title) {
            if (!"choix-film.pages.dev".equals(currentHost)) return;
            runOnUiThread(() -> launchLoveMarcel(url, title));
        }

        @JavascriptInterface
        public void playInVlcMode(final String id, final String url, final String title, final String positionMs, final String mode) {
            if (!"choix-film.pages.dev".equals(currentHost) || url == null || !(url.startsWith("http://") || url.startsWith("https://"))) return;
            runOnUiThread(() -> launchVlc(id, url, title, positionMs, mode));
        }

        @JavascriptInterface
        public void httpGet(final String id, final String url) {
            final boolean allowed = "choix-film.pages.dev".equals(currentHost)
                    && url != null
                    && (url.startsWith("http://") || url.startsWith("https://"))
                    && url.contains("/player_api.php?");
            new Thread(() -> {
                boolean ok = false;
                String body = "";
                if (allowed) {
                    for (String ua : IPTV_USER_AGENTS) {
                        try {
                            body = fetch(url, ua);
                            ok = true;
                            break;
                        } catch (Exception e) {
                            body = String.valueOf(e.getMessage());
                        }
                    }
                } else {
                    body = "refusé";
                }
                final String js = "window.__tvHttpCb && window.__tvHttpCb(" + JSONObject.quote(id) + ","
                        + ok + "," + JSONObject.quote(body) + ")";
                runOnUiThread(() -> web.evaluateJavascript(js, null));
            }).start();
        }
    }

    // Appli Prime Video : version TV, puis version téléphone.
    private static final String[] PRIME_PACKAGES = { "com.amazon.amazonvideo.livingroom", "com.amazon.avod.thirdpartyclient" };

    private boolean tryStart(Intent i) {
        try {
            startActivity(i);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void launchPrime(String url, String title) {
        for (String pkg : PRIME_PACKAGES) {
            if (url != null && url.startsWith("https://")) {
                Intent v = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                v.setPackage(pkg);
                if (tryStart(v)) return;
            }
            if (title != null && !title.isEmpty()) {
                Intent s = new Intent(Intent.ACTION_SEARCH);
                s.setPackage(pkg);
                s.putExtra(SearchManager.QUERY, title);
                if (tryStart(s)) {
                    Toast.makeText(this, "Prime Video : recherche « " + title + " »", Toast.LENGTH_SHORT).show();
                    return;
                }
            }
            Intent l = getPackageManager().getLeanbackLaunchIntentForPackage(pkg);
            if (l == null) l = getPackageManager().getLaunchIntentForPackage(pkg);
            if (l != null && tryStart(l)) {
                if (title != null && !title.isEmpty()) Toast.makeText(this, "Cherche « " + title + " » dans Prime Video", Toast.LENGTH_LONG).show();
                return;
            }
        }
        Toast.makeText(this, "Prime Video n'est pas installé", Toast.LENGTH_LONG).show();
    }

    // Appli Netflix : version TV, puis version téléphone.
    // Appli LoveMarcel (VOD Factory) : son identifiant n'est pas connu à coup sûr, on la cherche parmi
    // les applis installées (nom « LoveMarcel », ou identifiant contenant « marcel » / « queerscreen »).
    private List<String> findLoveMarcelPackages() {
        List<String> found = new ArrayList<>();
        PackageManager pm = getPackageManager();
        for (String cat : new String[] { Intent.CATEGORY_LEANBACK_LAUNCHER, Intent.CATEGORY_LAUNCHER }) {
            Intent q = new Intent(Intent.ACTION_MAIN);
            q.addCategory(cat);
            for (ResolveInfo ri : pm.queryIntentActivities(q, 0)) {
                String pkg = ri.activityInfo.packageName;
                String label = String.valueOf(ri.loadLabel(pm)).toLowerCase();
                String p = pkg.toLowerCase();
                if ((label.contains("marcel") || p.contains("marcel") || p.contains("queerscreen")) && !found.contains(pkg)) found.add(pkg);
            }
        }
        return found;
    }

    private void launchLoveMarcel(String url, String title) {
        boolean hasUrl = url != null && url.startsWith("https://");
        // 1. Lien de la fiche, si l'appli déclare gérer les liens lovemarcel.fr (jamais le navigateur).
        if (hasUrl && Build.VERSION.SDK_INT >= 30) {
            Intent v = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            v.addCategory(Intent.CATEGORY_BROWSABLE);
            v.addFlags(Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER);
            if (tryStart(v)) return;
        }
        // 2. Lien envoyé directement à l'appli, puis simple ouverture de l'appli.
        for (String pkg : findLoveMarcelPackages()) {
            if (hasUrl) {
                Intent v = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                v.setPackage(pkg);
                if (tryStart(v)) return;
            }
            Intent l = getPackageManager().getLeanbackLaunchIntentForPackage(pkg);
            if (l == null) l = getPackageManager().getLaunchIntentForPackage(pkg);
            if (l != null && tryStart(l)) {
                if (title != null && !title.isEmpty()) Toast.makeText(this, "Cherche « " + title + " » dans LoveMarcel", Toast.LENGTH_LONG).show();
                return;
            }
        }
        Toast.makeText(this, "Appli LoveMarcel introuvable sur cette TV", Toast.LENGTH_LONG).show();
    }

    private static final String[] NETFLIX_PACKAGES = { "com.netflix.ninja", "com.netflix.mediaclient" };

    private void launchNetflix(String url, String title) {
        for (String pkg : NETFLIX_PACKAGES) {
            if (url != null && url.startsWith("https://")) {
                Intent v = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                v.setPackage(pkg);
                v.putExtra("source", "30"); // demandé par l'appli Netflix TV pour les liens externes
                if (tryStart(v)) return;
            }
            Intent l = getPackageManager().getLeanbackLaunchIntentForPackage(pkg);
            if (l == null) l = getPackageManager().getLaunchIntentForPackage(pkg);
            if (l != null && tryStart(l)) {
                if (title != null && !title.isEmpty()) Toast.makeText(this, "Cherche « " + title + " » dans Netflix", Toast.LENGTH_LONG).show();
                return;
            }
        }
        Toast.makeText(this, "Netflix n'est pas installé", Toast.LENGTH_LONG).show();
    }

    private void launchVlc(String id, String url, String title, String positionMs, String mode) {
        long pos = 0;
        try { pos = Long.parseLong(positionMs); } catch (Exception ignored) { }
        Intent i = new Intent(Intent.ACTION_VIEW);
        if (mode == null) mode = "notype";
        String base = mode.split("\\+")[0];
        if ("notype".equals(base)) i.setData(Uri.parse(url));
        else i.setDataAndType(Uri.parse(url), "video/*");
        if (title != null && !title.isEmpty()) i.putExtra("title", title);
        // Extras pilotés par le site (sans réinstaller l'appli) : le mode peut contenir
        // « +fs » (ajouter from_start) et « +nopos » (ne pas transmettre la position).
        // Sur le Google TV Streamer, from_start avec la méthode « notype » donne un écran noir.
        if (pos > 0 && !mode.contains("+nopos")) i.putExtra("position", pos);
        if (mode.contains("+fs")) i.putExtra("from_start", pos <= 0);
        pendingPlayId = id;
        if ("player".equals(base)) {
            i.setComponent(new ComponentName("org.videolan.vlc", "org.videolan.vlc.gui.video.VideoPlayerActivity"));
            try {
                startActivityForResult(i, REQUEST_VLC);
                return;
            } catch (ActivityNotFoundException ignored) {
                i.setComponent(null);
            }
        }
        i.setPackage("org.videolan.vlc");
        try {
            startActivityForResult(i, REQUEST_VLC);
        } catch (ActivityNotFoundException e) {
            pendingPlayId = null;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=org.videolan.vlc")));
            } catch (ActivityNotFoundException e2) {
                Toast.makeText(this, "VLC n'est pas installé", Toast.LENGTH_LONG).show();
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_VLC || pendingPlayId == null) return;
        long pos = data != null ? data.getLongExtra("extra_position", 0) : 0;
        long dur = data != null ? data.getLongExtra("extra_duration", 0) : 0;
        // Diagnostic : code de retour et contenu renvoyés par VLC.
        StringBuilder info = new StringBuilder("code=").append(resultCode);
        if (data != null && data.getExtras() != null) {
            for (String k : data.getExtras().keySet()) info.append(" ").append(k).append("=").append(data.getExtras().get(k));
        }
        String js = "window.__tvPlayResult && window.__tvPlayResult(" + JSONObject.quote(pendingPlayId) + "," + pos + "," + dur + ","
                + JSONObject.quote(info.toString()) + ")";
        pendingPlayId = null;
        web.evaluateJavascript(js, null);
    }

    private static String fetch(String url, String userAgent) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setRequestProperty("User-Agent", userAgent);
            c.setRequestProperty("Accept", "*/*");
            int code = c.getResponseCode();
            if (code != 200) throw new Exception("HTTP " + code);
            InputStream in = c.getInputStream();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > 8 * 1024 * 1024) throw new Exception("réponse trop grosse");
            }
            String text = out.toString("UTF-8");
            String t = text.trim();
            if (!(t.startsWith("{") || t.startsWith("["))) throw new Exception("réponse non JSON");
            return text;
        } finally {
            c.disconnect();
        }
    }

    private boolean handleUrl(String url) {
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase();

        if (scheme.equals("intent")) {
            launchIntentUrl(url);
            return true;
        }
        if (scheme.equals("http") || scheme.equals("https")) {
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase();
            for (String h : INTERNAL_HOSTS) {
                if (host.equals(h) || host.endsWith("." + h)) return false;
            }
            // Adresse externe (Prime Video, TMDB…) : on tente l'appli dédiée, sinon on reste ici.
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, uri);
                i.addCategory(Intent.CATEGORY_BROWSABLE);
                startActivity(i);
                return true;
            } catch (ActivityNotFoundException e) {
                return false;
            }
        }
        // market:, tel:, etc.
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "Aucune appli pour ouvrir ce lien", Toast.LENGTH_SHORT).show();
        }
        return true;
    }

    /** intent://…#Intent;package=…;end, comme le fait Chrome (VLC, Smarters). */
    private void launchIntentUrl(String url) {
        Intent intent;
        try {
            intent = Intent.parseUri(url, Intent.URI_INTENT_SCHEME);
        } catch (Exception e) {
            Toast.makeText(this, "Lien non reconnu", Toast.LENGTH_SHORT).show();
            return;
        }
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        intent.setComponent(null);
        intent.setSelector(null);
        try {
            startActivity(intent);
            return;
        } catch (ActivityNotFoundException ignored) { }

        // Appli ciblée introuvable : une appli « lanceur » du même paquet (Smarters n'a pas de
        // lien direct), sinon la fiche Play Store, sinon l'adresse de secours.
        String pkg = intent.getPackage();
        if (pkg != null) {
            Intent launch = getPackageManager().getLeanbackLaunchIntentForPackage(pkg);
            if (launch == null) launch = getPackageManager().getLaunchIntentForPackage(pkg);
            if (launch != null) {
                try { startActivity(launch); return; } catch (ActivityNotFoundException ignored) { }
            }
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=" + pkg)));
                return;
            } catch (ActivityNotFoundException ignored) { }
        }
        String fallback = intent.getStringExtra("browser_fallback_url");
        if (fallback != null) web.loadUrl(fallback);
        else Toast.makeText(this, "Appli non installée", Toast.LENGTH_LONG).show();
    }

    private void showOffline() {
        String html = "<html><body style='background:#10121A;color:#F0ECE4;font-family:sans-serif;"
                + "display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;margin:0'>"
                + "<p style='font-size:28px'>Pas de connexion au site</p>"
                + "<button autofocus onclick=\"location.href='" + HOME_URL + "'\" "
                + "style='font-size:24px;padding:14px 32px;border-radius:12px;border:0;background:#E8A43C;color:#1A1305'>"
                + "Réessayer</button></body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private void exitFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        web.setVisibility(View.VISIBLE);
        if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
        fullscreenCallback = null;
    }

    /**
     * Touches « spéciales » de la télécommande (lecture, couleurs, chaînes, chiffres, menu, info…) :
     * transmises au site via window.__tvKey("KEYCODE_…"), qui décide de l'action. Les flèches, OK,
     * Retour, volume et les lettres d'un clavier gardent leur comportement normal.
     */
    private static boolean isForwardedKey(int keyCode) {
        String name = KeyEvent.keyCodeToString(keyCode);
        if (name.startsWith("KEYCODE_MEDIA_") || name.startsWith("KEYCODE_PROG_")
                || name.startsWith("KEYCODE_CHANNEL_") || name.startsWith("KEYCODE_TV_")
                || name.startsWith("KEYCODE_BUTTON_") || name.matches("KEYCODE_[0-9]")) return true;
        switch (keyCode) {
            case KeyEvent.KEYCODE_MENU:
            case KeyEvent.KEYCODE_INFO:
            case KeyEvent.KEYCODE_GUIDE:
            case KeyEvent.KEYCODE_BOOKMARK:
            case KeyEvent.KEYCODE_CAPTIONS:
            case KeyEvent.KEYCODE_SETTINGS:
            case KeyEvent.KEYCODE_PAGE_UP:
            case KeyEvent.KEYCODE_PAGE_DOWN:
            case KeyEvent.KEYCODE_LAST_CHANNEL:
            case KeyEvent.KEYCODE_DVR:
                return true;
            default:
                // Touches sans nom connu (codes propres à un fabricant) : transmises aussi.
                return name.matches("\\d+");
        }
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int code = event.getKeyCode();
        if (fullscreenView == null && isForwardedKey(code)) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                String name = KeyEvent.keyCodeToString(code);
                web.evaluateJavascript("window.__tvKey && window.__tvKey(" + JSONObject.quote(name) + ")", null);
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (fullscreenView != null) { exitFullscreen(); return true; }
            // Le site ferme d'abord sa fenêtre ouverte (fiche, filtres…) s'il en a une ;
            // sinon on revient en arrière, et en dernier recours on quitte.
            web.evaluateJavascript(
                    "(function(){try{return window.__tvBack ? String(window.__tvBack()) : 'false'}catch(e){return 'false'}})()",
                    value -> {
                        if ("\"true\"".equals(value)) return;
                        if ("\"exit\"".equals(value)) { finish(); return; }
                        if (web.canGoBack()) web.goBack();
                        else finish();
                    });
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        web.onPause();
        CookieManager.getInstance().flush();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }
}
