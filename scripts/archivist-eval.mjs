#!/usr/bin/env node

// Valutazione di modelli LLM come archivist (MEM-003, fase A).
// Sola lettura: apre il DB in readonly e non scrive nulla. Va lanciato su una copia.
//
//   node scripts/archivist-eval.mjs --db <copia.db> --url http://pn61:11434 \
//        --models qwen3.5:4b-q4_K_M,phi4-mini [--n 30] [--threads 4] [--out report.md]
//
// Per ogni modello estrae entità e relazioni da N memories attive (scelte in modo
// deterministico lungo tutto lo storico) e produce un report Markdown con validità
// del JSON, tempi, velocità, entità per memory ed entità non presenti nel testo.

import Database from "better-sqlite3";
import { writeFileSync } from "node:fs";

function parseArgs(argv) {
  const o = { db: undefined, url: "http://localhost:11434", models: [], n: 30, threads: 4, out: undefined, timeoutMs: 300_000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--db") o.db = argv[++i];
    else if (a === "--url") o.url = argv[++i].replace(/\/+$/, "");
    else if (a === "--models") o.models = argv[++i].split(",").map((m) => m.trim()).filter(Boolean);
    else if (a === "--n") o.n = Number.parseInt(argv[++i], 10);
    else if (a === "--threads") o.threads = Number.parseInt(argv[++i], 10);
    else if (a === "--out") o.out = argv[++i];
    else if (a === "--timeout-ms") o.timeoutMs = Number.parseInt(argv[++i], 10);
    else throw new Error(`Argomento sconosciuto o incompleto: ${a}`);
  }
  if (!o.db || o.models.length === 0) {
    throw new Error("Uso: node scripts/archivist-eval.mjs --db <copia.db> --url <ollama> --models m1,m2 [--n 30] [--threads 4] [--out report.md]");
  }
  return o;
}

// Tipi chiusi: limitano l'invenzione di categorie e rendono confrontabili i modelli.
export const TIPI_ENTITA = ["Persona", "Macchina", "Servizio", "Progetto", "Software", "Luogo", "Opera", "Organizzazione", "Concetto"];

export const SCHEMA = {
  type: "object",
  properties: {
    importance: { type: "number", minimum: 0, maximum: 1 },
    entities: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          type: { type: "string", enum: TIPI_ENTITA },
        },
        required: ["name", "type"],
      },
    },
    relations: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          source: { type: "string" },
          relation: { type: "string" },
          target: { type: "string" },
        },
        required: ["source", "relation", "target"],
      },
    },
  },
  required: ["importance", "entities", "relations"],
};

export const buildPrompt = (text) => `Sei l'archivista di una base di conoscenza personale in italiano.
Dal testo estrai:
- entities: le entità nominate esplicitamente nel testo (persone, macchine, servizi, progetti,
  software, luoghi, opere, organizzazioni, concetti tecnici importanti). Usa il nome esattamente
  come compare nel testo. Tipo tra: ${TIPI_ENTITA.join(", ")}. Al massimo 8.
- relations: relazioni tra le entità estratte, con verbo breve in italiano al presente
  (es. "gira su", "usa", "fa parte di", "ha scritto"). Solo relazioni affermate dal testo. Al massimo 8.
- importance: quanto è utile ricordare il fatto, da 0.0 (banale) a 1.0 (vitale).
Non inventare nulla che non sia nel testo. Se non ci sono entità, restituisci liste vuote.

Testo:
"""
${text}
"""`;

const quantile = (values, q) => {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const media = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);
const fmt = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "–");
const norm = (s) => String(s).toLocaleLowerCase("it").replace(/\s+/g, " ").trim();

// Validazione manuale dello schema (niente dipendenze): basta per contare gli output inutilizzabili.
const valida = (j) =>
  j && typeof j === "object" &&
  typeof j.importance === "number" && j.importance >= 0 && j.importance <= 1 &&
  Array.isArray(j.entities) && j.entities.every((e) => e && typeof e.name === "string" && TIPI_ENTITA.includes(e.type)) &&
  Array.isArray(j.relations) && j.relations.every((r) => r && typeof r.source === "string" && typeof r.relation === "string" && typeof r.target === "string");

async function chiama(o, model, text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetch(`${o.url}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        prompt: buildPrompt(text),
        stream: false,
        think: false,
        format: SCHEMA,
        options: { temperature: 0, num_thread: o.threads, num_ctx: 4096 },
      }),
    });
    const wall = (Date.now() - t0) / 1000;
    if (!res.ok) return { errore: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`, wall };
    const data = await res.json();
    let json = null;
    try { json = JSON.parse(data.response); } catch { /* conteggiato come non valido */ }
    return {
      wall,
      json,
      valido: valida(json),
      promptTok: data.prompt_eval_count,
      promptSec: (data.prompt_eval_duration ?? 0) / 1e9,
      genTok: data.eval_count,
      genSec: (data.eval_duration ?? 0) / 1e9,
      loadSec: (data.load_duration ?? 0) / 1e9,
    };
  } catch (e) {
    return { errore: e.name === "AbortError" ? `timeout ${o.timeoutMs} ms` : e.message, wall: (Date.now() - t0) / 1000 };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const db = new Database(o.db, { readonly: true, fileMustExist: true });
  const tutte = db.prepare(`
    SELECT id, content FROM memories WHERE lifecycle_state = 'active' ORDER BY created_at, id
  `).all();
  db.close();
  // Campione deterministico distribuito su tutto lo storico.
  const passo = Math.max(1, Math.floor(tutte.length / o.n));
  const campione = tutte.filter((_, i) => i % passo === 0).slice(0, o.n);

  const risultati = {};
  for (const model of o.models) {
    console.error(`[${model}] riscaldamento (caricamento del modello, escluso dalle statistiche)…`);
    const warm = await chiama(o, model, "Il server hp650 esegue Docker.");
    if (warm.errore) { console.error(`[${model}] non disponibile: ${warm.errore}`); risultati[model] = { errore: warm.errore, righe: [] }; continue; }
    const righe = [];
    for (const [i, m] of campione.entries()) {
      const r = await chiama(o, model, m.content);
      const entita = r.valido ? r.json.entities : [];
      const testo = norm(m.content);
      const fuoriTesto = entita.filter((e) => !testo.includes(norm(e.name)));
      righe.push({ ...r, id: m.id, content: m.content, entita, fuoriTesto, relazioni: r.valido ? r.json.relations : [] });
      console.error(`[${model}] ${i + 1}/${campione.length} ${fmt(r.wall)} s ${r.errore ? "ERRORE " + r.errore : r.valido ? "ok" : "JSON non valido"}`);
    }
    risultati[model] = { warmLoadSec: warm.loadSec, righe };
  }

  const out = [];
  out.push(`# Valutazione archivist LLM (MEM-003)`, ``, `- Data: ${new Date().toISOString()}`, `- Endpoint: ${o.url}`, `- Memories nel campione: ${campione.length}, thread: ${o.threads}`, ``);
  out.push(`| Modello | JSON validi | Tempo medio (s) | p90 (s) | Prompt tok/s | Gen tok/s | Entità/memory | Relazioni/memory | Entità non nel testo | Caricamento (s) |`);
  out.push(`|---|---|---|---|---|---|---|---|---|---|`);
  for (const [model, r] of Object.entries(risultati)) {
    if (r.errore) { out.push(`| ${model} | errore: ${r.errore} | | | | | | | | |`); continue; }
    const ok = r.righe.filter((x) => x.valido);
    const tempi = r.righe.filter((x) => !x.errore).map((x) => x.wall);
    const totEnt = ok.reduce((a, x) => a + x.entita.length, 0);
    const totFuori = ok.reduce((a, x) => a + x.fuoriTesto.length, 0);
    out.push(`| ${model} | ${ok.length}/${r.righe.length} (${fmt((100 * ok.length) / r.righe.length, 0)}%) | ${fmt(media(tempi))} | ${fmt(quantile(tempi, 0.9))} | ${fmt(media(ok.map((x) => x.promptTok / x.promptSec).filter(Number.isFinite)))} | ${fmt(media(ok.map((x) => x.genTok / x.genSec).filter(Number.isFinite)))} | ${fmt(totEnt / Math.max(1, ok.length))} | ${fmt(ok.reduce((a, x) => a + x.relazioni.length, 0) / Math.max(1, ok.length))} | ${totFuori}/${totEnt} (${fmt((100 * totFuori) / Math.max(1, totEnt), 0)}%) | ${fmt(r.warmLoadSec)} |`);
  }
  out.push(``, `"Entità non nel testo" è un indicatore automatico (nome non trovato alla lettera nel testo): va confermato a mano.`, ``);

  // Dettaglio affiancato sulle prime 10 memories, per la valutazione manuale.
  out.push(`## Dettaglio (prime 10 memories)`);
  for (let i = 0; i < Math.min(10, campione.length); i++) {
    out.push(``, `### ${i + 1}. ${campione[i].id.slice(0, 8)}`, ``, `> ${campione[i].content.replace(/\s+/g, " ").slice(0, 600)}`, ``);
    for (const [model, r] of Object.entries(risultati)) {
      const x = r.righe?.[i];
      if (!x) continue;
      if (!x.valido) { out.push(`- **${model}**: ${x.errore ?? "JSON non valido"}`); continue; }
      const ent = x.entita.map((e) => `${e.name} (${e.type})${x.fuoriTesto.includes(e) ? " ⚠" : ""}`).join(", ") || "nessuna";
      const rel = x.relazioni.map((r) => `${r.source} → ${r.relation} → ${r.target}`).join("; ") || "nessuna";
      out.push(`- **${model}** (${fmt(x.wall)} s, importanza ${fmt(x.json.importance, 2)})`, `  - entità: ${ent}`, `  - relazioni: ${rel}`);
    }
  }
  const md = out.join("\n") + "\n";
  if (o.out) writeFileSync(o.out, md);
  else process.stdout.write(md);
}

main().catch((e) => { console.error(e); process.exit(1); });
