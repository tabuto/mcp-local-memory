import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb } from "../src/db/client.js";
import { initSchema } from "../src/db/schema.js";
import { getDedupConfig, normalizeContent } from "../src/lib/dedup.js";
import { handleRememberFact, handleRememberFacts } from "../src/tools/core.js";
import { handleCLI } from "../src/tools/cli.js";

// Test di MEM-002: deduplica delle memories in scrittura.

const DIM = 384;
const unit = (...pesi: Array<[number, number]>): number[] => {
  const v = new Array(DIM).fill(0);
  for (const [i, w] of pesi) v[i] = w;
  const norma = Math.hypot(...v);
  return v.map((x) => x / norma);
};

// Embedder finto: vettore scelto in base al testo, conta le chiamate.
const fakeEmbedder = (mappa: Record<string, number[]>) => {
  const embedder = {
    calls: 0,
    embed: async (text: string) => {
      embedder.calls++;
      const v = mappa[text];
      if (!v) throw new Error(`vettore non previsto per: ${text}`);
      return v;
    },
  };
  return embedder;
};
const archivist = { process: async () => {} };

const A = "Il NAS di casa fa il backup ogni notte alle 3";
const A_SIMILE = "Ogni notte alle 3 il NAS di casa esegue il backup";
const B = "La caldaia va revisionata a ottobre";
const vettori = {
  [A]: unit([0, 1]),
  [A_SIMILE]: unit([0, 1], [1, 0.1]), // similarità ~0,995 con A
  [B]: unit([2, 1]),                  // ortogonale ad A
};

const withDb = async (
  env: Record<string, string>,
  fn: (db: ReturnType<typeof getDb>) => Promise<void>,
) => {
  const saved = { ...process.env };
  Object.assign(process.env, { MEMORY_DEDUP_MODE: "block", MEMORY_DEDUP_THRESHOLD: "0.95" }, env);
  const dir = mkdtempSync(path.join(os.tmpdir(), "mcp-memory-dedup-"));
  const db = getDb(path.join(dir, "memory.db"));
  try {
    initSchema(db);
    await fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    process.env = saved;
  }
};

const count = (db: ReturnType<typeof getDb>): number =>
  (db.prepare("SELECT count(*) n FROM memories").get() as { n: number }).n;
const idFrom = (text: string): string => {
  const id = text.match(/ID: ([0-9a-f-]+)/)?.[1];
  assert.ok(id, `ID non trovato in: ${text}`);
  return id;
};
const tagsOf = (db: ReturnType<typeof getDb>, id: string): string[] =>
  JSON.parse((db.prepare("SELECT tags FROM memories WHERE id = ?").get(id) as { tags: string }).tags);

test("normalizeContent ignora maiuscole, spazi e punteggiatura finale", () => {
  assert.equal(normalizeContent("  Uso   Docker su HP650. "), normalizeContent("uso docker su hp650"));
  assert.notEqual(normalizeContent("Uso Docker"), normalizeContent("Uso Podman"));
});

test("AC1, AC2, AC9: doppione esatto non salvato, tag uniti, nessun embedding calcolato", async () => {
  await withDb({}, async (db) => {
    const embedder = fakeEmbedder(vettori);
    const primo = await handleRememberFact(db, embedder, archivist, { text: A, tags: ["NAS"] });
    const id = idFrom(primo.content[0].text);
    assert.equal(embedder.calls, 1);

    const secondo = await handleRememberFact(db, embedder, archivist, {
      text: `  ${A.toUpperCase()}.  `,
      tags: ["backup;", "nas", "il"],
    });
    const text = secondo.content[0].text;
    assert.match(text, new RegExp(`^Già presente: ${id}`));
    assert.match(text, /Tag aggiunti: backup/);
    assert.equal(count(db), 1);
    assert.deepEqual(tagsOf(db, id), ["NAS", "backup"]);
    assert.equal(embedder.calls, 1);
  });
});

test("AC3: in block una riformulazione simile non viene salvata", async () => {
  await withDb({}, async (db) => {
    const embedder = fakeEmbedder(vettori);
    const id = idFrom((await handleRememberFact(db, embedder, archivist, { text: A })).content[0].text);
    const res = await handleRememberFact(db, embedder, archivist, { text: A_SIMILE });
    const text = res.content[0].text;
    assert.match(text, /^Non salvata/);
    assert.match(text, new RegExp(`Esistente ${id}`));
    assert.match(text, /similarità 0\.99\d/);
    assert.match(text, /reinforce_memory\(memory_id=".+", signal="outdated"\)/);
    assert.match(text, /force=true/);
    assert.equal(count(db), 1);
    assert.equal((db.prepare("SELECT count(*) n FROM vec_items").get() as { n: number }).n, 1);
  });
});

test("AC4: con force=true la riformulazione viene salvata", async () => {
  await withDb({}, async (db) => {
    const embedder = fakeEmbedder(vettori);
    await handleRememberFact(db, embedder, archivist, { text: A });
    const res = await handleRememberFact(db, embedder, archivist, { text: A_SIMILE, force: true });
    idFrom(res.content[0].text);
    assert.equal(count(db), 2);
    // force non salta il controllo esatto.
    const esatto = await handleRememberFact(db, embedder, archivist, { text: A, force: true });
    assert.match(esatto.content[0].text, /^Già presente/);
    assert.equal(count(db), 2);
  });
});

test("AC5: warn salva e segnala, off non controlla nulla", async () => {
  await withDb({ MEMORY_DEDUP_MODE: "warn" }, async (db) => {
    const embedder = fakeEmbedder(vettori);
    const id = idFrom((await handleRememberFact(db, embedder, archivist, { text: A })).content[0].text);
    const res = await handleRememberFact(db, embedder, archivist, { text: A_SIMILE });
    idFrom(res.content[0].text);
    assert.match(res.content[0].text, new RegExp(`Attenzione: simile alla memory attiva ${id}`));
    assert.equal(count(db), 2);
  });
  await withDb({ MEMORY_DEDUP_MODE: "off" }, async (db) => {
    const embedder = fakeEmbedder(vettori);
    await handleRememberFact(db, embedder, archivist, { text: A });
    const simile = await handleRememberFact(db, embedder, archivist, { text: A_SIMILE });
    const uguale = await handleRememberFact(db, embedder, archivist, { text: A });
    assert.doesNotMatch(simile.content[0].text, /Attenzione|Non salvata/);
    idFrom(uguale.content[0].text);
    assert.equal(count(db), 3);
  });
});

test("AC6: le memories outdated o incorrect non contano come doppioni", async () => {
  await withDb({}, async (db) => {
    const embedder = fakeEmbedder(vettori);
    const id = idFrom((await handleRememberFact(db, embedder, archivist, { text: A })).content[0].text);
    db.prepare("UPDATE memories SET lifecycle_state = 'outdated' WHERE id = ?").run(id);
    idFrom((await handleRememberFact(db, embedder, archivist, { text: A_SIMILE })).content[0].text);
    const nuovo = db.prepare("SELECT id FROM memories WHERE content = ?").get(A_SIMILE) as { id: string };
    db.prepare("UPDATE memories SET lifecycle_state = 'incorrect' WHERE id = ?").run(nuovo.id);
    idFrom((await handleRememberFact(db, embedder, archivist, { text: A })).content[0].text);
    assert.equal(count(db), 3);
  });
});

test("AC7, AC9: nel batch i fatti sono confrontati anche tra loro, con esito per fatto", async () => {
  await withDb({}, async (db) => {
    const embedder = fakeEmbedder(vettori);
    const res = await handleRememberFacts(db, embedder, archivist, {
      facts: [
        { text: A, tags: ["NAS"] },
        { text: B },
        { text: A.toLowerCase(), tags: ["backup"] },
        { text: A_SIMILE },
      ],
    });
    const text = res.content[0].text;
    assert.match(text, /^Remembered 2 of 4 facts\./);
    assert.match(text, /3\. \[già presente\] Già presente: /);
    assert.match(text, /4\. \[non salvata\] Non salvata: simile/);
    assert.equal(count(db), 2);
    const a = db.prepare("SELECT id FROM memories WHERE content = ?").get(A) as { id: string };
    assert.deepEqual(tagsOf(db, a.id), ["NAS", "backup"]);
    // Embedding solo per i fatti non doppioni esatti: A, B, A_SIMILE.
    assert.equal(embedder.calls, 3);
  });
});

test("AC8: senza embedder si salva con il solo controllo esatto e un avviso", async () => {
  await withDb({}, async (db) => {
    const rotto = { embed: async () => { throw new Error("modello assente"); } };
    const res = await handleRememberFact(db, rotto, archivist, { text: A });
    const text = res.content[0].text;
    idFrom(text);
    assert.match(text, /embedding unavailable: modello assente/);
    assert.match(text, /solo quello esatto/);
    const doppio = await handleRememberFact(db, rotto, archivist, { text: A });
    assert.match(doppio.content[0].text, /^Già presente/);
    assert.equal(count(db), 1);
  });
});

test("la CLI accetta --force", async () => {
  await withDb({}, async (db) => {
    const embedder = fakeEmbedder(vettori);
    await handleCLI(db, embedder, archivist, `remember "${A}"`);
    const bloccato = await handleCLI(db, embedder, archivist, `remember "${A_SIMILE}"`);
    assert.match(bloccato.content[0].text, /^Non salvata/);
    const forzato = await handleCLI(db, embedder, archivist, `remember --force "${A_SIMILE}"`);
    idFrom(forzato.content[0].text);
    assert.equal(count(db), 2);
  });
});

test("configurazione da variabili d'ambiente con default sicuri", () => {
  const saved = { ...process.env };
  try {
    process.env.MEMORY_DEDUP_MODE = "WARN";
    process.env.MEMORY_DEDUP_THRESHOLD = "0.85";
    assert.deepEqual(getDedupConfig(), { mode: "warn", threshold: 0.85 });
    process.env.MEMORY_DEDUP_MODE = "boh";
    process.env.MEMORY_DEDUP_THRESHOLD = "2";
    assert.deepEqual(getDedupConfig(), { mode: "block", threshold: 0.95 });
  } finally {
    process.env = saved;
  }
});
