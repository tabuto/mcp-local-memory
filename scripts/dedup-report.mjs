#!/usr/bin/env node

// Report di calibrazione della soglia di deduplica (MEM-002).
// Sola lettura: apre il DB in readonly e non scrive nulla. Va lanciato su una copia.
//
//   node scripts/dedup-report.mjs --db <copia.db> [--min 0.85] [--json]
//
// Calcola la similarità coseno tra tutte le coppie di memories attive con embedding,
// mostra la distribuzione e l'elenco delle coppie sopra --min, con quante verrebbero
// bloccate a ogni soglia candidata.

import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";

function parseArgs(argv) {
  const options = { db: undefined, min: 0.85, json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--db") options.db = argv[++index];
    else if (arg === "--min") options.min = Number.parseFloat(argv[++index]);
    else if (arg === "--json") options.json = true;
    else throw new Error(`Argomento sconosciuto o incompleto: ${arg}`);
  }
  if (!options.db) {
    throw new Error("Uso: node scripts/dedup-report.mjs --db <copia.db> [--min 0.85] [--json]");
  }
  if (!Number.isFinite(options.min) || options.min <= 0 || options.min > 1) {
    throw new Error("--min deve essere un numero tra 0 e 1.");
  }
  return options;
}

const toVector = (blob) =>
  new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / Float32Array.BYTES_PER_ELEMENT);

const cosine = (a, b) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
};

const anteprima = (text, max = 110) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

const options = parseArgs(process.argv.slice(2));
const db = new Database(options.db, { readonly: true, fileMustExist: true });
sqliteVec.load(db);

const memories = db.prepare(`
  SELECT m.id, m.content, m.created_at, v.embedding
  FROM memories m
  JOIN vec_items v ON v.rowid = m.rowid
  WHERE m.lifecycle_state = 'active'
  ORDER BY m.created_at
`).all().map((row) => ({ ...row, vector: toVector(row.embedding) }));
const senzaEmbedding = db.prepare(`
  SELECT count(*) FROM memories m
  WHERE m.lifecycle_state = 'active'
    AND NOT EXISTS (SELECT 1 FROM vec_items v WHERE v.rowid = m.rowid)
`).pluck().get();
db.close();

const fasce = [0.5, 0.6, 0.7, 0.8, 0.85, 0.88, 0.9, 0.92, 0.94, 0.96, 0.98];
const sopra = new Map(fasce.map((f) => [f, 0]));
const coppie = [];
// Per ogni memory, la similarità con la più vicina tra quelle precedenti:
// è ciò che il controllo in scrittura avrebbe visto al momento del salvataggio.
const piuVicinaPrecedente = [];

for (let i = 0; i < memories.length; i++) {
  let best = 0;
  for (let j = 0; j < memories.length; j++) {
    if (i === j) continue;
    const s = cosine(memories[i].vector, memories[j].vector);
    if (j < i) {
      best = Math.max(best, s);
      for (const f of fasce) if (s >= f) sopra.set(f, sopra.get(f) + 1);
      if (s >= options.min) coppie.push({ similarity: s, a: memories[j], b: memories[i] });
    }
  }
  if (i > 0) piuVicinaPrecedente.push(best);
}
coppie.sort((x, y) => y.similarity - x.similarity);

const bloccate = (soglia) => piuVicinaPrecedente.filter((s) => s >= soglia).length;

if (options.json) {
  console.log(JSON.stringify({
    memories: memories.length,
    senzaEmbedding,
    coppieSopra: Object.fromEntries(sopra),
    bloccatePerSoglia: Object.fromEntries(fasce.map((f) => [f, bloccate(f)])),
    coppie: coppie.map((c) => ({
      similarity: Number(c.similarity.toFixed(4)),
      a: { id: c.a.id, content: c.a.content },
      b: { id: c.b.id, content: c.b.content },
    })),
  }, null, 2));
} else {
  console.log(`Memories attive con embedding: ${memories.length} (senza embedding: ${senzaEmbedding})`);
  console.log(`Coppie totali: ${(memories.length * (memories.length - 1)) / 2}\n`);
  console.log("soglia | coppie >= soglia | memories che sarebbero state bloccate");
  for (const f of fasce) {
    console.log(`${f.toFixed(2).padStart(6)} | ${String(sopra.get(f)).padStart(16)} | ${String(bloccate(f)).padStart(5)}`);
  }
  console.log(`\nCoppie con similarità >= ${options.min} (${coppie.length}):`);
  coppie.forEach((c, n) => {
    console.log(`\n#${n + 1}  ${c.similarity.toFixed(4)}`);
    console.log(`  A ${c.a.id.slice(0, 8)} ${c.a.created_at}  ${anteprima(c.a.content)}`);
    console.log(`  B ${c.b.id.slice(0, 8)} ${c.b.created_at}  ${anteprima(c.b.content)}`);
  });
}
