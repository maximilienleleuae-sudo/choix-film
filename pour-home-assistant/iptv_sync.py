#!/usr/bin/env python3
"""Mise à jour du catalogue IPTV de « Quoi regarder », lancée chaque nuit par Home Assistant.

Pourquoi ici : le fournisseur IPTV refuse les serveurs (Cloudflare, VPS n8n) et n'accepte que
les connexions « grand public » comme celle de la maison.

Étapes :
  1. récupère les films et séries du serveur Xtream (identifiants dans iptv_sync.config.json) ;
  2. compare avec le catalogue déjà publié sur GitHub et ne publie QUE s'il a changé ;
  3. envoie un signal « tout va bien » au Worker de l'app (sinon l'app affiche une alerte au bout de 30 h).

  4. met à jour les épisodes : séries de nos listes, puis un lot du catalogue (un appel par série,
     ~15 000 séries : tout y passe en un mois environ, puis les plus anciennes sont rafraîchies).

Avec l'option --queue (lancée chaque minute) : traite seulement les demandes « Épisodes » faites
depuis l'app sur une série précise. Sans demande en attente, un seul appel au Worker, sans journal.

Aucune dépendance : uniquement la bibliothèque standard Python 3 (présente dans Home Assistant).
Journal : iptv_sync.log, à côté du script.
"""
import base64
import datetime
import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_FILE = os.path.join(HERE, "iptv_sync.config.json")
LOG_FILE = os.path.join(HERE, "iptv_sync.log")
QUEUE_LOCK = os.path.join(HERE, "iptv_sync.queue.lock")
MINUTE_FILE = os.path.join(HERE, "iptv_sync.derniere-minute.txt")  # dernier passage « chaque minute »
# Appels « épisodes » par nuit : séries de nos listes, puis un lot du catalogue (jamais vues, puis
# les plus anciennes). Plafonné pour ménager le serveur IPTV (~4 % du catalogue par nuit).
MAX_NIGHTLY_SERIES = 450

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


def fetch_xtream_obj(base, username, password, params):
    """Appel Xtream qui renvoie un objet (get_series_info), mêmes essais de signature que fetch_xtream."""
    global _working_ua
    query = urllib.parse.urlencode({"username": username, "password": password, **params})
    url = f"{base}/player_api.php?{query}"
    errors = []
    for ua in ([_working_ua] if _working_ua else USER_AGENTS):
        try:
            raw = http(url, headers={"User-Agent": ua, "Accept": "*/*"}, timeout=60)
            data = json.loads(raw)
        except urllib.error.HTTPError as err:
            errors.append(f"HTTP {err.code}")
            continue
        except ValueError:
            errors.append("réponse non JSON")
            continue
        _working_ua = ua
        return data
    raise RuntimeError(" | ".join(errors) or "échec")


def worker(cfg, path, payload=None):
    headers = {"X-Sync-Token": cfg["sync_token"], "User-Agent": "quoi-regarder-iptv-sync"}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    return json.loads(http(f"{WORKER_URL}{path}", data=data, headers=headers,
                           method="POST" if payload is not None else "GET", timeout=30))


# Même normalisation des titres que l'app (normalizeForIptvMatch dans index.html).
def normalize(title):
    s = re.sub(r"^(\s*\|[^|]*\|\s*)+", "", title or "")
    s = "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn").lower()
    s = re.sub(r"\([^)]*\)", " ", s)
    s = re.sub(r"\[[^\]]*\]", " ", s)
    s = re.sub(r"[^a-z0-9]+", " ", s).strip()
    return re.sub(r"\s+", " ", s)


LANG_ORDER = ["FR", "FR-4K", "FR-4K DV", "QC", "VO", "EN"]


def match_series(shows, title, year):
    """Série du catalogue pour un titre de nos listes : version française de préférence, année ±1."""
    wanted = normalize(title)
    if not wanted:
        return None
    best, best_rank = None, None
    for show in shows:
        name = show.get("name") or ""
        if normalize(re.sub(r"\|\s*\d{4}\s*$", "", name)) != wanted:
            continue
        lang = (re.match(r"^\s*\|([^|]*)\|", name) or [None, ""])[1].strip()
        if lang and lang not in LANG_ORDER:
            continue
        m = re.search(r"\((\d{4})\)", name) or re.search(r"\|\s*(\d{4})\s*$", name)
        gap = abs(int(m.group(1)) - int(year)) if (m and year and str(year).isdigit()) else 0
        rank = (1000 if gap > 1 else 0) + (LANG_ORDER.index(lang) * 10 if lang else 100) + gap
        if best_rank is None or rank < best_rank:
            best, best_rank = show, rank
    return best and best.get("series_id")


def slim_episodes(info):
    """Réponse get_series_info -> [{num, episodes: [{id, n, t, ext, d}]}], le strict nécessaire à l'app."""
    raw = (info or {}).get("episodes") or {}
    groups = raw if isinstance(raw, list) else list(raw.values())
    by_season = {}
    for group in groups:
        for ep in group if isinstance(group, list) else [group]:
            if not isinstance(ep, dict) or not ep.get("id"):
                continue
            num = int(ep.get("season") or 1)
            by_season.setdefault(num, []).append({
                "id": str(ep["id"]),
                "n": int(ep.get("episode_num") or 0),
                "t": (ep.get("title") or "")[:120],
                "ext": ep.get("container_extension") or "mkv",
                "d": ((ep.get("info") or {}).get("duration") or "") if isinstance(ep.get("info"), dict) else "",
            })
    return [{"num": n, "episodes": sorted(eps, key=lambda e: e["n"])} for n, eps in sorted(by_season.items())]


def update_episodes(cfg, series_ids, label):
    base = cfg["server"].rstrip("/")
    ok = ko = 0
    done = set()
    for sid in series_ids:
        try:
            seasons = slim_episodes(fetch_xtream_obj(base, cfg["username"], cfg["password"],
                                                     {"action": "get_series_info", "series_id": sid}))
            if not seasons:
                raise RuntimeError("aucun épisode")
            worker(cfg, "/shared/iptv-episodes-store", {"series_id": sid, "seasons": seasons})
            ok += 1
            done.add(str(sid))
        except Exception as err:
            ko += 1
            try:
                worker(cfg, "/shared/iptv-episodes-store", {"series_id": sid, "error": str(err)[:150]})
            except Exception:
                pass
        time.sleep(1)  # ménage le serveur IPTV
    log(f"Épisodes ({label}) : {ok} série(s) à jour{f', {ko} en échec' if ko else ''}.")
    return done


def run_queue(cfg):
    """Toutes les minutes : demandes « Épisodes » faites depuis l'app."""
    if os.path.exists(QUEUE_LOCK) and time.time() - os.path.getmtime(QUEUE_LOCK) < 600:
        return  # passage précédent encore en cours
    queue = worker(cfg, "/shared/iptv-episodes-queue").get("queue") or []
    # Trace du dernier passage (sans remplir le journal) : prouve que l'automatisation tourne.
    try:
        with open(MINUTE_FILE, "w", encoding="utf-8") as f:
            f.write(f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S} — {len(queue)} demande(s) en attente\n")
    except OSError:
        pass
    if not queue:
        return
    open(QUEUE_LOCK, "w").close()
    try:
        update_episodes(cfg, queue[:10], "demandes de l'app")
    finally:
        os.remove(QUEUE_LOCK)


def refresh_list_series(cfg, shows):
    """Chaque nuit : séries de nos listes (toujours), puis un lot du catalogue."""
    targets = worker(cfg, "/shared/iptv-episodes-targets")
    stored = {str(x["id"]): x.get("at") or 0 for x in targets.get("stored") or [] if isinstance(x, dict)}
    ids = []
    for t in targets.get("titles") or []:
        sid = match_series(shows, t.get("title"), t.get("year"))
        if sid is not None and str(sid) not in ids:
            ids.append(str(sid))
    in_lists = len(ids)
    usable = []
    for show in shows:
        lang = (re.match(r"^\s*\|([^|]*)\|", show.get("name") or "") or [None, ""])[1].strip()
        if show.get("series_id") is not None and (not lang or lang in LANG_ORDER):
            usable.append(str(show["series_id"]))
    chosen = set(ids)
    never = [i for i in usable if i not in stored and i not in chosen]
    room = max(0, MAX_NIGHTLY_SERIES - len(ids))
    ids += never[:room]
    chosen = set(ids)
    oldest = sorted((at, i) for i, at in stored.items() if i not in chosen)
    room = max(0, MAX_NIGHTLY_SERIES - len(ids))
    ids += [i for _, i in oldest[:room]]
    before = len([i for i in usable if i in stored])
    fetched = update_episodes(cfg, ids, f"{in_lists} de nos listes + lot du catalogue ; {before}/{len(usable)} séries déjà en mémoire")
    covered = len(set(i for i in usable if i in stored) | (fetched & set(usable)))
    # Affiché dans l'app (Réglages → Mises à jour automatiques) : quand tout est couvert, on peut
    # espacer l'automatisation « demandes de l'app » dans Home Assistant.
    return f"épisodes : {covered}/{len(usable)} séries"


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
        ip = http("https://api.ipify.org", headers={"User-Agent": "quoi-regarder-iptv-sync"}, timeout=15).decode().strip()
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


def load_config():
    with open(CONFIG_FILE, encoding="utf-8-sig") as f:  # -sig : tolère un fichier enregistré avec BOM (Windows)
        cfg = json.load(f)
    placeholders = [k for k, v in cfg.items() if isinstance(v, str) and v.isupper() and "_" in v]
    if placeholders:
        raise RuntimeError(f"iptv_sync.config.json contient encore des valeurs d'exemple : {', '.join(placeholders)}")
    return cfg


def main():
    cfg = load_config()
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
        current = json.loads(http(f"https://raw.githubusercontent.com/{REPO}/{BRANCH}/{CATALOG_PATH}", headers={"User-Agent": "quoi-regarder-iptv-sync"}))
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

    # 3. Épisodes des séries (bonus : un échec ici n'empêche pas le signal)
    try:
        summary += " · " + refresh_list_series(cfg, shows)
    except Exception as err:
        log(f"Épisodes non mis à jour ({err}).")

    # 4. Signal « tout va bien » pour l'alerte de l'app
    http(f"{WORKER_URL}/shared/sync-status",
         data=json.dumps({"source": "iptv", "summary": summary}).encode("utf-8"),
         # User-Agent explicite : Cloudflare refuse (403) la signature par défaut « Python-urllib ».
         headers={"Content-Type": "application/json", "X-Sync-Token": cfg["sync_token"], "User-Agent": "quoi-regarder-iptv-sync"},
         method="POST", timeout=30)
    log("Signal de réussite envoyé à l'app.")


if __name__ == "__main__":
    try:
        if "--queue" in sys.argv:
            run_queue(load_config())
        else:
            main()
    except urllib.error.HTTPError as err:
        log(f"ÉCHEC : HTTP {err.code} sur {err.url.split('?')[0]}")
        sys.exit(1)
    except Exception as err:
        log(f"ÉCHEC : {err}")
        sys.exit(1)
