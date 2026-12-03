// api/_instellingen.js
// Instellingen die in het beheer (/admin) worden aangepast en die de site bij
// het laden inleest. Eén JSON-object in de opslag.

import { redis } from "./_opslag.js";

const SLEUTEL = "site:instellingen";

// Onderdelen die je in het beheer kunt verbergen. Sleutel = wat de site
// gebruikt, waarde = naam in het beheer.
export const ONDERDELEN = {
  cam1: "Camera Havenkom",
  cam2: "Camera Veerkade",
  ais: "AIS-kaart",
  getij: "Getij · West-Terschelling",
  weerstation: "Weerstation Hoorn",
  knmi: "KNMI-marifoonbericht",
  wind: "Tegel wind",
  windstoten: "Tegel windstoten",
  waterstand: "Tegel waterstand",
  hoogwater: "Tegel volgend getij",
  zicht: "Tegel zicht",
  golven: "Tegel golfhoogte",
};

// Standaardadressen. Moeten gelijk blijven aan STREAM_URL en CAMERAS in
// index.html; het beheer toont ze als standaard en de statuscontrole gebruikt ze.
export const STANDAARD_BRONNEN = {
  stream: "https://www.tbandsma.nl:8443/;",
  cam1: "https://584b389d712f9.streamlock.net/live-cam/havenkom-ts/playlist.m3u8",
  cam2: "https://565c3c746b763.streamlock.net/live-cam/veerkade.stream/playlist.m3u8",
};

export const LEEG = {
  mededeling: { aan: false, tekst: "", soort: "info" },
  verborgen: [],
  bronnen: { stream: "", cam1: "", cam2: "" }, // leeg = standaardadres
};

export const MAX_MEDEDELING = 280;

export async function leesInstellingen() {
  const ruw = await redis("GET", SLEUTEL);
  if (!ruw) return structuredClone(LEEG);
  try { return schoon(JSON.parse(ruw)); } catch { return structuredClone(LEEG); }
}

export async function bewaarInstellingen(invoer) {
  const schone = schoon(invoer);
  await redis("SET", SLEUTEL, JSON.stringify(schone));
  return schone;
}

// Alles wat binnenkomt wordt gecontroleerd en ingekort; onbekende velden vallen weg.
export function schoon(invoer = {}) {
  const m = invoer.mededeling || {};
  const b = invoer.bronnen || {};
  return {
    mededeling: {
      aan: m.aan === true,
      tekst: tekst(m.tekst, MAX_MEDEDELING),
      soort: m.soort === "waarschuwing" ? "waarschuwing" : "info",
    },
    verborgen: [...new Set(Array.isArray(invoer.verborgen) ? invoer.verborgen : [])]
      .filter((k) => Object.hasOwn(ONDERDELEN, k)),
    bronnen: {
      stream: adres(b.stream),
      cam1: adres(b.cam1),
      cam2: adres(b.cam2),
    },
  };
}

// Wat de site te zien krijgt: alleen wat afwijkt van standaard.
export function voorSite(inst) {
  const uit = { verborgen: inst.verborgen, bronnen: {} };
  if (inst.mededeling.aan && inst.mededeling.tekst) uit.mededeling = { tekst: inst.mededeling.tekst, soort: inst.mededeling.soort };
  for (const [k, v] of Object.entries(inst.bronnen)) if (v) uit.bronnen[k] = v;
  return uit;
}

export function bronnenInGebruik(inst) {
  return Object.fromEntries(Object.entries(STANDAARD_BRONNEN).map(([k, v]) => [k, inst.bronnen[k] || v]));
}

function tekst(waarde, max) {
  if (typeof waarde !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return waarde.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

function adres(waarde) {
  if (typeof waarde !== "string") return "";
  const w = waarde.trim();
  if (!w || w.length > 500) return "";
  try {
    const u = new URL(w);
    return u.protocol === "https:" ? w : "";
  } catch {
    return "";
  }
}
