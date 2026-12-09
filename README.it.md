# Local Memory MCP Server

> **Fork ottimizzato per l'italiano** di
> [Beledarian/mcp-local-memory](https://github.com/Beledarian/mcp-local-memory).
> Questa è la traduzione italiana del [README](README.md). In caso di
> differenze fa fede la versione inglese, che segue gli aggiornamenti
> upstream.

Un server MCP local-first che dà agli agenti AI una memoria condivisa e
persistente, con ricerca semantica ibrida, SQLite FTS5 e un knowledge graph,
senza Docker né servizi cloud obbligatori.

![Demo di Local Memory MCP](docs/image.png)

## Perché questo fork

Il progetto originale è pensato per memorie scritte in inglese: modello di
embedding solo inglese, estrazione delle entità con `compromise` (NLP inglese),
stop word e date relative ("last week") solo in inglese. Con memorie in
italiano il recall perde precisione e il grafo si riempie di entità spurie
("della", "Mia"). Questo fork lo corregge e aggiunge alcune funzioni nate
dall'uso quotidiano.

| Funzione | Cosa fa | Configurazione |
| :--- | :--- | :--- |
| Lingua italiana | Stop word italiane nello scoring, filtro di articoli e preposizioni dalle entità NLP | `MEMORY_LANGUAGE=it` (o `en,it`) |
| Date in italiano | `recall` capisce "ieri", "l'altro ieri", "la settimana scorsa", "il mese scorso", "l'anno scorso" e le date del locale italiano di chrono | `MEMORY_LANGUAGE=it` |
| Embedding multilingue | Modello di embedding configurabile (ad es. `Xenova/paraphrase-multilingual-MiniLM-L12-v2`), avviso se il modello cambia, `npm run reembed` per ricalcolare i vettori. Contribuito upstream ([PR #13](https://github.com/Beledarian/mcp-local-memory/pull/13)) | `EMBEDDING_MODEL`, `EMBEDDING_DTYPE`, `EMBEDDING_CACHE_DIR` |
| Grafo più affidabile | Niente più fusioni sbagliate tra entità (`AWS`→`Age`) e rinomina senza errori FK. Contribuito upstream ([PR #11](https://github.com/Beledarian/mcp-local-memory/pull/11)); dalla 2.2 upstream usa anche alias e regole sulle desinenze, applicate qui anche all'archivist LLM in coda | — |
| Deduplica | Blocca o segnala le memorie identiche o semanticamente quasi uguali a una già attiva | `MEMORY_DEDUP_MODE` (`block`/`warn`/`off`), `MEMORY_DEDUP_THRESHOLD` (default `0.95`) |
| Tag normalizzati | Tag ripuliti e limitati in scrittura, con blocklist opzionale (`tag-blocklist.txt` accanto al DB) | `MEMORY_MAX_TAGS` (5), `MEMORY_TAG_MAX_LENGTH` (40), `MEMORY_TAG_MAX_WORDS` (3), `MEMORY_TAG_BLOCKLIST` |
| Archivist LLM asincrono | Strategia `queue`: `remember_fact` risponde subito e l'estrazione con Ollama avviene in coda, adatta a un LLM che gira su CPU | `ARCHIVIST_STRATEGY=queue`, `ARCHIVIST_LLM_MODEL`, `ARCHIVIST_LLM_TIMEOUT_MS`, `ARCHIVIST_NIGHT_HOURS`, `ARCHIVIST_TIMEZONE` |
| Server HTTP | Log opzionale delle richieste (mai la query string) e 404 sulle discovery OAuth, così i client come i connettori di claude.ai trattano il server come authless | `MCP_LOG_REQUESTS=true` |

Configurazione consigliata per memorie in italiano:

```bash
MEMORY_LANGUAGE=it
EMBEDDING_MODEL=Xenova/paraphrase-multilingual-MiniLM-L12-v2
# soglia tarata sul modello inglese: col multilingue 0.75 scarta risposte giuste
MEMORY_SEMANTIC_ONLY_MIN_RELEVANCE=0.65
```

> **Attenzione:** il modello di embedding deve produrre vettori a 384
> dimensioni. Se lo cambi su un database esistente, il server lo segnala
> all'avvio: ferma il server e ricalcola i vettori con
> `npm run reembed -- --db <memory.db>` (anteprima), poi aggiungi
> `--apply --backup <nuovo-file.db>`. Vedi
> [Changing the embedding model](docs/extended-guide.md#changing-the-embedding-model).

Le correzioni utili anche a chi scrive in inglese vengono proposte upstream
come pull request separate.

## Perché usarlo

- **Condiviso tra agenti:** un solo database SQLite può servire Codex, Claude,
  client desktop, integrazioni IDE e client MCP personalizzati.
- **Recall ibrido:** quando `sqlite-vec` è disponibile, gli embedding locali
  (`all-MiniLM-L6-v2` di default, configurabile in questo fork) vengono uniti
  ai risultati per parole chiave di FTS5. FTS resta disponibile come fallback
  esplicito.
- **Recall temporale:** si possono cercare periodi in linguaggio naturale come
  `la settimana scorsa` o `a marzo 2025`, oppure passare `startDate` e `endDate`
  in formato ISO.
- **Ranking adattivo:** rilevanza, importanza con decadimento nel tempo, tag e
  una familiarità recente limitata lavorano insieme, senza riscrivere
  l'importanza a ogni recall.
- **Ciclo di vita verificabile:** le memorie possono essere rinforzate,
  marcate come superate o errate, ripristinate, esportate o dimenticate.
- **Contesto strutturato:** entità, relazioni, osservazioni, conversazioni,
  task e todo convivono con le memorie in testo libero.
- **Locale per default:** i dati restano nel file SQLite configurato. Le
  funzioni LLM opzionali inviano dati solo all'`OLLAMA_URL` che configuri.

Per tutte le opzioni e i tool vedi la
[guida estesa](docs/extended-guide.md) (in inglese).

## Requisiti

- Node.js 22 o successivo, su una release LTS supportata.
- Python e gli strumenti di build C++ quando `better-sqlite3` non ha una
  prebuild compatibile.
- Su Windows si può installare **Desktop development with C++** tramite i
  Visual Studio Build Tools.

La ricerca semantica su Windows ARM64 è supportata da una DLL `sqlite-vec`
v0.1.9 inclusa e con checksum verificato. WSL2 resta un'alternativa
supportata.

## Avvio rapido

Il pacchetto npm `@beledarian/mcp-local-memory` è quello originale, **senza**
le modifiche di questo fork. Per usare il fork installalo dai sorgenti:

```bash
git clone -b it-optimization https://github.com/tabuto/mcp-local-memory.git
cd mcp-local-memory
npm install
npm run build
npm start
```

e configura il client MCP puntando al file compilato:

```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["/percorso/di/mcp-local-memory/dist/index.js"],
      "env": {
        "ARCHIVIST_STRATEGY": "nlp",
        "MEMORY_LANGUAGE": "it",
        "EMBEDDING_MODEL": "Xenova/paraphrase-multilingual-MiniLM-L12-v2"
      }
    }
  }
}
```

Per il pacchetto originale pubblicato su npm:

```json
{
  "mcpServers": {
    "memory": {
      "command": "npx",
      "args": ["-y", "@beledarian/mcp-local-memory@2"],
      "env": {
        "ARCHIVIST_STRATEGY": "nlp"
      }
    }
  }
}
```

Il database di default è `~/.memory/memory.db`. Il primo recall semantico può
scaricare il modello di embedding locale.

L'installazione globale fornisce i comandi `memory` e `mcp-local-memory`:

```bash
npm install -g @beledarian/mcp-local-memory@2
memory --help
```

Vedi la [configurazione Codex + WSL2](docs/extended-guide.md#codex--wsl2)
quando il database o il server girano dentro Linux.

## Server remoto e Docker (SSE)

`mcp-local-memory` supporta nativamente il **trasporto HTTP/SSE** per
configurazioni centralizzate tra più postazioni, portatili, Tailnet o VPS:

```bash
# Server SSE standalone sulla porta 8320 con autenticazione Bearer opzionale:
node dist/index.js --transport sse --port 8320 --token "il-tuo-token-segreto"

# Oppure con Docker Compose:
docker compose up -d
```

Configura il client MCP remoto (`mcp_config.json`):

```json
{
  "mcpServers": {
    "memory": {
      "url": "https://il-tuo-server.ts.net:8320/sse",
      "headers": {
        "Authorization": "Bearer il-tuo-token-segreto"
      }
    }
  }
}
```

## Configurazione essenziale

| Variabile | Default | Scopo |
| :--- | :--- | :--- |
| `MEMORY_DB_PATH` | `~/.memory/memory.db` | Posizione del database SQLite. |
| `MCP_TRANSPORT` | `stdio` | `stdio` (default) o `sse` (server HTTP/SSE remoto). |
| `PORT` / `MCP_PORT` | `8320` | Porta HTTP in modalità SSE. |
| `MCP_AUTH_TOKEN` | non impostata | Token Bearer opzionale per l'autenticazione SSE remota. |
| `ARCHIVIST_STRATEGY` | `nlp` | `passive`, `nlp`, `llm`, `queue` (solo fork) o una combinazione separata da virgole. |
| `OLLAMA_URL` | `http://localhost:11434/api/generate` | Endpoint opzionale di generazione LLM. |
| `MEMORY_SEMANTIC_WEIGHT` | `0.9` | Peso della rilevanza rispetto all'importanza con decadimento. |
| `MEMORY_MIN_RELEVANCE` | `0.55` | Rilevanza minima perché un candidato possa essere restituito. |
| `MEMORY_RECALL_FAMILIARITY_MAX_BOOST` | `0.03` | Contributo massimo della familiarità temporanea; `0` disattiva registrazione e scoring futuri ma non cancella le righe esistenti. |
| `MEMORY_RECALL_FAMILIARITY_WINDOW_DAYS` | `30` | Finestra di esposizione recente. |
| `USE_WORKER` | `false` | Esegue l'archivist in un worker, mantenendo la conferma persistente. |
| `EXTENSIONS_PATH` | non impostata | Cartella con le estensioni JavaScript opzionali. |

Le variabili specifiche del fork sono nella tabella
[Perché questo fork](#perché-questo-fork). Tutte le altre variabili di
scoring, contesto, archivist, task ed estensioni sono documentate nel
[riferimento di configurazione](docs/extended-guide.md#configuration).

## Come funziona il recall

`recall` gestisce sia domande per argomento sia domande temporali:

- I candidati semantici (vettori) e quelli per parole chiave (FTS5) vengono
  cercati separatamente e poi uniti, così un termine esatto non viene
  nascosto da un risultato semantico.
- Le date in linguaggio naturale come `ieri`, `la settimana scorsa` e
  `a marzo 2025` vengono riconosciute nella query (in italiano con
  `MEMORY_LANGUAGE=it`). Sono disponibili anche i filtri ISO `startDate` ed
  `endDate`.
- I risultati deboli vengono scartati, i quasi-duplicati compattati, e le
  memorie superate o errate restano nascoste salvo richiesta esplicita.
- I risultati rilevanti sono ordinati in base alle evidenze di retrieval, alla
  copertura della query, ai tag, all'importanza con decadimento e a un piccolo
  segnale di familiarità recente.
- Ogni memoria attiva restituita può registrare un'esposizione di familiarità
  per hash di query normalizzata e giorno UTC. Il contributo è temporaneo e
  limitato a `0.03` per default; non riscrive l'importanza e non azzera il
  decadimento.

`reinforce_memory` è il canale di feedback più forte e persistente:

- `used` o `important` registrano un'evidenza positiva.
- `irrelevant` abbassa l'importanza.
- `incorrect` o `outdated` nascondono la memoria senza cancellarne la storia.
- `restore` riporta una memoria nascosta nel recall attivo.

La [guida estesa allo scoring](docs/extended-guide.md#hybrid-recall-scoring)
documenta formula, soglie, deduplica, limiti di privacy, decadimento e tutti i
controlli della familiarità.

## Entità, relazioni e grafo

Le memorie in testo libero e la conoscenza strutturata si completano:

- Le **entità** rappresentano persone, progetti, luoghi, argomenti o altri
  concetti con un nome. Ognuna ha un tipo, un'importanza e osservazioni che si
  possono aggiungere.
- Le **relazioni** sono triple orientate come
  `Progetto A --[uses]--> SQLite`. Creare una relazione crea anche le entità
  mancanti, con tipo `Unknown`.
- L'**estrazione automatica** può riconoscere entità e relazioni mentre si
  salva un fatto. Usa `ARCHIVIST_STRATEGY=nlp` per l'estrazione locale, `llm`
  per l'endpoint Ollama configurato, `queue` (solo fork) per l'estrazione LLM
  asincrona, o `passive` per gestire il grafo a mano.
- L'**esplorazione del grafo** restituisce una panoramica o un vicinato a uno
  o due salti attorno a un'entità, con osservazioni, relazioni e memorie
  collegate.
- La **manutenzione del grafo** permette di rinominare o eliminare entità,
  rimuovere osservazioni esatte ed eliminare singole relazioni. La rinomina di
  un'entità aggiorna le relazioni collegate.
- Il **clustering** raggruppa memorie ed entità semanticamente vicine in
  panoramiche per argomento, quando gli embedding sono disponibili.

Usa `recall` per il retrieval ordinato del testo libero e `read_graph` quando
contano i collegamenti tra concetti. Sono due viste complementari della stessa
base di conoscenza locale.

## Superficie MCP

| Area | Tool e risorse |
| :--- | :--- |
| Memoria | `remember_fact`, `remember_facts`, `recall`, `reinforce_memory`, `list_recent_memories`, `forget`, `export_memories` |
| Grafo | `create_entity`, `update_entity`, `delete_entity`, `create_relation`, `delete_relation`, `delete_observation`, `read_graph`, `cluster_memories` |
| Conversazioni | `init_conversation`, `add_task`, `update_task_status`, `list_tasks`, `delete_task` |
| Todo | `add_todo`, `complete_todo`, `list_todos` |
| Estrazione opzionale | `consolidate_context` con `ENABLE_CONSOLIDATE_TOOL=true` |
| Risorse | `memory://current-context`, `memory://turn-context`, risorse di task e todo |

Vedi il [riferimento completo dei tool](docs/extended-guide.md#tools-for-agents)
per argomenti e comportamento del ciclo di vita.

## Aggiornare in sicurezza

Passando dalla 1.x:

- passa a Node.js 22;
- fai un backup di `MEMORY_DB_PATH`;
- la migrazione dello schema è automatica e solo additiva;
- `MEMORY_SEMANTIC_WEIGHT` ora indica il peso della rilevanza rispetto
  all'importanza;
- il recall non aumenta più l'importanza e non azzera il decadimento;
- esegui la normalizzazione dell'importanza solo se vuoi azzerare la
  popolarità passiva accumulata in passato.

Il progetto non garantisce una migrazione a prova di crash e senza perdite in
ogni scenario di interruzione: il vero limite di sicurezza resta un backup
verificato.

Le versioni precedenti aumentavano passivamente `importance` e `access_count`
durante il recall. Controlla l'anteprima della normalizzazione prima di
modificare qualcosa:

```bash
npm run normalize:importance -- --db ~/.memory/memory.db
```

Applicare la normalizzazione è facoltativo e richiede un percorso di backup
esplicito e non ancora esistente. Vedi la
[guida a migrazione e normalizzazione](docs/extended-guide.md#one-time-importance-normalization).

## Documentazione

Documentazione in inglese:

- [Installazione, configurazione e gestione estese](docs/extended-guide.md)
- [Istruzioni brevi per gli agenti](docs/example_instructions.md)
- [Prompt completo per gli agenti](docs/detailed_prompt.md)
- [Changelog](CHANGELOG.md)
- [Guida a test e smoke probe](tests/README.md)
- [Provenienza di sqlite-vec per Windows ARM64](vendor/sqlite-vec/README.md)

## Sviluppo

Questi comandi richiedono una copia dei sorgenti:

```bash
npm install
npm run build
npm test
```

`npm test` copre scoring, migrazione dello schema, ciclo di vita e
familiarità, privacy/provenienza, contratti MCP, packaging, e ricerca
vettoriale nativa o fallback FTS.

## Licenza

MIT
