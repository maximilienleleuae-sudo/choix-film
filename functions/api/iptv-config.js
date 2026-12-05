// Identifiants IPTV pour la lecture dans VLC, servis aux appareils du foyer : la page passe par
// Cloudflare Access (connexion, ou IP de la maison), donc cette adresse aussi. Évite de les
// ressaisir sur chaque TV / téléphone, notamment après une réinstallation de l'appli TV.
// Valeurs : Cloudflare → Workers & Pages → choix-film → Paramètres → Variables et secrets
// (IPTV_SERVER, IPTV_USERNAME, IPTV_PASSWORD, de type « Secret »).
export async function onRequestGet({ env }) {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (!env.IPTV_USERNAME || !env.IPTV_PASSWORD) {
    return new Response(JSON.stringify({ error: "non configuré" }), { status: 404, headers });
  }
  return new Response(JSON.stringify({
    server: env.IPTV_SERVER || "",
    username: env.IPTV_USERNAME,
    password: env.IPTV_PASSWORD,
  }), { headers });
}
