#!/usr/bin/env python3
"""Mise à jour du catalogue IPTV de « Quoi regarder », lancée chaque nuit par Home Assistant.

Pourquoi ici : le fournisseur IPTV refuse les serveurs (Cloudflare, VPS n8n) et n'accepte que
les connexions « grand public » comme celle de la maison.

Étapes :
  1. récupère les films et séries du serveur Xtream (identifiants dans iptv_sync.config.json) ;
  2. compare avec le catalogue déjà publié sur GitHub et ne publie QUE s'il a changé ;
  3. envoie un signal « tout va bien » au Worker de l'app (sinon l'app affiche une alerte au bout de 30 h).

Aucune dépendance : uniquement la bibliothèque standard Python 3 (présente dans Home Assistant).
Journal : iptv_sync.log, à côté du script.
"""
import base64
import datetime
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.path.join(HERE, "iptv_sync.config.json")
LOG_FILE = os.path.join(HERE, "iptv_sync.log")

REPO = "maximilienleleuae-sudo/choix-film"
BRANCH = "main"
CATALOG_PATH = "flux/iptv-catalog.json"
WORKER_URL = "https://royal-smoke-0062.maximilien-leleu-ae.workers.dev"
MIN_MOVIES = 1000  # garde-fou : en dessous, on considère la réponse anormale et on ne publie rien


def log(message):
    line = f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S} {message}"
    print(line)
    try:
        if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 200_000:
            os.replace(LOG_FILE, LOG_FILE + ".old")
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def http(url, data=None, headers=None, method=None, timeout=300):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


# Signatures (User-Agent) essayées dans l'ordre : certains serveurs refusent l'une ou l'autre.
# La première qui fonctionne est retenue pour le reste de l'exécution.
USER_AGENTS = [
    "IPTVSmarters",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    "okhttp/4.9.3",
]
_working_ua = None


def fetch_xtream(base, username, password, action):
    global _working_ua
    query = urllib.parse.urlencode({"username": username, "password": password, "action": action})
    url = f"{base}/player_api.php?{query}"
    errors = []
    for ua in ([_working_ua] if _working_ua else USER_AGENTS):
        try:
            raw = http(url, headers={"User-Agent": ua, "Accept": "*/*"})
        except urllib.error.HTTPError as err:
            snippet = ""
            try:
                snippet = err.read()[:150].decode("utf-8", "replace").replace("\n", " ")
            except Exception:
                pass
            errors.append(f"HTTP {err.code} avec « {ua[:20]} »{f' ({snippet})' if snippet else ''}")
            continue
        try:
            data = json.loads(raw)
        except ValueError:
            errors.append(f"réponse non JSON avec « {ua[:20]} » : {raw[:120]!r}")
            continue
        if not isinstance(data, list):
            auth = data.get("user_info", {}).get("auth") if isinstance(data, dict) else None
            errors.append(f"réponse inattendue avec « {ua[:20]} » (auth={auth}) : identifiants refusés ?")
            continue
        if _working_ua != ua:
            log(f"Serveur IPTV joint avec la signature « {ua[:20]} ».")
        _working_ua = ua
        return data
    raise RuntimeError(f"{action} impossible — " + " | ".join(errors))


def diagnose(cfg):
    """En cas d'échec IPTV : quelques vérifications, sans jamais écrire les identifiants dans le journal."""
    import socket
    base = cfg["server"].rstrip("/")
    host = urllib.parse.urlparse(base).hostname or ""
    u, p = cfg.get("username", ""), cfg.get("password", "")
    log(f"Diagnostic : identifiant {len(u)} caractères, mot de passe {len(p)} caractères"
        f"{', ESPACE au début ou à la fin' if u != u.strip() or p != p.strip() else ''}.")
    try:
        log(f"Diagnostic : {host} résolu en {socket.gethostbyname(host)}.")
    except Exception as err:
        log(f"Diagnostic : impossible de résoudre {host} ({err}).")
    try:
        ip = http("https://api.ipify.org", timeout=15).decode().strip()
        log(f"Diagnostic : adresse IP publique de Home Assistant = {ip} (à comparer avec celle de la box).")
    except Exception as err:
        log(f"Diagnostic : IP publique inconnue ({err}).")
    query = urllib.parse.urlencode({"username": u, "password": p})
    for ua in USER_AGENTS[:2]:
        try:
            raw = http(f"{base}/player_api.php?{query}", headers={"User-Agent": ua, "Accept": "*/*"}, timeout=30)
            try:
                info = json.loads(raw).get("user_info", {})
                log(f"Diagnostic : identification seule avec « {ua[:20]} » -> auth={info.get('auth')}, statut={info.get('status')}.")
            except Exception:
                log(f"Diagnostic : identification seule avec « {ua[:20]} » -> réponse non JSON : {raw[:120]!r}")
        except urllib.error.HTTPError as err:
            log(f"Diagnostic : identification seule avec « {ua[:20]} » -> HTTP {err.code}.")
        except Exception as err:
            log(f"Diagnostic : identification seule avec « {ua[:20]} » -> {err}.")


def main():
    with open(CONFIG_FILE, encoding="utf-8-sig") as f:  # -sig : tolère un fichier enregistré avec BOM (Windows)
        cfg = json.load(f)
    placeholders = [k for k, v in cfg.items() if isinstance(v, str) and v.isupper() and "_" in v]
    if placeholders:
        raise RuntimeError(f"iptv_sync.config.json contient encore des valeurs d'exemple : {', '.join(placeholders)}")
    base = cfg["server"].rstrip("/")
    gh_headers = {
        "Authorization": f"Bearer {cfg['github_token']}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "quoi-regarder-iptv-sync",
    }

    # 1. Catalogue IPTV
    try:
        vod = fetch_xtream(base, cfg["username"], cfg["password"], "get_vod_streams")
    except Exception:
        diagnose(cfg)
        raise
    try:
        series = fetch_xtream(base, cfg["username"], cfg["password"], "get_series")
    except Exception as err:  # les séries sont un bonus : les films suffisent à publier
        log(f"Séries non récupérées ({err}) : catalogue films seul.")
        series = []
    movies = [{"name": v["name"], "stream_id": v.get("stream_id")} for v in vod if v.get("name")]
    shows = [{"name": s["name"], "series_id": s.get("series_id")} for s in series if s.get("name")]
    if len(movies) < MIN_MOVIES:
        raise RuntimeError(f"catalogue anormalement petit ({len(movies)} films) : rien n'est publié")
    summary = f"{len(movies)} films, {len(shows)} séries"

    # 2. Publication GitHub, seulement si les listes ont changé
    meta = json.loads(http(f"https://api.github.com/repos/{REPO}/contents/{CATALOG_PATH}?ref={BRANCH}", headers=gh_headers))
    try:
        current = json.loads(http(f"https://raw.githubusercontent.com/{REPO}/{BRANCH}/{CATALOG_PATH}"))
        unchanged = current.get("movies") == movies and (current.get("series") or []) == shows
    except Exception:
        unchanged = False
    if unchanged:
        log(f"Catalogue identique ({summary}) : rien à publier.")
    else:
        catalog = {"updated": datetime.date.today().isoformat(), "movies": movies, "series": shows}
        content = json.dumps(catalog, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        body = json.dumps({
            "message": f"Maj catalogue IPTV ({summary})",
            "content": base64.b64encode(content).decode("ascii"),
            "sha": meta["sha"],
            "branch": BRANCH,
        }).encode("utf-8")
        http(f"https://api.github.com/repos/{REPO}/contents/{CATALOG_PATH}", data=body,
             headers={**gh_headers, "Content-Type": "application/json"}, method="PUT")
        log(f"Catalogue publié sur GitHub ({summary}).")

    # 3. Signal « tout va bien » pour l'alerte de l'app
    http(f"{WORKER_URL}/shared/sync-status",
         data=json.dumps({"source": "iptv", "summary": summary}).encode("utf-8"),
         headers={"Content-Type": "application/json", "X-Sync-Token": cfg["sync_token"]}, method="POST", timeout=30)
    log("Signal de réussite envoyé à l'app.")


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as err:
        log(f"ÉCHEC : HTTP {err.code} sur {err.url.split('?')[0]}")
        sys.exit(1)
    except Exception as err:
        log(f"ÉCHEC : {err}")
        sys.exit(1)
