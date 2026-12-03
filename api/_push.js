// api/_push.js
// Web Push (VAPID) naar alle aangemelde browsers.
//
// De VAPID-sleutels worden bij de eerste aanroep zelf aangemaakt en in de
// opslag bewaard, zodat er geen geheime sleutel met de hand in Vercel hoeft.
// Wie ze toch zelf wil beheren, zet VAPID_PUBLIC_KEY en VAPID_PRIVATE_KEY.

import webpush from "web-push";
import { redis } from "./_opslag.js";

const SLEUTEL_VAPID = "push:vapid";
export const SLEUTEL_ABONNEES = "push:abonnees"; // hash: endpoint -> abonnement (JSON)
const CONTACT = "https://marifoon.vercel.app";

let sleutelCache = null;

export async function vapidSleutels() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
  }
  if (sleutelCache) return sleutelCache;
  let opgeslagen = await redis("GET", SLEUTEL_VAPID);
  if (!opgeslagen) {
    // NX: als twee aanroepen tegelijk beginnen, wint er één en gebruiken
    // beide daarna dezelfde sleutels.
    await redis("SET", SLEUTEL_VAPID, JSON.stringify(webpush.generateVAPIDKeys()), "NX");
    opgeslagen = await redis("GET", SLEUTEL_VAPID);
  }
  sleutelCache = JSON.parse(opgeslagen);
  return sleutelCache;
}

async function stuur(abonnement, bericht) {
  const { publicKey, privateKey } = await vapidSleutels();
  return webpush.sendNotification(abonnement, JSON.stringify(bericht), {
    vapidDetails: { subject: CONTACT, publicKey, privateKey },
    TTL: 15 * 60,        // een alarm van een kwartier oud is niet meer nuttig
    urgency: "high",
  });
}

// Naar één browser, bijvoorbeeld de bevestiging na het aanzetten.
export async function stuurNaar(abonnement, bericht) {
  try {
    await stuur(abonnement, bericht);
    return true;
  } catch (fout) {
    if (fout.statusCode === 404 || fout.statusCode === 410) {
      await redis("HDEL", SLEUTEL_ABONNEES, abonnement.endpoint);
    }
    console.error("Push mislukt:", fout.statusCode || "", fout.body || fout.message);
    return false;
  }
}

// Naar iedereen. Verlopen aanmeldingen (404/410) worden direct opgeruimd.
export async function stuurNaarIedereen(bericht) {
  const lijst = (await redis("HGETALL", SLEUTEL_ABONNEES)) || [];
  const abonnementen = [];
  for (let i = 1; i < lijst.length; i += 2) {
    try { abonnementen.push(JSON.parse(lijst[i])); } catch { /* kapotte regel overslaan */ }
  }
  const uitkomsten = await Promise.all(abonnementen.map((a) => stuurNaar(a, bericht)));
  return { totaal: abonnementen.length, gelukt: uitkomsten.filter(Boolean).length };
}

// Naar iedereen, maar hooguit één keer per minuut per soort (test, eigen
// melding), tegen per ongeluk dubbel tikken. Geeft null terug als het te snel is.
export async function stuurMetWachttijd(soort, bericht, wachtMs = 60 * 1000) {
  const vrij = await redis("SET", `push:wacht:${soort}`, Date.now(), "NX", "PX", wachtMs);
  if (vrij !== "OK") return null;
  return stuurNaarIedereen(bericht);
}

export const TESTMELDING = {
  titel: "Testmelding",
  tekst: "KNRM West-Terschelling gealarmeerd, luister nu mee!",
  tag: "test",
  url: "/?luister=1",
};
