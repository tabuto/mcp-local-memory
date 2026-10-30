import { Database } from "better-sqlite3";

// Deduplica delle memories in scrittura (MEM-002).
// - doppione esatto: stesso testo normalizzato di una memory attiva;
// - doppione semantico: similarità coseno >= soglia con una memory attiva.
// Le memories outdated o incorrect non contano: un fatto superato può essere riscritto.

export type DedupMode = "block" | "warn" | "off";

export interface DedupConfig {
    mode: DedupMode;
    threshold: number;
}

export interface Duplicate {
    tipo: "esatto" | "simile";
    id: string;
    content: string;
    similarity: number;
}

const MODES: DedupMode[] = ["block", "warn", "off"];

export const getDedupConfig = (): DedupConfig => {
    const mode = (process.env.MEMORY_DEDUP_MODE || "block").trim().toLowerCase() as DedupMode;
    const threshold = Number.parseFloat(process.env.MEMORY_DEDUP_THRESHOLD ?? "");
    return {
        mode: MODES.includes(mode) ? mode : "block",
        threshold: Number.isFinite(threshold) && threshold > 0 && threshold <= 1 ? threshold : 0.95,
    };
};

// Testo di confronto per il doppione esatto: minuscolo, spazi compressi,
// punteggiatura finale tolta ("Uso Docker." == "uso  docker").
export const normalizeContent = (text: string): string =>
    String(text ?? "")
        .toLocaleLowerCase("it")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[\s.;,:!?…]+$/, "");

export const findExactDuplicate = (
    db: Database,
    text: string,
    excludeIds: string[] = [],
): Duplicate | null => {
    const target = normalizeContent(text);
    if (!target) return null;
    // Scansione in JS: la normalizzazione Unicode non si può fare in SQL.
    // Il prefiltro sulla lunghezza scarta quasi tutte le righe senza leggerle per intero.
    const righe = db.prepare(`
        SELECT id, content FROM memories
        WHERE lifecycle_state = 'active'
          AND length(content) BETWEEN ? AND ?
        ORDER BY created_at
    `).all(Math.max(1, target.length - 50), target.length * 2 + 50) as Array<{ id: string; content: string }>;
    const esclusi = new Set(excludeIds);
    for (const riga of righe) {
        if (esclusi.has(riga.id)) continue;
        if (normalizeContent(riga.content) === target) {
            return { tipo: "esatto", id: riga.id, content: riga.content, similarity: 1 };
        }
    }
    return null;
};

// Memory attiva più vicina all'embedding dato. Lancia un errore se la ricerca
// vettoriale non è disponibile (vec0 assente): il chiamante lo segnala come avviso.
export const findNearest = (
    db: Database,
    embedding: number[],
    excludeIds: string[] = [],
): Duplicate | null => {
    const segnaposto = excludeIds.map(() => "?").join(",");
    const riga = db.prepare(`
        SELECT m.id, m.content, vec_distance_cosine(v.embedding, ?) AS distance
        FROM vec_items v
        JOIN memories m ON v.rowid = m.rowid
        WHERE m.lifecycle_state = 'active'
          ${excludeIds.length > 0 ? `AND m.id NOT IN (${segnaposto})` : ""}
        ORDER BY distance ASC
        LIMIT 1
    `).get(Buffer.from(new Float32Array(embedding).buffer), ...excludeIds) as
        | { id: string; content: string; distance: number }
        | undefined;
    if (!riga) return null;
    return { tipo: "simile", id: riga.id, content: riga.content, similarity: 1 - riga.distance };
};

export const findSimilarDuplicate = (
    db: Database,
    embedding: number[],
    threshold: number,
    excludeIds: string[] = [],
): Duplicate | null => {
    const vicina = findNearest(db, embedding, excludeIds);
    return vicina && vicina.similarity >= threshold ? vicina : null;
};

const anteprima = (text: string, max = 200): string =>
    text.length > max ? `${text.slice(0, max)}…` : text;

// Messaggi per il client: dicono cosa è successo e come procedere.
export const describeExact = (dup: Duplicate): string =>
    `Già presente: ${dup.id} (stesso testo di una memory attiva). Nessuna nuova memory creata.`;

export const describeSimilarBlocked = (dup: Duplicate): string =>
    `Non salvata: simile a una memory attiva (similarità ${dup.similarity.toFixed(3)}).\n`
    + `Esistente ${dup.id}: "${anteprima(dup.content)}"\n`
    + `Se dice la stessa cosa non serve altro. Se la nuova la aggiorna: `
    + `reinforce_memory(memory_id="${dup.id}", signal="outdated") e poi di nuovo remember_fact con force=true.`;

export const describeSimilarWarning = (dup: Duplicate): string =>
    `Attenzione: simile alla memory attiva ${dup.id} (similarità ${dup.similarity.toFixed(3)}): "${anteprima(dup.content)}"`;
