// api/_opslag.js
// Kleine opslag voor de pushmeldingen, via de REST-API van Upstash Redis.
// Geen extra pakket nodig: elke opdracht is één POST met een JSON-array.
//
// De omgevingsvariabelen zet Vercel zelf zodra Upstash Redis via
// Storage aan het project is gekoppeld (KV_REST_API_*). De UPSTASH_*-namen
// werken ook, voor wie de database los bij Upstash aanmaakt.

function instellingen() {
  return {
    url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
  };
}

export function opslagIngesteld() {
  const { url, token } = instellingen();
  return Boolean(url && token);
}

// redis("SET", "sleutel", "waarde", "NX") geeft het resultaat van Redis terug.
export async function redis(...opdracht) {
  const { url, token } = instellingen();
  if (!url || !token) throw new Error("Opslag is nog niet gekoppeld (Upstash Redis via Vercel Storage).");
  const antwoord = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(opdracht.map(String)),
  });
  const data = await antwoord.json().catch(() => ({}));
  if (!antwoord.ok || data.error) throw new Error(`Upstash: ${data.error || antwoord.status}`);
  return data.result;
}
