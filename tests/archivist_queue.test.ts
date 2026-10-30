import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { AddressInfo } from "node:net";
import { handleForget, handleRememberFact } from "../src/tools/core.js";
import { QueueArchivist } from "../src/lib/archivist.js";
import {
  ArchivistQueueWorker,
  QueueConfig,
  enqueueMemory,
  getQueueStatus,
  isNightTime,
} from "../src/lib/archivist_queue.js";
import { LlmConfig, filterExtraction } from "../src/lib/llm_extraction.js";
import { createTestDb } from "./test-helpers.js";

// Test di MEM-003 fase B: coda dell'archivist LLM con un Ollama finto.

type Handler = (body: any) => { status?: number; delayMs?: number; response?: unknown; raw?: string };

const startFakeOllama = async (handler: Handler) => {
  const calls: any[] = [];
  const server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", async () => {
      const body = b ? JSON.parse(b) : {};
      calls.push(body);
      const out = handler(body);
      if (out.delayMs) await new Promise((r) => setTimeout(r, out.delayMs));
      res.writeHead(out.status ?? 200, { "Content-Type": "application/json" });
      res.end(out.raw ?? JSON.stringify({ response: JSON.stringify(out.response) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // closeAllConnections: fetch tiene le connessioni keep-alive aperte e close() aspetterebbe all'infinito.
  return {
    url,
    calls,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
};

const llm = (url: string): LlmConfig => ({ url, model: "finto", timeoutMs: 2000, threads: 4 });
const queueConfig = (o: Partial<QueueConfig> = {}): QueueConfig => ({
  pollMs: 60_000, maxAttempts: 3, nightHours: [1, 6], timeZone: "Europe/Rome", unavailablePauseMs: 60_000, ...o,
});
const embedder = { embed: async () => Array.from({ length: 384 }, () => 0.1) };

const TESTO = "MiniDLNA su hp650 serve la cartella mydlna sulla porta 8200.";
const ESTRAZIONE = {
  importance: 0.9,
  entities: [
    { name: "MiniDLNA", type: "Servizio" },
    { name: "hp650", type: "Macchina" },
    { name: "Inventata", type: "Persona" },     // non nel testo: va scartata
    { name: "minidlna", type: "Software" },     // doppione: va scartato
  ],
  relations: [
    { source: "MiniDLNA", relation: "gira su", target: "hp650" },
    { source: "hp650", relation: "ha la porta", target: "8200" },   // target non entità
    { source: "MiniDLNA", relation: "gira su", target: "HP650" },   // doppione
  ],
};

const count = (db: ReturnType<typeof createTestDb>, sql: string) =>
  (db.prepare(sql).get() as { n: number }).n;

const saveQueued = async (db: ReturnType<typeof createTestDb>, worker: ArchivistQueueWorker, text = TESTO) => {
  const res = await handleRememberFact(db, embedder, new QueueArchivist(db, worker), { text, tags: ["DLNA"] });
  const id = res.content[0].text.match(/ID: ([0-9a-f-]+)/)?.[1];
  assert.ok(id, res.content[0].text);
  return id;
};

test("filterExtraction scarta entità inventate, doppioni e relazioni verso non-entità", () => {
  const f = filterExtraction(TESTO, ESTRAZIONE);
  assert.deepEqual(f.entities, [
    { name: "MiniDLNA", type: "Servizio" },
    { name: "hp650", type: "Macchina" },
  ]);
  assert.deepEqual(f.relations, [{ source: "MiniDLNA", relation: "gira su", target: "hp650" }]);
});

test("AC8, AC11, AC12: remember_fact risponde subito, il worker scrive il grafo filtrato", async () => {
  const ollama = await startFakeOllama(() => ({ delayMs: 3000, response: ESTRAZIONE }));
  const db = createTestDb();
  try {
    const worker = new ArchivistQueueWorker(db, undefined, { ...llm(ollama.url), timeoutMs: 10_000 }, queueConfig());
    const t0 = Date.now();
    const id = await saveQueued(db, worker);
    assert.ok(Date.now() - t0 < 2000, "remember_fact non deve aspettare l'LLM (3 s)");
    assert.equal(count(db, "SELECT count(*) n FROM archivist_queue"), 1);
    assert.equal(count(db, "SELECT count(*) n FROM entities"), 0);

    await worker.idle();
    assert.deepEqual(
      db.prepare("SELECT name, type, auto_generated FROM entities ORDER BY name").all(),
      [
        { name: "MiniDLNA", type: "Servizio", auto_generated: 1 },
        { name: "hp650", type: "Macchina", auto_generated: 1 },
      ],
    );
    assert.deepEqual(db.prepare("SELECT source, relation, target FROM relations").all(), [
      { source: "MiniDLNA", relation: "gira su", target: "hp650" },
    ]);
    assert.equal(count(db, `SELECT count(*) n FROM memory_entities WHERE memory_id = '${id}'`), 2);
    assert.equal(count(db, `SELECT count(*) n FROM memory_relations WHERE memory_id = '${id}'`), 1);
    const m = db.prepare("SELECT tags, importance FROM memories WHERE id = ?").get(id) as { tags: string; importance: number };
    assert.deepEqual(JSON.parse(m.tags), ["DLNA", "MiniDLNA", "hp650"]);
    assert.equal(m.importance, 0.5, "l'importanza proposta dall'LLM non va usata");
    // Parametri validati nella fase A.
    assert.equal(ollama.calls[0].think, false);
    assert.equal(ollama.calls[0].options.temperature, 0);
    assert.equal(ollama.calls[0].format.type, "object");
  } finally {
    db.close();
    await ollama.close();
  }
});

test("AC9: con Ollama spento la memory resta in coda senza consumare tentativi", async () => {
  const db = createTestDb();
  let adesso = new Date();
  const ollama = await startFakeOllama(() => ({ response: ESTRAZIONE }));
  try {
    const spento = llm("http://127.0.0.1:9"); // porta chiusa
    const worker = new ArchivistQueueWorker(db, undefined, spento, queueConfig(), () => adesso);
    const id = await saveQueued(db, worker);
    await worker.idle();
    const riga = db.prepare("SELECT status, attempts, last_error FROM archivist_queue WHERE memory_id = ?").get(id) as any;
    assert.equal(riga.status, "pending");
    assert.equal(riga.attempts, 0);
    assert.match(riga.last_error, /non raggiungibile/);
    assert.equal(await worker.drain(), 0, "in pausa dopo l'errore di rete");

    // Ollama torna disponibile: dopo la pausa la coda si svuota.
    (worker as any).llm = llm(ollama.url);
    adesso = new Date(adesso.getTime() + 61_000);
    assert.equal(await worker.drain(), 1);
    assert.equal(count(db, "SELECT count(*) n FROM archivist_queue"), 0);
    assert.equal(count(db, "SELECT count(*) n FROM entities"), 2);
  } finally {
    db.close();
    await ollama.close();
  }
});

test("AC10: forget prima o durante l'estrazione non lascia orfani", async () => {
  const ollama = await startFakeOllama(() => ({ delayMs: 200, response: ESTRAZIONE }));
  const db = createTestDb();
  try {
    const worker = new ArchivistQueueWorker(db, undefined, llm(ollama.url), queueConfig());
    // Prima: il CASCADE toglie la voce dalla coda.
    const prima = await saveQueued(db, worker);
    handleForget(db, { memory_id: prima });
    assert.equal(count(db, "SELECT count(*) n FROM archivist_queue"), 0);

    // Durante: forget mentre Ollama sta rispondendo.
    const durante = await saveQueued(db, worker, `${TESTO} Seconda.`);
    await new Promise((r) => setTimeout(r, 50));
    handleForget(db, { memory_id: durante });
    await worker.idle();
    assert.equal(count(db, "SELECT count(*) n FROM entities"), 0);
    assert.equal(count(db, "SELECT count(*) n FROM relations"), 0);
    assert.equal(count(db, "SELECT count(*) n FROM memory_entities"), 0);
    assert.equal(count(db, "SELECT count(*) n FROM archivist_queue"), 0);
  } finally {
    db.close();
    await ollama.close();
  }
});

test("JSON non valido: nuovi tentativi con attesa crescente, poi fallita", async () => {
  const ollama = await startFakeOllama(() => ({ raw: JSON.stringify({ response: "{rotto" }) }));
  const db = createTestDb();
  let adesso = new Date();
  const sql = (d: Date) => d.toISOString().replace("T", " ").slice(0, 19);
  try {
    const worker = new ArchivistQueueWorker(db, undefined, llm(ollama.url), queueConfig({ maxAttempts: 2 }), () => adesso);
    const id = await saveQueued(db, worker);
    await worker.idle();
    let riga = db.prepare("SELECT status, attempts, next_attempt_at FROM archivist_queue WHERE memory_id = ?").get(id) as any;
    assert.deepEqual([riga.status, riga.attempts, riga.next_attempt_at], ["pending", 1, sql(new Date(adesso.getTime() + 60_000))]);
    assert.equal(await worker.drain(), 0, "non riprova prima dell'attesa");
    adesso = new Date(adesso.getTime() + 120_000);
    await worker.drain();
    riga = db.prepare("SELECT status, attempts FROM archivist_queue WHERE memory_id = ?").get(id) as any;
    assert.deepEqual([riga.status, riga.attempts], ["failed", 2]);
    const status = getQueueStatus(db);
    assert.equal(status.failed, 1);
    assert.match(status.lastErrors[0].last_error, /JSON/);
  } finally {
    db.close();
    await ollama.close();
  }
});

test("le voci notturne si elaborano solo nella fascia notturna, dopo quelle normali", async () => {
  const ollama = await startFakeOllama(() => ({ response: { importance: 0.5, entities: [], relations: [] } }));
  const db = createTestDb();
  let adesso = new Date("2026-10-30T10:00:00Z"); // 11:00 a Roma
  try {
    const worker = new ArchivistQueueWorker(db, undefined, llm(ollama.url), queueConfig(), () => adesso);
    db.prepare("INSERT INTO memories(id, content, tags) VALUES ('vecchia', 'hp650 vecchia', '[]')").run();
    enqueueMemory(db, "vecchia", true);
    db.prepare("UPDATE archivist_queue SET next_attempt_at = '2000-01-01 00:00:00'").run();
    assert.equal(await worker.drain(), 0);
    adesso = new Date("2026-10-31T01:30:00Z"); // 02:30 a Roma
    assert.equal(await worker.drain(), 1);
    assert.equal(count(db, "SELECT count(*) n FROM archivist_queue"), 0);
  } finally {
    db.close();
    await ollama.close();
  }
});

test("al riavvio le voci rimaste in corso tornano in attesa", async () => {
  const db = createTestDb();
  try {
    db.prepare("INSERT INTO memories(id, content, tags) VALUES ('m', 'testo', '[]')").run();
    db.prepare("INSERT INTO archivist_queue(memory_id, status) VALUES ('m', 'running')").run();
    const worker = new ArchivistQueueWorker(db, undefined, llm("http://127.0.0.1:9"), queueConfig({ pollMs: 3_600_000 }));
    worker.start();
    await worker.idle();
    worker.stop();
    // Ripresa e rielaborata: con Ollama spento torna in attesa con l'errore registrato.
    const riga = db.prepare("SELECT status, attempts, last_error FROM archivist_queue").get() as any;
    assert.deepEqual([riga.status, riga.attempts], ["pending", 0]);
    assert.match(riga.last_error, /non raggiungibile/);
  } finally {
    db.close();
  }
});

test("fascia notturna a cavallo della mezzanotte", () => {
  const c = queueConfig({ nightHours: [23, 6] });
  assert.equal(isNightTime(new Date("2026-10-30T22:30:00Z"), c), true);  // 23:30 Roma
  assert.equal(isNightTime(new Date("2026-10-31T04:30:00Z"), c), true);  // 05:30 Roma
  assert.equal(isNightTime(new Date("2026-10-31T06:30:00Z"), c), false); // 07:30 Roma
});
