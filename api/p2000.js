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
    const antwoord = await fetch(BRON, {
      headers: { "User-Agent": "Lubberts Maritiem KNRM-melding (marifoon.vercel.app)" },
    });
    if (!antwoord.ok) throw new Error(`P2000-pagina gaf status ${antwoord.status}`);
    const berichten = leesBerichten(await antwoord.text());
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
    const oorzaak = fout.cause?.code || fout.cause?.message;
    return res.status(502).json({ error: fout.message, ...(oorzaak && { oorzaak }) });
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
