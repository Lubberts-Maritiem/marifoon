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
//
// Voor het beheer houdt de functie bij: wanneer er voor het laatst is
// gecontroleerd (p2000:status) en het laatste alarm (p2000:laatsteAlarm).
// Staat p2000:pauze op "1", dan wordt een alarm wel vastgelegd maar niet verstuurd.

import { nlNaarDate } from "./_waddendata.js";
import { haalTekst } from "./_https.js";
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
export const SLEUTEL_STATUS = "p2000:status";
export const SLEUTEL_LAATSTE_ALARM = "p2000:laatsteAlarm";
export const SLEUTEL_PAUZE = "p2000:pauze";

// Voor de tests: de ophaalfunctie blijft onder de oude naam beschikbaar.
export { haalTekst as haalPagina, _zetBasisCa } from "./_https.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const droog = req.query?.droog === "1";

  // Eén keer opnieuw proberen: een haperende verbinding herstelt zich vaak binnen seconden.
  const haal = () => haalTekst(process.env.P2000_BRON || BRON);
  let berichten;
  try {
    berichten = leesBerichten(await haal().catch(async () => {
      await new Promise((r) => setTimeout(r, 2000));
      return haal();
    }));
  } catch (fout) {
    // De bron (tbandsma.nl) is onbereikbaar, deze functie zelf werkt wel. Daarom
    // geen foutcode: cron-job.org zet de taak na een reeks fouten uit, en dan
    // komen er na herstel van de bron ook geen meldingen meer. De storing is
    // te zien in het beheer, onder Status en P2000.
    console.error("api/p2000: bron onbereikbaar:", fout.code || fout.message);
    if (!droog) await bewaarStatus({ ok: false, fout: fout.code || fout.message });
    return res.status(200).json({ ok: false, error: fout.message, ...(fout.code && { oorzaak: fout.code }) });
  }

  try {
    const alarmen = berichten.filter((b) => STATIONS[b.capcode] && isAlarm(b.melding));

    if (droog) return res.status(200).json({ berichten: berichten.length, alarmen });
    if (!opslagIngesteld()) return res.status(503).json({ error: "Opslag is nog niet gekoppeld." });
    await bewaarStatus({ ok: true, berichten: berichten.length });
    if (!berichten.length) return res.status(200).json({ berichten: 0 });

    const nieuwste = berichten.reduce((max, b) => (b.tijd > max ? b.tijd : max), "");
    const vorige = await redis("GET", SLEUTEL_LAATSTE);
    if (!vorige || nieuwste > vorige) await redis("SET", SLEUTEL_LAATSTE, nieuwste);

    // De allereerste keer alleen het startpunt vastleggen, geen oude alarmen sturen.
    if (!vorige) return res.status(200).json({ berichten: berichten.length, startpunt: nieuwste });

    const nu = Date.now();
    const nieuw = alarmen.filter((a) => a.tijd > vorige && nu - alsDatum(a.tijd).getTime() <= MAX_LEEFTIJD_MS);
    const verstuurd = [];
    if (!nieuw.length) return res.status(200).json({ berichten: berichten.length, verstuurd });

    const gepauzeerd = (await redis("GET", SLEUTEL_PAUZE)) === "1";
    for (const alarm of nieuw) {
      const station = STATIONS[alarm.capcode];
      // Eén alarm komt binnen op meerdere capcodes. Wie als eerste de
      // stationssleutel zet, handelt het af; de rest slaat over.
      const geclaimd = await redis("SET", `p2000:alarm:${station}`, alarm.tijd, "NX", "PX", ZELFDE_ALARM_MS);
      if (geclaimd !== "OK") continue;

      const uitkomst = gepauzeerd
        ? { totaal: 0, gelukt: 0 }
        : await stuurNaarIedereen({
          titel: `KNRM ${station} gealarmeerd, luister nu mee!`,
          tag: `knrm-${station}`,
          url: "/?luister=1",
        });
      const regel = { station, tijd: alarm.tijd, melding: alarm.melding, gepauzeerd, ...uitkomst };
      await redis("SET", SLEUTEL_LAATSTE_ALARM, JSON.stringify(regel));
      verstuurd.push(regel);
    }

    return res.status(200).json({ berichten: berichten.length, verstuurd });
  } catch (fout) {
    console.error("api/p2000:", fout);
    return res.status(500).json({ error: fout.message });
  }
}

async function bewaarStatus(status) {
  if (!opslagIngesteld()) return;
  try {
    await redis("SET", SLEUTEL_STATUS, JSON.stringify({ tijd: new Date().toISOString(), ...status }));
  } catch (e) {
    console.error("p2000-status opslaan:", e.message);
  }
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
