import { Database } from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// Normalizzazione dei tag in scrittura (MEM-001).
// Ogni tag che entra nel DB passa da normalizeTags: viene ripulito, riallineato
// alla grafia già usata nel DB e scartato se inutile. Le memories esistenti
// non vengono mai riscritte da qui.

export interface TagConfig {
    maxTags: number;
    maxLength: number;
    maxWords: number;
    blocklist: Set<string>;
}

export interface TagScartato {
    tag: string;
    motivo: string;
}

export interface TagRiscritto {
    da: string;
    a: string;
}

export interface NormalizeTagsResult {
    tags: string[];
    scartati: TagScartato[];
    riscritti: TagRiscritto[];
}

// Parole vuote italiane e inglesi che il client o l'archivist hanno usato come tag.
// Include avverbi di tempo ("oggi", "ieri"): non classificano nulla.
const STOP_WORDS = new Set([
    // italiano
    "il", "lo", "la", "i", "gli", "le", "un", "uno", "una",
    "di", "a", "da", "in", "su", "per", "con", "tra", "fra",
    "del", "dello", "della", "dei", "degli", "delle",
    "al", "allo", "alla", "ai", "agli", "alle",
    "dal", "dallo", "dalla", "dai", "dagli", "dalle",
    "nel", "nello", "nella", "nei", "negli", "nelle",
    "sul", "sullo", "sulla", "sui", "sugli", "sulle",
    "e", "ed", "o", "od", "ma", "però", "che", "chi", "cui", "non", "come",
    "dove", "quando", "cosa", "quale", "quali", "quanto", "perché", "se",
    "anche", "ancora", "già", "poi", "più", "meno", "molto", "poco", "tutto",
    "tutti", "senza", "dopo", "prima", "sempre", "mai", "qui", "qua", "lì", "là",
    "oggi", "ieri", "domani", "ora", "adesso",
    "è", "sono", "era", "essere", "ho", "hai", "ha", "abbiamo", "hanno", "avere",
    "mi", "ti", "si", "ci", "vi", "ne", "io", "tu", "lui", "lei", "noi", "voi", "loro",
    "mio", "mia", "miei", "mie", "tuo", "tua", "suo", "sua",
    "questo", "questa", "questi", "queste", "quello", "quella", "quelli", "quelle",
    "altro", "altra", "altri", "altre", "ogni", "solo", "sì", "no",
    // inglese
    "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "at", "by",
    "for", "with", "from", "as", "is", "are", "was", "were", "be", "been",
    "it", "its", "this", "that", "these", "those", "not", "no", "yes",
    "today", "yesterday", "tomorrow", "now", "then", "also", "very",
]);

// Punteggiatura, trattini, virgolette e '#' tolti in testa e in coda.
// Le parentesi sono gestite a parte da stripEdges: "Moby Dick (Melville)" va tenuta intera.
const EDGE_PUNCTUATION = /^[\s;,.:!?–—\-_'"`«»“”‘’#*]+|[\s;,.:!?–—\-_'"`«»“”‘’#*]+$/g;

const conta = (testo: string, carattere: string): number => testo.split(carattere).length - 1;

// Toglie la punteggiatura ai bordi e le parentesi rimaste spaiate ai bordi ("(GitHub" → "GitHub").
export const stripEdges = (raw: string): string => {
    let tag = raw.replace(/\s+/g, " ").replace(EDGE_PUNCTUATION, "");
    for (;;) {
        const prima = tag;
        if (tag.startsWith("(") && conta(tag, "(") > conta(tag, ")")) tag = tag.slice(1);
        if (tag.endsWith(")") && conta(tag, ")") > conta(tag, "(")) tag = tag.slice(0, -1);
        // Tag interamente tra parentesi: "(Fra)" → "Fra".
        if (tag.startsWith("(") && tag.endsWith(")")) {
            const interno = tag.slice(1, -1);
            if (conta(interno, "(") === conta(interno, ")")) tag = interno;
        }
        tag = tag.replace(EDGE_PUNCTUATION, "");
        if (tag === prima) return tag.trim();
    }
};
// Solo cifre e separatori: numeri, date, orari, versioni nude.
const NUMERIC_ONLY = /^[\d\s.,:;/\\\-+%]+$/;

const parsePositiveInt = (value: string | undefined, fallback: number): number => {
    const parsed = Number.parseInt(value ?? "", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

// Chiave di confronto: minuscolo con regole Unicode (COLLATE NOCASE di SQLite
// gestisce solo l'ASCII e sbaglierebbe con le lettere accentate).
const chiave = (tag: string): string => tag.toLocaleLowerCase("it");

const blocklistCache = new Map<string, Set<string>>();

// Legge la blocklist: un tag per riga, '#' a inizio riga per i commenti.
// File assente o illeggibile = blocklist vuota (il salvataggio non deve mai fallire per questo).
export const loadBlocklist = (filePath: string | undefined): Set<string> => {
    if (!filePath) return new Set();
    const cached = blocklistCache.get(filePath);
    if (cached) return cached;
    const set = new Set<string>();
    try {
        if (existsSync(filePath)) {
            for (const riga of readFileSync(filePath, "utf8").split(/\r?\n/)) {
                if (riga.trim().startsWith("#")) continue;
                // Stessa pulizia dei tag in ingresso, così "Fra:" e "Fra" coincidono.
                const tag = stripEdges(riga);
                if (tag) set.add(chiave(tag));
            }
        }
    } catch (error) {
        console.warn(`[tags] blocklist non leggibile (${filePath}):`, error);
    }
    blocklistCache.set(filePath, set);
    return set;
};

// Percorso di default: tag-blocklist.txt accanto al DB (/data nel container).
const defaultBlocklistPath = (): string | undefined => {
    if (process.env.MEMORY_TAG_BLOCKLIST !== undefined) {
        return process.env.MEMORY_TAG_BLOCKLIST || undefined;
    }
    const dbPath = process.env.MEMORY_DB_PATH;
    return dbPath ? path.join(path.dirname(dbPath), "tag-blocklist.txt") : undefined;
};

// Configurazione dalle variabili d'ambiente, letta a ogni chiamata:
// per cambiare i limiti basta riavviare il container, senza ricompilare.
export const getTagConfig = (): TagConfig => ({
    maxTags: parsePositiveInt(process.env.MEMORY_MAX_TAGS, 5),
    maxLength: parsePositiveInt(process.env.MEMORY_TAG_MAX_LENGTH, 40),
    maxWords: parsePositiveInt(process.env.MEMORY_TAG_MAX_WORDS, 3),
    blocklist: loadBlocklist(defaultBlocklistPath()),
});

// Grafia più usata nel DB per ogni tag, indicizzata per chiave minuscola.
// A parità di frequenza vince l'ordine alfabetico, per avere un risultato stabile.
const loadCanonicalForms = (db: Database): Map<string, { tag: string; n: number }> => {
    const righe = db.prepare(`
        SELECT j.value AS tag, COUNT(*) AS n
        FROM memories m, json_each(m.tags) j
        WHERE json_valid(m.tags) AND j.type = 'text'
        GROUP BY j.value
        ORDER BY n DESC, j.value
    `).all() as Array<{ tag: string; n: number }>;
    const forme = new Map<string, { tag: string; n: number }>();
    for (const riga of righe) {
        // Un tag sporco rimasto nel DB ("Docker;") non deve diventare la forma canonica.
        if (stripEdges(riga.tag) !== riga.tag) continue;
        const k = chiave(riga.tag);
        if (!forme.has(k)) forme.set(k, riga);
    }
    return forme;
};

// Pulisce un singolo tag senza consultare il DB: restituisce il tag ripulito
// oppure il motivo dello scarto.
export const cleanTag = (
    raw: unknown,
    config: TagConfig,
): { tag: string } | { motivo: string } => {
    if (typeof raw !== "string") return { motivo: "non testuale" };
    const tag = stripEdges(raw);
    if (tag.length === 0) return { motivo: "vuoto" };
    if (NUMERIC_ONLY.test(tag)) return { motivo: "solo numeri" };
    if ([...tag].length < 2) return { motivo: "un solo carattere" };
    if ([...tag].length > config.maxLength) {
        return { motivo: `più di ${config.maxLength} caratteri` };
    }
    if (tag.split(" ").length > config.maxWords) {
        return { motivo: `più di ${config.maxWords} parole` };
    }
    const k = chiave(tag);
    if (STOP_WORDS.has(k)) return { motivo: "stop word" };
    // Frammenti di frase tagliati male: "Solaris (Stanisław Lem", "della rosa", "Python che".
    if (/[,;]/.test(tag)) return { motivo: "più tag in uno" };
    if (conta(tag, "(") !== conta(tag, ")")) {
        return { motivo: "parentesi non bilanciate" };
    }
    const parole = k.split(" ");
    if (parole.length > 1 && (STOP_WORDS.has(parole[0]) || STOP_WORDS.has(parole[parole.length - 1]))) {
        return { motivo: "frammento di frase" };
    }
    if (config.blocklist.has(k)) return { motivo: "blocklist" };
    return { tag };
};

export const normalizeTags = (
    db: Database,
    tags: unknown,
    config: TagConfig = getTagConfig(),
): NormalizeTagsResult => {
    const result: NormalizeTagsResult = { tags: [], scartati: [], riscritti: [] };
    if (!Array.isArray(tags) || tags.length === 0) return result;

    const forme = loadCanonicalForms(db);
    const visti = new Set<string>();

    for (const raw of tags) {
        const pulito = cleanTag(raw, config);
        if ("motivo" in pulito) {
            result.scartati.push({ tag: String(raw), motivo: pulito.motivo });
            continue;
        }
        const k = chiave(pulito.tag);
        // Doppione nella stessa lista (anche solo per maiuscole): si tiene il primo, senza segnalarlo.
        if (visti.has(k)) continue;
        visti.add(k);

        const finale = forme.get(k)?.tag ?? pulito.tag;
        if (result.tags.length >= config.maxTags) {
            result.scartati.push({ tag: finale, motivo: `oltre il limite di ${config.maxTags} tag` });
            continue;
        }
        if (finale !== String(raw).trim()) {
            result.riscritti.push({ da: String(raw), a: finale });
        }
        result.tags.push(finale);
    }
    return result;
};

export const isStopWord = (word: string): boolean => STOP_WORDS.has(chiave(word.trim()));

// Aggiunge a una memory esistente i tag nuovi (normalizzati), senza toccare quelli
// che ha già e senza superare il tetto. Usata per il doppione esatto (MEM-002) e
// per i tag ricavati dalle entità dell'archivist (MEM-003). Restituisce la nota per il client.
export const mergeTagsIntoExisting = (db: Database, memoryId: string, incoming: unknown): string => {
    const riga = db.prepare("SELECT tags FROM memories WHERE id = ?").get(memoryId) as { tags: string } | undefined;
    let attuali: string[] = [];
    try { attuali = JSON.parse(riga?.tags || "[]"); } catch { attuali = []; }
    const config = getTagConfig();
    const normalized = normalizeTags(db, incoming, config);
    const presenti = new Set(attuali.map((t) => chiave(String(t))));
    const nuovi = normalized.tags.filter((t) => !presenti.has(chiave(t)));
    const spazio = Math.max(0, config.maxTags - attuali.length);
    const aggiunti = nuovi.slice(0, spazio);
    for (const t of nuovi.slice(spazio)) {
        normalized.scartati.push({ tag: t, motivo: `oltre il limite di ${config.maxTags} tag` });
    }
    if (aggiunti.length > 0) {
        db.prepare("UPDATE memories SET tags = ? WHERE id = ?")
            .run(JSON.stringify([...attuali, ...aggiunti]), memoryId);
    }
    const note = [describeTagChanges(normalized)].filter(Boolean);
    if (aggiunti.length > 0) note.unshift(`Tag aggiunti: ${aggiunti.join(", ")}`);
    return note.join(". ");
};

// Nota da aggiungere alla risposta del tool, vuota se non c'è nulla da segnalare.
export const describeTagChanges = (result: NormalizeTagsResult): string => {
    const parti: string[] = [];
    if (result.riscritti.length > 0) {
        parti.push(`Tag riscritti: ${result.riscritti.map((r) => `${r.da} → ${r.a}`).join(", ")}`);
    }
    if (result.scartati.length > 0) {
        parti.push(`Tag scartati: ${result.scartati.map((s) => `${s.tag} (${s.motivo})`).join(", ")}`);
    }
    return parti.join(". ");
};
