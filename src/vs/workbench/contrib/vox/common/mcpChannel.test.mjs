// Server MCP: il canale del processo principale (electron-main/mcpChannel.ts) provato con un server MCP vero,
// avviato in stdio come farebbe Vox, e il servizio della finestra (common/mcpService.ts) nei punti che lo usano.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const read = file => readFileSync(new URL(file, import.meta.url), 'utf8');
// Su Windows git può dare ai file i fine riga CRLF: si leggono come LF, così i controlli su più righe valgono lo stesso.
const channelSource = read('../electron-main/mcpChannel.ts').replaceAll('\r\n', '\n');
const serviceSource = read('./mcpService.ts');
const settingsSource = read('./voxSettingsService.ts');

const sdk = path => pathToFileURL(fileURLToPath(new URL(`../../../../../../node_modules/@modelcontextprotocol/sdk/dist/esm/${path}`, import.meta.url))).href;
const work = mkdtempSync(join(tmpdir(), 'vox-mcp-test-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

// Il canale senza le dipendenze di VS Code: t() in inglese e un Emitter minimo; l'SDK è quello vero.
const preamble = `
import { Client } from '${sdk('client/index.js')}';
import { StdioClientTransport } from '${sdk('client/stdio.js')}';
import { StreamableHTTPClientTransport } from '${sdk('client/streamableHttp.js')}';
import { SSEClientTransport } from '${sdk('client/sse.js')}';
const t = (s, ...p) => s.replace(/\\{(\\d+)\\}/g, (m, i) => p[+i] === undefined ? m : String(p[+i]));
class Emitter { constructor() { this.l = []; this.event = f => { this.l.push(f); return { dispose() { } }; }; } fire(e) { for (const f of this.l) f(e); } }
const removeMCPToolNamePrefix = name => name.split('_').slice(1).join('_');
`;
const channelModule = join(work, 'mcpChannel.mjs');
writeFileSync(channelModule, preamble + stripTypeScriptTypes(channelSource.replace(/^import [\s\S]*?;$/gm, '')));
const { MCPChannel, mcpServerEnv, mcpErrorText, mcpToolResultText } = await import(pathToFileURL(channelModule).href);

// Server MCP di prova: legge una variabile d'ambiente, restituisce due parti di testo, un risultato vuoto e un errore
const serverScript = join(work, 'server.mjs');
writeFileSync(serverScript, `
import { McpServer } from '${sdk('server/mcp.js')}';
import { StdioServerTransport } from '${sdk('server/stdio.js')}';
const server = new McpServer({ name: 'prova', version: '1.0.0' });
server.tool('ambiente', async () => ({ content: [{ type: 'text', text: String(process.env.VOX_MCP_PROVA) }] }));
server.tool('due_parti', async () => ({ content: [{ type: 'text', text: 'uno' }, { type: 'text', text: 'due' }] }));
server.tool('vuoto', async () => ({ content: [] }));
server.tool('testo_e_immagine', async () => ({ content: [{ type: 'text', text: 'guarda' }, { type: 'image', data: 'AA==', mimeType: 'image/png' }] }));
server.tool('pid', async () => ({ content: [{ type: 'text', text: String(process.pid) }] }));
server.tool('fallisce', async () => ({ isError: true, content: [{ type: 'text', text: 'motivo vero' }] }));
await server.connect(new StdioServerTransport());
`);

test('ambiente del server: le variabili di mcp.json vincono su quelle di Vox; quelle senza valore si tolgono', () => {
	assert.deepEqual(mcpServerEnv({ PATH: '/mio', KEY: 'k' }, { PATH: '/vox', HOME: '/h', VUOTA: undefined }), { PATH: '/mio', HOME: '/h', KEY: 'k' });
	assert.deepEqual(mcpServerEnv(undefined, { A: '1' }), { A: '1' });
	// Su Windows «Path» del processo e «PATH» di mcp.json sono la stessa variabile: resta quella di mcp.json, da sola.
	assert.deepEqual(mcpServerEnv({ PATH: 'C:\\mio', http_proxy: 'p' }, { Path: 'C:\\vox', HOME: 'h', HTTP_PROXY: 'q' }, true), { HOME: 'h', PATH: 'C:\\mio', http_proxy: 'p' });
	assert.deepEqual(mcpServerEnv({ PATH: '/mio' }, { Path: '/vox' }, false), { Path: '/vox', PATH: '/mio' });
	assert.doesNotMatch(channelSource, /\.\.\.server\.env,\s*\.\.\.process\.env/);
});

test('errori: il messaggio di un Error, non «{}»', () => {
	assert.equal(mcpErrorText(new Error('Request timed out')), 'Request timed out');
	assert.equal(mcpErrorText('testo'), 'testo');
	assert.equal(mcpErrorText({ a: 1 }), '{\n  "a": 1\n}');
	const circular = {}; circular.self = circular;
	assert.equal(mcpErrorText(circular), '[object Object]');
});

test('risultato: tutte le parti di testo; un risultato vuoto è testo vuoto; le altre parti si contano a parte', () => {
	assert.deepEqual(mcpToolResultText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), { text: 'a\nb', unsupportedTypes: ['image'] });
	assert.deepEqual(mcpToolResultText([]), { text: '', unsupportedTypes: [] });
	assert.deepEqual(mcpToolResultText(undefined), { text: '', unsupportedTypes: [] });
});

test('indirizzi: i trasporti ricevono un URL (non il testo di mcp.json) e le intestazioni', () => {
	assert.match(channelSource, /const url = new URL\(server\.url\.toString\(\)\)/);
	assert.match(channelSource, /new StreamableHTTPClientTransport\(url, \{ requestInit: \{ headers \} \}\)/);
	// il trasporto SSE: le intestazioni anche sulla richiesta che apre il flusso in arrivo (l'SDK la manda senza)
	assert.match(channelSource, /new SSEClientTransport\(url, \{\n\t+requestInit: \{ headers \},\n\t+eventSourceInit: \{ fetch: \(input, init\) => fetch\(input, \{ \.\.\.init, headers: \{ \.\.\.init\?\.headers, \.\.\.headers, Accept: 'text\/event-stream' \} \}\) \},/);
});

test('canale con un server stdio vero: chiamate, ambiente, errori, spegnimento e riaccensione', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = [];
	for (const name of ['onAdd_server', 'onUpdate_server', 'onDelete_server']) channel.listen(null, name)(e => events.push({ kind: name, ...e.response }));
	const mcpConfigFileJSON = { mcpServers: { prova: { command: process.execPath, args: [serverScript], env: { VOX_MCP_PROVA: 'da mcp.json' } } } };
	try {
		await channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON, userStateOfName: { prova: { isOn: true } }, addedServerNames: ['prova'], removedServerNames: [], updatedServerNames: [] });
		const added = events.find(e => e.kind === 'onAdd_server');
		assert.equal(added.newServer.status, 'success', added.newServer.error);
		const toolName = short => added.newServer.tools.find(tool => tool.name.endsWith(`_${short}`)).name;
		const call = short => channel.call(null, 'callTool', { serverName: 'prova', toolName: toolName(short), params: {} });

		assert.deepEqual(await call('ambiente'), { event: 'text', text: 'da mcp.json', toolName: toolName('ambiente'), serverName: 'prova' });
		assert.equal((await call('due_parti')).text, 'uno\ndue');
		assert.deepEqual(await call('vuoto'), { event: 'text', text: '', toolName: toolName('vuoto'), serverName: 'prova' });
		// una parte che non è testo si indica accanto al testo (prima spariva senza traccia)
		assert.equal((await call('testo_e_immagine')).text, 'guarda\n[image]');
		const failed = await call('fallisce');
		assert.equal(failed.event, 'error');
		assert.match(failed.text, /motivo vero/);
		assert.doesNotMatch(failed.text, /: \{\}$/);

		// spento: niente client; riacceso: il client nuovo si usa davvero (prima: «Client for server prova not found»)
		await channel.call(null, 'toggleMCPServer', { serverName: 'prova', isOn: false });
		assert.equal(events.at(-1).newServer.status, 'offline');
		assert.equal((await call('ambiente')).event, 'error');
		await channel.call(null, 'toggleMCPServer', { serverName: 'prova', isOn: true });
		assert.equal(events.at(-1).newServer.status, 'success');
		const reTool = events.at(-1).newServer.tools.find(tool => tool.name.endsWith('_ambiente')).name;
		assert.equal((await channel.call(null, 'callTool', { serverName: 'prova', toolName: reTool, params: {} })).text, 'da mcp.json');

		// un server che non c'è (mcp.json cambiato nel frattempo) non fa cadere il canale, e chi chiama lo sa (false):
		// nessun evento aggiornerà lo stato
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'sconosciuto', isOn: true }), false);
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'prova', isOn: true }), true);
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('canale: un server spento in mcp.json all\'avvio non parte (nessun processo) finché non si riaccende', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = [];
	channel.listen(null, 'onAdd_server')(e => events.push(e.response));
	channel.listen(null, 'onUpdate_server')(e => events.push(e.response));
	const marker = join(work, 'avviato');
	const script = join(work, 'segna.mjs');
	writeFileSync(script, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x'); await import(${JSON.stringify(pathToFileURL(serverScript).href)});`);
	const mcpConfigFileJSON = { mcpServers: { spento: { command: process.execPath, args: [script] } } };
	try {
		await channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON, userStateOfName: { spento: { isOn: false } }, addedServerNames: ['spento'], removedServerNames: [], updatedServerNames: [] });
		assert.deepEqual(events[0].newServer, { status: 'offline', tools: [], command: `${process.execPath} ${script}` });
		assert.throws(() => readFileSync(marker), /ENOENT/);
		await channel.call(null, 'toggleMCPServer', { serverName: 'spento', isOn: true });
		assert.equal(events.at(-1).newServer.status, 'success', events.at(-1).newServer.error);
		assert.equal(readFileSync(marker, 'utf8'), 'x');
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('canale: una finestra ricaricata chiede di nuovo i server «aggiunti»: quelli vecchi si chiudono', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const added = [];
	channel.listen(null, 'onAdd_server')(e => added.push(e.response.newServer));
	const refresh = () => channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON: { mcpServers: { prova: { command: process.execPath, args: [serverScript] } } }, userStateOfName: {}, addedServerNames: ['prova'], removedServerNames: [], updatedServerNames: [] });
	const pidOf = async server => Number((await channel.call(null, 'callTool', { serverName: 'prova', toolName: server.tools.find(tool => tool.name.endsWith('_pid')).name, params: {} })).text);
	const isRunning = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
	try {
		await refresh();
		const firstPid = await pidOf(added[0]);
		await refresh();
		const secondPid = await pidOf(added[1]);
		assert.notEqual(firstPid, secondPid);
		for (let i = 0; i < 50 && isRunning(firstPid); i++) await new Promise(r => setTimeout(r, 100));
		assert.equal(isRunning(firstPid), false, 'il server della finestra precedente è rimasto acceso');
		await channel.closeAll();
		for (let i = 0; i < 50 && isRunning(secondPid); i++) await new Promise(r => setTimeout(r, 100));
		assert.equal(isRunning(secondPid), false, 'closeAll non ha chiuso il server');
	} finally {
		await channel.closeAll();
	}
});

const isRunning = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const stopped = async pid => { for (let i = 0; i < 100 && isRunning(pid); i++) await new Promise(r => setTimeout(r, 100)); return !isRunning(pid); };
// Un server che scrive il proprio pid in un file a ogni avvio (uno per riga), poi fa da server di prova.
const pidServer = (name, body = `await import(${JSON.stringify(pathToFileURL(serverScript).href)});`) => {
	const pids = join(work, `${name}.pids`), script = join(work, `${name}.mjs`);
	writeFileSync(script, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); ${body}`);
	return { script, pids: () => { try { return readFileSync(pids, 'utf8').trim().split('\n').filter(Boolean).map(Number); } catch { return []; } } };
};

test('canale: acceso e subito spento, il server resta spento e il processo appena avviato si chiude', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = [];
	for (const name of ['onAdd_server', 'onUpdate_server']) channel.listen(null, name)(e => events.push(e.response));
	const { script, pids } = pidServer('corsa');
	const mcpConfigFileJSON = { mcpServers: { corsa: { command: process.execPath, args: [script] } } };
	try {
		await channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON, userStateOfName: { corsa: { isOn: false } }, addedServerNames: ['corsa'], removedServerNames: [], updatedServerNames: [] });
		// l'accensione è ancora in corso (il processo deve partire e dare gli strumenti) quando arriva lo spegnimento
		const on = channel.call(null, 'toggleMCPServer', { serverName: 'corsa', isOn: true });
		const off = channel.call(null, 'toggleMCPServer', { serverName: 'corsa', isOn: false });
		await Promise.all([on, off]);
		assert.equal(events.at(-1).newServer.status, 'offline', JSON.stringify(events.at(-1)));
		assert.ok(!events.some(e => e.newServer.status === 'success'), 'l\'accensione superata ha pubblicato il server come acceso');
		for (const pid of pids()) assert.equal(await stopped(pid), true, `il processo ${pid} dell'accensione superata è rimasto acceso`);
		// e si può riaccendere davvero
		await channel.call(null, 'toggleMCPServer', { serverName: 'corsa', isOn: true });
		assert.equal(events.at(-1).newServer.status, 'success', events.at(-1).newServer.error);
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('canale: interruttore premuto mentre il server si sta ancora creando (mcp.json appena letto): vale la scelta dell\'utente', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const added = [];
	channel.listen(null, 'onAdd_server')(e => added.push(e.response.newServer));
	const { script, pids } = pidServer('durante');
	const mcpConfigFileJSON = { mcpServers: { durante: { command: process.execPath, args: [script] } } };
	try {
		const refresh = channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON, userStateOfName: { durante: { isOn: true } }, addedServerNames: ['durante'], removedServerNames: [], updatedServerNames: [] });
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'durante', isOn: false }), true);
		await refresh;
		assert.equal(added.at(-1).status, 'offline', JSON.stringify(added.at(-1)));
		for (const pid of pids()) assert.equal(await stopped(pid), true, `il processo ${pid} è rimasto acceso con il server spento`);
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('canale: un server che si collega ma non dà l\'elenco degli strumenti mostra l\'errore e il suo processo si chiude', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const added = [];
	channel.listen(null, 'onAdd_server')(e => added.push(e.response.newServer));
	// senza strumenti registrati il server rifiuta «tools/list» (metodo non trovato) dopo essersi collegato
	const { script, pids } = pidServer('senza-strumenti', `
const { McpServer } = await import('${sdk('server/mcp.js')}');
const { StdioServerTransport } = await import('${sdk('server/stdio.js')}');
await new McpServer({ name: 'vuoto', version: '1.0.0' }).connect(new StdioServerTransport());`);
	try {
		await channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON: { mcpServers: { vuoto: { command: process.execPath, args: [script] } } }, userStateOfName: {}, addedServerNames: ['vuoto'], removedServerNames: [], updatedServerNames: [] });
		assert.equal(added[0].status, 'error', JSON.stringify(added[0]));
		assert.equal(pids().length, 1, 'il server di prova non è partito');
		assert.equal(await stopped(pids()[0]), true, 'il processo del server in errore è rimasto acceso');
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('servizio: senza conferma del canale i server non restano «in caricamento»', () => {
	assert.match(serviceSource, /\.then\(done => \{ if \(done !== true\) this\._failLoading\(Object\.keys\(newConfigFileJSON\.mcpServers\)\) \}\)/);
	assert.match(serviceSource, /if \(done !== true\) this\._failLoading\(\[serverName\]\)/);
	assert.match(serviceSource, /if \(this\.state\.mcpServerOfName\[serverName\]\?\.status !== 'loading'\) continue/);
});

test('servizio: un server spento dall\'utente resta spento al riavvio (la scelta salvata non si riscrive)', () => {
	// A ogni avvio la finestra parte senza server, quindi tutti quelli di mcp.json risultano «aggiunti»: solo chi non ha
	// ancora una scelta salvata riceve «acceso». Stessa logica del servizio, provata sui tre casi.
	const line = serviceSource.match(/for \(const name of addedServerNames\) \{ (if \(!savedUserStateOfName\[name\]\) addedUserStateOfName\[name\] = \{ isOn: true \}) \}/);
	assert.ok(line, 'forma di _refreshMCPServers cambiata: aggiornare il test');
	assert.match(serviceSource, /const savedUserStateOfName = this\.voxSettingsService\.state\.mcpUserStateOfName\r?\n/);
	const added = new Function('addedServerNames', 'savedUserStateOfName', `const addedUserStateOfName = {}; for (const name of addedServerNames) { ${line[1]} } return addedUserStateOfName;`);
	assert.deepEqual(added(['spento', 'acceso', 'nuovo'], { spento: { isOn: false }, acceso: { isOn: true } }), { nuovo: { isOn: true } });
});

test('app.ts: alla chiusura di Vox il canale MCP chiude i server', () => {
	const app = readFileSync(new URL('../../../../code/electron-main/app.ts', import.meta.url), 'utf8');
	assert.match(app, /Event\.once\(this\.lifecycleMainService\.onWillShutdown\)\(e => e\.join\('vox\.mcpServers', mcpChannel\.closeAll\(\)\)\)/);
});

test('canale: un server che non si avvia mostra l\'errore vero', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = [];
	channel.listen(null, 'onAdd_server')(e => events.push(e.response));
	await channel.call(null, 'refreshMCPServers', { mcpConfigFileJSON: { mcpServers: { rotto: { command: join(work, 'non-esiste') } } }, userStateOfName: {}, addedServerNames: ['rotto'], removedServerNames: [], updatedServerNames: [] });
	assert.equal(events[0].newServer.status, 'error');
	// Su Windows l'SDK avvia un comando senza estensione con cmd.exe: il processo parte e si chiude subito, e l'errore
	// vero è la connessione chiusa, non ENOENT.
	assert.match(events[0].newServer.error, /ENOENT|not found|spawn|Connection closed/i);
	await channel.call(null, 'closeAllMCPServers');
});

test('servizio: al modello solo gli strumenti dei server accesi; una risposta mancante del canale è un errore chiaro', () => {
	const getTools = serviceSource.slice(serviceSource.indexOf('public getMCPTools()'), serviceSource.indexOf('private _transformInputSchemaToParams'));
	assert.match(getTools, /if \(server\.status !== 'success'\) continue/);
	assert.match(serviceSource, /if \(!result\) throw new Error\(t\("Failed to call tool/);
	// le chiamate al canale non lasciano promesse rifiutate senza gestione
	assert.match(serviceSource, /this\.channel\.call\('refreshMCPServers', \{[\s\S]*?\}\)\.catch\(/);
	assert.match(serviceSource, /await this\.channel\.call\('toggleMCPServer', \{ serverName, isOn \}\)\.catch\(/);
});

test('impostazioni: removeMCPUserStateOfNames toglie davvero i server (prima venivano rimessi dall\'unione)', async () => {
	const start = settingsSource.indexOf('\tprivate _setMCPUserStateOfName = ');
	const end = settingsSource.indexOf('\tsetMCPServerState = ', start);
	assert.ok(start > 0 && end > start, 'forma dei metodi MCP cambiata: aggiornare il test');
	const body = stripTypeScriptTypes(`class S {\n${settingsSource.slice(start, end)}\n}`);
	const S = new Function('_validatedModelState', `${body}\nreturn S;`)(s => s);
	const svc = new S();
	svc.state = { mcpUserStateOfName: { a: { isOn: true }, b: { isOn: false } } };
	svc._storeState = async () => { };
	svc._onDidChangeState = { fire() { } };
	await svc.removeMCPUserStateOfNames(['b']);
	assert.deepEqual(svc.state.mcpUserStateOfName, { a: { isOn: true } });
	await svc.addMCPUserStateOfNames({ c: { isOn: true } });
	assert.deepEqual(svc.state.mcpUserStateOfName, { a: { isOn: true }, c: { isOn: true } });
});

const refreshParams = (name, script, isOn, type) => ({ mcpConfigFileJSON: { mcpServers: script ? { [name]: { command: process.execPath, args: [script] } } : {} }, userStateOfName: { [name]: { isOn } }, addedServerNames: type === 'added' ? [name] : [], removedServerNames: type === 'removed' ? [name] : [], updatedServerNames: type === 'updated' ? [name] : [] });
const serverEvents = channel => {
	const events = [];
	for (const name of ['onAdd_server', 'onUpdate_server', 'onDelete_server']) channel.listen(null, name)(e => events.push({ event: name, ...e.response }));
	return events;
};

test('canale: mcp.json corretto mentre il server si sta ancora avviando: vale l\'ultimo, il primo avvio si chiude', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = serverEvents(channel);
	const first = pidServer('primo'), second = pidServer('secondo');
	try {
		// il secondo aggiornamento arriva mentre il primo sta ancora avviando il processo: prima usciva subito e restava il primo
		const a = channel.call(null, 'refreshMCPServers', refreshParams('srv', first.script, true, 'added'));
		const b = channel.call(null, 'refreshMCPServers', refreshParams('srv', second.script, true, 'updated'));
		assert.deepEqual(await Promise.all([a, b]), [true, true]);
		assert.equal(events.filter(e => e.event === 'onAdd_server').length, 1, JSON.stringify(events));
		assert.equal(events.at(-1).newServer.status, 'success', JSON.stringify(events.at(-1)));
		assert.equal(second.pids().length, 1, 'il server corretto non è partito');
		assert.equal(isRunning(second.pids()[0]), true);
		for (const pid of first.pids()) assert.equal(await stopped(pid), true, `il processo ${pid} del primo avvio è rimasto acceso`);
		// e tolto da mcp.json mentre si riavvia: non resta
		const c = channel.call(null, 'refreshMCPServers', refreshParams('srv', first.script, true, 'updated'));
		const d = channel.call(null, 'refreshMCPServers', refreshParams('srv', undefined, true, 'removed'));
		await Promise.all([c, d]);
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'srv', isOn: true }), false, 'il server tolto da mcp.json è rimasto');
		for (const pid of [...first.pids(), ...second.pids()]) assert.equal(await stopped(pid), true, `il processo ${pid} è rimasto acceso dopo la rimozione`);
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('canale: interruttore premuto mentre mcp.json aggiornato sta chiudendo il server vecchio: resta il server nuovo, con la scelta dell\'utente', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = serverEvents(channel);
	const before = pidServer('vecchio'), after = pidServer('nuovo');
	try {
		await channel.call(null, 'refreshMCPServers', refreshParams('srv', before.script, true, 'added'));
		assert.equal(events.at(-1).newServer.status, 'success', JSON.stringify(events.at(-1)));
		// l'aggiornamento sta chiudendo il client vecchio quando arriva lo spegnimento: prima lo spegnimento agiva sul
		// server vecchio e l'aggiornamento poi toglieva la voce, quindi il server spariva
		const refresh = channel.call(null, 'refreshMCPServers', refreshParams('srv', after.script, true, 'updated'));
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'srv', isOn: false }), true);
		await refresh;
		assert.equal(events.at(-1).event, 'onAdd_server', JSON.stringify(events.at(-1)));
		assert.equal(events.at(-1).newServer.status, 'offline', JSON.stringify(events.at(-1)));
		for (const pid of [...before.pids(), ...after.pids()]) assert.equal(await stopped(pid), true, `il processo ${pid} è rimasto acceso con il server spento`);
		// il server c'è ancora, e riacceso parte con la configurazione nuova
		const started = after.pids().length;
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'srv', isOn: true }), true, 'il server è sparito');
		assert.equal(events.at(-1).newServer.status, 'success', JSON.stringify(events.at(-1)));
		assert.equal(after.pids().length, started + 1, 'riacceso con la configurazione vecchia');
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});

test('canale: interruttore premuto due volte durante l\'aggiornamento: vale l\'ultima scelta', { timeout: 60_000 }, async () => {
	const channel = new MCPChannel();
	const events = serverEvents(channel);
	const { script, pids } = pidServer('due-volte');
	try {
		// spento in partenza; acceso subito (scelta in attesa), poi spento di nuovo mentre il processo sta partendo
		const refresh = channel.call(null, 'refreshMCPServers', refreshParams('srv', script, false, 'added'));
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'srv', isOn: true }), true);
		for (let i = 0; i < 2000 && pids().length === 0; i++) await new Promise(r => setTimeout(r, 5));
		assert.equal(pids().length, 1, 'l\'accensione chiesta durante l\'aggiornamento non è partita');
		assert.equal(await channel.call(null, 'toggleMCPServer', { serverName: 'srv', isOn: false }), true);
		await refresh;
		assert.equal(events.at(-1).newServer.status, 'offline', JSON.stringify(events.map(e => [e.event, e.newServer?.status])));
		for (const pid of pids()) assert.equal(await stopped(pid), true, `il processo ${pid} è rimasto acceso con il server spento`);
	} finally {
		await channel.call(null, 'closeAllMCPServers');
	}
});
