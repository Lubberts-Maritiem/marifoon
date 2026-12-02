// api/p2000.js
// Controleert de P2000-berichten van Terschelling en stuurt een pushmelding
// zodra een KNRM-station wordt gealarmeerd.
//
// Bron: de P2000-ontvanger van Tjeerd Bandsma op Terschelling, die de laatste
// berichten van het eiland als platte tekst toont. Deze functie wordt elke
// minuut aangeroepen door cron-job.org (Vercel Hobby plant maar één keer per
// dag). Dubbel aanroepen is onschuldig: per station gaat er hooguit één
// melding per kwartier uit.
//
// ?droog=1 laat zien wat er gevonden wordt, zonder iets te versturen of op te slaan.

import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { nlNaarDate } from "./_waddendata.js";
import { opslagIngesteld, redis } from "./_opslag.js";
import { stuurNaarIedereen } from "./_push.js";

const BRON = "https://www.tbandsma.nl/alarmeringen/";

// Capcode -> stationnaam in de melding. Uitbreiden met een regel per capcode.
export const STATIONS = {
  "0320467": "West-Terschelling", // bemanning reddingboot Arie Visser
  "0320468": "West-Terschelling", // Arie Visser, patiëntenvervoer
  "1735338": "West-Terschelling", // Kustwachtcentrum, bemanning Arie Visser
};

const MAX_LEEFTIJD_MS = 30 * 60 * 1000;   // oudere berichten nooit meer melden
const ZELFDE_ALARM_MS = 15 * 60 * 1000;   // één melding per station per kwartier
const SLEUTEL_LAATSTE = "p2000:laatste";   // tijd van het nieuwste verwerkte bericht

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const droog = req.query?.droog === "1";

  try {
    const berichten = leesBerichten(await haalPagina(process.env.P2000_BRON || BRON));
    const alarmen = berichten.filter((b) => STATIONS[b.capcode] && isAlarm(b.melding));

    if (droog) return res.status(200).json({ berichten: berichten.length, alarmen });
    if (!opslagIngesteld()) return res.status(503).json({ error: "Opslag is nog niet gekoppeld." });
    if (!berichten.length) return res.status(200).json({ berichten: 0 });

    const nieuwste = berichten.reduce((max, b) => (b.tijd > max ? b.tijd : max), "");
    const vorige = await redis("GET", SLEUTEL_LAATSTE);
    if (!vorige || nieuwste > vorige) await redis("SET", SLEUTEL_LAATSTE, nieuwste);

    // De allereerste keer alleen het startpunt vastleggen, geen oude alarmen sturen.
    if (!vorige) return res.status(200).json({ berichten: berichten.length, startpunt: nieuwste });

    const nu = Date.now();
    const verstuurd = [];
    for (const alarm of alarmen) {
      if (alarm.tijd <= vorige) continue;
      if (nu - alsDatum(alarm.tijd).getTime() > MAX_LEEFTIJD_MS) continue;

      const station = STATIONS[alarm.capcode];
      // Eén alarm komt binnen op meerdere capcodes. Wie als eerste de
      // stationssleutel zet, verstuurt; de rest slaat over.
      const geclaimd = await redis("SET", `p2000:alarm:${station}`, alarm.tijd, "NX", "PX", ZELFDE_ALARM_MS);
      if (geclaimd !== "OK") continue;

      const uitkomst = await stuurNaarIedereen({
        titel: `KNRM ${station} gealarmeerd, luister nu mee!`,
        tag: `knrm-${station}`,
        url: "/?luister=1",
      });
      verstuurd.push({ station, tijd: alarm.tijd, ...uitkomst });
    }

    return res.status(200).json({ berichten: berichten.length, verstuurd });
  } catch (fout) {
    console.error("api/p2000:", fout);
    return res.status(502).json({ error: fout.message, ...(fout.code && { oorzaak: fout.code }) });
  }
}

// ── Ophalen ────────────────────────────────────────────────────────────────────
// tbandsma.nl stuurt alleen zijn eigen certificaat mee, zonder de
// tussencertificaten. Browsers halen die zelf op via de AIA-link in elk
// certificaat; Node doet dat niet en weigert dan. Daarom doen we hier hetzelfde
// als een browser: de keten niveau voor niveau aanvullen tot een vertrouwd
// basiscertificaat, en elke verbinding volledig gecontroleerd opzetten.

let tussencertificaten = [];      // PEM, blijft bewaard zolang de functie warm is
let basisCa = tls.rootCertificates;
export function _zetBasisCa(lijst) { basisCa = lijst; tussencertificaten = []; } // alleen voor tests

const KETEN_ONVOLLEDIG = new Set(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT"]);

export async function haalPagina(url) {
  for (let stap = 0; ; stap++) {
    try {
      return await haal(url, [...basisCa, ...tussencertificaten]);
    } catch (fout) {
      if (!KETEN_ONVOLLEDIG.has(fout.code) || stap >= 4) throw fout;
      // Bij een bewaarde keten die niet meer past (nieuw certificaat) opnieuw
      // beginnen bij de server; anders één niveau hoger in de keten.
      if (stap === 0) tussencertificaten = [];
      const link = tussencertificaten.length
        ? aiaLink(new X509Certificate(tussencertificaten.at(-1)).infoAccess)
        : await aiaLinkVanServer(new URL(url));
      if (!link) throw fout;
      tussencertificaten.push(await haalCertificaat(link));
    }
  }
}

function aiaLink(infoAccess) {
  const m = /CA Issuers - URI:(\S+)/.exec(infoAccess || "");
  return m ? m[1] : null;
}

function haal(url, ca) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      ca,
      timeout: 10000,
      headers: { "User-Agent": "Lubberts Maritiem KNRM-melding (marifoon.vercel.app)" },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`P2000-pagina gaf status ${res.statusCode}`));
      }
      let tekst = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { tekst += d; });
      res.on("end", () => resolve(tekst));
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("P2000-pagina reageert niet"), { code: "TIMEOUT" })));
    req.on("error", reject);
  });
}

// Leest alleen de AIA-link uit het servercertificaat. Er wordt over deze
// verbinding niets verstuurd of geloofd: de echte aanvraag controleert de
// hele keten tot een vertrouwd basiscertificaat.
function aiaLinkVanServer(url) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({
      host: url.hostname, port: Number(url.port) || 443, servername: url.hostname, rejectUnauthorized: false,
    }, () => {
      const info = sock.getPeerCertificate().infoAccess || {};
      sock.end();
      resolve((info["CA Issuers - URI"] || [])[0] || null);
    });
    sock.setTimeout(10000, () => sock.destroy(new Error("Certificaatcontrole reageert niet")));
    sock.on("error", reject);
  });
}

async function haalCertificaat(link) {
  const data = await new Promise((resolve, reject) => {
    const client = link.startsWith("https:") ? https : http;
    client.get(link, { timeout: 10000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`AIA gaf status ${res.statusCode}`)); }
      const delen = [];
      res.on("data", (d) => delen.push(d));
      res.on("end", () => resolve(Buffer.concat(delen)));
    }).on("error", reject);
  });
  return new X509Certificate(data).toString(); // DER of PEM in, PEM uit
}

// De pagina is één <pre> met blokken van vier regels:
// Datum en tijd / Capcode / Discipline / Melding, gescheiden door <br>.
export function leesBerichten(html) {
  const tekst = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&");

  const veld = (blok, naam) => {
    const m = blok.match(new RegExp(`^\\s*${naam}:[ \\t]*(.*)$`, "m"));
    return m ? m[1].trim() : "";
  };

  return tekst
    .split(/(?=^\s*Datum en tijd:)/m)
    .map((blok) => ({
      tijd: veld(blok, "Datum en tijd"),
      capcode: veld(blok, "Capcode"),
      discipline: veld(blok, "Discipline"),
      melding: veld(blok, "Melding"),
    }))
    .filter((b) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(b.tijd) && /^\d{7}$/.test(b.capcode));
}

// Wel: elke oproep die de bemanning naar de boot stuurt, ook patiëntenvervoer.
// Niet: intrekkingen, test- en proefalarmen, en verzoeken om contact op te
// nemen met de Kustwacht die geen prio 1 zijn.
export function isAlarm(melding) {
  const m = melding.toLowerCase();
  if (/intrek/.test(m)) return false;
  if (/\b(test|proef)/.test(m)) return false;
  if (/contact/.test(m) && !/\b(p\s*1|prio\s*1)\b/.test(m)) return false;
  return true;
}

function alsDatum(tijd) {
  const [d, t] = tijd.split(" ");
  const [jaar, maand, dag] = d.split("-").map(Number);
  const [uur, minuut] = t.split(":").map(Number);
  return nlNaarDate(jaar, maand, dag, uur, minuut);
}
