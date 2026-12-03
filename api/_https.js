// api/_https.js
// HTTPS-verzoeken die ook werken bij servers met een onvolledige
// certificaatketen, zoals tbandsma.nl (P2000-pagina en marifoonstream).
//
// Zo'n server stuurt alleen zijn eigen certificaat mee. Browsers halen de
// ontbrekende tussencertificaten zelf op via de AIA-link in elk certificaat;
// Node doet dat niet en weigert dan. Hier doen we hetzelfde als een browser:
// de keten niveau voor niveau aanvullen tot een vertrouwd basiscertificaat.
// Elke verbinding wordt daarbij volledig gecontroleerd.

import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";

const UA = "Lubberts Maritiem (marifoon.vercel.app)";
const KETEN_ONVOLLEDIG = new Set(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT"]);

let basisCa = tls.rootCertificates;
let extraCa = []; // opgehaalde tussencertificaten (PEM), blijven bewaard zolang de functie warm is
export function _zetBasisCa(lijst) { basisCa = lijst; extraCa = []; } // alleen voor tests

// Hele pagina als tekst; alleen status 200 telt.
export function haalTekst(url, { timeout = 10000 } = {}) {
  return metKeten(url, async (ca) => {
    const { status, data } = await verzoek(url, ca, { timeout });
    if (status !== 200) throw Object.assign(new Error(`Status ${status}`), { code: `HTTP_${status}` });
    return data.toString("utf8");
  });
}

// Alleen de eerste bytes lezen, voor streams die nooit ophouden.
// Geeft { status, data } terug, of gooit een fout met .code.
export function haalBegin(url, { maxBytes = 4096, timeout = 8000, headers = {} } = {}) {
  return metKeten(url, (ca) => verzoek(url, ca, { maxBytes, timeout, headers }));
}

async function metKeten(url, doe) {
  let klim = null; // het laatst opgehaalde certificaat in deze poging
  for (let stap = 0; ; stap++) {
    try {
      return await doe([...basisCa, ...extraCa]);
    } catch (fout) {
      if (!KETEN_ONVOLLEDIG.has(fout.code) || stap >= 4) throw fout;
      const link = klim ? aiaLink(new X509Certificate(klim).infoAccess) : await aiaLinkVanServer(new URL(url));
      if (!link) throw fout;
      klim = await haalCertificaat(link);
      if (!extraCa.includes(klim)) extraCa.push(klim);
    }
  }
}

function verzoek(url, ca, { maxBytes = Infinity, timeout, headers = {} }) {
  return new Promise((resolve, reject) => {
    let klaar = false;
    const req = https.get(url, { ca, timeout, headers: { "User-Agent": UA, ...headers } }, (res) => {
      const delen = [];
      let lengte = 0;
      const stop = () => {
        if (klaar) return;
        klaar = true;
        resolve({ status: res.statusCode, data: Buffer.concat(delen) });
      };
      res.on("data", (d) => {
        delen.push(d);
        lengte += d.length;
        if (lengte >= maxBytes) { stop(); req.destroy(); }
      });
      res.on("end", stop);
      res.on("error", (e) => { if (!klaar) { klaar = true; reject(e); } });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("Geen antwoord"), { code: "TIMEOUT" })));
    req.on("error", (e) => { if (!klaar) { klaar = true; reject(e); } });
  });
}

function aiaLink(infoAccess) {
  const m = /CA Issuers - URI:(\S+)/.exec(infoAccess || "");
  return m ? m[1] : null;
}

// Leest alleen de AIA-link uit het servercertificaat. Over deze verbinding
// wordt niets verstuurd of geloofd.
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
