/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { t } from '../../common/voxI18n.js';
import { spawn, execFile } from 'node:child_process';
import { access, readFile, readdir, mkdtemp, open, realpath, stat, writeFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { constants as fsConstants } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

// Variante della CLI riconosciuta dai file installati (detectCliVariant): OpenCode 2.x (@opencode/cli) o la vecchia kimi-cli
// in Python. Senza variante valgono i flag di opencode-ai 1.x e di Kimi Code.
export type CliVariant = 'opencode2' | 'kimiPython';
type AgentOptions = { model?: string; cwd: string; write?: boolean; profile?: string; stdin?: boolean; promptFile?: string; variant?: CliVariant };
// `parseOutput` riceve anche gli eventi JSON già letti da stdout, se chi chiama li ha (così stdout si analizza una volta).
type CliAgent = { command: string; buildArgs: (prompt: string, options: AgentOptions) => string[]; parseOutput: (stdout: string, list?: any[]) => string };
const modelArgs = (model?: string, flag = '--model') => model ? [flag, model] : [];
// Sequenze ANSI: CSI a 7 bit (ESC [) e a 8 bit (U+009B); le stringhe di controllo OSC (ESC ] o U+009D, per esempio i
// collegamenti dei terminali), DCS (ESC P o U+0090), SOS (ESC X o U+0098), PM (ESC ^ o U+009E) e APC (ESC _ o U+009F);
// le altre sequenze ESC: con byte intermedi (ESC ( B, che «tput sgr0» scrive di continuo) e di un carattere solo
// (ESC 7, ESC =, ESC M, ESC \, ESC c...).
// Come in un terminale, il corpo di una stringa di controllo non si vede mai: finisce al terminatore (BEL, ESC \ o U+009C),
// alla sequenza dopo (ESC o un'altra apertura a 8 bit, CSI U+009B compresa) oppure alla fine del testo, anche se è lunghissimo; così una
// stringa fra «pass» e «word» non impedisce l'oscuramento di «password». Il corpo esclude i caratteri che aprono o
// chiudono una sequenza e una delle uscite riesce sempre: la ricerca resta lineare.
// Un ESC seguito da una minuscola che non sia «c» non è una sequenza usata dalle CLI: si toglie solo l'ESC, così «pass»,
// ESC e «word» restano «password» e il valore si oscura (un terminale ne nasconderebbe anche la «w»).
// `ANSI_TAIL` è una sequenza ancora a metà in fondo al testo o a una riga: una CSI o un ESC con i soli byte intermedi (o
// da solo), seguiti dalla fine del testo o da un a capo (stderr finisce quasi sempre con un a capo).
// U+009B vale come ESC [ anche se è seguito da «[». Dopo si tolgono gli ESC e i controlli C1 (U+0080-U+009F) rimasti fuori
// da una sequenza: non sono mai testo e, lasciati dentro un nome di chiave, ne impedirebbero l'oscuramento.
const ANSI = /(?:\x1b\[|\x9b\[?)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x90\x98\x9b-\x9f]*(?:\x07|\x1b\\|\x9c|(?=[\x1b\x90\x98\x9b\x9d-\x9f])|$)|\x1b[ -/]+[0-~]|\x1b[0-_c]/g;
const ANSI_TAIL = /(?:\x1b\[|\x9b\[?)[0-?]*[ -/]*(?=\r?\n|$)|\x1b[ -/]*(?=\r?\n|$)/g;
const stripAnsi = (text: string) => text.replace(ANSI, '').replace(/[\x1b\x80-\x9f]/g, '');
const clean = (stdout: string) => stripAnsi(stdout).trim();
// Testo estratto da un evento JSON: senza ANSI, anche una sequenza rimasta a metà in fondo, prima di vedere se è vuoto (un
// evento fatto solo di colori non sostituisce la risposta di prima).
const eventText = (text: unknown) => typeof text === 'string' ? stripAnsi(text.replace(ANSI_TAIL, '')).trim() : '';
const events = (stdout: string): any[] => stdout.split('\n').flatMap(line => {
	try { const event = JSON.parse(line); return event && typeof event === 'object' && !Array.isArray(event) ? [event] : []; } catch { return []; }
});

const codexAnswer = (stdout: string, list = events(stdout)) => {
	let last = '';
	for (const event of list) {
		const text = event.type === 'item.completed' && event.item?.type === 'agent_message' ? eventText(event.item.text) : '';
		if (text) last = text;
	}
	return last;
};

// Conserva solo il testo dell'ultimo passo, senza mostrare tool o ragionamento.
const opencodeAnswer = (stdout: string, list = events(stdout)) => {
	let step: string[] = [], last: string[] = [];
	for (const event of list) {
		if (event.type === 'step_start') step = [];
		// Solo testo vero: un evento JSON valido ma con un altro tipo non deve far fallire la lettura.
		else if (event.type === 'text') { const text = eventText(event.part?.text); if (text) { step.push(text); last = step; } }
	}
	return last.join('\n\n');
};
// Come il filtro della documentazione di kimi (role assistant, content presente, nessun tool_calls): il testo che
// accompagna una chiamata a strumento è un passo intermedio, non la risposta.
const kimiAnswer = (stdout: string, list = events(stdout)) => {
	let last = '';
	for (const event of list) {
		const text = event?.role === 'assistant' && !(Array.isArray(event.tool_calls) && event.tool_calls.length) ? eventText(event.content) : '';
		if (text) last = text;
	}
	return last;
};
// Si uniscono i text_delta dell'ultimo tratto di risposta dopo l'ultimo strumento (step_type «tool» o, in alcune
// versioni, «tool_call»). Se non ce ne sono, vale la risposta dell'evento finale `result` (`result.response`).
const agyAnswer = (stdout: string, list = events(stdout)) => {
	let answer = '', result = '';
	for (const event of list) {
		const step = event.step_update;
		if (step?.step_type === 'tool' || step?.step_type === 'tool_call') answer = '';
		else if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') answer += step.text_delta;
		else if (typeof event.result?.response === 'string') result = event.result.response;
	}
	return eventText(answer) || eventText(result);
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
		// 2.x (@opencode/cli) non ha --pure né --dir: la cartella è PWD (la imposta runCliAgent) e --standalone avvia un server
		// privato che eredita l'ambiente con la configurazione di Vox, invece di usare il servizio in background già avviato.
		buildArgs: (prompt, { model, cwd, promptFile, variant }) => ['run', ...(variant === 'opencode2' ? ['--standalone'] : ['--pure']), '--format', 'json', '--agent', 'vox', ...(variant === 'opencode2' ? [] : ['--dir', cwd]), ...modelArgs(model, '-m'), ...(promptFile ? ['-f', promptFile] : []), '--', promptFile ? 'Segui le istruzioni allegate.' : prompt],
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

// Cerca il comando nelle cartelle del PATH, come where.exe e which ma senza avviare processi. where.exe scrive i percorsi
// nella code page OEM della console, non in UTF-8: un percorso con lettere accentate (C:\Users\Niccolò\AppData\...)
// arriverebbe rovinato e la CLI risulterebbe non trovata; inoltre where.exe cerca prima nella cartella corrente.
// Le cartelle relative del PATH si ignorano. Su Windows si provano il nome e le estensioni di PATHEXT (come where.exe,
// che elenca anche il file senza estensione: il chiamante lo scarta), sugli altri sistemi solo i file eseguibili.
// Oltre 5 secondi (per esempio una cartella di rete irraggiungibile nel PATH) la ricerca si chiude con i file già
// trovati nelle altre cartelle, nell'ordine del PATH: una cartella che non risponde non nasconde le CLI delle altre.
// Le estensioni di PATHEXT sono scritte in maiuscolo (.EXE) e i file quasi sempre in minuscolo (node.exe): si usano in
// minuscolo, così il percorso trovato ha il nome che il file ha di solito sul disco, come lo scriveva where.exe.
const WHERE_TIMEOUT_MS = 5000;
const where = (command: string): Promise<string[]> => {
	if (!command || /[\\/]/.test(command)) return Promise.resolve([]);
	const windows = process.platform === 'win32';
	const extensions = windows ? ['', ...new Set((process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim().toLowerCase()).filter(ext => /^\.[^.\\/]+$/.test(ext)))] : [''];
	const dirs = [...new Set((process.env.PATH || '').split(delimiter).map(dir => dir.trim().replace(/^"(.*)"$/, '$1')).filter(dir => dir && isAbsolute(dir)))];
	const usable = async (file: string) => {
		try {
			if ((await stat(file)).isDirectory()) return false;
			if (!windows) await access(file, fsConstants.X_OK);
			return true;
		}
		// Gli alias di esecuzione di Windows (WindowsApps) possono non dare stat: basta che il file sia accessibile.
		catch { if (!windows) return false; try { await access(file); return true; } catch { return false; } }
	};
	const files = dirs.flatMap(dir => extensions.map(ext => join(dir, command + ext)));
	const found: (string | undefined)[] = new Array(files.length);
	const list = () => found.filter((file): file is string => !!file);
	const search = Promise.all(files.map(async (file, index) => { if (await usable(file)) found[index] = file; })).then(list);
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([search, new Promise<string[]>(resolvePartial => { timer = setTimeout(() => resolvePartial(list()), WHERE_TIMEOUT_MS); })]).finally(() => clearTimeout(timer));
};

// Cartelle in cui gli installer ufficiali mettono le CLI su Windows, anche quando non le aggiungono al PATH (devin con
// static.devin.ai/cli/setup.ps1) o quando Vox è partito prima che il PATH cambiasse: si guardano solo se il PATH non
// trova il comando. «*» è una cartella o un nome che cambia con la versione: vale la più recente per nome.
const KNOWN_CLI_PATHS: Record<string, string[][]> = {
	codex: [['LOCALAPPDATA', 'OpenAI', 'Codex', 'bin', '*', 'codex.exe'], ['LOCALAPPDATA', 'Microsoft', 'WinGet', 'Packages', 'OpenAI.Codex_*', 'codex-*-pc-windows-msvc.exe']],
	agy: [['LOCALAPPDATA', 'agy', 'bin', 'agy.exe'], ['LOCALAPPDATA', 'Microsoft', 'WinGet', 'Packages', 'Google.AntigravityCLI_*', 'agy.exe']],
	devin: [['LOCALAPPDATA', 'devin', 'cli', 'bin', 'devin.exe']],
	copilot: [['LOCALAPPDATA', 'Microsoft', 'WinGet', 'Packages', 'GitHub.Copilot_*', 'copilot.exe'], ['LOCALAPPDATA', 'GitHubCopilotCLI', 'copilot.exe']],
	opencode: [['LOCALAPPDATA', 'Microsoft', 'WinGet', 'Packages', 'SST.opencode_*', 'opencode.exe']],
	kimi: [['HOME', '.kimi-code', 'bin', 'kimi.exe']],
	altra: [['HOME', '.local', 'bin', 'altra.exe']],
};
const knownCliPaths = async (command: string): Promise<string[]> => {
	if (process.platform !== 'win32' || !Object.prototype.hasOwnProperty.call(KNOWN_CLI_PATHS, command)) return [];
	const bases: Record<string, string | undefined> = { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA, HOME: homedir() };
	// Gli shim npm globali stanno in %APPDATA%\npm.
	const patterns = [...KNOWN_CLI_PATHS[command], ['APPDATA', 'npm', `${command}.cmd`]];
	const found: string[] = [];
	for (const [base, ...parts] of patterns) {
		let paths = bases[base] && isAbsolute(bases[base]!) ? [bases[base]!] : [];
		for (const part of parts) {
			if (!part.includes('*')) { paths = paths.map(path => join(path, part)); continue; }
			const name = new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
			paths = (await Promise.all(paths.map(async path => (await readdir(path).catch(() => [] as string[]))
				.filter(entry => name.test(entry)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(entry => join(path, entry))))).flat();
		}
		for (const path of paths) if (await nonEmptyFile(path)) found.push(path);
	}
	return found;
};

// Righe di uno shim batch con la loro raggiungibilità e i comandi che cmd esegue davvero (regole provate su cmd.exe). Una
// riga che finisce con un ^ continua sulla successiva, che le si attacca: il ^ fa da escape al suo primo carattere (con
// «echo a ^» e poi « & b», b parte; con «echo a ^» e poi «& b» la & è un carattere). Non continua se dopo il ^ ci sono
// spazi, con «^^» (un ^ letterale), fra virgolette, dopo una virgoletta letterale («echo ^"ok"» finisce con una
// virgoletta) o in una riga con un REM (anche dopo & o dopo «) ELSE»), mentre un «::» continua: la riga dopo fa parte
// del commento. Dopo un EXIT o un
// GOTO incondizionati (a inizio riga o dopo un «&» semplice, fuori da parentesi e da un IF o un FOR) le righe non si
// raggiungono fino a un'etichetta («:nome») a cui salta un GOTO o un CALL di una riga raggiungibile: un'etichetta che
// nessuno chiama, o chiamata solo da un commento o da codice morto, resta irraggiungibile. Un salto all'indietro rende
// raggiungibile un'etichetta già passata: si ripete la lettura finché i salti trovati non cambiano (crescono soltanto,
// quindi le letture sono al massimo una per etichetta). `top` dice se la riga comincia fuori da blocchi tra parentesi
// (IF ... ( ... )) e non è il seguito di una riga continuata; `commands` sono i comandi della riga, con il seguito
// attaccato (le righe del seguito non ne hanno: i loro comandi stanno nella riga che continua).
// Lo shim npm vero ha «GOTO start», «:find_dp0» (chiamata da «CALL :find_dp0»), «EXIT /b», «:start» e poi l'avvio, che
// resta raggiungibile; l'ultima riga è «endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"
// "%dp0%\...\cli.js" %*»: il GOTO verso un'etichetta che non c'è fallisce, cmd esegue il resto della riga e poi chiude lo
// shim.
// Nel dubbio una riga resta raggiungibile: una riga di avvio in più rende lo shim ambiguo e lo fa rifiutare, mentre una
// riga creduta irraggiungibile a torto farebbe scegliere un altro avvio.
type ShimLine = { line: string; reachable: boolean; top: boolean; commands: ShimCommand[] };
// Condizione di un IF, con il testo tra virgolette già ridotto a x: IF [/I] [NOT] EXIST x, DEFINED x, ERRORLEVEL n,
// a==b, a EQU b... Gli operandi non comprendono separatori («IF 1==1 echo a&b»: la condizione è «1==1»).
const IF_PREFIX = /^if\s+(?:\/i\s+)?(?:not\s+)?(?:(?:exist|defined|errorlevel|cmdextversion)\s+[^\s&|()]+|[^\s&|()]+?\s*==\s*[^\s&|()]+|[^\s&|()]+\s+(?:equ|neq|lss|leq|gtr|geq)\s+[^\s&|()]+)\s*/i;
// Intestazione di un FOR fino a DO, con la lista fra parentesi («FOR %%a IN (x y) DO»), che non è un blocco.
const FOR_PREFIX = /^for\s+(?:\/[a-z]\s+(?:"[^"]*"\s+|[^\s"%&|()]+\s+)?)*%%?~?[a-z]\s+in\s*\([^)]*\)\s*do\b\s*/i;
// La riga con la stessa lunghezza ma senza ciò che non è sintassi: il testo fra virgolette diventa «x» (le virgolette
// restano) e così un carattere preceduto da ^ insieme al ^ («^&» è una «&» letterale, non un separatore).
const plainShimLine = (line: string) => line.replace(/"[^"]*"?|\^[\s\S]?/g, text => text[0] !== '"' ? 'x'.repeat(text.length)
	: text.length > 1 && text.endsWith('"') ? `"${'x'.repeat(text.length - 2)}"` : `"${'x'.repeat(text.length - 1)}`);
// Un ^ da solo proprio in fondo alla riga, fuori dalle virgolette. Si legge come cmd, da sinistra, virgolette e ^ insieme:
// «^"» è una virgoletta letterale che non apre un testo fra virgolette (con «echo ^"ok"» la riga finisce con una
// virgoletta, non con un ^), «^^» è un ^ letterale e un ^ fra virgolette è un carattere qualsiasi.
const endsWithCaret = (line: string) => { const tokens = line.match(/"[^"]*"?|\^[\s\S]?|[^"^]+/g); return !!tokens && tokens[tokens.length - 1] === '^'; };
const SHIM_LABEL = /^\s*:([^\s:&|()<>^"]+)/;
// Un comando di uno shim: `separator` è quello che lo precede; `conditional` dice che dipende da un IF o da un FOR, che
// segue una parentesi o che sta in un blocco: per prudenza non chiude mai il flusso né la riga.
type ShimCommand = { command: string; separator: string; conditional: boolean };
// Comandi di una riga, come li esegue cmd:
// - si separano con &, &&, || e |, non fra virgolette o dopo ^;
// - un comando comincia dopo «@», la condizione di un IF, l'intestazione di un FOR ed ELSE, che si tolgono. Il corpo di un
//   IF senza parentesi arriva a fine riga, anche oltre & («IF 1==0 echo a & exit /b» non esce): tutto ciò che segue resta
//   condizionale, e così ciò che sta in un blocco («exit /b) else (...)» esegue l'ELSE);
// - una parentesi aperta è un blocco solo dove comincia un comando, e una chiusa solo dentro un blocco: in «echo (testo)»
//   sono caratteri qualsiasi. `depth` è la profondità dei blocchi all'inizio della riga, e la funzione dà quella alla fine;
// - un REM o un «:» in mezzo alla riga ne fanno commento il resto, anche una «)» («rem nota )» non chiude il blocco);
//   `rem` dice se la riga ha un REM;
// - con `cut`, dopo un EXIT, un GOTO :EOF o un GOTO verso un'etichetta di `labels` eseguiti comunque (a inizio riga o
//   dopo un & semplice, non condizionali) il resto della riga non parte. Un GOTO verso un'etichetta che non c'è fallisce:
//   il resto della riga parte (il trucco dello shim npm, con «|| title ...»), poi lo shim finisce. Le parentesi del resto
//   contano comunque: cmd legge la riga intera prima di eseguirla, quindi `depth` non dipende da `cut`.
const shimCommands = (line: string, depth: number, labels: ReadonlySet<string>, cut = true): { commands: ShimCommand[]; depth: number; rem: boolean } => {
	const plain = plainShimLine(line), commands: ShimCommand[] = [], separators = /&&|\|\||[&|)]/g;
	let position = 0, separator = '', conditional = depth > 0, stopped = false;
	for (; ;) {
		let offset = position;
		for (let previous = -1; previous !== offset;) {
			previous = offset;
			const rest = plain.slice(offset);
			const prefix = rest.match(/^[\s@]+/)?.[0] ?? rest.match(IF_PREFIX)?.[0] ?? rest.match(FOR_PREFIX)?.[0] ?? rest.match(/^else\b\s*/i)?.[0];
			if (prefix) { offset += prefix.length; if (/^(?:if|for)/i.test(prefix)) conditional = true; }
		}
		if (plain[offset] === '(') { depth++; conditional = true; separator = '('; position = offset + 1; continue; }
		separators.lastIndex = offset;
		let match: RegExpExecArray | null;
		while ((match = separators.exec(plain)) && match[0] === ')' && depth === 0) { /* Fuori da un blocco ) è un carattere. */ }
		const command = line.slice(offset, match ? match.index : plain.length).trim();
		// «rem» seguito da «.», «\», «/» o «:» non è un commento (provato su cmd.exe: «rem\..\x.exe» avvia x.exe, e
		// dopo «rem.» un & esegue il comando che segue): resta un comando come gli altri, da giudicare.
		if (/^rem(?![.\\/:])\b/i.test(command)) return { commands, depth, rem: true };
		if (command.startsWith(':')) return { commands, depth, rem: false };
		if (/^for\b/i.test(command)) conditional = true;
		if (command && !stopped) commands.push({ command, separator, conditional });
		const target = command.match(/^goto\s+:?([^\s:&|()<>^"]+)/i)?.[1]?.toLowerCase();
		const leaves = /^exit\b/i.test(command) || /^goto\s+:eof(?:\s|$)/i.test(command) || (!!target && labels.has(target));
		if (cut && leaves && !conditional && (separator === '' || separator === '&')) stopped = true;
		if (!match) return { commands, depth, rem: false };
		separator = match[0];
		if (separator === ')') { depth--; conditional = true; }
		position = match.index + separator.length;
	}
};
// Salti di una riga: un GOTO (etichetta con o senza «:») o un CALL :etichetta solo dove sono un comando; non dentro un
// echo né fra virgolette. Un CALL senza «:» avvia un altro programma, non un'etichetta; GOTO :EOF va alla fine dello shim.
const jumpsOf = (commands: ShimCommand[]) => commands.flatMap(({ command }) => {
	const target = /^goto\s+:eof(?:\s|$)/i.test(command) ? undefined : command.match(/^(?:goto\s+:?|call\s+:)([^\s:&|()<>^"]+)/i)?.[1];
	return target ? [target.toLowerCase()] : [];
});
// Una riga che chiude il flusso: un EXIT o un GOTO a inizio riga o dopo un «&» semplice (che li esegue comunque), non
// dopo && o || (condizionali) e non dentro un IF, un FOR o un blocco. Vale anche per un GOTO verso un'etichetta che non
// c'è: dopo quella riga lo shim finisce.
const endsFlow = (commands: ShimCommand[]) => commands.some(({ command, separator, conditional }) =>
	!conditional && (separator === '' || separator === '&') && /^(?:exit|goto)\b/i.test(command));
// Limiti di uno shim che si legge: gli shim veri sono di poche centinaia di byte, con due etichette e nessuna riga
// continuata. Oltre i limiti lo shim si rifiuta, così un file anomalo nel PATH non blocca a lungo il processo principale
// (ogni riga continuata si rilegge per intero, e ogni etichetta raggiunta con un salto all'indietro rilegge lo shim).
const MAX_SHIM_BYTES = 64 * 1024, MAX_SHIM_CONTINUED = 64, MAX_SHIM_LABELS = 64;
const NO_LABELS: ReadonlySet<string> = new Set();
// Le righe logiche dello shim: ogni riga con il seguito delle righe continuate con ^ (vedi sopra), dalla riga `start`
// per `count` righe. Il REM che ferma la continuazione si cerca con la profondità dei blocchi all'inizio della riga
// («) ELSE REM nota ^» dentro un blocco è un REM, che non continua). undefined se una riga continua oltre il limite.
const logicalShimLines = (lines: string[]) => {
	const result: { start: number; count: number; text: string }[] = [];
	let depth = 0;
	for (let start = 0; start < lines.length;) {
		let text = lines[start], count = 1;
		while (start + count < lines.length && endsWithCaret(text) && !shimCommands(text, depth, NO_LABELS, false).rem) {
			if (count >= MAX_SHIM_CONTINUED) return undefined;
			text += lines[start + count++];
		}
		result.push({ start, count, text });
		depth = shimCommands(text, depth, NO_LABELS, false).depth;
		start += count;
	}
	return result;
};
const shimLines = (shim: string): ShimLine[] | undefined => {
	const lines = shim.split(/\r?\n/);
	const logical = logicalShimLines(lines);
	if (!logical) return undefined;
	// Le etichette dello shim: all'inizio di una riga logica.
	const labels = new Set(logical.flatMap(({ text }) => text.match(SHIM_LABEL)?.[1]?.toLowerCase() ?? []));
	if (labels.size > MAX_SHIM_LABELS) return undefined;
	let targets = new Set<string>();
	for (; ;) {
		const result: ShimLine[] = [];
		const jumps = new Set<string>();
		let depth = 0, reachable = true;
		for (const { start, count, text } of logical) {
			const label = text.match(SHIM_LABEL)?.[1];
			if (label) reachable ||= targets.has(label.toLowerCase());
			const top = depth === 0;
			const parsed = shimCommands(text, depth, labels);
			result.push({ line: lines[start], reachable, top, commands: parsed.commands });
			for (let next = 1; next < count; next++) result.push({ line: lines[start + next], reachable, top: false, commands: [] });
			if (reachable) for (const jump of jumpsOf(parsed.commands)) jumps.add(jump);
			if (top && endsFlow(parsed.commands)) reachable = false;
			depth = parsed.depth;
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
		const launch = reachable && top ? line.match(/^\s*(["'])%(?:dp0|~dp0)%?[/\\]+([^"'\r\n]+\.exe)\1[ \t]+%\*\s*$/i)?.[2] : undefined;
		return launch ? [launch] : [];
	});
	return found.length === 1 ? found[0] : undefined;
};

// Comando che avvia uno script JavaScript con Node (vedi resolveCliCommand): Node, opzioni facoltative, script, %*.
const JS_LAUNCH = /^(["']?)(%_prog%|%(?:dp0|~dp0)%?[/\\]+node\.exe|node(?:\.exe)?)\1((?:\s+-[^\s"'%]+)*)\s+(["'])%(?:dp0|~dp0)%?[/\\]+([^"'\r\n]+\.(?:js|cjs|mjs))\4\s+%\*$/i;
// Il node.exe accanto allo shim, come lo scrive lo shim npm.
const LOCAL_NODE = /^%(?:dp0|~dp0)%?[/\\]+node\.exe$/i;
// Un comando che può avviare Node in qualunque forma: «node», «node.exe» o «%_prog%» come parola, anche in un percorso
// («"%dp0%\node.exe"»), dopo una redirezione («2>nul node ...»), un CALL («call node ...») o un altro programma («start
// node ...»). Non conta in un ECHO, in un TITLE o in un SET (quelli che assegnano «_prog» si controllano a parte), né
// come pezzo di un nome («node_modules», «%dp0%\node\bin»).
const NODE_WORD = /(?:^|[\s"'=\\/(@&|<>,;])(?:%_prog%|node(?:\.exe)?)(?=$|[\s"'<>&|(),;=])/i;
const nodeCommand = (command: string) => !/^(?:echo|title|set)(?:[\s.:]|$)/i.test(command) && NODE_WORD.test(command);
// Le opzioni di Node che uno shim può passare: solo quelle che non caricano né eseguono altro codice prima dello script
// (non --require, --import, --loader, --eval, --env-file, --inspect...), che porterebbero fuori dal pacchetto controllato.
const SAFE_NODE_FLAG = /^--(?:no-warnings|no-deprecation|enable-source-maps|trace-warnings|trace-deprecation|throw-deprecation|expose-gc|(?:max-old-space-size|max-semi-space-size|stack-size)=\d+|disable-warning=[A-Za-z0-9_-]+|title=[A-Za-z0-9._-]+|unhandled-rejections=(?:strict|warn|none|throw|warn-with-error-code))$/;
// Cartella del pacchetto di uno script: in node_modules (lo script sotto `root\node_modules`, o `root` è quel node_modules
// per uno shim in node_modules\.bin) è la cartella del pacchetto, anche @scope\nome; altrimenti è `root`. `inside` è il
// percorso dello script relativo a `root`.
const scriptPackage = (root: string, inside: string) => {
	const parts = inside.split(/[\\/]+/);
	const inModules = parts[0].toLowerCase() === 'node_modules';
	if (!inModules && basename(root).toLowerCase() !== 'node_modules') return root;
	const base = inModules ? join(root, parts.shift()!) : root;
	const size = parts[0]?.startsWith('@') ? 2 : 1;
	return parts.length > size ? join(base, ...parts.slice(0, size)) : root;
};
// `file` sta dentro `dir` confrontando i percorsi veri (realpath).
const insideReal = async (dir: string, file: string) => {
	try {
		const [realDir, realFile] = await Promise.all([realpath(dir), realpath(file)]);
		const inside = relative(realDir, realFile);
		return !!inside && !/^\.\.(?:[\\/]|$)/.test(inside) && !isAbsolute(inside);
	} catch { return false; }
};
const isFile = (path: string) => stat(path).then(info => info.isFile(), () => false);
// Un file non vuoto: un eseguibile di 0 byte (aggiornamento interrotto) non parte e non deve nascondere un'altra copia.
const nonEmptyFile = (path: string) => stat(path).then(info => info.isFile() && info.size > 0, () => false);
// Un eseguibile del pacchetto: deve stare sotto `root`, confrontando i percorsi veri (realpath), così né un percorso che
// risale oltre ("..\..\Windows\...") né una giunzione o un collegamento verso l'esterno passano. Anche il percorso vero
// deve essere un file .exe non vuoto: non una cartella con quel nome (installazione a metà) né un collegamento verso un batch.
const packagedExe = async (root: string, binary: string): Promise<boolean> => {
	try {
		const [realRoot, realBinary] = await Promise.all([realpath(root), realpath(binary)]);
		const inside = relative(realRoot, realBinary);
		if (!inside || /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside) || !/\.exe$/i.test(realBinary)) return false;
		return await nonEmptyFile(realBinary);
	} catch { return false; }
};

// Il comando da avviare per un risultato della ricerca, o undefined se non va bene.
const cliCommandAt = async (path: string): Promise<{ command: string; args: string[] } | undefined> => {
	await access(path);
	if (/\.(cmd|bat)$/i.test(path)) {
		// Uno shim troppo grande o con righe continuate o etichette oltre i limiti (vedi MAX_SHIM_BYTES) si rifiuta.
		if ((await stat(path)).size > MAX_SHIM_BYTES) return undefined;
		const lines = shimLines(await readFile(path, 'utf8'));
		if (!lines) return undefined;
		// Il pacchetto dello shim: la sua cartella (npm globale) oppure, per uno shim in node_modules\.bin, quel node_modules.
		const shimDir = dirname(path);
		const root = basename(shimDir).toLowerCase() === '.bin' && basename(dirname(shimDir)).toLowerCase() === 'node_modules' ? dirname(shimDir) : shimDir;
		// Lo script è quello del comando che lo avvia con Node: «"%_prog%"», il node.exe accanto allo shim o «node», poi
		// eventuali opzioni di Node, il percorso dello script e %*, come comando che cmd esegue in una riga raggiungibile (lo
		// shim npm lo fa anche dentro IF ... ( ... ) o dopo «endLocal & ... &»), non in un commento, in un echo o nel seguito
		// di una riga continuata.
		const commands = lines.filter(({ reachable }) => reachable).flatMap(({ commands }) => commands.map(({ command }) => command));
		// Ogni comando che può avviare Node deve essere un avvio riconosciuto (sotto): uno con una forma diversa (un'opzione
		// con il valore a parte, «node -v», «call node ...», una redirezione davanti, un altro programma prima dello script)
		// rende lo shim inaccettabile, invece di sparire e lasciare spazio a un altro avvio.
		const nodeCommands = commands.filter(nodeCommand);
		const launches = nodeCommands.flatMap(command => {
			const match = command.match(JS_LAUNCH);
			return match ? [{ launcher: match[2], flags: match[3].trim().split(/\s+/).filter(Boolean), script: resolve(shimDir, match[5]) }] : [];
		});
		// «%_prog%» vale solo se ogni comando che lo assegna (anche con opzioni, con una redirezione davanti o dietro, con un
		// CALL) è per intero «SET "_prog=…"» o «SET _prog=…» con Node: node, node.exe o il node.exe accanto allo shim.
		const progs = commands.filter(command => /(?:^|[^a-z0-9_])_prog\s*=/i.test(command))
			.map(command => command.match(/^set\s+(?:"_prog=([^"]*)"|_prog=([^\s"&|<>()^]*))$/i)).map(match => match ? match[1] ?? match[2] : undefined);
		const progIsNode = progs.length > 0 && progs.every(prog => prog !== undefined && (/^node(?:\.exe)?$/i.test(prog) || LOCAL_NODE.test(prog)));
		// Due comandi con script od opzioni diversi rendono lo shim ambiguo, e così un'opzione di Node che carica altro codice
		// o un «%_prog%» che non è Node («SET "_prog=bun"»): lo shim si rifiuta, senza ripiegare su un eseguibile nativo.
		if (launches.length < nodeCommands.length || new Set(launches.map(({ flags, script }) => [...flags, script.toLowerCase()].join('\n'))).size > 1
			|| launches.some(({ launcher, flags }) => flags.some(flag => !SAFE_NODE_FLAG.test(flag)) || (launcher.toLowerCase() === '%_prog%' && !progIsNode))) return undefined;
		const launch = launches[0];
		const script = launch?.script;
		if (launch && script) {
			// Lo script sta nel pacchetto: il percorso scritto non risale oltre («..\..\altro.js») e il percorso vero sta in
			// quello vero del suo pacchetto. Un pacchetto installato con «npm link» è una giunzione verso la cartella di
			// sviluppo e continua a partire; un collegamento dentro il pacchetto che punta fuori no. Uno script fuori dal
			// pacchetto rende lo shim inaccettabile; solo uno script che manca (o non è un file) lascia il posto
			// all'eseguibile nativo (sotto).
			const inside = relative(root, script);
			if (!inside || /^\.\.(?:[\\/]|$)/.test(inside) || isAbsolute(inside)) return undefined;
			if (await isFile(script)) {
				if (!(await insideReal(scriptPackage(root, inside), script))) return undefined;
				// Come lo shim npm («IF EXIST "%dp0%\node.exe"»), prima il node.exe accanto allo shim, ma solo se un comando di
				// avvio lo usa (direttamente o con «SET "_prog=%dp0%\node.exe"») e con gli stessi controlli dell'eseguibile
				// nativo (sotto). Poi il primo node di sistema che sia un file non vuoto, ma non quel node.exe se i controlli lo
				// hanno scartato (la cartella dello shim npm globale è nel PATH), e solo in mancanza il runtime dell'app
				// (Electron), che può essere più vecchio di quello richiesto dalla CLI (per esempio kimi usa API di Node recenti).
				const localNode = join(shimDir, 'node.exe');
				const wantsLocalNode = launches.some(({ launcher }) => LOCAL_NODE.test(launcher) || (launcher.toLowerCase() === '%_prog%' && progs.some(prog => prog !== undefined && LOCAL_NODE.test(prog))));
				const localValid = process.platform === 'win32' && await packagedExe(shimDir, localNode);
				let node = wantsLocalNode && localValid ? localNode : undefined;
				for (const candidate of node ? [] : await where('node')) {
					if (process.platform === 'win32' && !/\.exe$/i.test(candidate)) continue;
					if (!localValid && resolve(candidate).toLowerCase() === localNode.toLowerCase()) continue;
					if (await nonEmptyFile(candidate)) { node = candidate; break; }
				}
				return { command: node ?? process.execPath, args: [...launch.flags, script] };
			}
		}
		// Shim npm che avvia un eseguibile nativo del pacchetto (per esempio altra 2.x: "%dp0%\...\altra.exe" %*):
		// si avvia direttamente l'.exe. Vale anche per uno shim che ha pure una riga JavaScript, se lo script manca o
		// sta su una riga che non si raggiunge.
		const native = nativeLaunch(lines);
		if (!native || process.platform !== 'win32') return undefined;
		const binary = resolve(shimDir, native);
		// L'eseguibile deve stare nel pacchetto. Si confrontano i percorsi veri (realpath), così né un percorso che
		// risale oltre ("..\..\Windows\...") né una giunzione verso l'esterno passano.
		return await packagedExe(root, binary) ? { command: binary, args: [] } : undefined;
	}
	if (process.platform === 'win32' && !/\.exe$/i.test(path)) return undefined;
	return await nonEmptyFile(path) ? { command: path, args: [] } : undefined;
};

// Nessuna shell: gli shim npm .cmd sono risolti al loro entry point JavaScript.
// Gli altri batch vengono rifiutati: cmd.exe non preserva in sicurezza prompt arbitrari.
export const resolveCliCommand = async (command: string): Promise<{ command: string; args: string[] }> => {
	// «Copia come percorso» di Esplora file aggiunge le virgolette: "C:\Program Files\...\codex.exe".
	command = command.trim().replace(/^"(.+)"$/, '$1').trim();
	// Prima i risultati del PATH; le cartelle di installazione note si leggono solo se nessuno di quelli va bene.
	const sources = isAbsolute(command) ? [async () => [command]] : [() => where(command), () => knownCliPaths(command)];
	const tried = new Set<string>();
	for (const source of sources) {
		for (const path of await source()) {
			const key = process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
			if (tried.has(key)) continue;
			tried.add(key);
			try {
				const found = await cliCommandAt(path);
				if (found) return found;
			} catch { /* Prova il prossimo risultato. */ }
		}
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

// Primi `limit` byte di un file regolare; su POSIX l'apertura non bloccante evita di fermarsi su una pipe.
const readHead = async (file: string, limit: number): Promise<Buffer> => {
	const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
	try {
		if (!(await handle.stat()).isFile()) return Buffer.alloc(0);
		const buffer = Buffer.alloc(limit);
		let total = 0;
		while (total < limit) {
			const { bytesRead } = await handle.read(buffer, total, limit - total, total);
			if (bytesRead === 0) break;
			total += bytesRead;
		}
		return buffer.subarray(0, total);
	} finally { await handle.close(); }
};

// Il package.json più vicino sopra il file vero del comando (bin/opencode.exe, dist/main.mjs), al massimo tre cartelle
// sopra: nome e versione del pacchetto npm a cui appartiene. Un package.json illeggibile o senza nome non identifica nulla.
const npmPackageOf = async (file: string): Promise<{ name: string; version: string } | undefined> => {
	let dir = dirname(file);
	for (let level = 0; level < 3; level++) {
		try {
			const info = JSON.parse((await readHead(join(dir, 'package.json'), 64 * 1024)).toString('utf8'));
			return typeof info?.name === 'string' && typeof info.version === 'string' ? { name: info.name, version: info.version } : undefined;
		} catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return undefined; }
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
};

// Riconosce la CLI dai file installati, senza avviarla. Si segue il percorso vero (realpath): il comando nel PATH è di
// solito un collegamento dentro node_modules (su Windows resolveCliCommand ha già risolto lo shim npm all'.exe o allo
// script). OpenCode: @opencode/cli (o un futuro opencode-ai 2.x) è la 2.x; altrimenti, anche se non si riconosce nulla
// (Homebrew, script di installazione), valgono i flag di opencode-ai 1.x. Kimi: fuori dal pacchetto npm di Kimi Code, un
// file che nei primi byte nomina «kimi_cli» (lo script Python con shebang, o il launcher .exe di pip/uv con lo script in
// coda) è la vecchia kimi-cli in Python: lo stesso controllo che fa l'installazione di Kimi Code
// (apps/kimi-code/scripts/postinstall/migrate.mjs, 4 KiB su POSIX e 256 KiB su Windows).
export const detectCliVariant = async (agent: string, executable: { command: string; args: string[] }): Promise<CliVariant | undefined> => {
	if (agent !== 'opencode' && agent !== 'kimi') return undefined;
	try {
		// Lo script è l'ultimo argomento: prima possono esserci le opzioni di Node passate dallo shim (--no-warnings).
		const file = await realpath(executable.args[executable.args.length - 1] ?? executable.command);
		const info = await npmPackageOf(file);
		if (agent === 'opencode') return info && (info.name === '@opencode/cli' || (info.name === 'opencode-ai' && Number.parseInt(info.version, 10) >= 2)) ? 'opencode2' : undefined;
		if (info?.name === '@moonshot-ai/kimi-code') return undefined;
		const head = await readHead(file, process.platform === 'win32' ? 256 * 1024 : 4096);
		return head.toString('latin1').includes('kimi_cli') ? 'kimiPython' : undefined;
	} catch { return undefined; }
};

// Errore di un flag che la CLI non conosce (effect/cli, commander, click/typer, clap): la versione installata può non
// essere quella per cui Vox costruisce gli argomenti.
const UNKNOWN_OPTION = /unrecogni[sz]ed (?:flag|option|argument)|unknown (?:option|flag|argument)|no such option|unexpected argument/i;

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
			.map(eventText).find(Boolean);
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
	// Credenziali dentro un URL (https://utente:password@proxy:8080, https://token@host, https://:chiave@host, anche con le
	// barre in escape del JSON una o più volte, https:\/\/... o https:\\/\\/...): tutta la parte prima di @ diventa
	// [oscurato] e resta lo schema. Il nome utente da solo (ssh://git@host) si oscura lo stesso: meglio un nome nascosto che
	// un token in chiaro. Come per new URL vale l'ultimo @ dell'autorità: una password con un @ non codificato
	// («https://utente:pa@ss@proxy») o un nome utente che è un indirizzo email si oscurano per intero. La ricerca resta
	// lineare senza limiti di lunghezza: la parte prima di @ non comprende «/», quindi non arriva mai allo schema dopo. Una
	// «/» non codificata chiude l'autorità di un URL, quindi una password che la contiene non è più una credenziale dell'URL.
	.replace(/\b([a-z][a-z0-9+.-]{0,30}:(?:\\*\/){2})[^\s/?#"'<>]+@/gi, (_match, scheme: string) => `${scheme}${t('[redacted]')}@`)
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
	// Senza ANSI, anche una sequenza rimasta a metà in fondo al testo o a una riga (i suoi parametri non restano nella causa).
	const plain = (text: string) => redactSecrets(stripAnsi(text.replace(ANSI_TAIL, ''))).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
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
	const variant = await detectCliVariant(agent, executable);
	// La kimi-cli in Python (archiviata) con --print approva da sola ogni strumento e aggiunge quelli di MCP e plugin a quelli
	// del profilo, che inoltre deve essere YAML: non si può limitare alla lettura, quindi non si avvia.
	if (variant === 'kimiPython') throw new Error(t("The installed kimi command is the old Python Kimi CLI (kimi-cli), which is archived and not supported: Vox cannot limit its tools. Install Kimi Code (npm install -g @moonshot-ai/kimi-code) or set the path of its kimi command in Settings."));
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
			// 2.x: regole native (l'ultima che corrisponde vale, e un divieto della configurazione non si supera con approvazioni
			// salvate né con l'hook permission.evaluate dei plugin); un'azione negata per intero toglie anche lo strumento (shell,
			// web, MCP, subagenti, Code Mode). Le letture fuori dalla cartella chiedono anche external_directory, negato da «*». Niente formattatori
			// né LSP dopo le modifiche: sono comandi esterni. OPENCODE_CONFIG_PROJECT_DISABLE ha la precedenza sull'altra
			// variabile, quindi si impostano tutte e due. La cartella di lavoro di `run` è PWD, poi la cartella corrente.
			if (variant === 'opencode2') Object.assign(env, {
				OPENCODE_CONFIG_CONTENT: JSON.stringify({ update: 'disable', share: 'disabled', formatter: false, lsp: false, agents: { vox: { description: 'Vox', mode: 'primary', permissions: [
					{ action: '*', resource: '*', effect: 'deny' },
					{ action: 'read', resource: '*', effect: 'allow' }, { action: 'read', resource: '*.env', effect: 'deny' }, { action: 'read', resource: '*.env.*', effect: 'deny' },
					{ action: 'glob', resource: '*', effect: 'allow' }, { action: 'grep', resource: '*', effect: 'allow' },
					...(write ? [{ action: 'edit', resource: '*', effect: 'allow' }] : []),
				] } } }),
				OPENCODE_CONFIG_PROJECT_DISABLE: '1', PWD: cwd,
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
		const args = [...executable.args, ...CLI_AGENTS[agent].buildArgs(fullPrompt, { model, cwd, write, profile, stdin, promptFile, variant })];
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
			let stopError: Error | undefined, stdinFailed = false;
			let shownTimer: ReturnType<typeof setTimeout> | undefined, shownAt = -Infinity, shown = '';
			let exitTimer: ReturnType<typeof setTimeout> | undefined;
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
				shownAt = performance.now();
				show(partial());
				shownCost = performance.now() - shownAt;
			};
			const finish = (error?: Error, answer?: string) => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				clearTimeout(shownTimer);
				signal?.removeEventListener('abort', abort);
				if (error) reject(error); else resolveAnswer(answer!);
			};
			const stop = (error: Error, userStop = false) => {
				if (finished || stopError) return;
				stopError = error;
				// Timeout e risposta troppo grande: resta in chat il testo arrivato fin qui, oscurato e ancora senza l'ultima
				// parola (la CLI si ferma: un token a metà, troppo corto per riconoscerlo, non si completerebbe più). Con lo Stop
				// dell'utente la chat ha già salvato l'ultimo aggiornamento: un aggiornamento nuovo si perderebbe, quindi non si
				// ripulisce il testo e la CLI si ferma subito.
				clearTimeout(shownTimer);
				if (!structured && stdout && !userStop) show(partial());
				if (!child.pid) { finish(error); return; }
				if (process.platform === 'win32') {
					execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, killError => {
						// Se la CLI è già uscita da sola, taskkill fallisce perché il processo non c'è più: non è un problema di permessi.
						const exited = child.exitCode !== null || child.signalCode !== null;
						const result = killError && !exited ? new Error(t("{0} Unable to terminate the process tree: check taskkill permissions.", error.message)) : error;
						if (exited) { finish(result); return; }
						child.once('close', () => finish(result));
						child.kill();
					});
				} else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
			};
			const abort = () => stop(aborted(), true);
			const timer = setTimeout(() => stop(new Error(t("CLI timeout exceeded."))), timeoutMs);
			signal?.addEventListener('abort', abort, { once: true });
			child.stdout!.setEncoding('utf8');
			child.stdout!.on('data', (chunk: string) => {
				if (finished || stopError) return;
				outputLength += chunk.length;
				if (outputLength > 16 * 1024 * 1024) { stop(new Error(t("CLI response too large."))); return; }
				stdout += chunk;
				// Le CLI JSON mostrano solo il risultato finale: i passi intermedi possono contenere tool.
				if (!structured && !shownTimer) shownTimer = setTimeout(showPartial, Math.max(0, shownAt + Math.max(stdout.length > 256 * 1024 ? 500 : 100, 5 * shownCost) - performance.now()));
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
			// Un discendente della CLI (un server, un processo staccato, un albero che taskkill non ha chiuso) può tenere aperti
			// stdout e stderr anche dopo l'uscita: 'close' non arriverebbe mai e la richiesta resterebbe appesa, anche dopo un
			// timeout o un annullamento. Poco dopo l'uscita si chiudono i flussi; quello che il discendente scrive dopo si perde.
			// Se i flussi si chiudono da soli ('close'), l'attesa si annulla: non resta un timer con la richiesta già finita.
			// Anche stdin: con un prompt lungo non ancora scritto per intero resterebbe aperto come gli altri due.
			child.once('exit', () => { exitTimer = setTimeout(() => { child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); }, 2000); });
			child.on('error', () => finish(new Error(t("Unable to start CLI. Check path and installation."))));
			child.on('close', code => {
				clearTimeout(exitTimer);
				if (finished) return;
				if (stopError) { if (process.platform !== 'win32') finish(stopError); return; }
				// L'errore di scrittura su stdin può arrivare dopo 'close': conta anche un prompt non scritto per intero.
				if (code !== 0 || stdinFailed || (stdin && !child.stdin!.writableFinished)) {
					if (code === 0) { finish(new Error(t("Unable to send prompt to CLI via stdin."))); return; }
					// Il testo già mostrato da una CLI a testo resta nella chat come risposta: se la CLI fallisce (spesso scrive
					// lì la causa), si sostituisce con la versione intera oscurata, così nella cronologia non restano segreti.
					if (!structured && stdout) show(redactSecrets(text().trim()));
					const described = describeCliFailure(agent, stderrAll, stdout, structured ? jsonFailure(stdout) : NO_JSON_FAILURE);
					// Un flag sconosciuto (scritto su stderr) indica una versione diversa da quella attesa: si aggiunge come procedere.
					const hint = !UNKNOWN_OPTION.test(stripAnsi(stderrAll)) ? '' : agent === 'opencode' && !variant
						? t("Vox could not recognize the installed OpenCode version and used the options of opencode-ai 1.x: if you have OpenCode 2.x, install it with npm (@opencode/cli) or set the path of the command installed by npm in Settings.")
						: t("The installed {0} may not support the options used by Vox: check its version in the CLI AI documentation.", agent);
					finish(new Error(hint ? `${described} ${hint}` : described)); return;
				}
				// Gli eventi JSON si leggono una volta sola, per la risposta e per gli errori.
				const list = structured ? events(stdout) : undefined;
				// Il testo estratto dagli eventi JSON è già senza ANSI (eventText): un \u001b nel JSON è un ESC vero in chat.
				const answer = list ? CLI_AGENTS[agent].parseOutput(stdout, list) : text().trim();
				const failure = list ? jsonFailure(list) : NO_JSON_FAILURE;
				// Un turno fallito (turn.failed) è un errore anche con codice 0 e una risposta parziale.
				if (failure.failed || (!answer && failure.message)) { finish(new Error(describeCliFailure(agent, stderrAll, stdout, failure))); return; }
				if (!answer) { finish(new Error(t("The CLI returned no text response."))); return; }
				// Le CLI JSON non hanno aggiornamenti intermedi: la risposta (già estratta dagli eventi) si mostra qui.
				if (structured) onText(answer);
				finish(undefined, answer);
			});
			if (stdin) {
				// Una CLI che esce subito (login mancante, flag sconosciuto) chiude stdin prima di leggerlo: l'EPIPE che segue non
				// deve nascondere la causa vera, che si legge all'uscita. Con codice 0 il prompt non è arrivato per intero.
				child.stdin!.on('error', () => { stdinFailed = true; });
				child.stdin!.end(fullPrompt, 'utf8');
			}
			if (signal?.aborted) abort();
		});
	} finally {
		// Su Windows un file appena scritto può restare aperto per poco (antivirus, indicizzazione, un discendente della
		// CLI): si riprova, e una pulizia non riuscita non cambia l'esito della richiesta né nasconde la risposta.
		if (profileDir) await rm(profileDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => { });
	}
}
