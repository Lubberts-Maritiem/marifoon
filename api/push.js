// api/push.js
// Aan- en afmelden voor de KNRM-alarmmelding.
//
//   GET     geeft de publieke VAPID-sleutel voor pushManager.subscribe()
//   POST    { abonnement, welkom }  bewaart de aanmelding van deze browser
//   DELETE  { endpoint }            verwijdert de aanmelding

import { opslagIngesteld, redis } from "./_opslag.js";
import { SLEUTEL_ABONNEES, stuurNaar, vapidSleutels } from "./_push.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!opslagIngesteld()) {
    return res.status(503).json({ error: "Meldingen zijn nog niet ingesteld." });
  }

  try {
    if (req.method === "GET") {
      const { publicKey } = await vapidSleutels();
      return res.status(200).json({ publicKey });
    }

    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};

    if (req.method === "POST") {
      const abonnement = geldigAbonnement(body.abonnement);
      if (!abonnement) return res.status(400).json({ error: "Ongeldige aanmelding." });
      await redis("HSET", SLEUTEL_ABONNEES, abonnement.endpoint, JSON.stringify(abonnement));
      if (body.welkom) {
        await stuurNaar(abonnement, { titel: "Meldingen staan aan", tag: "welkom", url: "/" });
      }
      return res.status(200).json({ ok: true });
    }

    if (req.method === "DELETE") {
      if (typeof body.endpoint !== "string") return res.status(400).json({ error: "Endpoint ontbreekt." });
      await redis("HDEL", SLEUTEL_ABONNEES, body.endpoint);
      return res.status(200).json({ ok: true });
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: "Methode niet toegestaan." });
  } catch (fout) {
    console.error("api/push:", fout);
    return res.status(500).json({ error: "Er ging iets mis." });
  }
}

// Alleen de velden die Web Push nodig heeft, en alleen via https.
function geldigAbonnement(a) {
  if (!a || typeof a.endpoint !== "string" || !a.keys) return null;
  const { endpoint } = a;
  const { p256dh, auth } = a.keys;
  if (!endpoint.startsWith("https://") || endpoint.length > 1000) return null;
  if (typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100) return null;
  return { endpoint, keys: { p256dh, auth } };
}
