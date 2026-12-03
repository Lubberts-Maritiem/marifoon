// api/instellingen.js
// Openbare instellingen voor de site: mededeling, verborgen onderdelen en
// afwijkende stream- en camera-adressen. Wordt 15 seconden gecachet, dus een
// wijziging in het beheer staat binnen een halve minuut overal live.

import { opslagIngesteld } from "./_opslag.js";
import { leesInstellingen, voorSite } from "./_instellingen.js";

export default async function handler(req, res) {
  if (!opslagIngesteld()) {
    res.setHeader("Cache-Control", "public, s-maxage=60");
    return res.status(200).json({ verborgen: [], bronnen: {} });
  }
  try {
    const inst = await leesInstellingen();
    res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=60");
    return res.status(200).json(voorSite(inst));
  } catch (fout) {
    console.error("api/instellingen:", fout);
    // Liever de site met standaardinstellingen dan een kapotte site.
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ verborgen: [], bronnen: {} });
  }
}
