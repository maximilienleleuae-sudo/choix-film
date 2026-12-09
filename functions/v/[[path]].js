// Lecture IPTV avec le titre visible dans VLC (TV) : VLC affiche la fin de l'adresse, donc
// l'app lui donne /v/<movie|series>/<numéro>/<Titre>.<ext>, renvoyée ici vers l'adresse IPTV
// réelle (identifiants dans les secrets IPTV_*, jamais dans l'adresse donnée à VLC).
// Protégé comme le reste du site par Cloudflare Access (IP de la maison).
export async function onRequestGet({ params, env }) {
  const parts = Array.isArray(params.path) ? params.path : String(params.path || "").split("/");
  const [kind, id, name] = parts;
  const ext = (String(name || "").match(/\.([a-z0-9]{2,4})$/i) || [])[1];
  if (!["movie", "series"].includes(kind) || !/^\d+$/.test(id || "") || !ext) {
    return new Response("Adresse invalide", { status: 400 });
  }
  if (!env.IPTV_SERVER || !env.IPTV_USERNAME || !env.IPTV_PASSWORD) {
    return new Response("IPTV non configuré", { status: 404 });
  }
  const base = env.IPTV_SERVER.trim().replace(/\/+$/, "");
  const target = `${base}/${kind}/${encodeURIComponent(env.IPTV_USERNAME.trim())}/${encodeURIComponent(env.IPTV_PASSWORD.trim())}/${id}.${ext.toLowerCase()}`;
  return new Response(null, { status: 302, headers: { Location: target, "Cache-Control": "no-store" } });
}
