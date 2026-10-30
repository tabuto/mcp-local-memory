import { Database } from "better-sqlite3";
import {
    EmbedderFn,
    LlmConfig,
    LlmUnavailableError,
    extractWithLlm,
    filterExtraction,
    getLlmConfig,
    writeExtraction,
} from "./llm_extraction.js";

// Coda dell'archivist LLM (MEM-003, fase B).
// remember_fact mette la memory in archivist_queue e risponde subito; questo worker,
// nello stesso processo Node, svuota la coda una memory alla volta chiamando Ollama sul PN61.

export interface QueueConfig {
    pollMs: number;
    maxAttempts: number;
    nightHours: [number, number];   // fascia [inizio, fine) per le voci nightly, ora locale
    timeZone: string;
    unavailablePauseMs: number;     // pausa del worker quando Ollama non risponde
}

const parseInt0 = (v: string | undefined, d: number) => {
    const n = Number.parseInt(v ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : d;
};

export const getQueueConfig = (): QueueConfig => {
    const m = (process.env.ARCHIVIST_NIGHT_HOURS || "1-6").match(/^(\d{1,2})-(\d{1,2})$/);
    const nightHours: [number, number] = m ? [Number(m[1]) % 24, Number(m[2]) % 24] : [1, 6];
    return {
        pollMs: parseInt0(process.env.ARCHIVIST_QUEUE_POLL_MS, 30_000),
        maxAttempts: parseInt0(process.env.ARCHIVIST_QUEUE_MAX_ATTEMPTS, 10),
        nightHours,
        timeZone: process.env.ARCHIVIST_TIMEZONE || "Europe/Rome",
        unavailablePauseMs: parseInt0(process.env.ARCHIVIST_UNAVAILABLE_PAUSE_MS, 300_000),
    };
};

// Attese tra un tentativo e l'altro per gli errori della singola memory (JSON non valido ecc.).
const BACKOFF_MINUTES = [1, 5, 30, 120, 360];

// Ora locale nel fuso configurato: il container gira in UTC.
export const localHour = (date: Date, timeZone: string): number =>
    Number(new Intl.DateTimeFormat("it-IT", { hour: "numeric", hourCycle: "h23", timeZone }).format(date));

export const isNightTime = (date: Date, config: QueueConfig): boolean => {
    const h = localHour(date, config.timeZone);
    const [da, a] = config.nightHours;
    return da <= a ? h >= da && h < a : h >= da || h < a;
};

const sqlTime = (date: Date) => date.toISOString().replace("T", " ").slice(0, 19);

export const enqueueMemory = (db: Database, memoryId: string, nightly = false): void => {
    db.prepare(`
        INSERT OR IGNORE INTO archivist_queue(memory_id, nightly) VALUES (?, ?)
    `).run(memoryId, nightly ? 1 : 0);
};

export interface QueueStatus {
    pending: number;
    pendingNightly: number;
    running: number;
    failed: number;
    lastErrors: Array<{ memory_id: string; attempts: number; last_error: string }>;
}

export const getQueueStatus = (db: Database): QueueStatus => {
    const count = (where: string) =>
        (db.prepare(`SELECT count(*) n FROM archivist_queue WHERE ${where}`).get() as { n: number }).n;
    return {
        pending: count("status = 'pending' AND nightly = 0"),
        pendingNightly: count("status = 'pending' AND nightly = 1"),
        running: count("status = 'running'"),
        failed: count("status = 'failed'"),
        lastErrors: db.prepare(`
            SELECT memory_id, attempts, last_error FROM archivist_queue
            WHERE last_error IS NOT NULL
            ORDER BY next_attempt_at DESC LIMIT 5
        `).all() as QueueStatus["lastErrors"],
    };
};

export class ArchivistQueueWorker {
    private timer?: NodeJS.Timeout;
    private busy = false;
    private current?: Promise<number>;
    private pausedUntil = 0;
    lastUnavailable?: string;

    constructor(
        private db: Database,
        private embedder?: EmbedderFn,
        private llm: LlmConfig = getLlmConfig(),
        private config: QueueConfig = getQueueConfig(),
        private now: () => Date = () => new Date(),
    ) {}

    start(): void {
        // Voci rimaste "running" da un riavvio a metà lavoro: tornano in attesa.
        this.db.prepare("UPDATE archivist_queue SET status = 'pending' WHERE status = 'running'").run();
        this.timer = setInterval(() => void this.drain(), this.config.pollMs);
        this.timer.unref();
        void this.drain();
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer);
    }

    // Chiamato dopo ogni accodamento: parte subito senza aspettare il prossimo giro.
    kick(): void {
        void this.drain();
    }

    // Svuota la coda finché ci sono voci pronte: il modello resta caricato per tutto il blocco.
    // Se un giro è già in corso restituisce 0 senza avviarne un altro.
    drain(): Promise<number> {
        if (this.busy || this.now().getTime() < this.pausedUntil) return Promise.resolve(0);
        this.busy = true;
        const giro = (async () => {
            let fatte = 0;
            for (;;) {
                const memoryId = this.claimNext();
                if (!memoryId) break;
                const continua = await this.processOne(memoryId);
                fatte++;
                if (!continua) break;
            }
            return fatte;
        })();
        // Pulizia dopo l'assegnazione: con la coda vuota il giro finisce in modo sincrono
        // e un finally interno azzererebbe current prima che venga assegnato.
        const corrente: Promise<number> = giro.finally(() => {
            this.busy = false;
            if (this.current === corrente) this.current = undefined;
        });
        this.current = corrente;
        return corrente;
    }

    // Attende la fine del giro in corso (usato dai test e allo spegnimento).
    async idle(): Promise<void> {
        while (this.current) await this.current;
    }

    // Prende la voce pronta più vecchia: prima quelle normali, poi le notturne (solo di notte).
    private claimNext(): string | undefined {
        const notte = isNightTime(this.now(), this.config) ? 1 : 0;
        return this.db.transaction(() => {
            const riga = this.db.prepare(`
                SELECT memory_id FROM archivist_queue
                WHERE status = 'pending'
                  AND next_attempt_at <= ?
                  AND (nightly = 0 OR ? = 1)
                ORDER BY nightly, created_at
                LIMIT 1
            `).get(sqlTime(this.now()), notte) as { memory_id: string } | undefined;
            if (riga) {
                this.db.prepare("UPDATE archivist_queue SET status = 'running' WHERE memory_id = ?").run(riga.memory_id);
            }
            return riga?.memory_id;
        }).immediate();
    }

    // false = interrompi il blocco (Ollama non disponibile).
    private async processOne(memoryId: string): Promise<boolean> {
        const memory = this.db.prepare(`
            SELECT content, lifecycle_state FROM memories WHERE id = ?
        `).get(memoryId) as { content: string; lifecycle_state: string } | undefined;
        if (!memory || memory.lifecycle_state !== "active") {
            // Dimenticata (il CASCADE l'avrebbe già tolta) o non più attiva: niente da estrarre.
            this.db.prepare("DELETE FROM archivist_queue WHERE memory_id = ?").run(memoryId);
            return true;
        }
        try {
            const raw = await extractWithLlm(this.llm, memory.content);
            const filtered = filterExtraction(memory.content, raw);
            const esito = await writeExtraction(this.db, memoryId, filtered, this.embedder);
            this.db.prepare("DELETE FROM archivist_queue WHERE memory_id = ?").run(memoryId);
            this.lastUnavailable = undefined;
            console.error(
                `[archivist] ${memoryId}: ${esito.written ? `${esito.entities} entità, ${esito.relations} relazioni` : "memory dimenticata durante l'estrazione"}`,
            );
            return true;
        } catch (error: any) {
            if (error instanceof LlmUnavailableError) {
                // Il PN61 non risponde: la voce torna in attesa senza consumare tentativi
                // e il worker si ferma per un po'.
                this.db.prepare(`
                    UPDATE archivist_queue SET status = 'pending', last_error = ? WHERE memory_id = ?
                `).run(error.message, memoryId);
                this.lastUnavailable = error.message;
                this.pausedUntil = this.now().getTime() + this.config.unavailablePauseMs;
                console.error(`[archivist] Ollama non disponibile, nuovo tentativo tra ${this.config.unavailablePauseMs / 1000} s: ${error.message}`);
                return false;
            }
            const riga = this.db.prepare("SELECT attempts FROM archivist_queue WHERE memory_id = ?").get(memoryId) as { attempts: number } | undefined;
            if (!riga) return true; // dimenticata nel frattempo
            const tentativi = riga.attempts + 1;
            const fallita = tentativi >= this.config.maxAttempts;
            const attesaMin = BACKOFF_MINUTES[Math.min(tentativi - 1, BACKOFF_MINUTES.length - 1)];
            this.db.prepare(`
                UPDATE archivist_queue
                SET status = ?, attempts = ?, last_error = ?, next_attempt_at = ?
                WHERE memory_id = ?
            `).run(
                fallita ? "failed" : "pending",
                tentativi,
                String(error?.message ?? error).slice(0, 500),
                sqlTime(new Date(this.now().getTime() + attesaMin * 60_000)),
                memoryId,
            );
            console.error(`[archivist] ${memoryId}: errore (tentativo ${tentativi}${fallita ? ", segnata come fallita" : ""}): ${error?.message}`);
            return true;
        }
    }
}
