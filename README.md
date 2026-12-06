# Vox

Vox è un ambiente di sviluppo con l'intelligenza artificiale integrata, basato su Visual Studio Code 1.99.3. Si usa come un normale editor. In più ha una chat che legge e modifica il codice del progetto, la modifica rapida del codice selezionato e il completamento automatico.

L'IA di Vox gira sul PC, con modelli locali. Vox non ha fornitori in cloud da configurare con una chiave API e non passa da altri programmi di IA.

**Versione attuale: 1.1.2** (vedi [CHANGELOG.md](CHANGELOG.md)).

## Cosa fa

- **Chat sul codice**, con tre modalità:
  - domanda semplice;
  - raccolta di informazioni, che legge il progetto senza cambiarlo;
  - agente, che usa gli strumenti: legge e scrive i file, usa il terminale e cerca nel progetto.

  Ogni messaggio ha un punto di ripristino: si può tornare indietro e rimettere com'erano i file che l'agente ha cambiato con `edit_file` e `rewrite_file`. I file creati o cancellati dall'agente, e quelli cambiati dal terminale, restano come sono. Una riga sopra la casella dei messaggi dice quanta parte della finestra di contesto del modello occupa la richiesta; un clic apre il dettaglio.
  L'agente può installare ciò che manca per finire il lavoro (un pacchetto con npm o pip, un programma con winget, un file da scaricare), ma Vox chiede sempre la conferma dell'utente prima di eseguire un comando che installa o scarica qualcosa dal web, anche con l'approvazione automatica del terminale accesa. Il riconoscimento è largo ma non è una barriera di sicurezza: un comando scritto apposta per nascondersi può sfuggire, e i comandi che compilano o provano il progetto (`cargo build`, `go test`, `dotnet build`, `mvn`, `gradle`) non chiedono conferma anche se scaricano da soli le dipendenze dichiarate dal progetto.
- **Modifica rapida** (Ctrl+K) del codice selezionato, con la revisione delle modifiche proposte: si accettano o si rifiutano una per una, o per file intero.
- **Completamento automatico** con un modello locale.
- **Messaggi di commit** proposti dall'IA nel controllo del codice sorgente.
- **Contesto del progetto**: le istruzioni per l'IA nel file `.voxrules` e nella cartella `.vox/` del progetto (`instructions.md`, `memory.md`, `knowledge/`).
- **Server MCP** aggiunti dall'utente, i cui strumenti l'agente può usare.
- **Interfaccia in italiano**, compresi i testi di Vox e il pacchetto della lingua di VS Code.

## IA locali

Modelli GGUF eseguiti sul PC con [llama.cpp](https://github.com/ggml-org/llama.cpp). Le richieste restano sul PC: Vox parla con i modelli solo su `127.0.0.1` e non segue i reindirizzamenti.

I modelli stanno nella cartella `ia-locali`, che non fa parte del repository. La cartella contiene:

- `modelli.json`, l'elenco dei modelli;
- il motore di llama.cpp, indicato in `modelli.json` (di solito `motore/llama-server.exe`);
- i file `.gguf`, in `modelli/`.

Se nelle Impostazioni di Vox il campo della cartella è vuoto, Vox la cerca, nell'ordine:

1. accanto all'eseguibile di Vox;
2. in `~/.vox/ia-locali`;
3. in `X:\Vox\ia-locali`, sulle unità da `C:` a `Z:`.

Per cominciare:

1. crea la cartella `ia-locali` in uno dei posti qui sopra;
2. metti in `motore/` il `llama-server.exe` di una release di [llama.cpp](https://github.com/ggml-org/llama.cpp/releases), con le sue librerie;
3. scrivi `modelli.json`. All'inizio l'elenco dei modelli può essere vuoto:

   ```json
   {
     "motore": "motore/llama-server.exe",
     "modelli": []
   }
   ```

4. scarica i modelli dalla libreria, nelle Impostazioni di Vox, che aggiunge da sola le voci in `modelli.json`.

Ogni voce di `modelli.json` ha questi campi:

- `nome`;
- `file`, il `.gguf` in `modelli/`;
- `contesto`, in token;
- `porta`, la porta locale di llama-server;
- `uso`, che vale `chat`, `completamento` o `embedding`;
- `opzioni` e `descrizione`, facoltativi.

Le Impostazioni di Vox mostrano un esempio completo.

Vox avvia un modello quando serve e lo chiude all'uscita. Il completamento automatico usa il modello che in `modelli.json` ha `"uso": "completamento"`, attraverso l'endpoint `/infill` di llama.cpp.

La **libreria dei modelli**, nelle Impostazioni di Vox, fa queste cose:

- elenca i modelli installati;
- ne cambia il contesto;
- li toglie, mettendo i file nel Cestino;
- ne scarica di nuovi da Hugging Face, dall'elenco consigliato, da un indirizzo incollato o dalla ricerca. Ogni file scaricato si controlla con la dimensione e, quando è noto, con lo SHA-256.

## Riservatezza

- Vox non invia statistiche d'uso.
- Solo la versione portatile per Windows cerca gli aggiornamenti di Vox: una ventina di secondi dopo l'avvio, con il comando «Vox: Cerca aggiornamenti» e con un clic sulla voce «Vox <versione>» nella barra di stato (in basso a destra; diventa «Vox <versione> disponibile» quando c'è una versione nuova), chiede a GitHub (`api.github.com`) qual è l'ultima release di questo repository. A GitHub arriva solo quella richiesta, senza dati dell'utente. Lo scarico parte solo se l'utente sceglie «Aggiorna e riavvia», e solo da GitHub. La richiesta all'avvio si spegne con l'impostazione `update.mode` su `none` o `manual`; il comando resta. La versione installata e quelle per gli altri sistemi non chiedono niente.
- Come VS Code, Vox calcola all'avvio alcuni identificativi della macchina e li conserva sul PC. Non li usa per statistiche e il programma impacchettato non li manda a nessuno: le richieste della vista Estensioni li aggiungerebbero solo con le statistiche d'uso attive, che Vox non ha. Fa eccezione la finestra di sviluppo (`scripts/code.bat`, `scripts/code.sh`), che come VS Code li aggiunge.
- Per l'IA, Vox parla solo con i modelli locali su `127.0.0.1`.
- I server MCP aggiunti dall'utente possono essere remoti: in quel caso ricevono le chiamate agli strumenti che offrono.
- La libreria dei modelli usa Internet solo quando l'utente scarica o cerca un modello, e solo verso Hugging Face. A Hugging Face arrivano soltanto queste cose, senza conversazioni, codice o impostazioni:
  - l'indirizzo del file da scaricare;
  - il testo cercato;
  - il nome del repository.
- La chat non carica immagini da un indirizzo scritto nelle risposte dell'IA: un indirizzo `http` o `https` diventa un collegamento, che si apre solo con un clic. I collegamenti nelle risposte aprono solo pagine web e indirizzi di posta.
- La vista Estensioni è quella di VS Code, ma cerca, installa e aggiorna le estensioni da [Open VSX](https://open-vsx.org), il registro aperto della Eclipse Foundation, non dal Marketplace di Visual Studio, riservato ai prodotti Microsoft. Alcune estensioni di Microsoft (per esempio C#, Pylance e Remote) su Open VSX non ci sono. Open VSX si interroga anche per gli aggiornamenti delle estensioni installate: si può spegnere con le impostazioni `extensions.autoCheckUpdates` ed `extensions.autoUpdate`.

## Requisiti

- Node.js **20.18.2**, la versione indicata in [.nvmrc](.nvmrc), per installare le dipendenze e compilare.
- Node.js **22.18 o successivo** per i test di Vox.
- Windows: Visual Studio 2022 (o Build Tools) con i carichi di lavoro "Sviluppo di applicazioni desktop con C++" e "Strumenti di compilazione Node.js", più le librerie MSVC v143 con mitigazioni Spectre.
- macOS: Python e Xcode.
- Linux: `build-essential`, `g++`, `libx11-dev`, `libxkbfile-dev`, `libsecret-1-dev`, `libkrb5-dev` (o gli equivalenti della distribuzione).

I dettagli sono in [HOW_TO_CONTRIBUTE.md](HOW_TO_CONTRIBUTE.md).

## Compilare e avviare in sviluppo

```sh
git clone https://github.com/angelorau90pro-coder/Vox.git
cd Vox
npm install
npm run buildreact
npm run watch
```

Quando `npm run watch` dice di aver finito la compilazione senza errori, apri un altro terminale e avvia Vox:

- Windows: `.\scripts\code.bat`
- macOS e Linux: `./scripts/code.sh`

Le modifiche al codice compaiono ricaricando la finestra (Ctrl+R). Le modifiche alla parte React (`src/vs/workbench/contrib/vox/browser/react/src`) richiedono di nuovo `npm run buildreact`, oppure `npm run watchreact` in un terminale a parte.

## Verifiche

I test di Vox, col Node di sistema versione 22.18 o successiva (il Node 20 di `.nvmrc` non ha `stripTypeScriptTypes`):

```sh
node --test $(git ls-files -co --exclude-standard 'src/vs/workbench/contrib/vox/*.test.mjs')
```

Il comando prende i test registrati in git e quelli nuovi non ancora aggiunti, ma non i file che git ignora, e funziona sia in PowerShell sia in bash. Un percorso con `**` prenderebbe anche le copie vecchie che `npm run buildreact` lascia in `browser/react/src2/` (ignorata da git), e quelle falliscono.

Il controllo dei tipi su tutto il codice, che richiede qualche minuto:

```sh
node --max-old-space-size=8192 node_modules/typescript/bin/tsc -p src/tsconfig.json --noEmit
```

I test leggono il TypeScript togliendo i tipi, quindi non vedono gli errori di tipo: il controllo con tsc va fatto sempre.

## Pacchetto e installer per Windows

L'installer non è pubblicato: si costruisce dai sorgenti. Nelle release del repository c'è solo lo zip dei file dell'app per la versione portatile (vedi più sotto).

1. Dopo `npm install` non serve altro per l'interfaccia React: la compilazione del pacchetto (`compile-build`) esegue prima `npm run buildreact` da sola (il passo `vox-buildreact`). Per saltarlo, con un bundle appena compilato, imposta `VOX_SKIP_BUILDREACT=1`.
2. Su un PC senza Windows 10 SDK, dopo ogni `npm install`, esegui `node build/vox-pacchetto/gulp-electron-senza-sdk.mjs`.
3. `npm run gulp vscode-win32-x64` crea l'app in `..\VSCode-win32-x64` (circa 9 minuti). La variante `-min` oggi non funziona.
4. `npm run gulp vscode-win32-x64-inno-updater`, poi `npm run gulp vscode-win32-x64-user-setup`, crea `.build/win32-x64/user-setup/VoxSetup.exe`.

L'app si può usare anche senza installarla, come copia portatile: una cartella `data` accanto all'eseguibile tiene impostazioni, conversazioni ed estensioni, come nella modalità portatile di VS Code.

### Aggiornamento della versione portatile

La versione portatile per Windows si aggiorna dalle release di questo repository. Quando su GitHub c'è una release con un numero di versione più alto, Vox lo dice e, se l'utente sceglie «Aggiorna e riavvia»:

1. scarica lo zip della release e lo accetta solo se dimensione e impronta SHA-256 sono quelle pubblicate;
2. si chiude;
3. uno script estrae lo zip in una cartella di prova, sposta i file della versione in uso in `versioni-precedenti\<versione>-<data>` e mette al loro posto quelli nuovi;
4. Vox si riapre.

`data` (impostazioni, chat, estensioni) e `ia-locali` (motore e modelli) non vengono toccate. Se un passo fallisce, lo script rimette a posto la versione di prima; se non ci riesce del tutto (un file tenuto aperto da un altro programma) non riavvia Vox e scrive nel registro che cosa è rimasto in `versioni-precedenti`, da rimettere a mano; che cosa ha fatto è scritto in `data\vox-update\aggiornamento.log`, e al primo avvio Vox dice se l'aggiornamento è riuscito. Se il PC si spegne o il disco si stacca proprio durante lo scambio dei file, Vox può non ripartire: i file di prima sono interi nella cartella di `versioni-precedenti` indicata nel registro e vanno rimessi a mano accanto a `data`. Le versioni precedenti restano nella cartella `versioni-precedenti` finché l'utente non le cancella: ognuna occupa circa quanto l'app.

L'impronta SHA-256 sta nella stessa release dello zip: protegge da uno scarico rovinato, non da chi riuscisse a pubblicare una release al posto dell'autore. Lo zip, come l'installer, non è firmato.

Per pubblicare una release, dopo aver fatto il pacchetto e il push di `main` e del tag `v<versione>` (lo script non crea il tag: la release deve indicare proprio i sorgenti del pacchetto):

```powershell
powershell -ExecutionPolicy Bypass -File build\vox-pacchetto\rilascio.ps1 -Pubblica
```

Lo script crea `Vox-portable-win32-x64-<versione>.zip` e il file `.sha256` in `.build\vox-rilascio`, li controlla e li allega alla release `v<versione>` con `gh`. Senza `-Pubblica` prepara solo i due file; rilanciato con `-Pubblica` li riusa dopo averli ricontrollati. La versione è `voxVersion` del pacchetto: la portatile si aggiorna solo se è più alta della sua.

## Limiti noti

- L'installer non è firmato: Windows con Smart App Control attivo lo blocca.
- Vox è provato solo su Windows. I pacchetti per macOS e Linux, compresi gli script AppImage, non sono stati provati.
- Le connessioni remote (SSH e WSL) cercano il server di Vox fra le release del repository, che oggi non lo pubblica: non funzionano finché quei file non ci sono.
- Con più finestre di Vox aperte insieme, le conversazioni salvate da una finestra possono sovrascrivere quelle dell'altra, perché l'archivio delle conversazioni è unico.

## Versionamento

Vox segue il [versionamento semantico](https://semver.org/lang/it/) `MAGGIORE.MINORE.CORREZIONE`:

- **MAGGIORE** per i cambiamenti che rompono la compatibilità (dati salvati, impostazioni, comportamento atteso);
- **MINORE** per le funzioni nuove compatibili;
- **CORREZIONE** per le correzioni di errori.

Dove sta la versione:

- in `product.json`, nel campo `voxVersion` (la versione di Vox, mostrata in Guida → Informazioni su) e nel campo `voxRelease` (il numero progressivo della build, a quattro cifre);
- in `package.json`, nel campo `version`, che resta **1.99.3**: è la versione di VS Code su cui si basa Vox, e le estensioni e il sistema di build si appoggiano a quella;
- nei tag git `vMAGGIORE.MINORE.CORREZIONE` (per esempio `v1.0.0`), uno per ogni versione pubblicata;
- in [CHANGELOG.md](CHANGELOG.md), con le modifiche di ogni versione.

Per una nuova versione:

1. aggiorna `voxVersion` e `voxRelease`;
2. aggiorna la riga «Versione attuale» di questo file;
3. aggiungi la voce in `CHANGELOG.md`;
4. fai il commit, crea il tag e fai il push di `main` e del tag;
5. fai il pacchetto e pubblica la release con `build\vox-pacchetto\rilascio.ps1 -Pubblica`: senza la release le copie portatili non vedono la versione nuova.

## Struttura del codice

- `src/vs/workbench/contrib/vox/` contiene quasi tutto il codice di Vox:
  - `browser/`: i servizi dell'interfaccia (chat, modifiche, completamento, impostazioni) e la parte React, in `browser/react/`;
  - `common/`: tipi, impostazioni, prompt, localizzazione (`voxI18n.ts`) e servizi condivisi;
  - `electron-main/`: il processo principale, con le chiamate ai modelli (`llmMessage/`), le IA locali e i server MCP.
- Il resto di `src/` è Visual Studio Code, con poche modifiche segnate da commenti `// Vox`.
- `extensions/open-remote-ssh` ed `extensions/open-remote-wsl` sono le connessioni remote.
- `build/vox-pacchetto/` e `build/vox-icone/` contengono l'adattamento del pacchetto e la generazione delle icone.

La guida completa è in [VOX_CODEBASE_GUIDE.md](VOX_CODEBASE_GUIDE.md).

## Licenza

Vox è distribuito con licenza Apache 2.0 ([LICENSE.txt](LICENSE.txt)). Contiene:

- codice di Glass Devtools, Inc., con licenza Apache 2.0;
- codice di Visual Studio Code di Microsoft Corporation, con licenza MIT ([LICENSE-VS-Code.txt](LICENSE-VS-Code.txt)).

Le attribuzioni sono in [NOTICE](NOTICE) e in [ThirdPartyNotices.txt](ThirdPartyNotices.txt). Vox non è un prodotto di Microsoft né di Glass Devtools.
