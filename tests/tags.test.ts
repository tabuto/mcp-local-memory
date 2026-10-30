import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { handleRememberFact, handleRememberFacts } from "../src/tools/core.js";
import { handleCLI } from "../src/tools/cli.js";
import {
  TagConfig,
  getTagConfig,
  loadBlocklist,
  normalizeTags,
} from "../src/lib/tags.js";
import { createTestDb } from "./test-helpers.js";

// Test di MEM-001: normalizzazione dei tag in scrittura.

const vector = Array.from({ length: 384 }, (_, i) => (i % 7) / 10);
const embedder = { embed: async () => vector };
const archivist = { process: async () => {} };

const config = (override: Partial<TagConfig> = {}): TagConfig => ({
  maxTags: 5,
  maxLength: 40,
  maxWords: 3,
  blocklist: new Set(),
  ...override,
});

const seed = (db: ReturnType<typeof createTestDb>, id: string, tags: string[]) =>
  db.prepare("INSERT INTO memories(id, content, tags) VALUES (?, ?, ?)")
    .run(id, `memoria ${id}`, JSON.stringify(tags));

const tagsOf = (db: ReturnType<typeof createTestDb>, id: string): string[] =>
  JSON.parse(
    (db.prepare("SELECT tags FROM memories WHERE id = ?").get(id) as { tags: string }).tags,
  );

const idFrom = (text: string): string => {
  const id = text.match(/ID: ([0-9a-f-]+)/)?.[1];
  assert.ok(id, `ID non trovato in: ${text}`);
  return id;
};

test("AC1: usa la grafia già presente nel DB", async () => {
  const db = createTestDb();
  try {
    seed(db, "a", ["Docker"]);
    seed(db, "b", ["Docker", "docker"]);
    const res = await handleRememberFact(db, embedder, archivist, {
      text: "Il container gira su hp650",
      tags: ["docker"],
    });
    const text = res.content[0].text;
    assert.deepEqual(tagsOf(db, idFrom(text)), ["Docker"]);
    assert.match(text, /Tag riscritti: docker → Docker/);
  } finally {
    db.close();
  }
});

test("AC2: varianti di punteggiatura, spazi e maiuscole diventano un solo tag", () => {
  const db = createTestDb();
  try {
    seed(db, "a", ["Python"]);
    const res = normalizeTags(db, ["Python;", " python ", "PYTHON"], config());
    assert.deepEqual(res.tags, ["Python"]);
    assert.equal(res.scartati.length, 0);
  } finally {
    db.close();
  }
});

test("AC3: stop word, numeri e caratteri singoli vengono scartati con il motivo", async () => {
  const db = createTestDb();
  try {
    const res = await handleRememberFact(db, embedder, archivist, {
      text: "Nota senza tag utili",
      tags: ["il", "Oggi", "123", "x"],
    });
    const text = res.content[0].text;
    assert.deepEqual(tagsOf(db, idFrom(text)), []);
    assert.match(text, /il \(stop word\)/);
    assert.match(text, /Oggi \(stop word\)/);
    assert.match(text, /123 \(solo numeri\)/);
    assert.match(text, /x \(un solo carattere\)/);
  } finally {
    db.close();
  }
});

test("AC4: tag troppo lunghi o con troppe parole vengono scartati", () => {
  const db = createTestDb();
  try {
    const lungo = "a".repeat(41);
    const res = normalizeTags(db, ["configurazione del server di backup", lungo, "server di backup"], config());
    assert.deepEqual(res.tags, ["server di backup"]);
    assert.deepEqual(res.scartati.map((s) => s.motivo), [
      "più di 3 parole",
      "più di 40 caratteri",
    ]);
  } finally {
    db.close();
  }
});

test("frammenti di frase e parentesi non bilanciate vengono scartati", () => {
  const db = createTestDb();
  try {
    const res = normalizeTags(
      db,
      [
        "della rosa", "Python che", "Solaris (Stanisław Lem", "dati, Xubuntu",
        "Gargantua e Pantagruele", "Moby Dick (Melville)", "(GitHub", "(PN61)",
      ],
      config(),
    );
    assert.deepEqual(res.tags, ["Gargantua e Pantagruele", "Moby Dick (Melville)", "GitHub", "PN61"]);
    assert.deepEqual(res.scartati.map((s) => s.motivo), [
      "frammento di frase",
      "frammento di frase",
      "parentesi non bilanciate",
      "più tag in uno",
    ]);
  } finally {
    db.close();
  }
});

test("AC5: oltre il tetto si tengono i primi tag e si segnalano gli altri", () => {
  const db = createTestDb();
  try {
    const input = ["uno1", "due2", "tre3", "quattro4", "cinque5", "sei6", "sette7", "otto8"];
    const res = normalizeTags(db, input, config());
    assert.deepEqual(res.tags, input.slice(0, 5));
    assert.deepEqual(res.scartati.map((s) => s.tag), input.slice(5));
    assert.ok(res.scartati.every((s) => s.motivo === "oltre il limite di 5 tag"));
  } finally {
    db.close();
  }
});

test("AC6: la blocklist scarta senza distinguere maiuscole e punteggiatura", () => {
  const db = createTestDb();
  try {
    const dir = mkdtempSync(path.join(tmpdir(), "tags-"));
    const file = path.join(dir, "tag-blocklist.txt");
    writeFileSync(file, "# commento\ninstall-\n  Nome Utente  \n\n");
    const blocklist = loadBlocklist(file);
    assert.deepEqual([...blocklist].sort(), ["install", "nome utente"]);
    const res = normalizeTags(db, ["INSTALL", "nome utente;", "Docker"], config({ blocklist }));
    assert.deepEqual(res.tags, ["Docker"]);
    assert.ok(res.scartati.every((s) => s.motivo === "blocklist"));
  } finally {
    db.close();
  }
});

test("AC7: remember_facts e la CLI applicano le stesse regole", async () => {
  const db = createTestDb();
  try {
    seed(db, "a", ["Docker"]);
    const batch = await handleRememberFacts(db, embedder, archivist, {
      facts: [
        { text: "Primo fatto", tags: ["docker;", "Backup"] },
        { text: "Secondo fatto", tags: ["backup", "il"] },
      ],
    });
    assert.match(batch.content[0].text, /il \(stop word\)/);
    const rows = db.prepare(
      "SELECT content, tags FROM memories WHERE id != 'a' ORDER BY content",
    ).all() as Array<{ content: string; tags: string }>;
    assert.deepEqual(rows.map((r) => JSON.parse(r.tags)), [
      ["Docker", "Backup"],
      // Il secondo fatto vede già la grafia "Backup" del primo.
      ["Backup"],
    ]);

    const cli = await handleCLI(db, embedder, archivist, 'remember "Fatto da CLI" --tags DOCKER --tags oggi');
    const cliText = cli.content[0].text;
    assert.deepEqual(tagsOf(db, idFrom(cliText)), ["Docker"]);
    assert.match(cliText, /oggi \(stop word\)/);
  } finally {
    db.close();
  }
});

test("AC8: una memory con tutti i tag scartati viene salvata con tags = []", async () => {
  const db = createTestDb();
  try {
    const res = await handleRememberFact(db, embedder, archivist, {
      text: "Fatto importante",
      tags: ["e", "", "2026"],
    });
    const id = idFrom(res.content[0].text);
    assert.equal(
      (db.prepare("SELECT content FROM memories WHERE id = ?").get(id) as { content: string }).content,
      "Fatto importante",
    );
    assert.deepEqual(tagsOf(db, id), []);
  } finally {
    db.close();
  }
});

test("AC9: la normalizzazione non modifica le memories esistenti", async () => {
  const db = createTestDb();
  try {
    seed(db, "vecchia", ["docker", "Docker", "il", "Fra:"]);
    await handleRememberFact(db, embedder, archivist, { text: "Nuova", tags: ["docker"] });
    assert.deepEqual(tagsOf(db, "vecchia"), ["docker", "Docker", "il", "Fra:"]);
  } finally {
    db.close();
  }
});

test("AC10: i limiti arrivano dalle variabili d'ambiente", () => {
  const saved = { ...process.env };
  try {
    process.env.MEMORY_MAX_TAGS = "2";
    process.env.MEMORY_TAG_MAX_LENGTH = "10";
    process.env.MEMORY_TAG_MAX_WORDS = "1";
    process.env.MEMORY_TAG_BLOCKLIST = "";
    const cfg = getTagConfig();
    assert.equal(cfg.maxTags, 2);
    assert.equal(cfg.maxLength, 10);
    assert.equal(cfg.maxWords, 1);
    assert.equal(cfg.blocklist.size, 0);

    process.env.MEMORY_MAX_TAGS = "non-numero";
    assert.equal(getTagConfig().maxTags, 5);
  } finally {
    process.env = saved;
  }
});
