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


def fetch_xtream(base, username, password, action):
    query = urllib.parse.urlencode({"username": username, "password": password, "action": action})
    raw = http(f"{base}/player_api.php?{query}", headers={"User-Agent": "IPTVSmarters"})
    data = json.loads(raw)
    if not isinstance(data, list):
        raise RuntimeError(f"réponse inattendue pour {action} (identifiants ou adresse du serveur à vérifier)")
    return data


def main():
    with open(CONFIG_FILE, encoding="utf-8") as f:
        cfg = json.load(f)
    base = cfg["server"].rstrip("/")
    gh_headers = {
        "Authorization": f"Bearer {cfg['github_token']}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "quoi-regarder-iptv-sync",
    }

    # 1. Catalogue IPTV
    vod = fetch_xtream(base, cfg["username"], cfg["password"], "get_vod_streams")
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
