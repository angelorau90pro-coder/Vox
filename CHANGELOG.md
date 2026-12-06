# Registro delle modifiche

Tutte le modifiche importanti di Vox sono annotate qui. Il formato segue [Keep a Changelog](https://keepachangelog.com/it-IT/1.1.0/) e la numerazione segue il [versionamento semantico](https://semver.org/lang/it/).

## [Non rilasciato]

## [1.1.2] - 2026-12-06

### Aggiunto

- Nelle Impostazioni di Vox, scheda «Generali», la sezione «Aggiornamenti» ha il pulsante «Cerca aggiornamenti»: fa lo stesso controllo della voce «Vox <versione>» nella barra di stato.

### Corretto

- Un modello da chat scelto dalla ricerca su Hugging Face poteva essere proposto, e poi registrato, come modello di embedding, e non compariva più nell'elenco dei modelli da chat: bastava che il nome del repository contenesse «e5-» dentro un'altra parola (per esempio «fable5-»). Ora le sigle delle famiglie di embedding valgono solo come parola a sé e il nome dell'autore non conta. Una voce già registrata con l'uso sbagliato si corregge in `modelli.json`: `"uso": "chat"`, `"porta": 8192` e `"opzioni"` senza `--embedding`.

## [1.1.1] - 2026-12-05

### Corretto

- L'aggiornamento della versione portatile non partiva: dopo lo scarico Vox si chiudeva, ma lo script che scambia i file non veniva eseguito e restava la versione di prima, senza alcun avviso. Ora Vox aspetta, prima di chiudersi, che lo script sia partito in un processo suo, e se lo script non parte o viene fermato a metà lo dice all'avvio successivo. Funziona anche se la cartella della portatile ha nel nome parentesi quadre o altri segni particolari. Chi ha la 1.1.0 portatile deve passare alla 1.1.1 a mano (scaricando lo zip dalla pagina delle release): da lì in poi l'aggiornamento funziona da solo.

## [1.1.0] - 2026-12-05

### Aggiunto

- La versione portatile per Windows si aggiorna dalle release di GitHub: all'avvio, con il comando «Vox: Cerca aggiornamenti» e con un clic sulla voce «Vox <versione>» nella barra di stato in basso a destra, Vox controlla se c'è una versione più nuova e chiede se installarla. Lo zip si accetta solo con la dimensione e l'impronta SHA-256 pubblicate; i file della versione di prima si conservano in `versioni-precedenti`, e `data` e `ia-locali` non vengono toccate. Se qualcosa va storto torna la versione di prima, e al primo avvio Vox dice com'è andata.
- `build/vox-pacchetto/rilascio.ps1` prepara lo zip della release e, con `-Pubblica`, la pubblica.
- L'agente sa che può installare ciò che manca per finire il lavoro (pacchetti, programmi, file da scaricare).

### Sicurezza

- Un comando del terminale che installa o scarica qualcosa dal web (npm, pip, winget, curl, git clone e simili) chiede sempre la conferma dell'utente, anche con l'approvazione automatica del terminale accesa. Il riquadro dice perché chiede.

### Tolto

- Le IA in CLI (Codex, Antigravity, Devin, Copilot, OpenCode, Kimi e le altre) non sono più un motore della chat: Vox usa solo le IA locali. Sono spariti la sezione «IA in CLI» delle Impostazioni, la scheda del primo avvio e la scelta del modello della CLI nella chat; Vox non avvia più quei programmi.
- Chi aveva scelto una CLI per la chat, la modifica rapida, «Applica» o i messaggi di commit passa al primo modello locale adatto, oppure resta senza modello se le IA locali non sono installate. Un avviso al primo avvio, e dopo l'importazione di un file di impostazioni, dice che cosa è cambiato.

### Riservatezza

- Il processo principale rifiuta ogni richiesta che non sia per le IA locali.
- La versione portatile per Windows ora chiede a GitHub, all'avvio, qual è l'ultima release di Vox (prima Vox non cercava aggiornamenti). Non manda dati dell'utente; si spegne con l'impostazione `update.mode` su `none` o `manual`.

## [1.0.0] - 2026-11-23

Prima versione pubblica di Vox, basata su Visual Studio Code 1.99.3. Il repository riparte da qui con una storia nuova: le versioni di sviluppo precedenti non sono pubblicate.

### Chat e agente

- Chat sul codice con tre modalità: domanda semplice, raccolta di informazioni e agente che usa gli strumenti (lettura e scrittura dei file, terminale, ricerca, server MCP).
- Gli strumenti dell'agente lavorano dentro la cartella del progetto:
  - un percorso relativo si risolve nel progetto;
  - un percorso fuori dal progetto, o che passa da un collegamento, chiede conferma all'utente anche con l'approvazione automatica;
  - la cartella del progetto non si può cancellare;
  - i percorsi non validi (variabili da espandere, flussi nascosti di Windows, nomi di dispositivo) danno un errore che dice cosa passare.
- `rewrite_file` crea il file se manca. `edit_file` e `rewrite_file` non dicono mai «riuscito» se la modifica non è finita sul disco.
- Ogni messaggio ha un punto di ripristino. Tornandoci, Vox rimette il contenuto che avevano in quel momento i file del progetto cambiati dall'agente con `edit_file` e `rewrite_file`, anche quelli mai aperti in Vox. I file creati o cancellati dall'agente, e quelli cambiati dal terminale o da un'IA in CLI, restano come sono.
- Una riga sopra la casella dei messaggi dice quanta parte della finestra di contesto del modello occupa la prossima richiesta. Un clic apre la scheda «Contesto della chat», con le voci che la compongono e gli avvisi quando il contesto si riempie.
- Modifica rapida (Ctrl+K) del codice selezionato, con la revisione delle modifiche: si accettano o si rifiutano una per una, o per file intero.
- Messaggi di commit proposti dall'IA.
- Contesto del progetto: istruzioni per l'IA in `.voxrules` e nella cartella `.vox/` (`instructions.md`, `memory.md`, `knowledge/`).

### IA locali

- Modelli GGUF eseguiti sul PC con llama.cpp, dalla cartella `ia-locali` descritta da `modelli.json`. Le richieste partono solo verso `127.0.0.1` e non seguono i reindirizzamenti.
- Completamento automatico con il modello che ha `"uso": "completamento"`, attraverso l'endpoint `/infill`.
- Il messaggio di sistema si riusa nella conversazione finché non cambiano le sue premesse: llama-server non rilegge tutto il prompt a ogni richiesta.
- Quando la richiesta non entra nel contesto del modello, Vox accorcia i messaggi più vecchi e conserva la richiesta corrente.
- Sotto ogni risposta: token al secondo, token generati e totale con il prompt.
- Libreria dei modelli, nelle Impostazioni di Vox:
  - elenca i modelli installati, ne cambia il contesto e li toglie, mettendo i file nel Cestino;
  - scarica da Hugging Face dall'elenco consigliato, da un indirizzo incollato o dalla ricerca;
  - lo scarico si può mettere in pausa e riprendere, e il file si controlla con la dimensione e, quando è noto, con lo SHA-256;
  - un modello il cui file manca si può scaricare di nuovo senza cambiare la sua voce.

### IA in CLI

- Gli agenti da riga di comando già installati e autenticati sul PC fanno da motore della chat: Codex, Antigravity, Devin, Copilot, OpenCode, Kimi e altri.
- Vox li avvia senza shell. In modalità agente possono modificare i file solo nella prima cartella del progetto, dopo il consenso dell'utente; Kimi resta sempre in sola lettura.

### Riservatezza

- Nessuna statistica d'uso.
- Nessun fornitore di IA in cloud: il processo principale rifiuta ogni richiesta che non sia per le IA locali o per le IA in CLI.
- Il codice di Vox fa partire da sé verso Internet solo lo scarico e la ricerca dei modelli, solo verso Hugging Face. In più contatta i server MCP remoti che l'utente aggiunge.
- La vista Estensioni è quella di VS Code, ma usa [Open VSX](https://open-vsx.org) al posto del Marketplace di Visual Studio, riservato ai prodotti Microsoft. Alcune estensioni di Microsoft su Open VSX non ci sono. Le sue richieste non portano gli identificativi della macchina.
- La chat non carica immagini da un indirizzo scritto dall'IA, e i collegamenti nelle risposte aprono solo pagine web e indirizzi di posta.

### Interfaccia

- Interfaccia in italiano, compresi i testi di Vox e il pacchetto della lingua di VS Code.
- Versione di Vox (`voxVersion` 1.0.0) e numero della build (`voxRelease` 0005) in Guida → Informazioni su.

### Dati salvati

- Vox legge soltanto le sue chiavi di salvataggio, i suoi nomi dei campi delle chat, il file `.voxrules` e il terminale «Vox Agent». I nomi usati dalle versioni di sviluppo prima della rinomina non si leggono più: chi ha ancora dati salvati con quei nomi li ritrova solo esportandoli prima da una versione di sviluppo.

### Limiti noti

- L'installer non è firmato: Windows con Smart App Control attivo lo blocca.
- Vox è provato solo su Windows. I pacchetti per macOS e Linux, compresi gli script AppImage, non sono stati provati.
- Le connessioni remote (SSH e WSL) cercano il server di Vox fra le release del repository, che oggi non lo pubblica: non funzionano finché quei file non ci sono.
- Con più finestre di Vox aperte insieme, le conversazioni salvate da una finestra possono sovrascrivere quelle dell'altra.
- Se l'utente cambia file mentre l'agente lavora, il modello lo viene a sapere al messaggio successivo.
