// api/testmelding.js
// Stuurt een testmelding naar alle aangemelde toestellen.
//
//   /api/testmelding?sleutel=JOUW_SLEUTEL           verstuurt de testmelding
//   /api/testmelding?sleutel=JOUW_SLEUTEL&aantal=1  telt alleen de aanmeldingen
//
// De sleutel staat als TESTMELDING_SLEUTEL in de omgevingsvariabelen van
// Vercel. Zonder die variabele doet deze functie niets. Na het versturen kan
// er een minuut lang geen nieuwe testmelding uit, tegen per ongeluk dubbel
// tikken.

import { timingSafeEqual, createHash } from "node:crypto";
import { opslagIngesteld, redis } from "./_opslag.js";
import { SLEUTEL_ABONNEES, stuurNaarIedereen } from "./_push.js";

const PAUZE_MS = 60 * 1000;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");

  const geheim = process.env.TESTMELDING_SLEUTEL;
  if (!geheim) {
    return res.status(503).json({ error: "Stel eerst TESTMELDING_SLEUTEL in bij Vercel en deploy opnieuw." });
  }
  if (!sleutelKlopt(String(req.query?.sleutel || ""), geheim)) {
    return res.status(401).json({ error: "Sleutel klopt niet." });
  }
  if (!opslagIngesteld()) {
    return res.status(503).json({ error: "Opslag is nog niet gekoppeld." });
  }

  try {
    if (req.query?.aantal === "1") {
      return res.status(200).json({ aangemeld: Number(await redis("HLEN", SLEUTEL_ABONNEES)) });
    }

    const vrij = await redis("SET", "testmelding:pauze", Date.now(), "NX", "PX", PAUZE_MS);
    if (vrij !== "OK") {
      return res.status(429).json({ error: "Er is net al een testmelding verstuurd. Probeer het over een minuut opnieuw." });
    }

    const { totaal, gelukt } = await stuurNaarIedereen({
      titel: "Testmelding",
      tekst: "KNRM West-Terschelling gealarmeerd, luister nu mee!",
      tag: "test",
      url: "/?luister=1",
    });
    return res.status(200).json({ verstuurd: true, aangemeld: totaal, afgeleverd: gelukt });
  } catch (fout) {
    console.error("api/testmelding:", fout);
    return res.status(500).json({ error: "Er ging iets mis." });
  }
}

// Vergelijkt in vaste tijd, zodat de sleutel niet letter voor letter te raden is.
function sleutelKlopt(gegeven, geheim) {
  const a = createHash("sha256").update(gegeven).digest();
  const b = createHash("sha256").update(geheim).digest();
  return timingSafeEqual(a, b);
}
