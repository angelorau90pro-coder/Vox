/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { t } from '../../common/voxI18n.js';
import { spawn, execFile } from 'node:child_process';
import { access, readFile, mkdtemp, open, realpath, stat, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { constants as fsConstants } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

type AgentOptions = { model?: string; cwd: string; write?: boolean; profile?: string; stdin?: boolean; promptFile?: string };
// `parseOutput` riceve anche gli eventi JSON già letti da stdout, se chi chiama li ha (così stdout si analizza una volta).
type CliAgent = { command: string; buildArgs: (prompt: string, options: AgentOptions) => string[]; parseOutput: (stdout: string, list?: any[]) => string };
const modelArgs = (model?: string, flag = '--model') => model ? [flag, model] : [];
// Sequenze ANSI: CSI a 7 bit (ESC [) e a 8 bit (U+009B); le stringhe di controllo OSC (ESC ] o U+009D, per esempio i
// collegamenti dei terminali), DCS (ESC P o U+0090), SOS (ESC X o U+0098), PM (ESC ^ o U+009E) e APC (ESC _ o U+009F);
// le altre sequenze ESC: con byte intermedi (ESC ( B, che «tput sgr0» scrive di continuo) e di un carattere solo
// (ESC 7, ESC =, ESC M, ESC \, ESC c...).
// Come in un terminale, il corpo di una stringa di controllo non si vede mai: finisce al terminatore (BEL, ESC \ o U+009C),
// alla sequenza dopo (ESC o un'altra apertura a 8 bit) oppure alla fine del testo, anche se è lunghissimo; così una
// stringa fra «pass» e «word» non impedisce l'oscuramento di «password». Il corpo esclude i caratteri che aprono o
// chiudono una sequenza e una delle uscite riesce sempre: la ricerca resta lineare.
// Un ESC seguito da una minuscola che non sia «c» non è una sequenza usata dalle CLI: si toglie solo l'ESC, così «pass»,
// ESC e «word» restano «password» e il valore si oscura (un terminale ne nasconderebbe anche la «w»).
// `ANSI_TAIL` è una sequenza ancora a metà in fondo al testo: una CSI o un ESC con i soli byte intermedi (o da solo).
// U+009B vale come ESC [ anche se è seguito da «[». Dopo si tolgono gli ESC e i controlli C1 (U+0080-U+009F) rimasti fuori
// da una sequenza: non sono mai testo e, lasciati dentro un nome di chiave, ne impedirebbero l'oscuramento.
const ANSI = /(?:\x1b\[|\x9b\[?)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x90\x98\x9c-\x9f]*(?:\x07|\x1b\\|\x9c|(?=[\x1b\x90\x98\x9d-\x9f])|$)|\x1b[ -/]+[0-~]|\x1b[0-_c]/g;
const ANSI_TAIL = /(?:\x1b\[|\x9b\[?)[0-?]*[ -/]*$|\x1b[ -/]*$/;
const stripAnsi = (text: string) => text.replace(ANSI, '').replace(/[\x1b\x80-\x9f]/g, '');
const clean = (stdout: string) => stripAnsi(stdout).trim();
const events = (stdout: string): any[] => stdout.split('\n').flatMap(line => {
	try { const event = JSON.parse(line); return event && typeof event === 'object' && !Array.isArray(event) ? [event] : []; } catch { return []; }
});

const codexAnswer = (stdout: string, list = events(stdout)) => {
	let last = '';
	for (const event of list) {
		if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string' && event.item.text.trim()) last = event.item.text.trim();
	}
	return last;
};

// Conserva solo il testo dell'ultimo passo, senza mostrare tool o ragionamento.
const opencodeAnswer = (stdout: string, list = events(stdout)) => {
	let step: string[] = [], last: string[] = [];
	for (const event of list) {
		if (event.type === 'step_start') step = [];
		// Solo testo vero: un evento JSON valido ma con un altro tipo non deve far fallire la lettura.
		else if (event.type === 'text' && typeof event.part?.text === 'string' && event.part.text.trim()) { step.push(event.part.text.trim()); last = step; }
	}
	return last.join('\n\n');
};
const kimiAnswer = (stdout: string, list = events(stdout)) => {
	let last = '';
	for (const event of list) {
		if (event?.role === 'assistant' && typeof event.content === 'string' && event.content.trim()) last = event.content.trim();
	}
	return last;
};
const agyAnswer = (stdout: string, list = events(stdout)) => {
	let answer = '';
	for (const event of list) {
		const step = event.step_update;
		if (step?.step_type === 'tool') answer = '';
		else if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') answer += step.text_delta;
	}
	return answer.trim();
};

export const CLI_AGENTS = {
	codex: {
		command: 'codex',
		buildArgs: (prompt, { model, cwd, write, stdin }) => ['exec', '--json', '-c', 'features.hooks=false', ...(process.platform === 'win32' ? ['-c', 'windows.sandbox=unelevated'] : []), '--sandbox', write ? 'workspace-write' : 'read-only', '--skip-git-repo-check', '-C', cwd, ...modelArgs(model, '-m'), '--', stdin ? '-' : prompt],
		parseOutput: codexAnswer,
	},
	agy: {
		command: 'agy',
		buildArgs: (prompt, { model, write }) => ['-p', prompt, '--output-format', 'stream-json', '--mode', write ? 'accept-edits' : 'plan', '--sandbox', ...modelArgs(model)],
		parseOutput: agyAnswer,
	},
	devin: {
		command: 'devin',
		buildArgs: (prompt, { model, write, profile }) => ['-p', '--permission-mode', write ? 'accept-edits' : 'auto', '--config', profile!, '--respect-workspace-trust', 'false', ...modelArgs(model === 'default' ? undefined : model), '--', prompt],
		parseOutput: clean,
	},
	copilot: {
		command: 'copilot',
		buildArgs: (prompt, { model, write, stdin }) => ['-p', prompt, `--available-tools=view,grep,glob${write ? ',create,edit,apply_patch' : ''}`, write ? '--allow-tool=write' : '--deny-tool=write', '-s', '--no-ask-user', '--deny-tool=shell', '--deny-tool=url', '--disable-builtin-mcps', '--no-auto-update', '--disallow-temp-dir', ...['.env', '.env.local', '.env.development', '.env.production'].map(f => `--deny-tool=read(${f})`), ...modelArgs(model)],
		parseOutput: clean,
	},
	opencode: {
		command: 'opencode',
		buildArgs: (prompt, { model, cwd, promptFile }) => ['run', '--pure', '--format', 'json', '--agent', 'vox', '--dir', cwd, ...modelArgs(model, '-m'), ...(promptFile ? ['-f', promptFile] : []), '--', promptFile ? 'Segui le istruzioni allegate.' : prompt],
		parseOutput: opencodeAnswer,
	},
	kimi: {
		command: 'kimi',
		buildArgs: (prompt, { model, profile }) => ['-p', prompt, '--output-format', 'stream-json', '--agent-file', profile!, ...modelArgs(model, '-m')],
		parseOutput: kimiAnswer,
	},
	altra: {
		command: 'altra',
		buildArgs: (prompt, { model, write, stdin }) => ['-p', ...(stdin ? [] : [prompt]), '--restricted', '--strict-mcp-config', '--tools', `Read,Grep,Glob${write ? ',Edit,Write' : ''}`, '--permission-mode', write ? 'acceptEdits' : 'dontAsk', '--no-session-persistence', '--output-format', 'text', ...modelArgs(model)],
		parseOutput: clean,
	},
} satisfies Record<string, CliAgent>;

export type CliAgentName = keyof typeof CLI_AGENTS;
export const isCliAgentName = (agent: string): agent is CliAgentName => Object.prototype.hasOwnProperty.call(CLI_AGENTS, agent);

const where = (command: string): Promise<string[]> => new Promise(resolvePaths => {
	execFile(process.platform === 'win32' ? 'where.exe' : 'which', [command], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
		resolvePaths(error ? [] : stdout.trim().split(/\r?\n/).filter(Boolean));
	});
});

// Righe di uno shim batch con la loro raggiungibilità. Dopo un EXIT o un GOTO incondizionati (a inizio riga, fuori da
// parentesi, non dopo una continuazione) le righe non si raggiungono fino a un'etichetta («:nome») a cui salta un GOTO o un
// CALL di una riga raggiungibile: un'etichetta che nessuno chiama, o chiamata solo da un commento o da codice morto, resta
// irraggiungibile. Un salto all'indietro rende raggiungibile un'etichetta già passata: si ripete la lettura finché i salti
// trovati non cambiano (crescono soltanto, quindi le letture sono al massimo una per etichetta). `top` dice se la riga sta
// fuori da blocchi tra parentesi (IF ... ( ... )) e non segue una riga che continua con ^; `comment` se è un REM o un «::».
// Lo shim npm vero ha «GOTO start», «:find_dp0» (chiamata da «CALL :find_dp0»), «EXIT /b», «:start» e poi l'avvio, che
// resta raggiungibile.
type ShimLine = { line: string; reachable: boolean; top: boolean; comment: boolean };
// Condizione di un IF, con il testo tra virgolette già ridotto a "": IF [/I] [NOT] EXIST x, DEFINED x, ERRORLEVEL n,
// a==b, a EQU b...
const IF_PREFIX = /^if\s+(?:\/i\s+)?(?:not\s+)?(?:(?:exist|defined|errorlevel|cmdextversion)\s+\S+|\S+?\s*==\s*\S+|\S+\s+(?:equ|neq|lss|leq|gtr|geq)\s+\S+)\s+/i;
// Salti di una riga: un GOTO (etichetta con o senza «:») o un CALL :etichetta solo dove sono un comando, cioè a inizio
// riga o dopo &, &&, ||, |, una parentesi, ELSE o la condizione di un IF; non dentro un echo né fra virgolette. Un CALL
// senza «:» avvia un altro programma, non un'etichetta.
const jumpsOf = (line: string) => line.replace(/"[^"]*"?/g, '""').split(/&&|\|\||[&|()]/).flatMap(segment => {
	let command = segment.trim().replace(/^@\s*/, '');
	for (let previous = ''; previous !== command;) { previous = command; command = command.replace(IF_PREFIX, '').replace(/^else\s+/i, ''); }
	const target = command.match(/^(?:goto\s+:?|call\s+:)([^\s:&|()<>^"]+)/i)?.[1];
	return target ? [target.toLowerCase()] : [];
});
const shimLines = (shim: string): ShimLine[] => {
	const lines = shim.split(/\r?\n/);
	let targets = new Set<string>();
	for (; ;) {
		const result: ShimLine[] = [];
		const jumps = new Set<string>();
		let depth = 0, continued = false, reachable = true;
		for (const line of lines) {
			const afterContinuation = continued;
			const label = afterContinuation ? undefined : line.match(/^\s*:([^\s:&|()<>^"]+)/)?.[1];
			if (label) reachable ||= targets.has(label.toLowerCase());
			const top = depth === 0 && !afterContinuation;
			const comment = /^\s*(?:@?rem\b|::)/i.test(line);
			result.push({ line, reachable, top, comment });
			// Parentesi e continuazioni contano solo fuori dalle virgolette. Un numero dispari di ^ in fondo continua la riga
			// (anche in un commento: per prudenza si rifiuta la riga dopo); «^^» e «^(» sono caratteri letterali.
			const unquoted = line.replace(/"[^"]*"?/g, '');
			continued = /(?:^|[^^])(?:\^\^)*\^\s*$/.test(unquoted);
			if (comment) continue;
			if (reachable) for (const jump of jumpsOf(line)) jumps.add(jump);
			if (top && /^\s*@?(?:exit|goto)\b/i.test(line)) reachable = false;
			const bare = unquoted.replace(/\^./g, '');
			depth = Math.max(0, depth + (bare.match(/\(/g)?.length ?? 0) - (bare.match(/\)/g)?.length ?? 0));
		}
		if (jumps.size === targets.size) return result;
		targets = jumps;
	}
};

// Riga di avvio di uno shim nativo: deve essere per intero «"%dp0%\...\x.exe" %*», quindi non conta dentro un echo,
// una condizione su una riga o un commento; deve essere raggiungibile, stare fuori da blocchi tra parentesi e non seguire
// una riga che continua con ^. Con più righe di avvio valide lo shim è ambiguo (rami diversi, GOTO) e si rifiuta.
const nativeLaunch = (lines: ShimLine[]): string | undefined => {
	const found = lines.flatMap(({ line, reachable, top }) => {
		const launch = reachable && top ? line.match(/^\s*(["'])%(?:dp0|~dp0)%?[/\\]([^"'\r\n]+\.exe)\1[ \t]+%\*\s*$/i)?.[2] : undefined;
		return launch ? [launch] : [];
	});
	return found.length === 1 ? found[0] : undefined;
};

const isFile = (path: string) => stat(path).then(info => info.isFile(), () => false);
// Un eseguibile del pacchetto: deve stare sotto `root`, confrontando i percorsi veri (realpath), così né un percorso che
// risale oltre ("..\..\Windows\...") né una giunzione o un collegamento verso l'esterno passano. Anche il percorso vero
// deve essere un file .exe: non una cartella con quel nome (installazione a metà) né un collegamento verso un batch.
// Con `nonEmpty` anche un file vuoto non vale (per il node.exe accanto allo shim, che ha un ripiego).
const packagedExe = async (root: string, binary: string, nonEmpty = false): Promise<boolean> => {
	try {
		const [realRoot, realBinary] = await Promise.all([realpath(root), realpath(binary)]);
		const inside = relative(realRoot, realBinary);
		if (!inside || /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside) || !/\.exe$/i.test(realBinary)) return false;
		const info = await stat(realBinary);
		return info.isFile() && (!nonEmpty || info.size > 0);
	} catch { return false; }
};

// Nessuna shell: gli shim npm .cmd sono risolti al loro entry point JavaScript.
// Gli altri batch vengono rifiutati: cmd.exe non preserva in sicurezza prompt arbitrari.
export const resolveCliCommand = async (command: string): Promise<{ command: string; args: string[] }> => {
	const paths = isAbsolute(command) ? [command] : await where(command);
	for (const path of paths) {
		try {
			await access(path);
			if (/\.(cmd|bat)$/i.test(path)) {
				const shim = await readFile(path, 'utf8');
				const lines = shimLines(shim);
				// Il pacchetto dello shim: la sua cartella (npm globale) oppure, per uno shim in node_modules\.bin, quel node_modules.
				const shimDir = dirname(path);
				const root = basename(shimDir).toLowerCase() === '.bin' && basename(dirname(shimDir)).toLowerCase() === 'node_modules' ? dirname(shimDir) : shimDir;
				// Lo script è quello della prima riga raggiungibile che lo avvia: il percorso seguito da %* (lo shim npm lo fa anche
				// dentro IF ... ( ... ) o dopo «endLocal & ... &»), non in un commento né in un echo.
				const commands = lines.filter(({ reachable, comment }) => reachable && !comment);
				const entry = commands.map(({ line }) => /^\s*@?echo\b/i.test(line) ? undefined : line.match(/(["'])%(?:dp0|~dp0)%?[/\\]([^"'\r\n]+\.(?:js|cjs|mjs))\1\s+%\*/i)?.[2]).find(Boolean);
				const script = entry && commands.some(({ line }) => /node(?:\.exe)?/i.test(line)) ? resolve(shimDir, entry) : undefined;
				// Anche lo script sta nel pacchetto, ma qui il confronto è sul percorso scritto e non su quello vero: un
				// pacchetto installato con «npm link» è una giunzione verso la cartella di sviluppo e deve continuare a partire.
				// Un percorso che risale oltre («..\..\altro.js») invece non vale.
				const inside = script && relative(root, script);
				if (script && inside && !/^\.\.(?:[\\/]|$)/.test(inside) && !isAbsolute(inside) && await isFile(script)) {
					// Come lo shim npm («IF EXIST "%dp0%\node.exe"»), prima il node.exe accanto allo shim, ma solo se lo shim lo
					// prevede e con gli stessi controlli dell'eseguibile nativo (sotto). Poi il node di sistema e solo in mancanza
					// il runtime dell'app (Electron), che può essere più vecchio di quello richiesto dalla CLI (per esempio kimi
					// usa API di Node recenti).
					const localNode = join(shimDir, 'node.exe');
					const wantsLocalNode = commands.some(({ line }) => /%(?:dp0|~dp0)%?[/\\]node\.exe/i.test(line));
					const node = process.platform === 'win32' && wantsLocalNode && await packagedExe(shimDir, localNode, true) ? localNode
						: (await where('node')).find(candidate => process.platform !== 'win32' || /\.exe$/i.test(candidate));
					return { command: node ?? process.execPath, args: [script] };
				}
				// Shim npm che avvia un eseguibile nativo del pacchetto (per esempio altra 2.x: "%dp0%\...\altra.exe" %*):
				// si avvia direttamente l'.exe. Vale anche per uno shim che ha pure una riga JavaScript, se lo script manca o
				// sta su una riga che non si raggiunge.
				const native = nativeLaunch(lines);
				if (!native || process.platform !== 'win32') continue;
				const binary = resolve(shimDir, native);
				// L'eseguibile deve stare nel pacchetto. Si confrontano i percorsi veri (realpath), così né un percorso che
				// risale oltre ("..\..\Windows\...") né una giunzione verso l'esterno passano.
				if (!(await packagedExe(root, binary))) continue;
				return { command: binary, args: [] };
			}
			if (process.platform === 'win32' && !/\.exe$/i.test(path)) continue;
			return { command: path, args: [] };
		} catch { /* Prova il prossimo risultato di where. */ }
	}
	throw new Error(t("CLI not found or unsupported command. Specify an executable or npm shim."));
};

export const listCliAgents = async (commands: Partial<Record<`${CliAgentName}Command`, string>>): Promise<string[]> => {
	const found = await Promise.all((Object.keys(CLI_AGENTS) as CliAgentName[]).map(async agent => {
		try { await resolveCliCommand(commands[`${agent}Command`]?.trim() || CLI_AGENTS[agent].command); return agent; }
		catch { return null; }
	}));
	return found.filter((agent): agent is CliAgentName => agent !== null);
};

// Modelli che la CLI elenca per l'account dell'utente, da proporre nel sottomenu. Per ora solo codex, che tiene l'elenco
// in models_cache.json (in CODEX_HOME o in ~/.codex): si prendono i modelli visibili ("list") in ordine di priorità
// crescente. La cache la scrive codex per le credenziali con cui l'ha scaricata (campo `identity`, opaco: Vox non lo può
// confrontare senza leggere le credenziali), quindi dopo un cambio di account resta quella vecchia finché codex non la
// aggiorna al primo uso. Con qualunque errore l'elenco è vuoto; `codexHome` serve solo ai test e non arriva dal renderer.
const MODELS_CACHE_LIMIT = 1024 * 1024;
export const listCliAgentModels = async (agent: string, codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')): Promise<string[]> => {
	if (agent !== 'codex') return [];
	// Un CODEX_HOME relativo codex lo risolve dalla sua cartella di lavoro (il workspace), Vox da quella dell'app: non si
	// indovina quale cache usi, quindi nessun suggerimento. Su Windows anche «\codex» o «/codex» dipendono dall'unità
	// corrente: valgono solo i percorsi con l'unità (C:\...) o UNC (\\server\condivisione\...).
	const absolute = process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(codexHome) : isAbsolute(codexHome);
	if (!absolute) return [];
	const cache = join(codexHome, 'models_cache.json');
	let text: string;
	try {
		// Il tipo si controlla prima di aprire e di nuovo sul file aperto; su POSIX l'apertura non bloccante evita di restare
		// fermi su una pipe messa al posto del file fra i due controlli. Si leggono al massimo MODELS_CACHE_LIMIT + 1 byte,
		// in ciclo (una lettura può restituire solo un blocco, per esempio da una cartella di rete), così un file cresciuto
		// nel frattempo non si carica per intero.
		if (!(await stat(cache)).isFile()) return [];
		const file = await open(cache, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > MODELS_CACHE_LIMIT) return [];
			const buffer = Buffer.allocUnsafe(MODELS_CACHE_LIMIT + 1);
			let total = 0;
			while (total < buffer.length) {
				const { bytesRead } = await file.read(buffer, total, buffer.length - total, total);
				if (bytesRead === 0) break;
				total += bytesRead;
			}
			if (total > MODELS_CACHE_LIMIT) return [];
			text = buffer.toString('utf8', 0, total);
		} finally { await file.close(); }
	} catch { return []; }
	let models: unknown;
	try { models = JSON.parse(text)?.models; } catch { return []; }
	if (!Array.isArray(models)) return [];
	// Lo slug diventa un argomento di --model: niente «-» iniziale (runCliAgent lo rifiuta) e niente «__custom__» (la voce
	// del sottomenu per scrivere un modello a mano).
	const listed = models.flatMap((entry, index) => entry && typeof entry === 'object' && entry.visibility === 'list'
		&& typeof entry.slug === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(entry.slug)
		? [{ slug: entry.slug, priority: Number.isFinite(entry.priority) ? entry.priority as number : Infinity, index }] : []);
	listed.sort((a, b) => a.priority === b.priority ? a.index - b.index : a.priority < b.priority ? -1 : 1);
	return [...new Set(listed.map(model => model.slug))].slice(0, 20);
};

// Le CLI con output JSON (per esempio codex) scrivono l'errore negli eventi di stdout, non su stderr:
// Gli elementi "item.completed" di tipo error sono avvisi e non contano. `failedMessage` è il messaggio dell'ultimo
// turn.failed, `message` quello dell'ultimo evento "error" (anche un errore non fatale).
// `failed` dice se il turno è fallito: allora è un errore anche con codice 0 e una risposta parziale.
// Accetta stdout oppure gli eventi già letti.
const jsonFailure = (stdout: string | any[]): { message: string; failedMessage: string; failed: boolean } => {
	let message = '', failedMessage = '', failed = false;
	for (const event of typeof stdout === 'string' ? events(stdout) : stdout) {
		if (event.type !== 'error' && event.type !== 'turn.failed') continue;
		// Prima si tolgono le sequenze ANSI, come per stderr: un colore dentro il nome della chiave ne impedirebbe
		// l'oscuramento, e un campo fatto solo di colori non deve nascondere la causa scritta in un altro campo.
		const found = [event.message, event.error?.message, event.error?.data?.message, typeof event.error === 'string' ? event.error : undefined]
			.map(candidate => typeof candidate === 'string' ? stripAnsi(candidate).trim() : '').find(Boolean);
		// Si oscura il messaggio intero prima di prenderne la prima riga: un valore su più righe sparisce tutto.
		const first = found ? redactSecrets(found).split(/\r?\n/)[0] : '';
		// Un turno fallito senza messaggio cancella quello di un turno precedente: la causa attuale va cercata altrove.
		// Il messaggio di un turn.failed non finisce in `message`: se l'ultimo è vuoto, quello vecchio non torna dal ripiego.
		if (event.type === 'turn.failed') { failed = true; failedMessage = first; }
		else if (first) message = first;
	}
	return { message, failedMessage, failed };
};
const NO_JSON_FAILURE: ReturnType<typeof jsonFailure> = { message: '', failedMessage: '', failed: false };

// Oscura chiavi, token e password. Prima i valori dopo un nome di chiave (api key, SECRET_KEY, secretKey,
// AWS_SECRET_ACCESS_KEY, token, password...), così le sostituzioni dei token non toccano gli escape dentro le virgolette:
// un valore tra virgolette si oscura per intero, anche con spazi, virgole o a capo (fino a 4096 caratteri, così un JWT
// resta un valore solo e la causa scritta dopo si vede); se le virgolette non si chiudono entro il limite si oscura il
// resto del testo. I rami dentro le virgolette sono disgiunti: la ricerca resta lineare.
// Anche JSON serializzato due volte (\"password\":\"...\"): dopo il nome della chiave la virgoletta può avere il backslash e
// il valore può stare fra \" e \". Lì un \\ è un backslash del testo una volta serializzato, quindi \\\" è una virgoletta
// dentro il valore e non la sua fine.
const SECRET_VALUE = /((?:(?:api|secret|access|private|auth)[_ -]?(?:access[_ -]?)?key|token|secret|password|passwd)(?:\\?["'])?\s*[:=]\s*)(?:\\(["'])(?:\\\\(?:\\[\s\S]|[^\\])|\\(?!\\|\2)[\s\S]|[^\\]){0,4096}\\\2|(["'])(?:\\[\s\S]|(?!\3)[^\\]){0,4096}\3|(\\?["'])[\s\S]*|[^\s"',}]+)/gi;
// Virgolette facoltative, anche con il backslash, prima di un valore Bearer o Basic. «Basic» solo dopo Authorization: da
// solo è una parola comune.
const QUOTE = String.raw`(?:\\?["'])?`;
const BEARER = new RegExp(String.raw`bearer\s+${QUOTE}`, 'gi');
const BASIC = new RegExp(String.raw`authorization${QUOTE}\s*[:=]\s*${QUOTE}basic\s+${QUOTE}`, 'gi');
const isHex = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
// Fine di un valore Bearer o Basic che comincia in `start`. Si ferma a spazi, virgolette e backslash, così un \" di
// chiusura resta intatto, salvo gli escape JSON che stanno dentro un token, anche serializzato più volte: uno o più
// backslash seguiti da «/» (uno slash, che alcuni serializzatori scrivono «\/») o da «uXXXX». La lettura è a mano e
// lineare: una regex con un'alternanza ripetuta esaurisce lo stack su un valore di milioni di caratteri.
const credentialEnd = (text: string, start: number) => {
	let end = start;
	while (end < text.length) {
		const code = text.charCodeAt(end);
		if (code !== 92) {
			if (code === 34 || code === 39 || code === 32 || (code >= 9 && code <= 13) || (code > 159 && /\s/.test(text[end]))) break;
			end++;
			continue;
		}
		let next = end;
		while (text.charCodeAt(next) === 92) next++;
		if (text[next] === '/') end = next + 1;
		else if (text[next] === 'u' && [1, 2, 3, 4].every(i => isHex(text.charCodeAt(next + i)))) end = next + 5;
		else break;
	}
	return end;
};
const redactCredentials = (text: string, prefix: RegExp) => {
	let result = '', from = 0;
	prefix.lastIndex = 0;
	for (let match = prefix.exec(text); match; match = prefix.exec(text)) {
		const start = match.index + match[0].length, end = credentialEnd(text, start);
		if (end > start) { result += text.slice(from, start) + t('[redacted]'); from = end; }
		prefix.lastIndex = Math.max(end, start);
	}
	return result + text.slice(from);
};
const redactAll = (text: string) => redactCredentials(redactCredentials(text
	.replace(SECRET_VALUE, (_match, prefix: string, escaped?: string, closed?: string, openQuote?: string) => escaped
		? `${prefix}\\${escaped}${t('[redacted]')}\\${escaped}`
		: closed ? `${prefix}${closed}${t('[redacted]')}${closed}` : `${prefix}${openQuote ?? ''}${t('[redacted]')}`)
	// Con il separatore che ogni formato ha sempre: senza, parole come «ghostscript» o «skyscrapers» sparirebbero.
	.replace(/\b(?:(?:sk|pk)[-_]|xox[bap]-|(?:gh[pousr]|github_pat)_)[A-Za-z0-9][-_A-Za-z0-9]{7,}|\bAIza[-_A-Za-z0-9]{8,}/g, t('[redacted]')),
	BEARER), BASIC);
// Se l'oscuramento fallisse (per esempio una regex che esaurisce lo stack su un testo enorme) non esce niente: né il testo
// in chiaro né un'eccezione nel gestore dello stdout, che lascerebbe la CLI senza chi la ferma.
const redactSecrets = (text: string) => { try { return redactAll(text); } catch { return t('[redacted]'); } };

// Riga breve e senza segreti che spiega perché la CLI è fallita (quota, login, modello non valido...).
// Ordine: il messaggio di un turno fallito (codex turn.failed), poi stderr, poi l'ultimo errore JSON di stdout, poi
// l'ultima riga di stdout che non sia JSON, se spiega la causa (altra senza login scrive lì «Not logged in»): non si cerca
// nel resto della risposta, dove una frase con «error» o «invalid» non è la causa. Vale anche per le CLI JSON, dove una
// riga non JSON è un messaggio della CLI e non testo del modello.
// `json` sono gli errori degli eventi JSON di stdout: chi li ha già letti li passa, e per le CLI a testo è vuoto (una riga
// JSON dentro la risposta non è la causa).
export const describeCliFailure = (agent: string, stderr: string, stdout = '', json = jsonFailure(stdout)): string => {
	const generic = t("CLI {0} exited with an error. Check login and model in your terminal.", agent);
	// Si oscura il testo intero prima di dividerlo in righe: un valore tra virgolette su più righe sparisce tutto.
	const plain = (text: string) => redactSecrets(stripAnsi(text)).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	// Le righe di stack («at funzione (file:riga)») non sono la causa anche se contengono «Error».
	const useful = (l: string) => !/^at\s/.test(l) && /error|quota|login|logged|auth|api key|unauthori[sz]ed|not found|invalid|limit/i.test(l);
	// L'ultima riga di stdout si calcola solo se serve: oscurare e dividere una risposta lunga ha un costo.
	const lastLine = () => { const last = plain(stdout).filter(l => !l.startsWith('{')).pop(); return last && useful(last) ? last : undefined; };
	// Di stderr vale l'ultima riga utile: le prime sono spesso tentativi ripetuti, la causa finale viene dopo.
	const line = json.failedMessage || plain(stderr).filter(useful).pop() || json.message || lastLine();
	if (!line) return generic;
	// Già oscurata; si ripete per sicurezza prima di tagliare.
	const safe = redactSecrets(line).slice(0, 240);
	return t("CLI {0} exited with an error: {1}", agent, safe);
};

export async function runCliAgent({ agent, model, prompt, cwd: workspaceFolder, onText, signal, command, timeoutMs = 600_000, write = false }: {
	agent: CliAgentName; model?: string; prompt: string; cwd?: string;
	onText: (text: string) => void; signal?: AbortSignal; command?: string; timeoutMs?: number; write?: boolean;
}): Promise<string> {
	if (!isCliAgentName(agent)) throw new Error(t("Unknown CLI AI."));
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error(t("Invalid CLI timeout."));
	if (prompt.includes('\0') || model?.includes('\0') || model?.startsWith('-')) throw new Error(t("Invalid CLI prompt or model."));
	// Senza workspace il ripiego nella home resta sempre in sola lettura.
	write = write && !!workspaceFolder;
	// Kimi resta in sola lettura: il suo profilo elenca gli strumenti ma non ha un limite verificato alla cartella di lavoro.
	// Devin invece è stato provato (3000.11.234): con accept-edits scrive nella cartella e rifiuta, senza conferma interattiva,
	// i percorsi assoluti esterni, quelli con ".." e quelli che passano da una giunzione.
	if (agent === 'kimi') write = false;
	const cwd = workspaceFolder ?? homedir();
	const aborted = () => new Error(t("CLI request canceled."));
	if (signal?.aborted) throw aborted();
	const executable = await resolveCliCommand(command?.trim() || CLI_AGENTS[agent].command);
	const env: NodeJS.ProcessEnv = { ...process.env, KIMI_CODE_NO_AUTO_UPDATE: '1' };
	// Solo se manca un node di sistema si usa l'eseguibile dell'app (Electron), che per fare da Node vuole questa variabile.
	if (executable.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
	let profileDir: string | undefined;
	try {
		let profile: string | undefined;
		if (agent === 'kimi' || agent === 'devin') {
			profileDir = await mkdtemp(join(tmpdir(), 'vox-cli-'));
			profile = join(profileDir, agent === 'kimi' ? 'agent.md' : 'permissions.json');
			await writeFile(profile, agent === 'kimi'
				? `---\nname: vox\ndescription: Assistente Vox con strumenti limitati\ntools: Read, Glob, Grep${write ? ', Write, Edit' : ''}\n---\nOpera solo nella cartella di lavoro. Non aprire segreti o credenziali. Non eseguire comandi.\n`
				: JSON.stringify({ shell: { setup_complete: true }, permissions: { deny: write ? ['exec'] : ['write', 'edit', 'notebook_edit', 'Write(/**)', 'exec'] }, version: 1 }), 'utf8');
		}
		if (agent === 'opencode') {
			Object.assign(env, {
				OPENCODE_CONFIG_CONTENT: JSON.stringify({ autoupdate: false, share: 'disabled', agent: { vox: { description: 'Vox', mode: 'primary', permission: { '*': 'deny', read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' }, glob: 'allow', grep: 'allow', list: 'allow', ...(write ? { edit: 'allow', write: 'allow' } : {}) } } } }),
				OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_ALTRA_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_SHARE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
			});
		}
		const policy = `Opera solo nella cartella ${cwd}. Non aprire file .env, chiavi private o credenziali. Non usare strumenti MCP o web. ${write ? 'Modifica file solo nella cartella di lavoro.' : 'Leggi soltanto: non modificare file.'} Non eseguire comandi di terminale. Usa i tuoi strumenti; rispondi con testo, senza chiamate a strumenti Vox.\n\n`;
		const fullPrompt = policy + (agent === 'agy' ? 'Never run terminal commands: use only your file viewing, directory listing and search tools.\n\n' : '') + prompt;
		const longPrompt = fullPrompt.length > 12000;
		const stdin = longPrompt && (agent === 'codex' || agent === 'altra');
		let promptFile: string | undefined;
		if (longPrompt && agent === 'opencode') {
			profileDir = await mkdtemp(join(tmpdir(), 'vox-cli-'));
			promptFile = join(profileDir, 'prompt.md');
			await writeFile(promptFile, fullPrompt, { encoding: 'utf8', mode: 0o600 });
		}
		const args = [...executable.args, ...CLI_AGENTS[agent].buildArgs(fullPrompt, { model, cwd, write, profile, stdin, promptFile })];
		// Margine per quoting, percorso eseguibile e terminatore rispetto al limite CreateProcess.
		const commandLength = executable.command.length + args.reduce((length, arg) => length + arg.length + (arg.match(/[\\"]/g)?.length ?? 0) + 3, 1);
		if (commandLength > 30000) throw new Error(t("CLI prompt or arguments too long for {0} (Windows limit). Reduce history or choose a CLI with stdin/file input.", agent));
		if (signal?.aborted) throw aborted();
		return await new Promise<string>((resolveAnswer, reject) => {
			const child = spawn(executable.command, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
			// stdout resta grezzo. Per le CLI a testo il testo si ricava pulendo le sequenze ANSI sull'intero stdout, così una
			// sequenza spezzata fra due chunk si riconosce intera; una CSI ancora a metà in fondo non si mostra.
			let stdout = '', outputLength = 0, finished = false;
			const text = () => stripAnsi(stdout.replace(ANSI_TAIL, ''));
			const structured = agent === 'codex' || agent === 'opencode' || agent === 'kimi' || agent === 'agy';
			let stopError: Error | undefined;
			let shownTimer: ReturnType<typeof setTimeout> | undefined, shownAt = 0, shown = '';
			const show = (update: string) => { if (update !== shown) { shown = update; onText(update); } };
			// Ogni aggiornamento di una CLI a testo è già oscurato: allo Stop la chat salva l'ultimo ricevuto (quelli dopo si
			// perdono). Durante lo streaming manca l'ultima parola, che può essere un token o il nome di una chiave spezzati
			// fra due chunk: si vede con il chunk dopo. Oscurare un testo grande nel processo principale costa, quindi al
			// massimo ogni 100 ms, e ogni 500 ms oltre 256 KiB. La risposta finale, intera e non oscurata come oggi, arriva
			// solo con il messaggio finale (onFinalMessage), non come aggiornamento.
			// L'ultima parola si trattiene intera, anche lunghissima: tagliata a metà ne resterebbe visibile l'inizio («ghp_AB»),
			// troppo corto perché l'oscuramento lo riconosca. La ricerca all'indietro costa quanto la parola: si confrontano i
			// codici, e /\s/ solo oltre U+009F (16 MiB senza spazi: circa 35 ms invece di 230; stesso esito di /\s/ ovunque).
			const space = (code: number) => code === 32 || (code >= 9 && code <= 13) || (code > 159 && /\s/.test(String.fromCharCode(code)));
			const partial = () => {
				const current = text();
				let end = current.length;
				while (end > 0 && !space(current.charCodeAt(end - 1))) end--;
				return redactSecrets(current.slice(0, end)).trim();
			};
			// Costo dell'ultimo aggiornamento: il prossimo parte almeno 5 volte tanto dopo l'inizio di questo, così il processo
			// principale non passa più di un quinto del tempo a pulire e oscurare (16 MiB costano qualche centinaio di ms).
			let shownCost = 0;
			const showPartial = () => {
				shownTimer = undefined;
				if (finished || stopError) return;
				shownAt = Date.now();
				show(partial());
				shownCost = Date.now() - shownAt;
			};
			const finish = (error?: Error, answer?: string) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				clearTimeout(shownTimer);
				signal?.removeEventListener('abort', abort);
				if (error) reject(error); else resolveAnswer(answer!);
			};
			const stop = (error: Error) => {
				if (finished || stopError) return;
				stopError = error;
				// Timeout e risposta troppo grande: resta in chat il testo arrivato fin qui, oscurato e ancora senza l'ultima
				// parola (la CLI si ferma: un token a metà, troppo corto per riconoscerlo, non si completerebbe più). Con lo Stop
				// dell'utente la chat ha già salvato l'ultimo aggiornamento e questo si perde.
				clearTimeout(shownTimer);
				if (!structured && stdout) show(partial());
				if (!child.pid) { finish(error); return; }
				if (process.platform === 'win32') {
					execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, killError => {
						const result = killError ? new Error(t("{0} Unable to terminate the process tree: check taskkill permissions.", error.message)) : error;
						if (child.exitCode !== null || child.signalCode !== null) { finish(result); return; }
						child.once('close', () => finish(result));
						child.kill();
					});
				} else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
			};
			const abort = () => stop(aborted());
			const timer = setTimeout(() => stop(new Error(t("CLI timeout exceeded."))), timeoutMs);
			signal?.addEventListener('abort', abort, { once: true });
			child.stdout!.setEncoding('utf8');
			child.stdout!.on('data', (chunk: string) => {
				if (finished || stopError) return;
				outputLength += chunk.length;
				if (outputLength > 16 * 1024 * 1024) { stop(new Error(t("CLI response too large."))); return; }
				stdout += chunk;
				// Le CLI JSON mostrano solo il risultato finale: i passi intermedi possono contenere tool.
				if (!structured && !shownTimer) shownTimer = setTimeout(showPartial, Math.max(0, shownAt + Math.max(stdout.length > 256 * 1024 ? 500 : 100, 5 * shownCost) - Date.now()));
			});
			// stderr serve solo a spiegare l'errore (quota, login, modello) e si oscura per intero prima dell'uso: un taglio
			// potrebbe lasciare un pezzo di valore senza il nome della chiave che lo fa oscurare. Oltre 1 MiB non si conserva
			// e non si usa per la diagnosi: la causa si cerca negli altri canali o resta il messaggio generico.
			let stderrAll = '', stderrOverflow = false;
			child.stderr!.setEncoding('utf8');
			child.stderr!.on('data', (chunk: string) => {
				if (stderrOverflow) return;
				stderrAll += chunk;
				if (stderrAll.length > 1024 * 1024) { stderrAll = ''; stderrOverflow = true; }
			});
			child.on('error', () => finish(new Error(t("Unable to start CLI. Check path and installation."))));
			child.on('close', code => {
				if (finished) return;
				if (stopError) { if (process.platform !== 'win32') finish(stopError); return; }
				if (code !== 0) {
					// Il testo già mostrato da una CLI a testo resta nella chat come risposta: se la CLI fallisce (spesso scrive
					// lì la causa), si sostituisce con la versione intera oscurata, così nella cronologia non restano segreti.
					if (!structured && stdout) show(redactSecrets(text().trim()));
					finish(new Error(describeCliFailure(agent, stderrAll, stdout, structured ? jsonFailure(stdout) : NO_JSON_FAILURE))); return;
				}
				// Gli eventi JSON si leggono una volta sola, per la risposta e per gli errori.
				const list = structured ? events(stdout) : undefined;
				// Anche il testo estratto dagli eventi JSON si pulisce dall'ANSI: un \u001b nel JSON è un ESC vero in chat.
				const answer = list ? stripAnsi(CLI_AGENTS[agent].parseOutput(stdout, list)).trim() : text().trim();
				const failure = list ? jsonFailure(list) : NO_JSON_FAILURE;
				// Un turno fallito (turn.failed) è un errore anche con codice 0 e una risposta parziale.
				if (failure.failed || (!answer && failure.message)) { finish(new Error(describeCliFailure(agent, stderrAll, stdout, failure))); return; }
				if (!answer) { finish(new Error(t("The CLI returned no text response."))); return; }
				// Le CLI JSON non hanno aggiornamenti intermedi: la risposta (già estratta dagli eventi) si mostra qui.
				if (structured) onText(answer);
				finish(undefined, answer);
			});
			if (stdin) {
				child.stdin!.on('error', () => stop(new Error(t("Unable to send prompt to CLI via stdin."))));
				child.stdin!.end(fullPrompt, 'utf8');
			}
			if (signal?.aborted) abort();
		});
	} finally {
		if (profileDir) await rm(profileDir, { recursive: true, force: true });
	}
}
