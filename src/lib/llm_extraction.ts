import { Database } from "better-sqlite3";
import { v4 as uuidv4 } from "uuid";
import { isStopWord, mergeTagsIntoExisting, stripEdges } from "./tags.js";
import { normalizeEntityName, resolveEntity } from "./entity_resolution.js";

// Estrazione di entità e relazioni con un LLM locale via Ollama (MEM-003).
// Prompt, schema e parametri sono quelli validati nella fase A
// (scripts/archivist-eval.mjs, backlog/MEM-003-valutazione.md).

export type EmbedderFn = (text: string) => Promise<number[]>;

export const ENTITY_TYPES = [
    "Persona", "Macchina", "Servizio", "Progetto", "Software",
    "Luogo", "Opera", "Organizzazione", "Concetto",
] as const;

export const MAX_ENTITIES = 8;
export const MAX_RELATIONS = 8;

export interface ExtractedEntity { name: string; type: string; }
export interface ExtractedRelation { source: string; relation: string; target: string; }
export interface Extraction { entities: ExtractedEntity[]; relations: ExtractedRelation[]; }

export interface LlmConfig {
    url: string;        // base di Ollama, es. http://100.79.81.109:11434
    model: string;
    timeoutMs: number;
    threads: number;
}

// Accetta sia la base sia il vecchio formato con /api/generate (OLLAMA_URL storico).
export const getLlmConfig = (): LlmConfig => {
    const parse = (v: string | undefined, d: number) => {
        const n = Number.parseInt(v ?? "", 10);
        return Number.isFinite(n) && n > 0 ? n : d;
    };
    return {
        url: (process.env.OLLAMA_URL || "http://localhost:11434").replace(/\/api\/generate\/?$/, "").replace(/\/+$/, ""),
        model: process.env.ARCHIVIST_LLM_MODEL || "qwen3.5:4b-q4_K_M",
        timeoutMs: parse(process.env.ARCHIVIST_LLM_TIMEOUT_MS, 180_000),
        threads: parse(process.env.ARCHIVIST_LLM_THREADS, 4),
    };
};

export const EXTRACTION_SCHEMA = {
    type: "object",
    properties: {
        importance: { type: "number", minimum: 0, maximum: 1 },
        entities: {
            type: "array",
            maxItems: MAX_ENTITIES,
            items: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    type: { type: "string", enum: [...ENTITY_TYPES] },
                },
                required: ["name", "type"],
            },
        },
        relations: {
            type: "array",
            maxItems: MAX_RELATIONS,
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

// L'importanza resta nello schema (il modello è stato valutato così) ma non viene usata.
export const buildExtractionPrompt = (text: string): string => `Sei l'archivista di una base di conoscenza personale in italiano.
Dal testo estrai:
- entities: le entità nominate esplicitamente nel testo (persone, macchine, servizi, progetti,
  software, luoghi, opere, organizzazioni, concetti tecnici importanti). Usa il nome esattamente
  come compare nel testo. Tipo tra: ${ENTITY_TYPES.join(", ")}. Al massimo ${MAX_ENTITIES}.
- relations: relazioni tra le entità estratte, con verbo breve in italiano al presente
  (es. "gira su", "usa", "fa parte di", "ha scritto"). Solo relazioni affermate dal testo. Al massimo ${MAX_RELATIONS}.
- importance: quanto è utile ricordare il fatto, da 0.0 (banale) a 1.0 (vitale).
Non inventare nulla che non sia nel testo. Se non ci sono entità, restituisci liste vuote.

Testo:
"""
${text}
"""`;

// Errore di raggiungibilità (PN61 spento, rete, timeout): non è colpa della memory,
// quindi il worker non consuma i suoi tentativi.
export class LlmUnavailableError extends Error {}

export const extractWithLlm = async (config: LlmConfig, text: string): Promise<Extraction> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.timeoutMs);
    let response: Response;
    try {
        response = await fetch(`${config.url}/api/generate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: ctrl.signal,
            body: JSON.stringify({
                model: config.model,
                prompt: buildExtractionPrompt(text),
                stream: false,
                think: false,
                format: EXTRACTION_SCHEMA,
                options: { temperature: 0, num_thread: config.threads, num_ctx: 4096 },
            }),
        });
    } catch (error: any) {
        throw new LlmUnavailableError(
            error?.name === "AbortError" ? `timeout dopo ${config.timeoutMs} ms` : `Ollama non raggiungibile: ${error?.message}`,
        );
    } finally {
        clearTimeout(timer);
    }
    if (response.status >= 500 || response.status === 429) {
        throw new LlmUnavailableError(`Ollama HTTP ${response.status}`);
    }
    if (!response.ok) {
        throw new Error(`Ollama HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    }
    const data = await response.json() as { response?: string };
    let json: any;
    try {
        json = JSON.parse(data.response ?? "");
    } catch {
        throw new Error("risposta del modello non in JSON");
    }
    if (!json || !Array.isArray(json.entities) || !Array.isArray(json.relations)) {
        throw new Error("JSON del modello senza entities/relations");
    }
    return { entities: json.entities, relations: json.relations };
};

const chiave = (s: string) => s.toLocaleLowerCase("it").replace(/\s+/g, " ").trim();

// Filtri sull'output del modello (fase A: ~7-9% di entità errate, relazioni a volte
// verso valori che non sono entità):
// - nome ripulito ai bordi, 2-80 caratteri, non solo numeri, non stop word;
// - l'entità deve comparire alla lettera nel testo (niente entità inventate);
// - tipo tra quelli previsti; doppioni tolti; al massimo MAX_ENTITIES;
// - relazioni solo tra entità tenute, senza anelli né doppioni; al massimo MAX_RELATIONS.
export const filterExtraction = (text: string, raw: Extraction): Extraction => {
    const testo = chiave(text);
    const entities: ExtractedEntity[] = [];
    const perChiave = new Map<string, string>();
    for (const e of raw.entities ?? []) {
        if (!e || typeof e.name !== "string" || typeof e.type !== "string") continue;
        const name = stripEdges(e.name);
        const k = chiave(name);
        if ([...name].length < 2 || [...name].length > 80) continue;
        if (/^[\d\s.,:;/\\\-+%]+$/.test(name)) continue;
        if (isStopWord(name)) continue;
        if (!(ENTITY_TYPES as readonly string[]).includes(e.type)) continue;
        if (!testo.includes(k)) continue;
        if (perChiave.has(k)) continue;
        perChiave.set(k, name);
        entities.push({ name, type: e.type });
        if (entities.length >= MAX_ENTITIES) break;
    }
    const relations: ExtractedRelation[] = [];
    const viste = new Set<string>();
    for (const r of raw.relations ?? []) {
        if (!r || typeof r.source !== "string" || typeof r.target !== "string" || typeof r.relation !== "string") continue;
        const source = perChiave.get(chiave(stripEdges(r.source)));
        const target = perChiave.get(chiave(stripEdges(r.target)));
        const relation = r.relation.replace(/\s+/g, " ").trim();
        if (!source || !target || chiave(source) === chiave(target)) continue;
        if (relation.length < 2 || relation.length > 40) continue;
        const k = `${chiave(source)}|${chiave(relation)}|${chiave(target)}`;
        if (viste.has(k)) continue;
        viste.add(k);
        relations.push({ source, relation, target });
        if (relations.length >= MAX_RELATIONS) break;
    }
    return { entities, relations };
};

export interface WriteResult { written: boolean; entities: number; relations: number; }

// Scrive entità, relazioni, provenienza e tag in un'unica transazione, solo se la
// memory esiste ancora (forget durante l'estrazione non lascia orfani).
// Gli embedding delle entità nuove sono calcolati prima, fuori dalla transazione.
export const writeExtraction = async (
    db: Database,
    memoryId: string,
    extraction: Extraction,
    embedder?: EmbedderFn,
    options: { addTags?: boolean } = {},
): Promise<WriteResult> => {
    // Stessa risoluzione delle entità dell'archivist NLP upstream (entity_resolution.ts):
    // nome esatto/normalizzato/alias, poi desinenze e typo ristretto.
    const findEntity = (e: ExtractedEntity) =>
        resolveEntity(db, normalizeEntityName(e.name), { type: e.type, heuristics: true });
    const vettori = new Map<string, Float32Array>();
    if (embedder) {
        for (const e of extraction.entities) {
            if (findEntity(e)) continue;
            try {
                vettori.set(e.name, new Float32Array(await embedder(`${e.name} ${e.type}`)));
            } catch (error) {
                console.warn("[archivist] embedding dell'entità non riuscito:", error);
            }
        }
    }

    const tx = db.transaction((): WriteResult => {
        if (!db.prepare("SELECT 1 FROM memories WHERE id = ?").get(memoryId)) {
            return { written: false, entities: 0, relations: 0 };
        }
        // Nome canonico (quello già nel grafo, se esiste) per ogni entità estratta.
        const canonico = new Map<string, string>();
        for (const e of extraction.entities) {
            const name = normalizeEntityName(e.name);
            let existing: { id: string; name: string } | undefined = findEntity(e);
            if (!existing) {
                const id = uuidv4();
                db.prepare(`
                    INSERT INTO entities(id, name, type, observations, importance, auto_generated)
                    VALUES (?, ?, ?, '[]', 0.5, 1)
                `).run(id, name, e.type);
                const vec = vettori.get(e.name);
                if (vec) {
                    try {
                        db.prepare(`
                            INSERT INTO vec_entities(rowid, embedding)
                            SELECT rowid, ? FROM entities WHERE id = ?
                        `).run(Buffer.from(vec.buffer), id);
                    } catch (error) {
                        console.warn("[archivist] vettore dell'entità non salvato:", error);
                    }
                }
                existing = { id, name };
            }
            canonico.set(chiave(e.name), existing.name);
            db.prepare(`
                INSERT OR IGNORE INTO memory_entities(memory_id, entity_id) VALUES (?, ?)
            `).run(memoryId, existing.id);
        }
        let relazioni = 0;
        for (const r of extraction.relations) {
            const source = canonico.get(chiave(r.source));
            const target = canonico.get(chiave(r.target));
            if (!source || !target || source === target) continue; // niente auto-relazioni
            db.prepare(`
                INSERT OR IGNORE INTO relations(source, target, relation, auto_generated)
                VALUES (?, ?, ?, 1)
            `).run(source, target, r.relation);
            db.prepare(`
                INSERT OR IGNORE INTO memory_relations(memory_id, source, target, relation)
                VALUES (?, ?, ?, ?)
            `).run(memoryId, source, target, r.relation);
            relazioni++;
        }
        if (options.addTags !== false && extraction.entities.length > 0) {
            mergeTagsIntoExisting(db, memoryId, extraction.entities.map((e) => e.name));
        }
        return { written: true, entities: extraction.entities.length, relations: relazioni };
    });
    return tx.immediate();
};
