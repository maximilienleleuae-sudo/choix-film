// Durée de cache (secondes) selon le type d'appel TMDB — équilibre fraîcheur / réduction du
// nombre de requêtes réelles à l'API TMDB. Les données quasi-statiques (genres, plateformes,
// mots-clés, personnes) sont mises en cache longtemps ; les résultats qui varient (discover,
// recherche) beaucoup moins, pour ne jamais donner une impression de contenu figé.
function tmdbCacheTtl(path) {
  if (/^\/genre\//.test(path)) return 86400 * 7;
  if (/^\/watch\/providers\//.test(path)) return 86400 * 7;
  if (/^\/configuration/.test(path)) return 86400 * 7;
  if (/^\/search\/keyword/.test(path)) return 86400 * 7;
  if (/^\/search\/person/.test(path)) return 86400;
  if (/^\/(movie|tv)\/\d+$/.test(path)) return 3600 * 6; // détails (append_to_response inclus : credits, videos, watch/providers)
  if (/^\/discover\//.test(path)) return 600;
  if (/^\/search\/(movie|tv|multi)/.test(path)) return 3600;
  return 300;
}

// ---------------------------------------------------------------------------
// Web Push (notifications) — implémentation "maison" avec la seule WebCrypto native des
// Workers (pas de dépendance npm ni de build step). Deux briques cryptographiques :
//  1. VAPID : un JWT ES256 signé avec la clé privée du serveur, qui identifie l'app auprès
//     du service de push (FCM, Mozilla push, etc.) sans jamais transmettre la clé privée.
//  2. Chiffrement du contenu (RFC 8291 / aes128gcm) : le service de push ne doit jamais lire
//     le contenu de la notification en clair, donc on le chiffre avec une clé dérivée par
//     ECDH entre une paire de clés éphémère générée ici et la clé publique du navigateur
//     abonné (p256dh), combinée au secret d'authentification (auth) de l'abonnement.
// Les deux briques ont été validées avant écriture ici contre les vecteurs de test officiels
// de la RFC 8291 (Appendix A) et une vérification interne de signature ES256.
const KNOWN_EMAILS = ["maxous.1984@gmail.com", "mathieu.burkhart@gmail.com"];
const DISPLAY_NAMES = { "maxous.1984@gmail.com": "Max", "mathieu.burkhart@gmail.com": "Mathieu" };

function b64uToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64u(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function concatBytes(...arrs) {
  const len = arrs.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

async function generateVapidJwt(endpointOrigin, env) {
  const pub = b64uToBytes(env.VAPID_PUBLIC_KEY);
  const x = pub.slice(1, 33), y = pub.slice(33, 65);
  const jwk = { kty: "EC", crv: "P-256", ext: true, d: env.VAPID_PRIVATE_KEY, x: bytesToB64u(x), y: bytesToB64u(y) };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = { typ: "JWT", alg: "ES256" };
  const payload = { aud: endpointOrigin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT };
  const unsigned = bytesToB64u(new TextEncoder().encode(JSON.stringify(header))) + "." + bytesToB64u(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(unsigned)));
  return unsigned + "." + bytesToB64u(sig);
}

// Chiffre `payloadObj` (JSON) pour l'abonnement `sub` ({ endpoint, keys: { p256dh, auth } })
// et envoie la notification au service de push. Retourne le status HTTP de la réponse du
// service de push (404/410 = abonnement expiré, à supprimer de KV côté appelant).
async function sendWebPush(sub, payloadObj, env) {
  const ua_public = b64uToBytes(sub.keys.p256dh);
  const auth_secret = b64uToBytes(sub.keys.auth);
  const salt = crypto.getRandomValues(new Uint8Array(16));

  const asKeyPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const as_public = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));
  const uaPublicKey = await crypto.subtle.importKey("raw", ua_public, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh_secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, asKeyPair.privateKey, 256));

  const PRK_key = await hmacSha256(auth_secret, ecdh_secret);
  const key_info = concatBytes(new TextEncoder().encode("WebPush: info"), new Uint8Array([0]), ua_public, as_public);
  const IKM = (await hmacSha256(PRK_key, concatBytes(key_info, new Uint8Array([1])))).slice(0, 32);
  const PRK = await hmacSha256(salt, IKM);
  const cek_info = concatBytes(new TextEncoder().encode("Content-Encoding: aes128gcm"), new Uint8Array([0]));
  const CEK = (await hmacSha256(PRK, concatBytes(cek_info, new Uint8Array([1])))).slice(0, 16);
  const nonce_info = concatBytes(new TextEncoder().encode("Content-Encoding: nonce"), new Uint8Array([0]));
  const NONCE = (await hmacSha256(PRK, concatBytes(nonce_info, new Uint8Array([1])))).slice(0, 12);

  const rs = new Uint8Array([0x00, 0x00, 0x10, 0x00]); // taille d'enregistrement 4096
  const header = concatBytes(salt, rs, new Uint8Array([65]), as_public);
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cekKey = await crypto.subtle.importKey("raw", CEK, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: NONCE }, cekKey, concatBytes(plaintext, new Uint8Array([2]))));
  const body = concatBytes(header, ciphertext);

  const endpointOrigin = new URL(sub.endpoint).origin;
  const jwt = await generateVapidJwt(endpointOrigin, env);

  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "TTL": "86400",
      "Authorization": `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
    },
    body,
  });
  return res.status;
}

// Envoie `payloadObj` à tous les abonnés connus sauf `exceptEmail` (celui qui vient de faire
// l'action). Supprime silencieusement de KV les abonnements expirés (404/410).
async function notifyOthers(env, exceptEmail, payloadObj) {
  for (const email of KNOWN_EMAILS) {
    if (email === exceptEmail) continue;
    const raw = await env.CE_SOIR_KV.get(`push-sub:${email}`);
    if (!raw) continue;
    try {
      const status = await sendWebPush(JSON.parse(raw), payloadObj, env);
      if (status === 404 || status === 410) await env.CE_SOIR_KV.delete(`push-sub:${email}`);
    } catch (err) { /* on n'interrompt jamais la requête principale pour un échec de notif */ }
  }
}

// Mises à jour automatiques suivies (voir /shared/sync-status) : libellé affiché + délai au-delà
// duquel on considère la source en panne (les workflows tournent une fois par nuit).
const SYNC_SOURCES = {
  iptv: { label: "IPTV", staleHours: 30 },
  lovemarcel: { label: "LoveMarcel", staleHours: 30 },
  outplay: { label: "Outplay", staleHours: 30 },
};

export default {
  async fetch(request, env, ctx) {
    // Pré-vol CORS (nécessaire pour que le navigateur autorise l'appel depuis Cloudflare Pages)
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    const url = new URL(request.url);
    const jsonHeaders = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" };

    // État partagé "foyer" (déjà vu + sélection commune), stocké dans Cloudflare KV (env.CE_SOIR_KV).
    // Volontairement simple : pas de compte par utilisateur, un seul pot commun pour les 2 personnes
    // déjà authentifiées via Cloudflare Access en amont.
    if (url.pathname.startsWith("/shared/")) {
      try {
        const readList = async (key) => {
          const raw = await env.CE_SOIR_KV.get(key);
          return raw ? JSON.parse(raw) : [];
        };
        const writeList = async (key, list) => env.CE_SOIR_KV.put(key, JSON.stringify(list));

        if (url.pathname === "/shared/state" && request.method === "GET") {
          const [seen, favorites, likes, dislikes, follows] = await Promise.all([
            readList("seen"), readList("favorites"), readList("likes"), readList("dislikes"), readList("follows"),
          ]);
          return new Response(JSON.stringify({ seen, favorites, likes, dislikes, follows }), { headers: jsonHeaders });
        }

        // Listes d'objets (titre/poster/genres) partagées : seen (déjà vu), favorites (sélection),
        // likes (j'aime), dislikes (j'aime pas). Même schéma d'endpoints <nom>-add / <nom>-remove
        // pour les 4 — "seen" stockait auparavant juste des clés (string) ; les anciennes entrées
        // de ce format sont tolérées en lecture (readList ne les modifie pas, le front les affiche
        // en dégradé faute de titre/affiche).
        // follow (séries suivies, bouton « Suivre » des fiches séries) : liste foyer, même schéma.
        const itemLists = { seen: "seen", favorite: "favorites", like: "likes", dislike: "dislikes", follow: "follows" };
        for (const [prefix, storeKey] of Object.entries(itemLists)) {
          if (url.pathname === `/shared/${prefix}-add` && request.method === "POST") {
            const { item, by } = await request.json();
            const list = await readList(storeKey);
            const key = item?.key || (typeof item === "string" ? item : null);
            const exists = list.some((f) => (typeof f === "string" ? f : f.key) === key);
            if (key && !exists) list.unshift(item);
            await writeList(storeKey, list.slice(0, 300));
            // Notif push : uniquement pour la sélection foyer, et seulement si l'entrée est
            // vraiment nouvelle (on ne veut pas notifier un doublon) et que l'auteur est connu.
            if (prefix === "favorite" && key && !exists && by && KNOWN_EMAILS.includes(by)) {
              const name = DISPLAY_NAMES[by] || "Quelqu'un";
              ctx.waitUntil(notifyOthers(env, by, {
                title: "Sélection du foyer",
                body: `${name} a ajouté ${item.title || "un titre"} 🏠`,
                icon: "./icon-192.png",
                url: "./",
              }));
            }
            return new Response(JSON.stringify({ [storeKey]: list }), { headers: jsonHeaders });
          }
          if (url.pathname === `/shared/${prefix}-remove` && request.method === "POST") {
            const { key } = await request.json();
            const list = (await readList(storeKey)).filter((f) => (typeof f === "string" ? f : f.key) !== key);
            await writeList(storeKey, list);
            return new Response(JSON.stringify({ [storeKey]: list }), { headers: jsonHeaders });
          }
        }

        if (url.pathname === "/shared/reset" && request.method === "POST") {
          await Promise.all([writeList("seen", []), writeList("favorites", []), writeList("likes", []), writeList("dislikes", [])]);
          return new Response(JSON.stringify({ seen: [], favorites: [], likes: [], dislikes: [] }), { headers: jsonHeaders });
        }

        // Abonnements push (un par email connu) + ping de présence pour le rappel programmé du
        // soir (voir scheduled() plus bas), qui évite de notifier quelqu'un qui a déjà ouvert
        // l'app récemment.
        if (url.pathname === "/shared/push-subscribe" && request.method === "POST") {
          const { email, subscription } = await request.json();
          if (!KNOWN_EMAILS.includes(email) || !subscription?.endpoint) {
            return new Response(JSON.stringify({ error: "Requête invalide" }), { status: 400, headers: jsonHeaders });
          }
          await env.CE_SOIR_KV.put(`push-sub:${email}`, JSON.stringify(subscription));
          return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/push-unsubscribe" && request.method === "POST") {
          const { email } = await request.json();
          if (KNOWN_EMAILS.includes(email)) await env.CE_SOIR_KV.delete(`push-sub:${email}`);
          return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
        }
        // Suivi des mises à jour automatiques (workflows n8n IPTV et LoveMarcel). Chaque exécution
        // réussie envoie un « battement » ; l'app et le cron du soir préviennent si l'un d'eux n'est
        // plus arrivé depuis trop longtemps (adresse ou identifiants KO, n8n arrêté…).
        // Écriture protégée par un secret partagé (wrangler secret put SYNC_TOKEN), lecture libre.
        if (url.pathname === "/shared/sync-status" && request.method === "POST") {
          if (!env.SYNC_TOKEN || request.headers.get("X-Sync-Token") !== env.SYNC_TOKEN) {
            return new Response(JSON.stringify({ error: "Non autorisé" }), { status: 401, headers: jsonHeaders });
          }
          const { source, summary } = await request.json();
          if (!SYNC_SOURCES[source]) return new Response(JSON.stringify({ error: "Source inconnue" }), { status: 400, headers: jsonHeaders });
          await env.CE_SOIR_KV.put(`sync:${source}`, JSON.stringify({ at: Date.now(), summary: String(summary || "").slice(0, 200) }));
          return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/sync-status" && request.method === "GET") {
          const out = {};
          for (const source of Object.keys(SYNC_SOURCES)) {
            const raw = await env.CE_SOIR_KV.get(`sync:${source}`);
            if (raw) out[source] = JSON.parse(raw);
          }
          return new Response(JSON.stringify(out), { headers: jsonHeaders });
        }

        // Épisodes des séries IPTV. Le fournisseur refuse Cloudflare : c'est Home Assistant (à la
        // maison) qui les lit — chaque nuit pour les séries de nos listes plus un lot du catalogue
        // (tout y passe en un mois environ, puis les plus anciennes sont rafraîchies), et toutes
        // les minutes pour la file des demandes faites depuis l'app.
        //   iptv-ep:<series_id>  -> { at, seasons: [{ num, episodes: [{ id, n, t, ext, d }] }] } ou { at, error }
        //   iptv-ep-queue        -> [{ id, at }] (demandes en attente, 30 max)
        const syncAuthorized = () => !!env.SYNC_TOKEN && request.headers.get("X-Sync-Token") === env.SYNC_TOKEN;
        const unauthorized = () => new Response(JSON.stringify({ error: "Non autorisé" }), { status: 401, headers: jsonHeaders });
        if (url.pathname === "/shared/iptv-episodes" && request.method === "GET") {
          const id = String(url.searchParams.get("series_id") || "").replace(/\D/g, "");
          if (!id) return new Response(JSON.stringify({ status: "none" }), { headers: jsonHeaders });
          const data = await env.CE_SOIR_KV.get(`iptv-ep:${id}`, "json");
          const queue = await readList("iptv-ep-queue");
          const pending = queue.some((q) => q.id === id);
          if (data) return new Response(JSON.stringify({ status: data.error ? "error" : "ready", pending, ...data }), { headers: jsonHeaders });
          return new Response(JSON.stringify({ status: pending ? "pending" : "none" }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/iptv-episodes-request" && request.method === "POST") {
          const { series_id } = await request.json();
          const id = String(series_id || "").replace(/\D/g, "");
          if (!id) return new Response(JSON.stringify({ error: "series_id manquant" }), { status: 400, headers: jsonHeaders });
          const queue = await readList("iptv-ep-queue");
          if (!queue.some((q) => q.id === id)) {
            queue.push({ id, at: Date.now() });
            await writeList("iptv-ep-queue", queue.slice(-30));
          }
          return new Response(JSON.stringify({ status: "pending" }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/iptv-episodes-queue" && request.method === "GET") {
          if (!syncAuthorized()) return unauthorized();
          // Demandes de plus d'une heure : abandonnées (Home Assistant éteint, série introuvable…).
          const queue = (await readList("iptv-ep-queue")).filter((q) => Date.now() - (q.at || 0) < 3600 * 1000);
          return new Response(JSON.stringify({ queue: queue.map((q) => q.id) }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/iptv-episodes-targets" && request.method === "GET") {
          if (!syncAuthorized()) return unauthorized();
          // Séries des listes (titre + année, rapprochés du catalogue par Home Assistant) et séries
          // déjà en mémoire (rafraîchies chaque nuit pour voir arriver les nouveaux épisodes).
          const lists = await Promise.all(["follows", "favorites", "likes", ...KNOWN_EMAILS.map((e) => `perso:${e}`)].map(readList));
          const seenKeys = new Set();
          const titles = [];
          for (const it of lists.flat()) {
            if (!it || typeof it !== "object" || it.media_type !== "tv") continue;
            const k = it.key || `tv-${it.id}`;
            if (seenKeys.has(k)) continue;
            seenKeys.add(k);
            titles.push({ title: it.title || it.name || "", year: String(it.first_air_date || it.release_date || it.year || "").slice(0, 4) });
          }
          const stored = [];
          let cursor;
          do {
            const page = await env.CE_SOIR_KV.list({ prefix: "iptv-ep:", cursor });
            stored.push(...page.keys.map((k) => ({ id: k.name.slice("iptv-ep:".length), at: k.metadata?.at || 0 })));
            cursor = page.list_complete ? undefined : page.cursor;
          } while (cursor);
          return new Response(JSON.stringify({ titles, stored }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/iptv-episodes-store" && request.method === "POST") {
          if (!syncAuthorized()) return unauthorized();
          const { series_id, seasons, error } = await request.json();
          const id = String(series_id || "").replace(/\D/g, "");
          if (!id) return new Response(JSON.stringify({ error: "series_id manquant" }), { status: 400, headers: jsonHeaders });
          if (Array.isArray(seasons) && seasons.length) {
            // Date aussi en métadonnée : la liste des clés (targets) la donne sans relire chaque série.
            await env.CE_SOIR_KV.put(`iptv-ep:${id}`, JSON.stringify({ at: Date.now(), seasons }), { metadata: { at: Date.now() } });
          } else if (error && !(await env.CE_SOIR_KV.get(`iptv-ep:${id}`))) {
            // Erreur : gardée 1 jour seulement, sans écraser des épisodes déjà connus.
            await env.CE_SOIR_KV.put(`iptv-ep:${id}`, JSON.stringify({ at: Date.now(), error: String(error).slice(0, 200) }), { expirationTtl: 24 * 3600, metadata: { at: Date.now() } });
          }
          const queue = await readList("iptv-ep-queue");
          if (queue.some((q) => q.id === id)) await writeList("iptv-ep-queue", queue.filter((q) => q.id !== id));
          return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
        }

        // Recherches récentes, par personne (suivent la personne sur tous ses appareils) :
        // search-history:<email> -> [{ sig, mode, query, ..., at }] (10 max, la plus récente en tête).
        // Les recherches IA y gardent aussi leur analyse, réutilisée 24 h sans rappeler l'IA.
        if (url.pathname === "/shared/search-history" && request.method === "GET") {
          const email = url.searchParams.get("email");
          if (!KNOWN_EMAILS.includes(email)) return new Response(JSON.stringify({ history: [] }), { headers: jsonHeaders });
          return new Response(JSON.stringify({ history: await readList(`search-history:${email}`) }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/search-history-set" && request.method === "POST") {
          const { email, history } = await request.json();
          if (!KNOWN_EMAILS.includes(email) || !Array.isArray(history)) {
            return new Response(JSON.stringify({ error: "Requête invalide" }), { status: 400, headers: jsonHeaders });
          }
          const clean = history.slice(0, 10).filter((h) => h && typeof h === "object" && JSON.stringify(h).length < 6000);
          await writeList(`search-history:${email}`, clean);
          return new Response(JSON.stringify({ history: clean }), { headers: jsonHeaders });
        }

        // Lecture dans VLC depuis l'appli TV : position atteinte (reprise) et épisodes vus, communs
        // au foyer. Une seule clé KV « play-progress » : { "<clé>": { pos, dur, done, at } }, où la clé
        // est "movie-<id TMDB>" ou "ep-<id épisode IPTV>". 800 entrées max (les plus récentes).
        if (url.pathname === "/shared/progress" && request.method === "GET") {
          const raw = await env.CE_SOIR_KV.get("play-progress");
          return new Response(raw || "{}", { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/progress-set" && request.method === "POST") {
          const { key, pos, dur, done, remove, meta } = await request.json();
          if (!/^(movie|tv|ep)-\w+$/.test(String(key || ""))) {
            return new Response(JSON.stringify({ error: "Clé invalide" }), { status: 400, headers: jsonHeaders });
          }
          const raw = await env.CE_SOIR_KV.get("play-progress");
          let map = raw ? JSON.parse(raw) : {};
          if (remove) delete map[key];
          else {
            map[key] = { pos: Math.max(0, Number(pos) || 0), dur: Math.max(0, Number(dur) || 0), done: !!done, at: Date.now() };
            // Infos pour la liste « Reprendre » (titre, affiche, de quoi relancer) : bornées en taille.
            if (meta && typeof meta === "object" && JSON.stringify(meta).length < 2000) map[key].meta = meta;
          }
          const entries = Object.entries(map).sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 800);
          map = Object.fromEntries(entries);
          await env.CE_SOIR_KV.put("play-progress", JSON.stringify(map));
          return new Response(JSON.stringify(map), { headers: jsonHeaders });
        }

        // Prochains épisodes : l'app envoie, par personne, la liste des séries suivies avec la date
        // du prochain épisode (déjà calculée côté app depuis TMDB). Le cron du soir n'a donc aucun
        // appel TMDB à faire : il compare juste ces dates à la date du jour.
        if (url.pathname === "/shared/episodes-watch" && request.method === "POST") {
          const { email, items } = await request.json();
          if (!KNOWN_EMAILS.includes(email) || !Array.isArray(items)) {
            return new Response(JSON.stringify({ error: "Requête invalide" }), { status: 400, headers: jsonHeaders });
          }
          const clean = items.slice(0, 300).map((it) => ({ id: it.id, name: String(it.name || "").slice(0, 120), date: String(it.date || ""), label: String(it.label || "").slice(0, 40) }));
          await env.CE_SOIR_KV.put(`ep-watch:${email}`, JSON.stringify(clean));
          return new Response(JSON.stringify({ ok: true, count: clean.length }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/ping" && request.method === "POST") {
          const { email } = await request.json();
          if (KNOWN_EMAILS.includes(email)) await env.CE_SOIR_KV.put(`last-seen:${email}`, String(Date.now()));
          return new Response(JSON.stringify({ ok: true }), { headers: jsonHeaders });
        }

        // Sélection "perso" : une liste par personne (Max / Mathieu), séparée de la sélection
        // foyer partagée ci-dessus. Stockée côté serveur (clé KV perso:<email>) pour suivre la
        // personne plutôt que l'appareil — avant, c'était du localStorage, donc perdu en changeant
        // de téléphone ou en réinstallant l'app.
        if (url.pathname === "/shared/perso-state" && request.method === "GET") {
          const email = url.searchParams.get("email");
          if (!KNOWN_EMAILS.includes(email)) return new Response(JSON.stringify({ perso: [] }), { headers: jsonHeaders });
          const list = await readList(`perso:${email}`);
          return new Response(JSON.stringify({ perso: list }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/perso-add" && request.method === "POST") {
          const { email, item } = await request.json();
          if (!KNOWN_EMAILS.includes(email)) return new Response(JSON.stringify({ error: "Email inconnu" }), { status: 400, headers: jsonHeaders });
          const storeKey = `perso:${email}`;
          const list = await readList(storeKey);
          const key = item?.key;
          if (key && !list.some((f) => f.key === key)) list.unshift(item);
          await writeList(storeKey, list.slice(0, 50));
          return new Response(JSON.stringify({ perso: list }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/perso-remove" && request.method === "POST") {
          const { email, key } = await request.json();
          if (!KNOWN_EMAILS.includes(email)) return new Response(JSON.stringify({ error: "Email inconnu" }), { status: 400, headers: jsonHeaders });
          const storeKey = `perso:${email}`;
          const list = (await readList(storeKey)).filter((f) => f.key !== key);
          await writeList(storeKey, list);
          return new Response(JSON.stringify({ perso: list }), { headers: jsonHeaders });
        }
        if (url.pathname === "/shared/perso-reset" && request.method === "POST") {
          const { email } = await request.json();
          if (!KNOWN_EMAILS.includes(email)) return new Response(JSON.stringify({ error: "Email inconnu" }), { status: 400, headers: jsonHeaders });
          await writeList(`perso:${email}`, []);
          return new Response(JSON.stringify({ perso: [] }), { headers: jsonHeaders });
        }

        return new Response("Route inconnue", { status: 404 });
      } catch (err) {
        return new Response(JSON.stringify({ error: "Erreur état partagé", detail: String(err) }), { status: 500, headers: jsonHeaders });
      }
    }

    // ---------------------------------------------------------------------------
    // Flux Letterboxd : /feed/letterboxd/<compte>
    //
    // Chaque compte Letterboxd publie son activite en RSS 2.0 sur letterboxd.com/<compte>/rss/,
    // avec un espace de noms maison : letterboxd:filmTitle, letterboxd:filmYear,
    // letterboxd:memberLike, et surtout <tmdb:movieId> — l'identifiant TMDB fourni par la source.
    // C'est ce qui rend ce flux exploitable sans aucune resolution par titre (donc sans risque de
    // confondre deux films homonymes). Les items depourvus de tmdb:movieId sont des listes
    // publiees par le compte, pas des films : on les ignore.
    //
    // Le runtime Workers n'a pas de DOMParser, d'ou l'extraction par expressions regulieres. C'est
    // acceptable ici parce qu'un flux RSS est un contrat stable et regulier, contrairement au HTML
    // d'une page. En cas d'echec cote Letterboxd, on renvoie le cache meme perime plutot que rien.
    // ---------------------------------------------------------------------------
    if (url.pathname.startsWith("/feed/letterboxd/")) {
      const account = url.pathname.slice("/feed/letterboxd/".length).replace(/\/+$/, "");
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(account)) {
        return new Response(JSON.stringify({ error: "Compte invalide" }), { status: 400, headers: jsonHeaders });
      }
      const cacheKey = `feed:letterboxd:${account}`;
      const FRESH_MS = 6 * 60 * 60 * 1000;
      let cached = null;
      try { cached = await env.CE_SOIR_KV.get(cacheKey, "json"); } catch {}
      if (cached && Date.now() - (cached.fetchedAt || 0) < FRESH_MS) {
        return new Response(JSON.stringify({ ...cached, cache: "hit" }), { headers: jsonHeaders });
      }

      const decodeXml = (v) => String(v)
        .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'").replace(/&amp;/g, "&")
        .trim();
      // La note est dans le titre sous forme d'etoiles ("Crime 101, 2026 - ★★★½").
      const ratingOf = (t) => {
        const m = /(★+)(½?)/.exec(t || "");
        return m ? m[1].length + (m[2] ? 0.5 : 0) : null;
      };

      try {
        const res = await fetch(`https://letterboxd.com/${account}/rss/`, {
          headers: { "User-Agent": "quoi-regarder/1.0 (flux personnel)", "Accept": "application/rss+xml, application/xml" },
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const xml = await res.text();
        const items = [];
        const seen = new Set();
        for (const block of xml.split("<item>").slice(1)) {
          const body = block.split("</item>")[0];
          const pick = (tag) => {
            const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(body);
            return m ? decodeXml(m[1]) : null;
          };
          const tmdbId = Number(pick("tmdb:movieId"));
          if (!tmdbId) continue; // item "liste publiee" et non film
          if (seen.has(tmdbId)) continue; // meme film revu deux fois
          seen.add(tmdbId);
          const rawTitle = pick("title");
          items.push({
            tmdb_id: tmdbId,
            media_type: "movie",
            title: pick("letterboxd:filmTitle") || rawTitle,
            year: Number(pick("letterboxd:filmYear")) || null,
            liked: pick("letterboxd:memberLike") === "Yes",
            rating: ratingOf(rawTitle),
            date: pick("letterboxd:watchedDate") || null,
          });
        }
        const payload = { source: "letterboxd", account, fetchedAt: Date.now(), count: items.length, items };
        ctx.waitUntil(env.CE_SOIR_KV.put(cacheKey, JSON.stringify(payload)));
        return new Response(JSON.stringify(payload), { headers: jsonHeaders });
      } catch (err) {
        if (cached) return new Response(JSON.stringify({ ...cached, cache: "stale" }), { headers: jsonHeaders });
        return new Response(JSON.stringify({ error: "Flux Letterboxd indisponible", detail: String(err) }), { status: 502, headers: jsonHeaders });
      }
    }

    // Outil d'appoint (usage ponctuel, pas appelé par l'app) : resout une liste de titres vers
    // leurs id TMDB, pour construire des flux "snapshot figé" a partir de sources sans id TMDB
    // (listes Letterboxd, SensCritique, etc.). /admin/resolve-titles?titles=A|B|C&media=movie
    // Limite volontairement le nombre de titres par appel (sous-requetes Workers plafonnees).
    if (url.pathname === "/admin/resolve-titles") {
      const titles = (url.searchParams.get("titles") || "").split("|").map((t) => t.trim()).filter(Boolean);
      const media = url.searchParams.get("media") === "tv" ? "tv" : "movie";
      if (!titles.length) {
        return new Response(JSON.stringify({ error: "Parametre titles manquant (separateur |)" }), { status: 400, headers: jsonHeaders });
      }
      if (titles.length > 40) {
        return new Response(JSON.stringify({ error: "Maximum 40 titres par appel (limite de sous-requetes)" }), { status: 400, headers: jsonHeaders });
      }
      // Résolu en parallèle (Promise.all) plutôt qu'en série : un lot de 12+ titres en séquentiel
      // dépasse le délai d'attente du client appelant avant même que le Worker ait fini.
      const results = await Promise.all(titles.map(async (title) => {
        try {
          const searchUrl = new URL(`https://api.themoviedb.org/3/search/${media}`);
          searchUrl.searchParams.set("api_key", env.TMDB_API_KEY);
          searchUrl.searchParams.set("query", title);
          // Coupe-circuit : une seule requête TMDB qui traine ne doit pas bloquer tout le lot
          // (Promise.all attend le plus lent) et faire expirer l'appel côté client.
          const r = await fetch(searchUrl, { signal: AbortSignal.timeout(6000) });
          const data = await r.json();
          const items = data.results || [];
          // Correspondance exacte de titre (insensible a la casse) priorisee sur la simple popularite,
          // qui renverrait souvent un remake ou un titre homonyme plus recent/populaire.
          const exact = items.find((it) => (it.title || it.name || "").toLowerCase() === title.toLowerCase());
          const best = exact || items[0] || null;
          return {
            query: title,
            id: best?.id ?? null,
            matched_title: best?.title || best?.name || null,
            year: (best?.release_date || best?.first_air_date || "").slice(0, 4) || null,
            exact: !!exact,
            candidates: items.length,
          };
        } catch (err) {
          return { query: title, id: null, error: String(err) };
        }
      }));
      return new Response(JSON.stringify({ count: results.length, results }), { headers: jsonHeaders });
    }

    // Proxy TMDB : /tmdb/<n'importe quel chemin TMDB> -> https://api.themoviedb.org/3/<chemin>
    // La clé TMDB (env.TMDB_API_KEY) est injectée ici, jamais exposée au navigateur.
    // Liens directs vers la fiche d'un titre sur les plateformes (Prime Video, Netflix), même
    // principe que /prime-link ci-dessous : JustWatch, rapprochement par l'identifiant TMDB, 7 jours en KV.
    if (url.pathname === "/stream-links") {
      const tmdbId = String(url.searchParams.get("tmdb_id") || "").replace(/\D/g, "");
      const type = url.searchParams.get("type") === "tv" ? "tv" : "movie";
      const title = String(url.searchParams.get("title") || "").slice(0, 150);
      if (!tmdbId || !title) return new Response(JSON.stringify({}), { headers: jsonHeaders });
      const cacheKey = `stream-links:${type}-${tmdbId}`;
      const cached = await env.CE_SOIR_KV.get(cacheKey, "json");
      if (cached) return new Response(JSON.stringify(cached), { headers: jsonHeaders });
      const result = { prime: null, netflix: null };
      try {
        const query = `query S($f: TitleFilter!, $country: Country!, $language: Language!, $first: Int!, $of: OfferFilter!) {
          popularTitles(country: $country, filter: $f, first: $first, sortBy: POPULAR, sortRandomSeed: 0) {
            edges { node { objectType content(country: $country, language: $language) { externalIds { tmdbId } }
              offers(country: $country, platform: WEB, filter: $of) { standardWebURL package { technicalName } } } }
          } }`;
        const res = await fetch("https://apis.justwatch.com/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (compatible; quoi-regarder)" },
          body: JSON.stringify({ query, variables: { f: { searchQuery: title }, country: "FR", language: "fr", first: 8, of: { bestOnly: false } } }),
        });
        const data = await res.json();
        const wantedType = type === "tv" ? "SHOW" : "MOVIE";
        const node = (data?.data?.popularTitles?.edges || []).map((e) => e.node)
          .find((n) => n.objectType === wantedType && String(n.content?.externalIds?.tmdbId || "") === tmdbId);
        const offers = node?.offers || [];
        const prime = offers.find((o) => /primevideo\.com|amazon\.(fr|com)/i.test(o.standardWebURL || "") && /amazon|prime/i.test(o.package?.technicalName || ""));
        const netflix = offers.find((o) => /netflix\.com/i.test(o.standardWebURL || "") && /netflix/i.test(o.package?.technicalName || ""));
        if (prime) result.prime = prime.standardWebURL;
        if (netflix) result.netflix = netflix.standardWebURL;
      } catch {}
      const found = result.prime || result.netflix;
      ctx.waitUntil(env.CE_SOIR_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: found ? 7 * 24 * 3600 : 24 * 3600 }));
      return new Response(JSON.stringify(result), { headers: jsonHeaders });
    }

    // Lien direct vers la fiche Prime Video d'un titre (pour l'ouvrir dans l'appli Prime de la TV).
    // TMDB ne donne pas l'identifiant Prime : on le demande à JustWatch (interface GraphQL non
    // officielle, rapprochement exact par l'identifiant TMDB). Résultat gardé 7 jours en KV.
    if (url.pathname === "/prime-link") {
      const tmdbId = String(url.searchParams.get("tmdb_id") || "").replace(/\D/g, "");
      const type = url.searchParams.get("type") === "tv" ? "tv" : "movie";
      const title = String(url.searchParams.get("title") || "").slice(0, 150);
      if (!tmdbId || !title) return new Response(JSON.stringify({ url: null }), { headers: jsonHeaders });
      const cacheKey = `prime-link:${type}-${tmdbId}`;
      const cached = await env.CE_SOIR_KV.get(cacheKey, "json");
      if (cached) return new Response(JSON.stringify(cached), { headers: jsonHeaders });
      let result = { url: null };
      try {
        const query = `query S($f: TitleFilter!, $country: Country!, $language: Language!, $first: Int!, $of: OfferFilter!) {
          popularTitles(country: $country, filter: $f, first: $first, sortBy: POPULAR, sortRandomSeed: 0) {
            edges { node { objectType content(country: $country, language: $language) { externalIds { tmdbId } }
              offers(country: $country, platform: WEB, filter: $of) { standardWebURL package { technicalName } } } }
          } }`;
        const res = await fetch("https://apis.justwatch.com/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (compatible; quoi-regarder)" },
          body: JSON.stringify({ query, variables: { f: { searchQuery: title }, country: "FR", language: "fr", first: 8, of: { bestOnly: false } } }),
        });
        const data = await res.json();
        const wantedType = type === "tv" ? "SHOW" : "MOVIE";
        const node = (data?.data?.popularTitles?.edges || []).map((e) => e.node)
          .find((n) => n.objectType === wantedType && String(n.content?.externalIds?.tmdbId || "") === tmdbId);
        const offer = (node?.offers || []).find((o) => /primevideo\.com|amazon\.(fr|com)/i.test(o.standardWebURL || "")
          && /amazon|prime/i.test(o.package?.technicalName || ""));
        if (offer) result = { url: offer.standardWebURL };
      } catch {}
      // Même un « pas trouvé » est gardé (1 jour) pour ne pas réinterroger JustWatch à chaque fiche.
      ctx.waitUntil(env.CE_SOIR_KV.put(cacheKey, JSON.stringify(result), { expirationTtl: result.url ? 7 * 24 * 3600 : 24 * 3600 }));
      return new Response(JSON.stringify(result), { headers: jsonHeaders });
    }

    if (url.pathname.startsWith("/tmdb/")) {
      if (request.method !== "GET") {
        return new Response("Méthode non autorisée", { status: 405 });
      }
      try {
        const tmdbPath = url.pathname.slice("/tmdb".length); // ex: /discover/movie
        const tmdbUrl = new URL("https://api.themoviedb.org/3" + tmdbPath);
        url.searchParams.forEach((v, k) => tmdbUrl.searchParams.set(k, v));
        tmdbUrl.searchParams.set("api_key", env.TMDB_API_KEY);

        // Cache à l'edge Cloudflare (partagé entre les 2 comptes du foyer, par datacenter) : la clé
        // de cache exclut la clé API TMDB pour ne jamais la persister dans un cache. On sert le
        // cache s'il existe, sinon on interroge TMDB et on met en cache en arrière-plan (waitUntil)
        // pour ne pas ralentir la réponse envoyée au navigateur.
        const cache = caches.default;
        const cacheKeyUrl = new URL(tmdbUrl.toString());
        cacheKeyUrl.searchParams.delete("api_key");
        const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

        const cached = await cache.match(cacheKey);
        if (cached) {
          const res = new Response(cached.body, cached);
          res.headers.set("Access-Control-Allow-Origin", "*");
          res.headers.set("X-Cache", "HIT");
          return res;
        }

        const tmdbRes = await fetch(tmdbUrl.toString());
        const data = await tmdbRes.text();
        const maxAge = tmdbCacheTtl(tmdbPath);

        const res = new Response(data, {
          status: tmdbRes.status,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": `public, max-age=${maxAge}`,
            "X-Cache": "MISS",
          },
        });

        if (tmdbRes.ok && maxAge > 0) ctx.waitUntil(cache.put(cacheKey, res.clone()));
        return res;
      } catch (err) {
        return new Response(JSON.stringify({ error: "Erreur proxy TMDB", detail: String(err) }), {
          status: 500,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }
    }

    // Proxy Anthropic (recherche en langage naturel) : POST uniquement, sur toute autre route.
    if (request.method !== "POST") {
      return new Response("Méthode non autorisée", { status: 405 });
    }

    try {
      const body = await request.json();

      const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY, // clé secrète, jamais exposée au navigateur
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });

      const data = await anthropicRes.text();

      return new Response(data, {
        status: anthropicRes.status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      });
    } catch (err) {
      return new Response(JSON.stringify({ error: "Erreur proxy", detail: String(err) }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }
  },

  // Cron Trigger (voir wrangler.toml) : rappel programmé du soir. On saute les personnes qui
  // ont déjà ouvert l'app dans les 3 dernières heures (déjà engagées ce soir, pas besoin de
  // les relancer) — voir /shared/ping, appelé une fois par le frontend à chaque ouverture.
  async scheduled(event, env, ctx) {
    // 1) Nouveaux épisodes du jour (séries suivies, voir /shared/episodes-watch). Envoyé à tous les
    //    abonnés concernés, même s'ils ont ouvert l'app récemment. Une seule notif par personne,
    //    regroupant toutes les séries du jour ; une clé KV temporaire évite tout doublon si le cron
    //    tournait deux fois le même jour.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date()); // AAAA-MM-JJ
    for (const email of KNOWN_EMAILS) {
      try {
        const subRaw = await env.CE_SOIR_KV.get(`push-sub:${email}`);
        const watchRaw = await env.CE_SOIR_KV.get(`ep-watch:${email}`);
        if (!subRaw || !watchRaw) continue;
        const doneKey = `ep-notified:${email}:${today}`;
        if (await env.CE_SOIR_KV.get(doneKey)) continue;
        const todays = JSON.parse(watchRaw).filter((it) => it.date === today);
        if (!todays.length) continue;
        const body = todays.slice(0, 4).map((it) => `${it.name}${it.label ? ` ${it.label}` : ""}`).join(", ")
          + (todays.length > 4 ? ` et ${todays.length - 4} autre${todays.length - 4 > 1 ? "s" : ""}` : "");
        const status = await sendWebPush(JSON.parse(subRaw), {
          title: todays.length > 1 ? "Nouveaux épisodes aujourd'hui 📺" : "Nouvel épisode aujourd'hui 📺",
          body,
          icon: "./icon-192.png",
          url: "./",
        }, env);
        if (status === 404 || status === 410) await env.CE_SOIR_KV.delete(`push-sub:${email}`);
        else await env.CE_SOIR_KV.put(doneKey, "1", { expirationTtl: 3 * 24 * 3600 });
      } catch (err) { /* une série ou une personne en échec ne bloque pas le reste du cron */ }
    }

    // 2) Mise à jour automatique en panne (IPTV, LoveMarcel) : une notif par jour tant que ça dure.
    try {
      const ko = [];
      for (const [source, conf] of Object.entries(SYNC_SOURCES)) {
        const raw = await env.CE_SOIR_KV.get(`sync:${source}`);
        if (!raw) continue; // source jamais branchée : rien à signaler
        const hours = (Date.now() - JSON.parse(raw).at) / 3600000;
        if (hours > conf.staleHours) ko.push(`${conf.label} (${Math.floor(hours / 24) >= 1 ? `${Math.floor(hours / 24)} j` : `${Math.round(hours)} h`})`);
      }
      if (ko.length && !(await env.CE_SOIR_KV.get(`sync-alert:${today}`))) {
        for (const email of KNOWN_EMAILS) {
          const subRaw = await env.CE_SOIR_KV.get(`push-sub:${email}`);
          if (!subRaw) continue;
          const status = await sendWebPush(JSON.parse(subRaw), {
            title: "⚠️ Mise à jour en panne",
            body: `Catalogue non mis à jour : ${ko.join(", ")}. Vérifie l'adresse ou les identifiants dans n8n.`,
            icon: "./icon-192.png",
            url: "./",
          }, env);
          if (status === 404 || status === 410) await env.CE_SOIR_KV.delete(`push-sub:${email}`);
        }
        await env.CE_SOIR_KV.put(`sync-alert:${today}`, "1", { expirationTtl: 3 * 24 * 3600 });
      }
    } catch (err) { /* ne bloque jamais le reste du cron */ }

    // 3) Rappel du soir habituel.
    const SKIP_IF_SEEN_WITHIN_MS = 3 * 60 * 60 * 1000;
    for (const email of KNOWN_EMAILS) {
      const subRaw = await env.CE_SOIR_KV.get(`push-sub:${email}`);
      if (!subRaw) continue;
      const lastSeen = Number(await env.CE_SOIR_KV.get(`last-seen:${email}`)) || 0;
      if (Date.now() - lastSeen < SKIP_IF_SEEN_WITHIN_MS) continue;
      try {
        const status = await sendWebPush(JSON.parse(subRaw), {
          title: "Quoi regarder ce soir ?",
          body: "Une petite session ciné ou série ce soir ? 🍿",
          icon: "./icon-192.png",
          url: "./",
        }, env);
        if (status === 404 || status === 410) await env.CE_SOIR_KV.delete(`push-sub:${email}`);
      } catch (err) { /* on ne bloque jamais le cron pour une seule notif ratée */ }
    }
  },
};
