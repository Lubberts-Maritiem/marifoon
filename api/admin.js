// api/admin.js
// Alles voor het beheer op /admin, in één functie (Vercel Hobby staat er 12 toe).
//
//   POST ?actie=login        { wachtwoord }
//   POST ?actie=uitloggen
//   GET  ?actie=sessie        ingelogd of niet
//   GET  ?actie=overzicht     instellingen, aanmeldingen, P2000
//   GET  ?actie=status        controleert stream, camera's en databronnen
//   POST ?actie=instellingen  { instellingen }
//   POST ?actie=testmelding
//   POST ?actie=melding       { titel, tekst }
//   POST ?actie=pauze         { pauze: true|false }
//
// Beveiliging:
// - Wachtwoord in ADMIN_WACHTWOORD (Vercel). Zonder die variabele is het beheer dicht.
// - Na 5 foute pogingen per IP een kwartier geen nieuwe poging.
// - Sessie in een ondertekende, HttpOnly cookie, 7 dagen geldig. Een nieuw
//   wachtwoord maakt alle bestaande sessies ongeldig.
// - Elke POST moet de kop X-Beheer: 1 hebben. Een formulier op een andere site
//   kan die kop niet meesturen (en de cookie is SameSite=Strict).

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { opslagIngesteld, redis } from "./_opslag.js";
import { SLEUTEL_ABONNEES, TESTMELDING, stuurMetWachttijd } from "./_push.js";
import { LEEG, MAX_MEDEDELING, ONDERDELEN, STANDAARD_BRONNEN, bewaarInstellingen, bronnenInGebruik, leesInstellingen } from "./_instellingen.js";
import { SLEUTEL_LAATSTE_ALARM, SLEUTEL_PAUZE, SLEUTEL_STATUS } from "./p2000.js";
import { haalBegin } from "./_https.js";

const COOKIE = "lm_beheer";
const SESSIE_S = 7 * 24 * 3600;
const MAX_POGINGEN = 5;
const BLOKKADE_S = 15 * 60;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");

  const wachtwoord = process.env.ADMIN_WACHTWOORD;
  if (!wachtwoord) return res.status(503).json({ error: "Stel eerst ADMIN_WACHTWOORD in bij Vercel en deploy opnieuw." });
  if (!opslagIngesteld()) return res.status(503).json({ error: "Opslag is nog niet gekoppeld." });

  const actie = String(req.query?.actie || "");
  const post = req.method === "POST";
  if (post && req.headers["x-beheer"] !== "1") return res.status(403).json({ error: "Niet toegestaan." });

  try {
    if (actie === "login" && post) return await login(req, res, wachtwoord);
    if (actie === "uitloggen" && post) { zetCookie(res, "", 0); return res.status(200).json({ ok: true }); }

    const ingelogd = await sessieGeldig(req, wachtwoord);
    if (actie === "sessie") return res.status(200).json({ ingelogd });
    if (!ingelogd) return res.status(401).json({ error: "Log opnieuw in." });

    const body = leesBody(req);
    if (actie === "overzicht" && !post) return res.status(200).json(await overzicht());
    if (actie === "status" && !post) return res.status(200).json(await status(req));
    if (actie === "instellingen" && post) {
      return res.status(200).json({ instellingen: await bewaarInstellingen(body.instellingen || {}) });
    }
    if (actie === "testmelding" && post) {
      const uit = await stuurMetWachttijd("test", TESTMELDING);
      if (!uit) return res.status(429).json({ error: "Er is net al een testmelding verstuurd. Probeer het over een minuut opnieuw." });
      return res.status(200).json(uit);
    }
    if (actie === "melding" && post) {
      const tekst = schoneTekst(body.tekst, 180);
      const titel = schoneTekst(body.titel, 60) || "Lubberts Maritiem";
      if (!tekst) return res.status(400).json({ error: "Vul een tekst in." });
      const uit = await stuurMetWachttijd("eigen", { titel, tekst, tag: "eigen", url: "/" });
      if (!uit) return res.status(429).json({ error: "Er is net al een melding verstuurd. Probeer het over een minuut opnieuw." });
      return res.status(200).json(uit);
    }
    if (actie === "pauze" && post) {
      if (body.pauze === true) await redis("SET", SLEUTEL_PAUZE, "1");
      else await redis("DEL", SLEUTEL_PAUZE);
      return res.status(200).json({ pauze: body.pauze === true });
    }
    return res.status(404).json({ error: "Onbekende actie." });
  } catch (fout) {
    console.error("api/admin:", fout);
    return res.status(500).json({ error: "Er ging iets mis." });
  }
}

// ── Inloggen en sessie ─────────────────────────────────────────────────────────

async function login(req, res, wachtwoord) {
  const ip = String(req.headers["x-forwarded-for"] || "onbekend").split(",")[0].trim();
  const sleutel = `admin:pogingen:${createHash("sha256").update(ip).digest("hex").slice(0, 32)}`;
  const pogingen = Number(await redis("GET", sleutel)) || 0;
  if (pogingen >= MAX_POGINGEN) {
    return res.status(429).json({ error: "Te veel pogingen. Probeer het over een kwartier opnieuw." });
  }
  const gegeven = String(leesBody(req).wachtwoord || "");
  if (!gelijk(gegeven, wachtwoord)) {
    await redis("INCR", sleutel);
    await redis("EXPIRE", sleutel, BLOKKADE_S);
    return res.status(401).json({ error: "Wachtwoord klopt niet." });
  }
  await redis("DEL", sleutel);
  const verloopt = Math.floor(Date.now() / 1000) + SESSIE_S;
  zetCookie(res, `${verloopt}.${await handtekening(verloopt, wachtwoord)}`, SESSIE_S);
  return res.status(200).json({ ok: true });
}

async function sessieGeldig(req, wachtwoord) {
  const waarde = leesCookie(req, COOKIE);
  const [verloopt, hand] = waarde.split(".");
  if (!verloopt || !hand || Number(verloopt) < Date.now() / 1000) return false;
  return gelijk(hand, await handtekening(verloopt, wachtwoord));
}

// Het geheim voor de handtekening staat in de opslag en wordt de eerste keer
// zelf aangemaakt. Het wachtwoord zit in de handtekening, zodat een nieuw
// wachtwoord alle oude sessies ongeldig maakt.
let geheimCache = null;
async function handtekening(verloopt, wachtwoord) {
  if (!geheimCache) {
    await redis("SET", "admin:geheim", randomBytes(32).toString("hex"), "NX");
    geheimCache = await redis("GET", "admin:geheim");
  }
  const ww = createHash("sha256").update(wachtwoord).digest("hex");
  return createHmac("sha256", geheimCache).update(`${verloopt}|${ww}`).digest("base64url");
}

function zetCookie(res, waarde, maxAge) {
  res.setHeader("Set-Cookie",
    `${COOKIE}=${waarde}; Path=/api/admin; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`);
}

function leesCookie(req, naam) {
  const kop = String(req.headers.cookie || "");
  for (const deel of kop.split(";")) {
    const [k, ...v] = deel.trim().split("=");
    if (k === naam) return v.join("=");
  }
  return "";
}

function gelijk(a, b) {
  const ha = createHash("sha256").update(String(a)).digest();
  const hb = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

function leesBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body;
}

function schoneTekst(w, max) {
  // eslint-disable-next-line no-control-regex
  return typeof w === "string" ? w.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";
}

// ── Overzicht en status ────────────────────────────────────────────────────────

async function overzicht() {
  const [instellingen, aangemeld, p2000Status, laatsteAlarm, pauze] = await Promise.all([
    leesInstellingen(),
    redis("HLEN", SLEUTEL_ABONNEES),
    redis("GET", SLEUTEL_STATUS),
    redis("GET", SLEUTEL_LAATSTE_ALARM),
    redis("GET", SLEUTEL_PAUZE),
  ]);
  return {
    instellingen,
    leeg: LEEG,
    onderdelen: ONDERDELEN,
    standaardBronnen: STANDAARD_BRONNEN,
    maxMededeling: MAX_MEDEDELING,
    aangemeld: Number(aangemeld) || 0,
    p2000: {
      status: json(p2000Status),
      laatsteAlarm: json(laatsteAlarm),
      pauze: pauze === "1",
    },
  };
}

function json(w) { try { return w ? JSON.parse(w) : null; } catch { return null; } }

// Alle controles tegelijk, elk met een eigen tijdslimiet.
async function status(req) {
  const inst = await leesInstellingen();
  const bron = bronnenInGebruik(inst);
  const basis = `https://${req.headers["x-forwarded-host"] || req.headers.host}`;

  const controles = {
    stream: () => controleerStream(bron.stream),
    cam1: () => controleerCamera(bron.cam1),
    cam2: () => controleerCamera(bron.cam2),
    getij: () => controleerApi(`${basis}/api/getij?locatie=terschelling`),
    waarneming: () => controleerApi(`${basis}/api/waarneming?station=Terschelling`),
    golven: () => controleerApi(`${basis}/api/golven?locatie=terschelling`),
    marifoon: () => controleerApi(`${basis}/api/marifoon?locatie=terschelling`),
    openmeteo: () => controleerApi("https://api.open-meteo.com/v1/forecast?latitude=53.392&longitude=5.346&current=wind_speed_10m"),
    p2000: () => controleerP2000(),
  };
  const uit = {};
  await Promise.all(Object.entries(controles).map(async ([naam, doe]) => {
    const start = Date.now();
    try {
      uit[naam] = { ...(await doe()), ms: Date.now() - start };
    } catch (fout) {
      uit[naam] = { ok: false, detail: foutTekst(fout), ms: Date.now() - start };
    }
  }));
  return { tijd: new Date().toISOString(), controles: uit };
}

async function controleerStream(url) {
  try {
    const { status, data } = await haalBegin(url, { maxBytes: 2048, timeout: 7000, headers: { "Icy-MetaData": "0" } });
    if (status !== 200) return { ok: false, detail: `Status ${status}` };
    return data.length ? { ok: true, detail: "Stream levert geluid" } : { ok: false, detail: "Geen data ontvangen" };
  } catch (fout) {
    // Oudere Shoutcast-servers antwoorden met "ICY 200 OK" in plaats van HTTP.
    if (String(fout.rawPacket || "").startsWith("ICY 200")) return { ok: true, detail: "Stream levert geluid" };
    throw fout;
  }
}

async function controleerCamera(url) {
  const { status, data } = await haalBegin(url, { maxBytes: 4096, timeout: 7000 });
  if (status === 404) return { ok: false, detail: "Stream bestaat niet (404)" };
  if (status !== 200) return { ok: false, detail: `Status ${status}` };
  return data.toString("utf8").startsWith("#EXTM3U")
    ? { ok: true, detail: "Playlist bereikbaar" }
    : { ok: false, detail: "Geen geldige playlist" };
}

async function controleerApi(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "Lubberts Maritiem beheer" } });
    if (!r.ok) return { ok: false, detail: `Status ${r.status}` };
    const data = await r.json().catch(() => null);
    if (!data) return { ok: false, detail: "Geen geldig antwoord" };
    if (data.error) return { ok: false, detail: String(data.error).slice(0, 120) };
    return { ok: true, detail: "Werkt" };
  } finally {
    clearTimeout(t);
  }
}

async function controleerP2000() {
  const s = json(await redis("GET", SLEUTEL_STATUS));
  if (!s) return { ok: false, detail: "Nog nooit gecontroleerd" };
  const minuten = Math.round((Date.now() - Date.parse(s.tijd)) / 60000);
  if (minuten > 5) return { ok: false, detail: `Laatste controle ${minuten} min geleden, draait cron-job.org nog?` };
  if (!s.ok) return { ok: false, detail: `P2000-pagina onbereikbaar (${s.fout})` };
  return { ok: true, detail: minuten <= 1 ? "Elke minuut gecontroleerd" : `Laatste controle ${minuten} min geleden` };
}

function foutTekst(fout) {
  if (fout.name === "AbortError" || fout.code === "TIMEOUT") return "Geen antwoord binnen de tijd";
  if (fout.code === "ENOTFOUND") return "Adres bestaat niet";
  if (fout.code === "ECONNREFUSED") return "Verbinding geweigerd";
  if (/CERT|SSL|TLS/.test(fout.code || "")) return `Certificaat klopt niet (${fout.code})`;
  return fout.code || fout.message || "Onbekende fout";
}
