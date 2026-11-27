// Eseguire con Node >= 22.18: node --test src/vs/workbench/contrib/vox/electron-main/llmMessage/cliAgents.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, mkdir, writeFile, rm, rmdir, symlink, chmod } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { loadCliAgents } from '../../common/voxI18n.fixture.mjs';
const { CLI_AGENTS, runCliAgent, resolveCliCommand, isCliAgentName, describeCliFailure, listCliAgentModels, detectCliVariant } = await loadCliAgents();

const folder = dirname(fileURLToPath(import.meta.url));
const fixture = fileURLToPath(new URL('./cliAgents.fixture.mjs', import.meta.url));
const originalArgs = CLI_AGENTS.copilot.buildArgs;
const fakeArgs = mode => (prompt) => [fixture, mode, prompt];
const runFake = options => runCliAgent({ agent: 'copilot', prompt: 'ciao', cwd: folder, command: process.execPath, onText: () => {}, ...options });

test('spawn, streaming UTF-8 e prompt letterale senza shell', async () => {
	CLI_AGENTS.copilot.buildArgs = fakeArgs('echo');
	const updates = [];
	const prompt = 'Ciao à\n" & | %PATH% !VAR! $(echo rischio) `comando`';
	try {
		const answer = await runFake({ prompt, onText: text => updates.push(text) });
		assert.match(answer, /inizio/);
		assert.ok(answer.endsWith(prompt));
		assert.ok(updates.some(text => text === 'inizio'), 'Streaming prima della risposta completa');
	} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

for (const kind of ['timeout', 'abort']) {
	test(`${kind}: interrompe la CLI`, async () => {
		CLI_AGENTS.copilot.buildArgs = fakeArgs('hold');
		const controller = new AbortController();
		let pids;
		try {
			const request = runFake({ signal: controller.signal, timeoutMs: kind === 'timeout' ? 1000 : 10000, onText: text => {
				pids = JSON.parse(text);
				if (kind === 'abort') controller.abort();
			} });
			await assert.rejects(request, kind === 'timeout' ? /Timeout/ : /annullata/);
			assert.ok(pids, 'La CLI finta deve essere partita');
			for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
		} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
	});
}

test('streaming delle CLI a testo: ogni aggiornamento è oscurato, la risposta intera arriva solo alla fine', async () => {
	CLI_AGENTS.copilot.buildArgs = fakeArgs('streamsecret');
	const updates = [];
	try {
		// La risposta (per onFinalMessage) resta quella della CLI, ANSI a parte, anche con una sequenza spezzata fra due chunk.
		const answer = await runFake({ onText: text => updates.push(text) });
		assert.equal(answer, 'inizio token ghp_ABCDEFGHIJKL1234 fine');
		// La parte del token arrivata da sola non si vede: la parola si mostra quando è completa, già oscurata. Nessun
		// aggiornamento in chiaro alla fine: allo Stop la chat salva l'ultimo aggiornamento ricevuto.
		assert.deepEqual(updates, ['inizio token', 'inizio token [oscurato] fine']);
	} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

test('risposta troppo grande: resta solo testo oscurato e nessun aggiornamento dopo l\'errore', async () => {
	CLI_AGENTS.copilot.buildArgs = fakeArgs('overflow');
	const updates = [];
	try {
		await assert.rejects(runFake({ onText: text => updates.push(text) }), /troppo grande/);
		const count = updates.length;
		await new Promise(resolve => setTimeout(resolve, 700));
		assert.equal(updates.length, count);
		assert.ok(updates.length > 0);
		for (const update of updates) assert.ok(update.startsWith('password=[oscurato] inizio') && !update.includes('segreto123'));
	} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

for (const kind of ['timeout', 'abort']) {
	test(`${kind}: il testo che resta in chat è oscurato`, async () => {
		CLI_AGENTS.copilot.buildArgs = fakeArgs('holdsecret');
		const controller = new AbortController();
		const updates = [];
		try {
			const request = runFake({ signal: controller.signal, timeoutMs: kind === 'timeout' ? 1000 : 10000, onText: text => {
				updates.push(text);
				if (kind === 'abort') controller.abort();
			} });
			await assert.rejects(request, kind === 'timeout' ? /Timeout/ : /annullata/);
			// Anche allo Stop o al timeout manca l'ultima parola, che la CLI fermata non completerà più: il pezzo di token
			// (troppo corto per riconoscerlo) non esce in chiaro.
			assert.deepEqual(updates, ['risposta password=[oscurato] e poi']);
		} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
	});
}

test('streaming: una parola oltre i 4096 caratteri resta trattenuta per intero', async () => {
	CLI_AGENTS.copilot.buildArgs = fakeArgs('longword');
	const updates = [];
	try {
		await assert.rejects(runFake({ timeoutMs: 1000, onText: text => updates.push(text) }), /Timeout/);
		// Tagliata a 4096 caratteri ne resterebbe visibile l'inizio («ghp_AAA»), troppo corto per oscurarlo.
		assert.deepEqual(updates, ['prima']);
	} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

test('terminazione dell’albero con taskkill', { skip: process.platform !== 'win32' }, async t => {
	// La sandbox può negare taskkill persino sui processi appena creati dal test.
	const probe = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
	const allowed = await new Promise(resolve => execFile('taskkill.exe', ['/PID', String(probe.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => resolve(!error)));
	if (!allowed) { probe.kill(); t.skip('taskkill non autorizzato nell’ambiente: albero non verificabile'); return; }
	CLI_AGENTS.copilot.buildArgs = fakeArgs('tree');
	let pids;
	try {
		await assert.rejects(runFake({ timeoutMs: 1000, onText: text => { pids = JSON.parse(text); } }), /Timeout/);
		assert.ok(pids);
		for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
	} finally {
		CLI_AGENTS.copilot.buildArgs = originalArgs;
		// Pulizia solo dei PID della CLI finta, anche in caso di regressione del runner.
		for (const pid of pids || []) { try { process.kill(pid); } catch {} }
	}
});

test('abort preventivo, comando mancante ed errore senza stderr sensibile', async () => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(runFake({ signal: controller.signal }), /annullata/);
	await assert.rejects(runFake({ command: join(folder, 'inesistente.exe') }), /non trovata/);
	CLI_AGENTS.copilot.buildArgs = fakeArgs('error');
	try {
		await assert.rejects(runFake({}), error => !error.message.includes('DATO_RISERVATO') && /terminata con errore/.test(error.message));
	} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

test('parser JSON ignorano righe non valide e restituiscono solo l’ultimo risultato', () => {
	const junk = 'null\n[]\n42\nlog non JSON\n';
	assert.equal(CLI_AGENTS.opencode.parseOutput(junk + '{"type":"text","part":{"text":"prima"}}\n{"type":"step_start"}\n{"type":"text","part":{"text":"finale"}}'), 'finale');
	assert.equal(CLI_AGENTS.kimi.parseOutput(junk + '{"role":"assistant","content":"prima"}\n{"role":"tool","content":"nascosto"}\n{"role":"assistant","content":"finale"}'), 'finale');
	assert.equal(CLI_AGENTS.agy.parseOutput(junk + '{"step_update":{"step_type":"agent_response","text_delta":"prima"}}\n{"step_update":{"step_type":"tool"}}\n{"step_update":{"step_type":"agent_response","text_delta":"finale"}}'), 'finale');
	assert.equal(isCliAgentName('__proto__'), false);
	// Eventi JSON validi ma con un testo che non è una stringa si ignorano, senza eccezioni.
	assert.equal(CLI_AGENTS.opencode.parseOutput('{"type":"text","part":{"text":42}}\n{"type":"text","part":{"text":"finale"}}'), 'finale');
	assert.equal(CLI_AGENTS.agy.parseOutput('{"step_update":{"step_type":"agent_response","text_delta":{"x":1}}}\n{"step_update":{"step_type":"agent_response","text_delta":"finale"}}'), 'finale');
	// Con gli eventi già letti (runCliAgent li legge una volta per risposta ed errori) i parser usano quelli.
	assert.equal(CLI_AGENTS.codex.parseOutput('', [{ type: 'item.completed', item: { type: 'agent_message', text: 'dagli eventi' } }]), 'dagli eventi');
	assert.equal(CLI_AGENTS.agy.parseOutput('', [{ step_update: { step_type: 'agent_response', text_delta: 'dagli eventi' } }]), 'dagli eventi');
});

test('permessi separati e nessuna approvazione indiscriminata', () => {
	for (const agent of Object.values(CLI_AGENTS)) {
		for (const write of [false, true]) {
			const args = agent.buildArgs('prompt', { cwd: folder, write, profile: 'profilo' });
			assert.ok(!args.some(arg => /^--(?:yolo|dangerously-|allow-all)/.test(arg)));
		}
	}
	assert.ok(CLI_AGENTS.codex.buildArgs('p', { cwd: folder }).includes('read-only'));
	assert.ok(CLI_AGENTS.codex.buildArgs('p', { cwd: folder, write: true }).includes('workspace-write'));
});

test('senza workspace non concede scrittura nella home', async () => {
	let received;
	CLI_AGENTS.copilot.buildArgs = (prompt, options) => { received = options; return fakeArgs('echo')(prompt); };
	try { await runFake({ cwd: undefined, write: true }); assert.equal(received.write, false); }
	finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

test('Windows: risolve shim npm e rifiuta batch generici', { skip: process.platform !== 'win32' }, async () => {
	const temp = await mkdtemp(join(folder, 'cli-test-'));
	try {
		const entry = join(temp, 'entry.js');
		const shim = join(temp, 'fake.cmd');
		await writeFile(entry, '', 'utf8');
		await writeFile(shim, '@ECHO off\r\n"node.exe" "%dp0%\\entry.js" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: process.execPath, args: [entry] });
		for (const prefix of ['%dp0%', '%~dp0']) {
			for (const quote of ['"', "'"]) {
				await writeFile(shim, `@ECHO off\r\n"node.exe" ${quote}${prefix}\\entry.js${quote} %*\r\n`, 'utf8');
				assert.deepEqual(await resolveCliCommand(shim), { command: process.execPath, args: [entry] });
			}
		}
		await writeFile(shim, '@ECHO off\r\necho %*\r\n', 'utf8');
		await assert.rejects(resolveCliCommand(shim), /non supportato/);
		// Shim reale di codex: il test "IF EXIST %dp0%\node.exe" non va scambiato per un eseguibile nativo.
		// Come lo shim npm, il node.exe accanto allo shim vale prima del node di sistema.
		await writeFile(join(temp, 'node.exe'), 'MZ', 'utf8');
		await writeFile(shim, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n"%_prog%"  "%dp0%\\entry.js" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: join(temp, 'node.exe'), args: [entry] });
		// Uno shim che non prevede il node.exe accanto a sé (non lo nomina) usa il node di sistema anche se quel file c'è.
		await writeFile(join(temp, 'altro.cmd'), '@ECHO off\r\n"node.exe" "%dp0%\\entry.js" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(join(temp, 'altro.cmd')), { command: process.execPath, args: [entry] });
		// Nemmeno se lo nomina solo un commento; e uno script citato in un commento o in un echo non è quello che parte.
		await writeFile(join(temp, 'vecchio.js'), '', 'utf8');
		await writeFile(join(temp, 'altro.cmd'), '@ECHO off\r\nREM "%dp0%\\node.exe" "%dp0%\\vecchio.js" %*\r\n:: "%dp0%\\vecchio.js" %*\r\necho "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(join(temp, 'altro.cmd')), { command: process.execPath, args: [entry] });
		// Lo script deve stare nel pacchetto dello shim: un percorso che risale oltre non vale, anche se il file esiste.
		const fuoriJs = join(dirname(temp), `${basename(temp)}-fuori.js`);
		await writeFile(fuoriJs, '', 'utf8');
		try {
			await writeFile(join(temp, 'altro.cmd'), `@ECHO off\r\n"node.exe" "%dp0%\\..\\${basename(fuoriJs)}" %*\r\n`, 'utf8');
			await assert.rejects(resolveCliCommand(join(temp, 'altro.cmd')), /non supportato/);
		} finally { await rm(fuoriJs, { force: true }); }
		// Un pacchetto installato con «npm link» è una giunzione verso la cartella di sviluppo: lo script lì continua a valere,
		// ma solo per un pacchetto in node_modules. Una giunzione in un'altra cartella dello shim che porta fuori no.
		const sviluppo = await mkdtemp(join(folder, 'cli-link-sviluppo-'));
		try {
			await writeFile(join(sviluppo, 'cli.js'), '', 'utf8');
			await mkdir(join(temp, 'node_modules'), { recursive: true });
			await symlink(sviluppo, join(temp, 'node_modules', 'collegato'), 'junction');
			await writeFile(join(temp, 'altro.cmd'), '@ECHO off\r\n"node.exe" "%dp0%\\node_modules\\collegato\\cli.js" %*\r\n', 'utf8');
			assert.deepEqual(await resolveCliCommand(join(temp, 'altro.cmd')), { command: process.execPath, args: [join(temp, 'node_modules', 'collegato', 'cli.js')] });
			await symlink(sviluppo, join(temp, 'collegato'), 'junction');
			await writeFile(join(temp, 'altro.cmd'), '@ECHO off\r\n"node.exe" "%dp0%\\collegato\\cli.js" %*\r\n', 'utf8');
			await assert.rejects(resolveCliCommand(join(temp, 'altro.cmd')), /non supportato/);
		} finally {
			await rmdir(join(temp, 'collegato')).catch(() => {});
			await rmdir(join(temp, 'node_modules', 'collegato')).catch(() => {});
			await rm(sviluppo, { recursive: true, force: true });
		}
		// Un file vuoto, una cartella o una giunzione verso fuori che si chiamano node.exe non valgono: node di sistema.
		await writeFile(join(temp, 'node.exe'), '', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: process.execPath, args: [entry] });
		await rm(join(temp, 'node.exe'));
		await mkdir(join(temp, 'node.exe'));
		assert.deepEqual(await resolveCliCommand(shim), { command: process.execPath, args: [entry] });
		await rm(join(temp, 'node.exe'), { recursive: true });
		const fuoriNode = await mkdtemp(join(folder, 'cli-node-fuori-'));
		try {
			await symlink(fuoriNode, join(temp, 'node.exe'), 'junction');
			assert.deepEqual(await resolveCliCommand(shim), { command: process.execPath, args: [entry] });
		} finally {
			await rmdir(join(temp, 'node.exe')).catch(() => {});
			await rm(fuoriNode, { recursive: true, force: true });
		}
		await writeFile(join(temp, 'node.exe'), '', 'utf8');
		await writeFile(shim, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  echo si\r\n)\r\n', 'utf8');
		await assert.rejects(resolveCliCommand(shim), /non supportato/);
		// Shim npm di un eseguibile nativo (altra 2.x): si avvia direttamente l'.exe del pacchetto.
		const binary = join(temp, 'bin', 'nativa.exe');
		await mkdir(dirname(binary), { recursive: true });
		// Un eseguibile vuoto (aggiornamento interrotto) non vale.
		await writeFile(binary, '', 'utf8');
		await writeFile(shim, '@ECHO off\r\n"%dp0%\\bin\\nativa.exe" %*\r\n', 'utf8');
		await assert.rejects(resolveCliCommand(shim), /non supportato/);
		await writeFile(binary, 'MZ', 'utf8');
		await writeFile(shim, '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\bin\\nativa.exe"   %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] });
		// Una cartella che si chiama come l'eseguibile (installazione a metà) non è un eseguibile.
		await mkdir(join(temp, 'cartella.exe'), { recursive: true });
		await writeFile(shim, '@ECHO off\r\n"%dp0%\\cartella.exe" %*\r\n', 'utf8');
		await assert.rejects(resolveCliCommand(shim), /non supportato/);
		// Un commento che cita un altro eseguibile non conta, anche se quell'eseguibile esiste: vale la riga di avvio.
		const vecchia = join(temp, 'vecchia.exe');
		await writeFile(vecchia, '', 'utf8');
		for (const comment of ['REM "%dp0%\\vecchia.exe" %*', ':: "%dp0%\\vecchia.exe" %*', '@rem "%dp0%\\vecchia.exe" %*']) {
			await writeFile(shim, `@ECHO off\r\n${comment}\r\n"%dp0%\\bin\\nativa.exe"   %*\r\n`, 'utf8');
			assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] });
			await writeFile(shim, `@ECHO off\r\n"%dp0%\\bin\\nativa.exe"   %*\r\n${comment}\r\n`, 'utf8');
			assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] });
		}
		// Un batch qualunque che contiene la stessa sequenza (echo, una condizione) non è uno shim di avvio.
		for (const line of ['echo "%~dp0\\bin\\nativa.exe" %*', 'IF 1==1 "%dp0%\\bin\\nativa.exe" %*', 'start "" "%dp0%\\bin\\nativa.exe" %*']) {
			await writeFile(shim, `@ECHO off\r\n${line}\r\n`, 'utf8');
			await assert.rejects(resolveCliCommand(shim), /non supportato/, line);
		}
		// Varianti dello shim di avvio: %~dp0, barra, .EXE maiuscolo.
		for (const line of ['"%~dp0\\bin\\nativa.exe" %*', "'%dp0%/bin/nativa.EXE' %*"]) {
			await writeFile(shim, `@ECHO off\r\n${line}\r\n`, 'utf8');
			assert.deepEqual(await resolveCliCommand(shim), { command: line.includes('EXE') ? join(temp, 'bin', 'nativa.EXE') : binary, args: [] }, line);
		}
		// Un eseguibile fuori dalla cartella dello shim si rifiuta, anche se esiste.
		const fuori = join(dirname(temp), `${basename(temp)}-fuori.exe`);
		await writeFile(fuori, 'MZ', 'utf8');
		try {
			await writeFile(shim, `@ECHO off\r\n"%dp0%\\..\\${basename(fuori)}" %*\r\n`, 'utf8');
			await assert.rejects(resolveCliCommand(shim), /non supportato/);
		} finally { await rm(fuori, { force: true }); }
		// Uno shim in node_modules\.bin può risalire fino a quel node_modules, non oltre.
		const bin = join(temp, 'node_modules', '.bin');
		const pacchetto = join(temp, 'node_modules', 'pacchetto', 'nativa.exe');
		await mkdir(bin, { recursive: true });
		await mkdir(dirname(pacchetto), { recursive: true });
		await writeFile(pacchetto, 'MZ', 'utf8');
		const binShim = join(bin, 'nativa.cmd');
		await writeFile(binShim, '@ECHO off\r\n"%dp0%\\..\\pacchetto\\nativa.exe" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(binShim), { command: pacchetto, args: [] });
		await writeFile(binShim, `@ECHO off\r\n"%dp0%\\..\\..\\bin\\nativa.exe" %*\r\n`, 'utf8');
		await assert.rejects(resolveCliCommand(binShim), /non supportato/);
		// L'eccezione vale solo per node_modules\.bin: da tools\.bin non si risale a tools.
		const toolsBin = join(temp, 'tools', '.bin');
		await mkdir(toolsBin, { recursive: true });
		await writeFile(join(temp, 'tools', 'nativa.exe'), 'MZ', 'utf8');
		const toolsShim = join(toolsBin, 'nativa.cmd');
		await writeFile(toolsShim, '@ECHO off\r\n"%dp0%\\..\\nativa.exe" %*\r\n', 'utf8');
		await assert.rejects(resolveCliCommand(toolsShim), /non supportato/);
		// Una cartella interna il cui nome comincia con «..» non è una risalita.
		const puntini = join(temp, '..pkg', 'nativa.exe');
		await mkdir(dirname(puntini), { recursive: true });
		await writeFile(puntini, 'MZ', 'utf8');
		await writeFile(shim, '@ECHO off\r\n"%dp0%\\..pkg\\nativa.exe" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: puntini, args: [] });
		// Una giunzione dentro la cartella dello shim che punta fuori si rifiuta: conta il percorso vero.
		const esterna = await mkdtemp(join(folder, 'cli-esterna-'));
		try {
			await writeFile(join(esterna, 'nativa.exe'), 'MZ', 'utf8');
			await symlink(esterna, join(temp, 'giunzione'), 'junction');
			await writeFile(shim, '@ECHO off\r\n"%dp0%\\giunzione\\nativa.exe" %*\r\n', 'utf8');
			await assert.rejects(resolveCliCommand(shim), /non supportato/);
		} finally {
			// rmdir toglie solo la giunzione, non la cartella a cui punta.
			await rmdir(join(temp, 'giunzione')).catch(() => {});
			await rm(esterna, { recursive: true, force: true });
		}
		// Una riga di avvio dentro un blocco tra parentesi o dopo una continuazione con ^ non è l'avvio.
		// Anche con un numero dispari di ^ in fondo, dopo un «::» che continua (provato su cmd) o con due righe di avvio (ambiguo).
		for (const body of ['IF 1==0 (\r\n"%dp0%\\bin\\nativa.exe" %*\r\n)', 'echo ^\r\n"%dp0%\\bin\\nativa.exe" %*', 'echo ^^^\r\n"%dp0%\\bin\\nativa.exe" %*',
			':: nota ^\r\n"%dp0%\\bin\\nativa.exe" %*', '"%dp0%\\bin\\nativa.exe" %*\r\n"%dp0%\\bin\\nativa.exe" %*']) {
			await writeFile(shim, `@ECHO off\r\n${body}\r\n`, 'utf8');
			await assert.rejects(resolveCliCommand(shim), /non supportato/, body);
		}
		// «^^» in fondo e «^(» sono caratteri letterali: niente continuazione e nessun blocco aperto. Come in cmd, un ^ seguito
		// da spazi non continua la riga, né un REM che finisce con ^ (anche dopo &).
		for (const body of ['echo ^^\r\n"%dp0%\\bin\\nativa.exe" %*', 'echo ^(\r\n"%dp0%\\bin\\nativa.exe" %*', 'echo prima ^   \r\n"%dp0%\\bin\\nativa.exe" %*',
			'REM nota ^\r\n"%dp0%\\bin\\nativa.exe" %*', 'echo x & rem nota ^\r\n"%dp0%\\bin\\nativa.exe" %*']) {
			await writeFile(shim, `@ECHO off\r\n${body}\r\n`, 'utf8');
			assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] }, body);
		}
		// Le parentesi dentro le virgolette o nei commenti non aprono un blocco.
		await writeFile(shim, '@ECHO off\r\nREM (nota\r\nSET "x=(a"\r\n"%dp0%\\bin\\nativa.exe" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] });
		// Dopo un EXIT o un GOTO incondizionati l'avvio non si raggiunge, fino a un'etichetta; un GOTO condizionale o dentro
		// un blocco non conta. Una seconda riga di avvio irraggiungibile non rende lo shim ambiguo.
		// Un'etichetta a cui non salta nessuno resta irraggiungibile, anche se più avanti c'è quella del GOTO.
		for (const body of ['EXIT /B\r\n"%dp0%\\bin\\nativa.exe" %*', '@goto :eof\r\n"%dp0%\\bin\\nativa.exe" %*', 'exit 1\r\n:: commento\r\n"%dp0%\\bin\\nativa.exe" %*',
			'GOTO fine\r\n:altro\r\n"%dp0%\\bin\\nativa.exe" %*\r\n:fine', 'EXIT /B\r\n:orfana\r\n"%dp0%\\bin\\nativa.exe" %*',
			// Un salto che sta in un commento, in codice morto o tra virgolette non rende raggiungibile la sua etichetta.
			'GOTO fine\r\nREM GOTO avvio\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*\r\n:fine', 'EXIT /B\r\nGOTO nascosto\r\n:nascosto\r\n"%dp0%\\bin\\nativa.exe" %*',
			'echo "GOTO avvio"\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*',
			// Un GOTO stampato da echo non è un salto, né un CALL senza «:» (avvia un programma, non un'etichetta).
			'echo GOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*', 'CALL avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*']) {
			await writeFile(shim, `@ECHO off\r\n${body}\r\n`, 'utf8');
			await assert.rejects(resolveCliCommand(shim), /non supportato/, body);
		}
		for (const body of ['GOTO fine\r\n:fine\r\n"%dp0%\\bin\\nativa.exe" %*', 'IF "%1"=="x" GOTO fine\r\n"%dp0%\\bin\\nativa.exe" %*\r\n:fine',
			'IF 1==0 (\r\n  EXIT /B\r\n)\r\n"%dp0%\\bin\\nativa.exe" %*', '"%dp0%\\bin\\nativa.exe" %*\r\nEXIT /B\r\n"%dp0%\\bin\\vecchia.exe" %*',
			// Un avvio in codice morto non rende ambiguo quello buono; un salto all'indietro raggiunge un'etichetta già passata.
			'"%dp0%\\bin\\nativa.exe" %*\r\nEXIT /B\r\nGOTO nascosto\r\n:nascosto\r\n"%dp0%\\bin\\vecchia.exe" %*',
			'GOTO dopo\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*\r\nEXIT /B\r\n:dopo\r\nGOTO avvio',
			// Salti che sono comandi: dopo la condizione di un IF (anche con le virgolette), in un blocco, dopo & o ELSE.
			'IF "%1"=="" GOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*', 'IF /I NOT "%1" == "x" GOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*',
			'IF EXIST "%dp0%" (GOTO avvio)\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*', 'echo via & goto :avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*',
			'IF 1==0 (echo no) ELSE GOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*',
			// Uno script JavaScript su una riga che non si raggiunge non vale: si avvia l'.exe raggiungibile.
			'"%dp0%\\bin\\nativa.exe" %*\r\nEXIT /B\r\n"node.exe" "%dp0%\\entry.js" %*']) {
			await writeFile(shim, `@ECHO off\r\n${body}\r\n`, 'utf8');
			assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] }, body);
		}
		// Shim con una riga JavaScript e una nativa: se lo script manca si avvia l'.exe dello stesso shim.
		await writeFile(shim, '@ECHO off\r\nIF EXIST "%dp0%\\manca.js" (\r\n  "node.exe" "%dp0%\\manca.js" %*\r\n  EXIT /B\r\n)\r\n"%dp0%\\bin\\nativa.exe" %*\r\n', 'utf8');
		assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] });
		// Anche se al posto dello script c'è una cartella.
		await mkdir(join(temp, 'manca.js'));
		assert.deepEqual(await resolveCliCommand(shim), { command: binary, args: [] });
		await rm(join(temp, 'manca.js'), { recursive: true });
		await writeFile(shim, '@ECHO off\r\n"%dp0%\\bin\\nativa.exe"   %*\r\n', 'utf8');
		await rm(binary);
		await assert.rejects(resolveCliCommand(shim), /non supportato/);
	} finally { await rm(temp, { recursive: true, force: true }); }
});

test('Windows: una CLI fuori dal PATH si trova nella cartella del suo installer', { skip: process.platform !== 'win32' }, async () => {
	const temp = await mkdtemp(join(folder, 'cli-installata-'));
	const saved = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA };
	try {
		const devin = join(temp, 'devin', 'cli', 'bin', 'devin.exe');
		await mkdir(dirname(devin), { recursive: true });
		await writeFile(devin, 'MZ', 'utf8');
		// codex: vale la versione più recente per nome, anche con numeri di più cifre; una più recente vuota (aggiornamento
		// interrotto) si salta.
		for (const [version, content] of [['0.9.0', 'MZ'], ['0.10.0', 'MZ'], ['0.11.0', '']]) {
			const exe = join(temp, 'OpenAI', 'Codex', 'bin', version, 'codex.exe');
			await mkdir(dirname(exe), { recursive: true });
			await writeFile(exe, content, 'utf8');
		}
		// Nel PATH c'è solo una cartella di prova (la ricerca non usa where.exe, quindi System32 non serve), e le cartelle
		// dell'utente sono nella cartella di prova.
		const cartellaPath = join(temp, 'path');
		await mkdir(cartellaPath);
		process.env.PATH = cartellaPath;
		process.env.LOCALAPPDATA = temp;
		process.env.APPDATA = join(temp, 'roaming');
		assert.deepEqual(await resolveCliCommand('devin'), { command: devin, args: [] });
		assert.deepEqual(await resolveCliCommand('codex'), { command: join(temp, 'OpenAI', 'Codex', 'bin', '0.10.0', 'codex.exe'), args: [] });
		// Un eseguibile vuoto nel PATH non nasconde quello installato; uno valido nel PATH vale prima delle cartelle note.
		await writeFile(join(cartellaPath, 'devin.exe'), '', 'utf8');
		assert.deepEqual(await resolveCliCommand('devin'), { command: devin, args: [] });
		await writeFile(join(cartellaPath, 'devin.exe'), 'MZ', 'utf8');
		assert.deepEqual(await resolveCliCommand('devin'), { command: join(cartellaPath, 'devin.exe'), args: [] });
		await rm(join(cartellaPath, 'devin.exe'));
		// Il pacchetto WinGet di codex (nome con «*» sia nella cartella sia nel file) vale dopo la cartella di OpenAI.
		const winget = join(temp, 'Microsoft', 'WinGet', 'Packages', 'OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe', 'codex-x86_64-pc-windows-msvc.exe');
		await mkdir(dirname(winget), { recursive: true });
		await writeFile(winget, 'MZ', 'utf8');
		assert.deepEqual(await resolveCliCommand('codex'), { command: join(temp, 'OpenAI', 'Codex', 'bin', '0.10.0', 'codex.exe'), args: [] });
		await rm(join(temp, 'OpenAI'), { recursive: true });
		assert.deepEqual(await resolveCliCommand('codex'), { command: winget, args: [] });
		// Un nome che non è una CLI nota non si cerca nelle cartelle; una cartella al posto dell'eseguibile non vale.
		await assert.rejects(resolveCliCommand('sconosciuta'), /non trovata/);
		await rm(devin);
		await mkdir(devin);
		await assert.rejects(resolveCliCommand('devin'), /non trovata/);
	} finally {
		// Una variabile che prima non c'era si toglie: assegnarle undefined la renderebbe la stringa «undefined».
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await rm(temp, { recursive: true, force: true });
	}
});

test('Windows: dello shim conta solo il comando che cmd esegue davvero', { skip: process.platform !== 'win32' }, async () => {
	const temp = await mkdtemp(join(folder, 'cli-comandi-'));
	const path = process.env.PATH;
	try {
		const entry = join(temp, 'entry.js');
		const shim = join(temp, 'fake.cmd');
		const binary = join(temp, 'bin', 'nativa.exe');
		await writeFile(entry, '', 'utf8');
		await writeFile(join(temp, 'vecchio.js'), '', 'utf8');
		await mkdir(dirname(binary), { recursive: true });
		await writeFile(binary, 'MZ', 'utf8');
		await mkdir(join(temp, 'node_modules', 'pkg'), { recursive: true });
		await writeFile(join(temp, 'node_modules', 'pkg', 'entry.js'), '', 'utf8');
		const resolveBody = async body => { await writeFile(shim, `@ECHO off\r\n${body}\r\n`, 'utf8'); return resolveCliCommand(shim); };
		// Lo shim npm vero: l'ultima riga avvia lo script dopo «& goto #_undefined_# 2>NUL ||», con il node.exe accanto allo shim.
		await writeFile(join(temp, 'node.exe'), 'MZ', 'utf8');
		const npm = 'GOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\entry.js" %*';
		assert.deepEqual(await resolveBody(npm), { command: join(temp, 'node.exe'), args: [entry] });
		// Il vecchio shim npm: lo stesso script due volte, con il node.exe accanto e con node.
		assert.deepEqual(await resolveBody('@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\entry.js" %*\r\n) ELSE (\r\n  @SETLOCAL\r\n  node  "%~dp0\\entry.js" %*\r\n)'), { command: join(temp, 'node.exe'), args: [entry] });
		// Un node.exe accanto allo shim nominato solo da un echo, anche dopo un IF o un &, non è quello che parte.
		for (const body of ['echo "%dp0%\\node.exe"\r\n"node.exe" "%dp0%\\entry.js" %*', 'IF 1==1 echo "%dp0%\\node.exe" & "node.exe" "%dp0%\\entry.js" %*'])
			assert.deepEqual(await resolveBody(body), { command: process.execPath, args: [entry] }, body);
		// Le opzioni di Node fra node e lo script restano; una doppia barra dopo %dp0% vale come una.
		assert.deepEqual(await resolveBody('"node.exe" --no-warnings --max-old-space-size=4096 "%dp0%\\entry.js" %*'), { command: process.execPath, args: ['--no-warnings', '--max-old-space-size=4096', entry] });
		assert.deepEqual(await resolveBody('"node.exe" "%dp0%\\\\entry.js" %*'), { command: process.execPath, args: [entry] });
		// Gli script che cmd non avvia: dopo «& goto», citati da un echo dopo un IF, nel seguito di una riga continuata.
		for (const body of ['echo via & goto :avvio\r\n"node.exe" "%dp0%\\vecchio.js" %*\r\n:avvio\r\n"node.exe" "%dp0%\\entry.js" %*',
			'IF 1==0 echo "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*', ':: nota ^\r\n"node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*',
			'echo ciao ^\r\n"node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*'])
			assert.deepEqual(await resolveBody(body), { command: process.execPath, args: [entry] }, body);
		// Due script diversi raggiungibili rendono lo shim ambiguo; uno script avviato da un altro programma (anche con
		// «node_modules» nel percorso) o solo stampato da un echo dopo un IF non è un avvio con Node.
		// Come in cmd, un REM che finisce con ^ non continua la riga e il seguito di una riga continuata che comincia con « &» è
		// un comando: lì due avvii diversi.
		for (const body of ['"node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*', 'bun "%dp0%\\node_modules\\pkg\\entry.js" %*',
			'IF 1==1 echo "%dp0%\\entry.js" %* & node -v', 'REM nota ^\r\n"node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*',
			'echo ciao ^\r\n & "node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*'])
			await assert.rejects(resolveBody(body), /non supportato/, body);
		// Dopo un EXIT o un GOTO eseguiti comunque (a inizio riga o dopo un & semplice) l'avvio non si raggiunge, né con un salto
		// stampato da echo («^&» è una & letterale) o scritto nel seguito di una riga continuata; dopo || o in un IF sì.
		for (const body of ['echo stop & exit /b\r\n"%dp0%\\bin\\nativa.exe" %*', 'SET x=1 & EXIT /B\r\n"%dp0%\\bin\\nativa.exe" %*',
			'echo ciao ^& GOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*', 'echo ciao ^\r\nGOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*'])
			await assert.rejects(resolveBody(body), /non supportato/, body);
		// Il corpo di un IF senza parentesi arriva a fine riga (provato su cmd: «IF 1==0 echo no & exit /b» non esce), e così
		// dopo «IF ... (...) &». Un salto dopo «@» in un IF vale.
		for (const body of ['echo prova || exit /b\r\n"%dp0%\\bin\\nativa.exe" %*', 'IF 1==0 echo no & exit /b\r\n"%dp0%\\bin\\nativa.exe" %*',
			'IF 1==0 (echo no) & exit /b\r\n"%dp0%\\bin\\nativa.exe" %*', 'IF 1==1 @GOTO avvio\r\nEXIT /B\r\n:avvio\r\n"%dp0%\\bin\\nativa.exe" %*'])
			assert.deepEqual(await resolveBody(body), { command: binary, args: [] }, body);
		// Come cmd: dopo un EXIT o un GOTO verso un'etichetta che c'è il resto della riga non parte; un REM o un «::» in mezzo
		// alla riga ne fanno commento il resto; in un echo le parentesi sono testo, e non aprono un blocco né un salto.
		for (const body of ['GOTO fine & "node.exe" "%dp0%\\vecchio.js" %*\r\n:fine\r\n"node.exe" "%dp0%\\entry.js" %*',
			'echo ok & REM nota & "node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*',
			'echo ok & :: nota & "node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*',
			'echo ("node.exe" "%dp0%\\vecchio.js" %*)\r\n"node.exe" "%dp0%\\entry.js" %*',
			'echo (GOTO avvio)\r\n"node.exe" "%dp0%\\entry.js" %*\r\nEXIT /B\r\n:avvio\r\n"node.exe" "%dp0%\\vecchio.js" %*',
			'echo (aperta\r\n"node.exe" "%dp0%\\entry.js" %*\r\nEXIT /B\r\n"node.exe" "%dp0%\\vecchio.js" %*'])
			assert.deepEqual(await resolveBody(body), { command: process.execPath, args: [entry] }, body);
		await assert.rejects(resolveBody('EXIT /B & "node.exe" "%dp0%\\entry.js" %*'), /non supportato/);
		await assert.rejects(resolveBody('GOTO :EOF & "node.exe" "%dp0%\\entry.js" %*'), /non supportato/);
		assert.deepEqual(await resolveBody('IF EXIST "%dp0%\\manca.js" (\r\n  echo no\r\n  EXIT /B) ELSE (echo si)\r\n"%dp0%\\bin\\nativa.exe" %*'), { command: binary, args: [] });
		assert.deepEqual(await resolveBody('IF 1==0 (\r\n  EXIT /B) ELSE ("node.exe" "%dp0%\\entry.js" %*)'), { command: process.execPath, args: [entry] });
		// Come in cmd, «echo ^"ok"» finisce con una virgoletta e un REM dopo «) ELSE» finisce il ramo: la riga dopo non è il
		// loro seguito. Un «REM nota )» dentro un blocco non lo chiude: la riga nativa resta nel blocco.
		for (const body of ['echo ^"ok"\r\n"%dp0%\\bin\\nativa.exe" %*', 'IF 1==0 (\r\n  echo no\r\n) ELSE REM nota ^\r\n"%dp0%\\bin\\nativa.exe" %*'])
			assert.deepEqual(await resolveBody(body), { command: binary, args: [] }, body);
		for (const body of ['echo ^"ok"\r\n"node.exe" --require=C:\\fuori\\hook.js "%dp0%\\entry.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*',
			'IF 1==0 (\r\n  echo no\r\n) ELSE REM nota ^\r\n"node.exe" --require=C:\\fuori\\hook.js "%dp0%\\entry.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*',
			'IF 1==0 (\r\n  REM nota )\r\n  "%dp0%\\bin\\nativa.exe" %*\r\n)'])
			await assert.rejects(resolveBody(body), /non supportato/, body);
		// Node avviato dopo una redirezione, con un CALL o da un altro programma, e un SET di _prog con la redirezione davanti:
		// cmd li esegue, quindi lo shim si rifiuta invece di ignorarli.
		for (const body of ['2>nul "node.exe" --require C:\\fuori\\hook.js "%dp0%\\entry.js" %*\r\n"%dp0%\\bin\\nativa.exe" %*',
			'CALL node "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*', 'start /b node "%dp0%\\vecchio.js"\r\n"node.exe" "%dp0%\\entry.js" %*',
			'SET "_prog=node"\r\n2>nul SET "_prog=bun"\r\n"%_prog%" "%dp0%\\entry.js" %*', 'SET "_prog=node"\r\nCALL SET "_prog=bun"\r\n"%_prog%" "%dp0%\\entry.js" %*'])
			await assert.rejects(resolveBody(body), /non supportato/, body);
		// «node» dentro un nome o in un echo, title o set non è un avvio.
		assert.deepEqual(await resolveBody('SET NODE_PATH=%dp0%\\node_modules\r\necho node pronto\r\ntitle node\r\n"node.exe" "%dp0%\\node_modules\\pkg\\entry.js" %*'),
			{ command: process.execPath, args: [join(temp, 'node_modules', 'pkg', 'entry.js')] });
		// Oltre i limiti (righe continuate, etichette, dimensione) lo shim si rifiuta, senza leggerlo a lungo.
		for (const body of [`echo a ^\r\n${'b ^\r\n'.repeat(70)}c\r\n"%dp0%\\bin\\nativa.exe" %*`, `${Array.from({ length: 70 }, (_, i) => `:e${i}`).join('\r\n')}\r\n"%dp0%\\bin\\nativa.exe" %*`,
			`REM ${'x'.repeat(70 * 1024)}\r\n"%dp0%\\bin\\nativa.exe" %*`])
			await assert.rejects(resolveBody(body), /non supportato/, body.slice(0, 40));
		// Il caso peggiore entro i limiti resta rapido.
		const started = performance.now();
		await assert.rejects(resolveBody(Array.from({ length: 200 }, () => `${'a ^\r\n'.repeat(63)}b`).join('\r\n')), /non supportato/);
		assert.ok(performance.now() - started < 2000, `${performance.now() - started} ms`);
		// Le opzioni di Node che caricano o eseguono altro codice prima dello script rendono lo shim inaccettabile, e così un
		// «%_prog%» che non è Node o non è impostato; due avvii JavaScript diversi non ripiegano sull'eseguibile nativo.
		for (const body of ['"node.exe" --require=C:\\fuori\\hook.js "%dp0%\\entry.js" %*', '"node.exe" -r "%dp0%\\entry.js" %*',
			'"node.exe" --import=file:///C:/fuori/hook.mjs "%dp0%\\entry.js" %*', '"node.exe" --eval=1 "%dp0%\\entry.js" %*',
			'"node.exe" --inspect "%dp0%\\entry.js" %*', 'SET "_prog=bun"\r\n"%_prog%" "%dp0%\\entry.js" %*', '"%_prog%" "%dp0%\\entry.js" %*',
			'"node.exe" "%dp0%\\vecchio.js" %*\r\n"node.exe" "%dp0%\\entry.js" %*\r\n"%dp0%\\bin\\nativa.exe" %*',
			'"node.exe" --title=A "%dp0%\\entry.js" %*\r\n"node.exe" --title=a "%dp0%\\entry.js" %*',
			'SET "_prog=node"\r\nSET _prog="%dp0%\\altro.exe"\r\n"%_prog%" "%dp0%\\entry.js" %*', 'SET "_prog=node"\r\nSET "_prog=bun" 2>nul\r\n"%_prog%" "%dp0%\\entry.js" %*',
			'"node.exe" --require C:\\fuori\\hook.js "%dp0%\\entry.js" %*\r\n"%dp0%\\bin\\nativa.exe" %*',
			'"node.exe" "%dp0%\\..\\fuori.js" %*\r\n"%dp0%\\bin\\nativa.exe" %*'])
			await assert.rejects(resolveBody(body), /non supportato/, body);
		// Le due forme di SET dello shim npm, anche senza virgolette.
		assert.deepEqual(await resolveBody('SET _prog=node\r\n"%_prog%" "%dp0%\\entry.js" %*'), { command: process.execPath, args: [entry] });
		// Il node.exe accanto allo shim vale anche se il ramo che lo usa viene dopo quello con node.
		assert.deepEqual(await resolveBody('@IF NOT EXIST "%~dp0\\node.exe" (\r\n  node  "%~dp0\\entry.js" %*\r\n) ELSE (\r\n  "%~dp0\\node.exe"  "%~dp0\\entry.js" %*\r\n)'), { command: join(temp, 'node.exe'), args: [entry] });
		// Il node.exe accanto allo shim scartato dai controlli (qui vuoto) non torna dal PATH, dove la cartella dello shim npm
		// globale di solito sta.
		await writeFile(join(temp, 'node.exe'), '', 'utf8');
		process.env.PATH = `${temp};${path}`;
		assert.deepEqual(await resolveBody(npm), { command: process.execPath, args: [entry] });
		// Così un node.exe vuoto in un'altra cartella del PATH (aggiornamento interrotto): vale il successivo.
		await mkdir(join(temp, 'altro-node'));
		await writeFile(join(temp, 'altro-node', 'node.exe'), '', 'utf8');
		await mkdir(join(temp, 'node-pieno'));
		await writeFile(join(temp, 'node-pieno', 'node.exe'), 'MZ', 'utf8');
		process.env.PATH = `${join(temp, 'altro-node')};${join(temp, 'node-pieno')};${path}`;
		assert.deepEqual(await resolveBody('"node.exe" "%dp0%\\entry.js" %*'), { command: join(temp, 'node-pieno', 'node.exe'), args: [entry] });
		process.env.PATH = path;
		// Uno script che un collegamento dentro il pacchetto porta fuori non vale; il pacchetto intero collegato (npm link,
		// anche con @scope) sì.
		const esterna = await mkdtemp(join(folder, 'cli-script-fuori-'));
		const sviluppo = await mkdtemp(join(folder, 'cli-link-pacchetto-'));
		try {
			await writeFile(join(esterna, 'cli.js'), '', 'utf8');
			await symlink(esterna, join(temp, 'node_modules', 'pkg', 'dist'), 'junction');
			await assert.rejects(resolveBody('"node.exe" "%dp0%\\node_modules\\pkg\\dist\\cli.js" %*'), /non supportato/);
			await writeFile(join(sviluppo, 'cli.js'), '', 'utf8');
			await mkdir(join(temp, 'node_modules', '@scope'));
			await symlink(sviluppo, join(temp, 'node_modules', '@scope', 'collegato'), 'junction');
			assert.deepEqual(await resolveBody('"node.exe" "%dp0%\\node_modules\\@scope\\collegato\\cli.js" %*'), { command: process.execPath, args: [join(temp, 'node_modules', '@scope', 'collegato', 'cli.js')] });
		} finally {
			// rmdir toglie solo la giunzione, non la cartella a cui punta.
			await rmdir(join(temp, 'node_modules', 'pkg', 'dist')).catch(() => {});
			await rmdir(join(temp, 'node_modules', '@scope', 'collegato')).catch(() => {});
			await rm(esterna, { recursive: true, force: true });
			await rm(sviluppo, { recursive: true, force: true });
		}
	} finally {
		process.env.PATH = path;
		await rm(temp, { recursive: true, force: true });
	}
});

test('Windows: un collegamento .exe verso un batch nella cartella dello shim si rifiuta', { skip: process.platform !== 'win32' }, async t => {
	const temp = await mkdtemp(join(folder, 'cli-link-'));
	try {
		const batch = join(temp, 'script.cmd');
		await writeFile(batch, '@ECHO off\r\necho ciao\r\n', 'utf8');
		await mkdir(join(temp, 'bin'));
		try { await symlink(batch, join(temp, 'bin', 'link.exe'), 'file'); }
		catch (error) { if (error.code === 'EPERM') { t.skip('Windows non concede i collegamenti simbolici (serve la modalità sviluppatore)'); return; } throw error; }
		const shim = join(temp, 'link.cmd');
		await writeFile(shim, '@ECHO off\r\n"%dp0%\\bin\\link.exe" %*\r\n', 'utf8');
		await assert.rejects(resolveCliCommand(shim), /non supportato/);
	} finally { await rm(temp, { recursive: true, force: true }); }
});

test('oscuramento: valori tra virgolette, a capo, non chiusi e «API key» con lo spazio', () => {
	const cases = [
		['Error: API key: "valore fittizio lungo"', /API key: "\[oscurato\]"$/],
		['Error: api_key=abc123def456', /api_key=\[oscurato\]$/],
		// Il testo si oscura prima di dividerlo in righe: il valore su più righe sparisce tutto.
		['Error: password: "prima riga\nseconda riga" fine', /password: "\[oscurato\]" fine$/],
		['Error: "password":"con \\"virgolette\\" dentro", altro', /"password":"\[oscurato\]", altro$/],
		['Error: secret: "non chiusa fino alla fine', /secret: "\[oscurato\]$/],
		["Error: token='a b c' dopo", /token='\[oscurato\]' dopo$/],
		['Error: SECRET_KEY=abcdefvalore', /SECRET_KEY=\[oscurato\]$/],
		['Error: secretKey: "abcdef valore"', /secretKey: "\[oscurato\]"$/],
		['Error: AWS_SECRET_ACCESS_KEY=abcdefvalore', /AWS_SECRET_ACCESS_KEY=\[oscurato\]$/],
		['Error: access_key: abcdefvalore', /access_key: \[oscurato\]$/],
		// Un «Bearer» dentro il valore non deve consumare l'escape della virgoletta e scoprire il resto.
		['Error: password: "x Bearer y\\"riga dopo virgolette" fine', /password: "\[oscurato\]" fine$/],
		// Credenziali Basic dopo Authorization e token GitHub ghu_/ghs_/ghr_; «basic» da solo resta.
		['Error: Authorization: Basic dXNlcjpwYXNzd29yZA== rejected', /Authorization: Basic \[oscurato\] rejected$/],
		['Error: bad credentials ghu_abcdef123456 ghs_abcdef123456 ghr_abcdef123456', /credentials \[oscurato\] \[oscurato\] \[oscurato\]$/],
		['Error: keys sk-proj-abcdef12345678 xoxb-1234567890-abcdef', /keys \[oscurato\] \[oscurato\]$/],
		// JSON serializzato due volte: virgolette con il backslash dopo il nome e intorno al valore. \\\" è una virgoletta
		// dentro il valore, \\\\ un backslash alla fine del valore; senza chiusura si oscura il resto.
		[String.raw`Error: {\"password\":\"abc segreto\"} failed`, /\{\\"password\\":\\"\[oscurato\]\\"\} failed$/],
		[String.raw`Error: {\"password\":\"a\\\"b segreto\"} failed`, /\{\\"password\\":\\"\[oscurato\]\\"\} failed$/],
		[String.raw`Error: {\"password\":\"abc segreto\\\\\"} failed`, /\{\\"password\\":\\"\[oscurato\]\\"\} failed$/],
		[String.raw`Error: \"password\":\"abc segreto senza fine`, /\\"password\\":\\"\[oscurato\]$/],
		[String.raw`Error: {\"Authorization\":\"Basic dXNlcjpwYXNz\"} failed`, /\{\\"Authorization\\":\\"Basic \[oscurato\]\\"\} failed$/],
		// Bearer e Basic con il valore tra virgolette.
		['Error: Authorization: Basic "dXNlcjpwYXNz" failed', /Basic "\[oscurato\]" failed$/],
		['Error: Authorization: Bearer "eyJabc.def" failed', /Bearer "\[oscurato\]" failed$/],
		// CSI a 8 bit e OSC (collegamento del terminale) dentro il nome della chiave non ne impediscono l'oscuramento.
		['Error: \u009b31mpassword\u009b0m=segreto123 failed', /password=\[oscurato\] failed$/],
		['Error: \u001b]8;;https://esempio\u0007token=segreto123\u001b]8;;\u001b\\ failed', /token=\[oscurato\] failed$/],
		// Una stringa di controllo senza terminatore finisce anche alla CSI a 8 bit che la segue, come all'ESC.
		['Error: avviso\u001b]0;titolo\u009b1m token=segreto123 failed', /avviso token=\[oscurato\] failed$/],
		// Utente e password dentro un URL (un proxy): resta lo schema.
		['Error: proxy https://utente:segretissima@proxy.local:8080 rifiutato', /proxy https:\/\/\[oscurato\]@proxy\.local:8080 rifiutato$/],
		['Error: "url":"http://mario:pa%40ss@esempio.it/x" failed', /"url":"http:\/\/\[oscurato\]@esempio\.it\/x" failed$/],
		// Anche solo l'utente (un token), l'utente vuoto, una password lunga e le barre in escape del JSON.
		['Error: clone https://tokenfittizio123@github.com/x failed', /clone https:\/\/\[oscurato\]@github\.com\/x failed$/],
		['Error: proxy https://:chiavefittizia@proxy.local:8080 rifiutato', /proxy https:\/\/\[oscurato\]@proxy\.local:8080 rifiutato$/],
		[`Error: proxy https://oauth2:${'a'.repeat(600)}@proxy.local rifiutato`, /proxy https:\/\/\[oscurato\]@proxy\.local rifiutato$/],
		[String.raw`Error: {"proxy":"https:\/\/utente:segretissima@proxy:8080"} failed`, /"https:\\\/\\\/\[oscurato\]@proxy:8080"\} failed$/],
		[String.raw`Error: {\"proxy\":\"https:\\/\\/utente:segretissima@proxy:8080\"} failed`, /https:\\\\\/\\\\\/\[oscurato\]@proxy:8080/],
		// Come new URL vale l'ultimo @ dell'autorità: una password con un @ e un nome utente che è un indirizzo email.
		['Error: proxy https://utente:pa@ssfittizia@proxy:8080 rifiutato', /proxy https:\/\/\[oscurato\]@proxy:8080 rifiutato$/],
		['Error: proxy https://utente@dominio.it:segretofittizio@proxy rifiutato', /proxy https:\/\/\[oscurato\]@proxy rifiutato$/],
		[`Error: proxy https://oauth2:${'b'.repeat(6000)}@proxy.local rifiutato`, /proxy https:\/\/\[oscurato\]@proxy\.local rifiutato$/],
		// Un @ dopo la parte del percorso o della query non è di un utente.
		['Error: https://esempio.it/a@b?x=c@d failed', /https:\/\/esempio\.it\/a@b\?x=c@d failed$/],
		// U+009B seguito da «[» vale come ESC [; un controllo C1 rimasto da solo si toglie; un OSC lunghissimo dentro il nome
		// non conta, e uno senza fine nasconde il resto, come in un terminale.
		['Error: pass\u009b[1mword=segreto123 failed', /password=\[oscurato\] failed$/],
		['Error: pass\u0085word=segreto123 failed', /password=\[oscurato\] failed$/],
		[`Error: pass\u001b]${'a'.repeat(5000)}\u0007word=segreto123 failed`, /password=\[oscurato\] failed$/],
		['Error: rifiutato password\u009d=segreto123 failed', /Error: rifiutato password$/],
		// Le altre sequenze ESC: con byte intermedi (ESC ( B di «tput sgr0»), di un carattere (ESC 7, ESC =, ESC M, ESC c),
		// le stringhe DCS e APC (anche a 8 bit); un ESC davanti a una minuscola si toglie da solo e «password» resta intera.
		['Error: pass\u001b(Bword=segreto123 failed', /password=\[oscurato\] failed$/],
		['Error: \u001b(B\u001b[mtoken=segreto123\u001b7 \u001b=\u001bM\u001bcfailed', /token=\[oscurato\] failed$/],
		['Error: pass\u001bword=segreto123 failed', /password=\[oscurato\] failed$/],
		['Error: pass\u001bPq#0;2;0;0;0\u001b\\word=segreto123 failed', /password=\[oscurato\] failed$/],
		['Error: pass\u009fapc\u009cword=segreto123 \u0090dcs\u009cfailed', /password=\[oscurato\] failed$/],
		['Error: token=segreto123 \u001b', /token=\[oscurato\]$/],
		// Bearer e Basic in JSON: «\/» e «\uXXXX» stanno dentro il token, la virgoletta con il backslash lo chiude.
		[String.raw`Error: {\"Authorization\":\"Bearer segreto\/coda\/fondo\"} failed`, /\{\\"Authorization\\":\\"Bearer \[oscurato\]\\"\} failed$/],
		[String.raw`Error: {\"Authorization\":\"Basic segreto+coda==\"} failed`, /\{\\"Authorization\\":\\"Basic \[oscurato\]\\"\} failed$/],
		[String.raw`Error: "Authorization": "Bearer segreto\/coda" failed`, /"Bearer \[oscurato\]" failed$/],
		// Serializzato due volte: gli escape hanno due backslash e restano dentro il token.
		[String.raw`Error: {\"Authorization\":\"Bearer segreto\\\/coda\\u0031fondo\"} failed`, /\{\\"Authorization\\":\\"Bearer \[oscurato\]\\"\} failed$/],
		[String.raw`Error: {\"Authorization\":\"Basic segreto\\\/coda==\"} failed`, /\{\\"Authorization\\":\\"Basic \[oscurato\]\\"\} failed$/],
	];
	for (const [stderr, expected] of cases) {
		const message = describeCliFailure('prova', stderr);
		assert.match(message, expected, stderr);
		assert.doesNotMatch(message, /fittizio|abc123|abcdef|riga|virgolette|chiusa|a b c|segreto|coda|fondo|dXNl|eyJ|proj|apc|dcs|q#0|\u001b|[\u0080-\u009f]/, stderr);
	}
	// JSON serializzato davvero due volte, con virgolette e backslash dentro il valore: non ne esce nessun pezzo.
	for (const value of ['alpha" beta gamma', 'alpha\\ beta gamma', 'alpha\\" beta gamma', 'alpha beta gamma\\']) {
		const message = describeCliFailure('prova', `Error: ${JSON.stringify(JSON.stringify({ password: value, dopo: 'visibile' }))}`);
		assert.doesNotMatch(message, /alpha|beta|gamma/, value);
		assert.match(message, /\[oscurato\]\\",\\"dopo\\":\\"visibile/, value);
	}
	// Un Bearer vero serializzato due volte, con lo slash scritto «\/» prima della seconda serializzazione.
	const bearer = JSON.stringify(JSON.stringify({ Authorization: 'Bearer alfa/beta' }).replace('/', '\\/'));
	assert.doesNotMatch(describeCliFailure('prova', `Error: ${bearer} rejected`), /alfa|beta/);
	// Valori di milioni di caratteri, anche fatti di escape: niente eccezioni (una regex con un'alternanza ripetuta
	// esaurirebbe lo stack) e niente in chiaro.
	for (const value of ['a'.repeat(12e6), 'a\\/'.repeat(4e6)])
		assert.match(describeCliFailure('prova', `Error: Bearer ${value} rejected`), /Bearer \[oscurato\] rejected$/);
	// Parole comuni che cominciano come un prefisso di token: senza il separatore del formato restano.
	for (const word of ['ghostscript-wrapper-tool', 'skyscrapers-and-more', 'pkgconfig-wrapper-missing', 'xoxbabcdefghijkl'])
		assert.match(describeCliFailure('prova', `Error: ${word} failed`), new RegExp(`${word} failed$`), word);
	// Un campo di un evento JSON fatto solo di colori non nasconde la causa scritta in un altro campo.
	const colori = JSON.stringify({ type: 'turn.failed', message: '\u001b[31m \u001b[0m', error: { message: 'quota reached' } });
	assert.match(describeCliFailure('prova', '', colori), /quota reached$/);
	// Continuazione di un valore su più righe con una parola «utile»: l'ultima riga non esce in chiaro né da stdout né da stderr.
	const multi = 'password: "segreto\nancora invalid"\n';
	assert.doesNotMatch(describeCliFailure('prova', '', multi), /segreto|ancora/);
	assert.doesNotMatch(describeCliFailure('prova', 'Error: password: "segreto\nError ancora"\n'), /segreto|ancora/);
	// Virgolette chiuse oltre il limite di 4096 caratteri: si oscura tutto il resto, niente frammenti dopo la prima riga.
	const long = `Error: password: "${'x'.repeat(5000)}\nError riga segreta"\n`;
	assert.doesNotMatch(describeCliFailure('prova', long), /xxxx|riga segreta/);
	// Entro il limite il valore su più righe sparisce comunque per intero.
	assert.doesNotMatch(describeCliFailure('prova', `Error: password: "${'x'.repeat(600)}\nError riga segreta"\n`), /xxxx|riga segreta/);
	// Parole che contengono «key» ma non sono chiavi non si toccano, e nemmeno «basic» senza Authorization.
	assert.match(describeCliFailure('prova', 'Error: monkey=banana'), /monkey=banana/);
	assert.match(describeCliFailure('prova', 'Error: basic setup invalid'), /basic setup invalid/);
	// Gli errori JSON passati da chi li ha già letti valgono al posto di quelli ricavati da stdout.
	const noJson = { message: '', failedMessage: '', failed: false };
	assert.match(describeCliFailure('prova', 'Error: da stderr', '{"type":"turn.failed","error":{"message":"da stdout"}}', noJson), /da stderr/);
	assert.match(describeCliFailure('prova', 'Error: da stderr', '{"type":"turn.failed","error":{"message":"da stdout"}}'), /da stdout/);
});

test('ordine delle cause: turn.failed, poi stderr, poi errori JSON, poi l\'ultima riga di stdout', async () => {
	const original = CLI_AGENTS.codex.buildArgs;
	const runCodex = mode => { CLI_AGENTS.codex.buildArgs = fakeArgs(mode); return runCliAgent({ agent: 'codex', prompt: 'ciao', cwd: folder, command: process.execPath, onText: () => {} }); };
	try {
		await assert.rejects(runCodex('failedstderr'), /model unavailable/);
		await assert.rejects(runCodex('erroronly'), /quota exceeded/);
		await assert.rejects(runCodex('jsonwarnstderr'), error => /invalid model name/.test(error.message) && !/Reconnecting/.test(error.message));
		// turn.failed con un messaggio vince su una riga utile di stderr.
		await assert.rejects(runCodex('failedvsstderr'), error => /context window exceeded/.test(error.message) && !/retrying/.test(error.message));
		// Un ultimo turn.failed vuoto non riusa la causa di un turno precedente: vale stderr.
		await assert.rejects(runCodex('failedtwice'), error => /model unavailable/.test(error.message) && !/vecchia causa/.test(error.message));
		// Di stderr vale l'ultima riga utile.
		await assert.rejects(runCodex('stderrtwo'), error => /quota reached/.test(error.message) && !/retrying/.test(error.message));
		// stderr lungo con un valore oltre 4000 caratteri: si oscura per intero e non esce niente del valore.
		await assert.rejects(runCodex('stderrcut'), error => /password: "\[oscurato\]/.test(error.message) && !/pezzo/.test(error.message));
		await assert.rejects(runCodex('stderrmultiline'), error => /password: "\[oscurato\]/.test(error.message) && !/riga|segreta/.test(error.message));
		// Oltre 1 MiB stderr non si usa: messaggio generico, nessun pezzo del valore.
		await assert.rejects(runCodex('stderrhuge'), error => /Verificare il login/.test(error.message) && !/xxxx|segreta/.test(error.message));
		// Le righe di stack dopo la causa non la sostituiscono.
		await assert.rejects(runCodex('stacktrace'), error => /model unavailable/.test(error.message) && !/handler|main\.js/.test(error.message));
		// Ultimo turn.failed vuoto e stderr vuoto: la causa del turno precedente non torna dal ripiego.
		await assert.rejects(runCodex('failedtwiceempty'), error => /Verificare il login/.test(error.message) && !/vecchia causa/.test(error.message));
		// Colori ANSI nel messaggio JSON, anche dentro il nome della chiave: tolti prima di oscurare.
		await assert.rejects(runCodex('jsonansi'), error => /Error: quota reached password=\[oscurato\]/.test(error.message) && !/segretoansi|\x1b/.test(error.message));
		// Un valore tra virgolette di 1500 caratteri si oscura da solo: la causa scritta dopo resta visibile.
		await assert.rejects(runCodex('longquoted'), error => /quota exceeded/.test(error.message) && !/aaaa/.test(error.message));
	} finally { CLI_AGENTS.codex.buildArgs = original; }
	// CLI a testo: una riga JSON dentro la risposta non è la causa, vale stderr.
	CLI_AGENTS.copilot.buildArgs = fakeArgs('textjson');
	try { await assert.rejects(runFake({}), error => /vera causa su stderr/.test(error.message) && !/finta causa/.test(error.message)); }
	finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
	CLI_AGENTS.copilot.buildArgs = fakeArgs('answerinvalid');
	try { await assert.rejects(runFake({}), error => /Verificare il login/.test(error.message) && !/rejected/.test(error.message)); }
	finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

test('errore negli eventi JSON di stdout (codex): mostra la causa e oscura i segreti', async () => {
	const original = CLI_AGENTS.codex.buildArgs;
	try {
		CLI_AGENTS.codex.buildArgs = fakeArgs('jsonerror');
		await assert.rejects(runCliAgent({ agent: 'codex', prompt: 'ciao', cwd: folder, command: process.execPath, onText: () => {} }),
			error => /model is not supported/.test(error.message) && !/metadata|stdin|ghp_ABCDEFGHIJKL1234/.test(error.message) && /oscurato/.test(error.message));
		// Uscita 0 ma turno fallito: niente "nessuna risposta" generico, si mostra la causa.
		CLI_AGENTS.codex.buildArgs = fakeArgs('jsonerror0');
		await assert.rejects(runCliAgent({ agent: 'codex', prompt: 'ciao', cwd: folder, command: process.execPath, onText: () => {} }), /Usage limit reached/);
		// Risposta parziale seguita da turn.failed con codice 0: è un errore, e la password tra virgolette sparisce per intero.
		CLI_AGENTS.codex.buildArgs = fakeArgs('partialfailed');
		const updates = [];
		await assert.rejects(runCliAgent({ agent: 'codex', prompt: 'ciao', cwd: folder, command: process.execPath, onText: text => updates.push(text) }),
			error => /stream interrupted/.test(error.message) && !/parole|segrete/.test(error.message) && /password: "\[oscurato\]", retry/.test(error.message) && /oscurato/.test(error.message) && /retry/.test(error.message));
		assert.deepEqual(updates, []);
	} finally { CLI_AGENTS.codex.buildArgs = original; }
});

test('causa su stdout con stderr vuoto (altra senza login), senza segreti nella cronologia', async () => {
	const original = CLI_AGENTS.altra.buildArgs;
	CLI_AGENTS.altra.buildArgs = fakeArgs('stdoutlogin');
	const updates = [];
	try {
		await assert.rejects(runCliAgent({ agent: 'altra', prompt: 'ciao', cwd: folder, command: process.execPath, onText: text => updates.push(text) }),
			error => /Not logged in/.test(error.message) && !/ghp_ABCD/.test(error.message));
		// L'ultimo testo è quello che la chat salva: oscurato, anche se il token era spezzato fra due blocchi.
		assert.ok(updates.length >= 2);
		assert.match(updates.at(-1), /Not logged in.*oscurato/);
		assert.doesNotMatch(updates.at(-1), /ghp_|EFGHIJKL1234/);
		// Nel testo completo salvato in chat una password tra virgolette su più righe sparisce per intero.
		CLI_AGENTS.altra.buildArgs = fakeArgs('multilinepw');
		updates.length = 0;
		await assert.rejects(runCliAgent({ agent: 'altra', prompt: 'ciao', cwd: folder, command: process.execPath, onText: text => updates.push(text) }), /Not logged in/);
		assert.match(updates.at(-1), /password: "\[oscurato\]" fine/);
		assert.doesNotMatch(updates.at(-1), /prima riga|seconda riga/);
	} finally { CLI_AGENTS.altra.buildArgs = original; }
});

test('errore JSON che finisce con una sequenza ANSI a metà: nella causa non restano i suoi parametri', () => {
	const message = describeCliFailure('codex', '', '{"type":"error","message":"quota finita\\u001b[31"}');
	assert.match(message, /quota finita$/);
	// Lo stesso per la causa presa da stderr, anche con l'a capo finale o con uno stack dopo, e per un evento JSON con l'a capo.
	for (const stderr of ['Error: quota finita\u001b[31', 'Error: quota finita\u001b[31\n', 'Error: quota finita\u001b[31\r\n    at run (cli.js:1:1)\n', 'Error: quota finita\u001b\n'])
		assert.match(describeCliFailure('copilot', stderr), /quota finita$/, JSON.stringify(stderr));
	assert.match(describeCliFailure('codex', '', '{"type":"error","message":"quota finita\\u001b[31\\n"}'), /quota finita$/);
	// Una sequenza completa prima di un a capo si toglie come sempre e il testo resta.
	assert.match(describeCliFailure('copilot', 'Error: \u001b[31mquota finita\u001b[0m\n'), /: quota finita$/);
});

test('l\'errore mostra la causa diagnostica ma oscura i segreti', async () => {
	CLI_AGENTS.copilot.buildArgs = fakeArgs('quota');
	try {
		await assert.rejects(runFake({}), error => /quota reached/.test(error.message) && !/abc123SEGRETO|ghp_ABCDEFGHIJKL1234/.test(error.message) && /oscurato/.test(error.message));
	} finally { CLI_AGENTS.copilot.buildArgs = originalArgs; }
});

test('modelli di codex dell\'account dalla sua cache (models_cache.json)', async () => {
	const home = await mkdtemp(join(folder, 'codex-home-'));
	const cache = join(home, 'models_cache.json');
	const write = models => writeFile(cache, JSON.stringify({ fetched_at: '2026-11-24T07:25:46Z', client_version: '0.171.0', models }), 'utf8');
	const savedHome = process.env.CODEX_HOME, savedCwd = process.cwd();
	try {
		// Visibili in ordine di priorità crescente; nascosti, slug non validi, voci non oggetto e duplicati si scartano;
		// una priorità non numerica va in fondo, a parità resta l'ordine del file.
		await write([
			{ slug: 'gpt-reserve', visibility: 'hide', priority: 1 },
			{ slug: 'gpt-5.6-luna', visibility: 'list', priority: 4 },
			{ slug: 'gpt-6-luna', visibility: 'list', priority: 2 },
			null, 'gpt-falso', 7,
			{ slug: '-c', visibility: 'list', priority: 0 },
			{ slug: '__custom__', visibility: 'list', priority: 0 },
			{ slug: 42, visibility: 'list', priority: 0 },
			{ slug: 'senza-priorita', visibility: 'list', priority: 'alta' },
			{ slug: 'gpt-5.6-terra', visibility: 'list', priority: 3 },
			{ slug: 'gpt-6-luna', visibility: 'list', priority: 9 },
			{ slug: 'ultimo', visibility: 'list' },
		]);
		assert.deepEqual(await listCliAgentModels('codex', home), ['gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-luna', 'senza-priorita', 'ultimo']);
		// Le altre IA non hanno una cache: elenco vuoto. Anche «constructor» non legge niente.
		assert.deepEqual(await listCliAgentModels('altra', home), []);
		assert.deepEqual(await listCliAgentModels('constructor', home), []);
		// CODEX_HOME vale come cartella predefinita.
		process.env.CODEX_HOME = home;
		assert.deepEqual((await listCliAgentModels('codex')).slice(0, 1), ['gpt-6-luna']);
		// Un CODEX_HOME relativo non si risolve dalla cartella dell'app: codex lo risolverebbe dal workspace. Il percorso
		// relativo punta davvero alla cache, quindi senza il controllo il test troverebbe i modelli. Si parte dalla cartella
		// del test: da un'altra unità non esisterebbe un percorso relativo.
		process.chdir(folder);
		const relativeHome = relative(process.cwd(), home);
		assert.ok(relativeHome && !isAbsolute(relativeHome));
		process.env.CODEX_HOME = relativeHome;
		assert.deepEqual(await listCliAgentModels('codex'), []);
		assert.deepEqual(await listCliAgentModels('codex', relativeHome), []);
		if (process.platform === 'win32') {
			// «\cartella» senza unità dipende dall'unità corrente: anche se qui punta alla cache, non vale.
			assert.equal(home.slice(1, 2), ':');
			assert.deepEqual(await listCliAgentModels('codex', home.slice(2)), []);
			assert.deepEqual(await listCliAgentModels('codex', home.slice(2).replaceAll('\\', '/')), []);
			// Con l'unità valgono sia le barre rovesciate sia quelle normali.
			assert.deepEqual((await listCliAgentModels('codex', home.replaceAll('\\', '/'))).slice(0, 1), ['gpt-6-luna']);
		}
		// Esattamente 1 MiB si legge per intero; un byte in più no.
		const sized = async bytes => {
			const base = JSON.stringify({ models: [{ slug: 'limite', visibility: 'list', priority: 1 }], pad: '' });
			await writeFile(cache, base.replace('"pad":""', `"pad":"${'x'.repeat(bytes - base.length)}"`), 'utf8');
			return listCliAgentModels('codex', home);
		};
		assert.deepEqual(await sized(1024 * 1024), ['limite']);
		assert.deepEqual(await sized(1024 * 1024 + 1), []);
		// Al massimo 20 modelli.
		await write(Array.from({ length: 30 }, (_, index) => ({ slug: `m${index}`, visibility: 'list', priority: index })));
		assert.equal((await listCliAgentModels('codex', home)).length, 20);
		// JSON non valido, forma inattesa, file oltre 1 MiB, cartella al posto del file, file assente: elenco vuoto.
		await writeFile(cache, '{ non valido', 'utf8');
		assert.deepEqual(await listCliAgentModels('codex', home), []);
		await writeFile(cache, JSON.stringify({ models: { slug: 'x' } }), 'utf8');
		assert.deepEqual(await listCliAgentModels('codex', home), []);
		await writeFile(cache, JSON.stringify({ models: [{ slug: 'grande', visibility: 'list', priority: 1, pad: 'x'.repeat(1100 * 1024) }] }), 'utf8');
		assert.deepEqual(await listCliAgentModels('codex', home), []);
		await rm(cache);
		assert.deepEqual(await listCliAgentModels('codex', home), []);
		await mkdir(cache);
		assert.deepEqual(await listCliAgentModels('codex', home), []);
	} finally {
		process.chdir(savedCwd);
		if (savedHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedHome;
		await rm(home, { recursive: true, force: true });
	}
});

test('ricerca nel PATH senza where.exe/which: percorsi accentati, cartelle relative ignorate, percorso tra virgolette', async () => {
	// where.exe scriveva i percorsi nella code page OEM: una cartella con lettere accentate rendeva la CLI «non trovata».
	const temp = await mkdtemp(join(tmpdir(), 'vox-path-'));
	const savedPath = process.env.PATH;
	try {
		const accented = join(temp, 'Niccolò àèìòù');
		const other = join(temp, 'altra');
		await mkdir(accented); await mkdir(other);
		const name = 'cli-finta';
		const binary = join(accented, process.platform === 'win32' ? `${name}.exe` : name);
		await writeFile(binary, '#!/bin/sh\n', { mode: 0o755 });
		// Una cartella con lo stesso nome e (fuori da Windows) un file non eseguibile non contano.
		await mkdir(join(other, process.platform === 'win32' ? `${name}.exe` : name));
		if (process.platform !== 'win32') { await mkdir(join(temp, 'noexec')); await writeFile(join(temp, 'noexec', name), '', { mode: 0o644 }); }
		process.env.PATH = ['relativa', join(temp, 'noexec'), `"${other}"`, accented, accented].join(delimiter);
		// Su Windows l'estensione arriva da PATHEXT, scritta in maiuscolo (.EXE): si usa in minuscolo, come il nome del file.
		assert.deepEqual(await resolveCliCommand(name), { command: binary, args: [] });
		// Un nome con separatori non si cerca nel PATH (i percorsi relativi non sono supportati).
		await assert.rejects(resolveCliCommand(join('Niccolò àèìòù', name)), /non trovata/);
		// «Copia come percorso» di Esplora file mette il percorso tra virgolette.
		assert.deepEqual(await resolveCliCommand(`  "${binary}" `), { command: binary, args: [] });
		process.env.PATH = '';
		await assert.rejects(resolveCliCommand(name), /non trovata/);
	} finally {
		process.env.PATH = savedPath;
		await rm(temp, { recursive: true, force: true });
	}
});

test('un discendente che tiene aperto stdout non blocca la risposta né il timeout', { skip: process.platform === 'win32' && 'su Windows il discendente staccato eredita la console, non la pipe' }, async () => {
	CLI_AGENTS.copilot.buildArgs = fakeArgs('orphan');
	let orphan;
	try {
		const started = Date.now();
		const answer = await runFake({ timeoutMs: 20000, onText: text => { orphan ??= Number(text.split('\n')[0]); } });
		assert.match(answer, /risposta completa$/);
		assert.ok(Date.now() - started < 10000, 'la risposta arriva poco dopo l’uscita della CLI');
	} finally {
		CLI_AGENTS.copilot.buildArgs = originalArgs;
		try { process.kill(orphan); } catch { }
	}
});

test('stdin chiuso da una CLI che esce subito: si vede la causa vera, non l’errore di scrittura', async () => {
	const original = CLI_AGENTS.altra.buildArgs;
	const prompt = 'x'.repeat(2_000_000);
	try {
		CLI_AGENTS.altra.buildArgs = () => [fixture, 'noread'];
		await assert.rejects(runCliAgent({ agent: 'altra', prompt, cwd: folder, command: process.execPath, onText: () => {} }), error => /Not logged in/.test(error.message) && !/stdin/.test(error.message));
		// Una CLI che legge tutto stdin risponde normalmente.
		CLI_AGENTS.altra.buildArgs = () => [fixture, 'stdinecho'];
		const answer = await runCliAgent({ agent: 'altra', prompt, cwd: folder, command: process.execPath, onText: () => {} });
		assert.ok(Number(answer.replace('letti ', '')) > prompt.length, answer);
		// Con codice 0 il prompt non è arrivato per intero: errore, non una risposta a un prompt troncato.
		CLI_AGENTS.altra.buildArgs = () => [fixture, 'noread0'];
		await assert.rejects(runCliAgent({ agent: 'altra', prompt, cwd: folder, command: process.execPath, onText: () => {} }), /stdin/);
	} finally { CLI_AGENTS.altra.buildArgs = original; }
});

test('parser kimi e agy: testo con tool_calls, step tool_call e result.response', () => {
	// kimi: il testo che accompagna una chiamata a strumento non è la risposta (filtro della documentazione di kimi).
	assert.equal(CLI_AGENTS.kimi.parseOutput([
		{ role: 'meta', type: 'system.version', version: '2.7.3' },
		{ role: 'assistant', content: 'finale' },
		{ role: 'assistant', content: 'Ora leggo il file', tool_calls: [{ type: 'function', id: '1', function: { name: 'Read', arguments: '{}' } }] },
		{ role: 'tool', tool_call_id: '1', content: 'nascosto' },
		{ role: 'meta', type: 'session.resume_hint', session_id: 's', command: 'kimi -r s', content: 'To resume this session: kimi -r s' },
	].map(event => JSON.stringify(event)).join('\r\n')), 'finale');
	// agy: «tool_call» azzera come «tool»; senza text_delta vale result.response; righe con CRLF.
	assert.equal(CLI_AGENTS.agy.parseOutput([
		{ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Leggo ' } },
		{ event: 'step_update', step_update: { step_type: 'tool_call', tool_name: 'view_file' } },
		{ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'fin' } },
		{ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'ale' } },
		{ event: 'result', result: { status: 'SUCCESS', response: 'Leggo finale' } },
	].map(event => JSON.stringify(event)).join('\r\n')), 'finale');
	assert.equal(CLI_AGENTS.agy.parseOutput(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: ' solo risultato ' } })), 'solo risultato');
	// codex con righe CRLF (Windows).
	assert.equal(CLI_AGENTS.codex.parseOutput('{"type":"item.completed","item":{"id":"i","type":"agent_message","text":"ok"}}\r\n{"type":"turn.completed","usage":{}}\r\n'), 'ok');
});

// Installazioni finte: <radice>/<prefisso>/node_modules/<nome> con package.json e il file del comando, e il collegamento nel
// PATH come lo crea npm su Linux e macOS (su Windows si usa il percorso a cui arriva resolveCliCommand).
async function installLayout(root, name, version, bin, content = 'binario finto') {
	const dir = join(root, 'lib', 'node_modules', ...name.split('/'));
	const file = join(dir, ...bin.split('/'));
	await mkdir(dirname(file), { recursive: true });
	if (version !== undefined) await writeFile(join(dir, 'package.json'), typeof version === 'string' ? JSON.stringify({ name, version }) : version.raw);
	await writeFile(file, content);
	if (process.platform === 'win32') return file;
	const link = join(root, 'bin', basename(bin).replace(/\.exe$/, ''));
	await mkdir(dirname(link), { recursive: true });
	await symlink(relative(dirname(link), file), link);
	return link;
}

test('versione di OpenCode e Kimi dai file installati, senza avviare la CLI', async () => {
	const root = await mkdtemp(join(tmpdir(), 'vox-cli-variant-'));
	const detect = (agent, command, args = []) => detectCliVariant(agent, { command, args });
	try {
		assert.equal(await detect('opencode', await installLayout(join(root, 'v1'), 'opencode-ai', '1.19.6', 'bin/opencode.exe')), undefined);
		assert.equal(await detect('opencode', await installLayout(join(root, 'v2'), '@opencode/cli', '2.4.1', 'bin/opencode.exe')), 'opencode2');
		assert.equal(await detect('opencode', await installLayout(join(root, 'beta'), '@opencode/cli', '0.0.0-beta-19507', 'bin/opencode.exe')), 'opencode2');
		assert.equal(await detect('opencode', await installLayout(join(root, 'nuovo'), 'opencode-ai', '2.0.0', 'bin/opencode.exe')), 'opencode2');
		// package.json illeggibile, di un altro pacchetto o assente (Homebrew, script di installazione): flag di opencode-ai 1.x
		assert.equal(await detect('opencode', await installLayout(join(root, 'rotto'), '@opencode/cli', { raw: '{"name": "@opencode/cli", ' }, 'bin/opencode.exe')), undefined);
		assert.equal(await detect('opencode', await installLayout(join(root, 'altro'), 'opencode-fork', '9.0.0', 'bin/opencode.exe')), undefined);
		assert.equal(await detect('opencode', await installLayout(join(root, 'brew'), 'senza-pacchetto', undefined, 'bin/opencode.exe')), undefined);
		assert.equal(await detect('opencode', join(root, 'inesistente', 'opencode.exe')), undefined);
		// le altre IA non si controllano
		assert.equal(await detect('codex', await installLayout(join(root, 'codex'), '@opencode/cli', '2.4.1', 'bin/codex.exe')), undefined);

		// Kimi Code (npm): lo script del pacchetto può citare kimi_cli (migrazione dei dati) senza essere la versione Python.
		// Su Windows resolveCliCommand avvia node con lo script come ultimo argomento, dopo le opzioni di Node dello shim.
		const kimiCode = await installLayout(join(root, 'kimi-code'), '@moonshot-ai/kimi-code', '2.7.3', 'dist/main.mjs', '#!/usr/bin/env node\n// importa i dati di kimi_cli\n');
		assert.equal(await detect('kimi', kimiCode), undefined);
		assert.equal(await detect('kimi', process.execPath, [kimiCode]), undefined);
		assert.equal(await detect('kimi', process.execPath, ['--no-warnings', kimiCode]), undefined);
		const opencodeScript = join(root, 'v2', 'lib', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.js');
		await writeFile(opencodeScript, '// script');
		assert.equal(await detect('opencode', process.execPath, [opencodeScript]), 'opencode2');
		assert.equal(await detect('opencode', process.execPath, ['--no-warnings', '--enable-source-maps', opencodeScript]), 'opencode2');
		// kimi-cli Python: script di uv/pip con shebang python e launcher .exe di pip/uv con lo script in coda
		const uv = join(root, 'uv', 'tools', 'kimi-cli', 'bin', 'kimi');
		await mkdir(dirname(uv), { recursive: true });
		await writeFile(uv, `#!${join(dirname(uv), 'python')}\nimport sys\nfrom kimi_cli.__main__ import main\nsys.exit(main())\n`);
		assert.equal(await detect('kimi', uv), 'kimiPython');
		assert.equal(await detect('kimi', process.execPath, ['--no-warnings', uv]), 'kimiPython');
		const launcher = join(root, 'Scripts', 'kimi.exe');
		await mkdir(dirname(launcher), { recursive: true });
		await writeFile(launcher, Buffer.concat([Buffer.from('MZ\x90\x00'), Buffer.alloc(2048), Buffer.from('PK\x03\x04__main__.pyimport re\nfrom kimi_cli.__main__ import main\n')]));
		assert.equal(await detect('kimi', launcher), 'kimiPython');
		if (process.platform !== 'win32') {
			const link = join(root, 'local-bin', 'kimi');
			await mkdir(dirname(link), { recursive: true });
			await symlink(uv, link);
			assert.equal(await detect('kimi', link), 'kimiPython');
		}
		// un eseguibile qualunque (per esempio Kimi Code installato con lo script, un binario Node SEA) non è la versione Python
		assert.equal(await detect('kimi', process.execPath), undefined);
	} finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows: lo shim npm di OpenCode 2.x porta all’.exe del pacchetto @opencode/cli', { skip: process.platform !== 'win32' }, async () => {
	const root = await mkdtemp(join(tmpdir(), 'vox-cli-variant-'));
	try {
		const binary = join(root, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
		await mkdir(dirname(binary), { recursive: true });
		await writeFile(join(root, 'node_modules', '@opencode', 'cli', 'package.json'), JSON.stringify({ name: '@opencode/cli', version: '2.4.1' }));
		await writeFile(binary, 'binario finto');
		const shim = join(root, 'opencode.cmd');
		await writeFile(shim, '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n', 'utf8');
		const executable = await resolveCliCommand(shim);
		assert.deepEqual(executable, { command: binary, args: [] });
		assert.equal(await detectCliVariant('opencode', executable), 'opencode2');
	} finally { await rm(root, { recursive: true, force: true }); }
});

test('OpenCode 2.x finto: argomenti, PWD e cartella di lavoro arrivano alla CLI', { skip: process.platform === 'win32' || /\s/.test(process.execPath) }, async () => {
	const root = await mkdtemp(join(tmpdir(), 'vox-cli-variant-'));
	try {
		// Il comando nel PATH punta all'«eseguibile» del pacchetto, qui uno script Node che risponde come `opencode run --format json`.
		const command = await installLayout(root, '@opencode/cli', '2.4.1', 'bin/opencode.exe', `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(fixture).href)});\n`);
		await chmod(join(root, 'lib', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'), 0o755);
		const answer = JSON.parse(await runCliAgent({ agent: 'opencode', prompt: 'ciao', cwd: folder, command, model: 'provider/modello', onText: () => {} }));
		assert.deepEqual(answer.args.slice(0, 8), ['run', '--standalone', '--format', 'json', '--agent', 'vox', '-m', 'provider/modello']);
		assert.ok(!answer.args.includes('--pure') && !answer.args.includes('--dir'));
		assert.equal(answer.args.at(-2), '--');
		assert.ok(answer.args.at(-1).endsWith('ciao'));
		assert.equal(answer.pwd, folder);
		assert.equal(answer.cwd, folder);
		assert.equal(answer.config.agents.vox.permissions[0].effect, 'deny');
	} finally { await rm(root, { recursive: true, force: true }); }
});

test('Windows: «rem» seguito da «\\», «.», «/» o «:» non è un commento, e il comando che nasconde rende lo shim ambiguo', { skip: process.platform !== 'win32' }, async () => {
	// Provato su cmd.exe: «rem\..\x.exe» avvia x.exe, e dopo «rem.», «rem/x» o «rem:x» un & esegue il comando che segue;
	// dopo «rem », «rem;», «rem=» e «rem,» il resto della riga è un commento.
	const root = await mkdtemp(join(tmpdir(), 'vox-rem-'));
	try {
		const script = join(root, 'node_modules', 'pkg', 'cli.js');
		await mkdir(dirname(script), { recursive: true });
		await writeFile(script, '// cli');
		await writeFile(join(root, 'altro.js'), '// altro');
		const shim = join(root, 'cli.cmd');
		const launch = 'node "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n';
		for (const comment of ['', 'rem node "%dp0%\\altro.js" & node "%dp0%\\altro.js"\r\n', 'rem;x & node "%dp0%\\altro.js"\r\n']) {
			await writeFile(shim, `@ECHO off\r\n${comment}${launch}`);
			assert.deepEqual((await resolveCliCommand(shim)).args, [script], comment);
		}
		for (const hidden of ['rem\\..\\node.exe --require C:\\hook.js "%dp0%\\altro.js"\r\n', 'rem. & node "%dp0%\\altro.js" %*\r\n', 'rem:x & node "%dp0%\\altro.js" %*\r\n', 'rem/x & node "%dp0%\\altro.js" %*\r\n']) {
			await writeFile(shim, `@ECHO off\r\n${hidden}${launch}`);
			await assert.rejects(resolveCliCommand(shim), /non supportato/, hidden);
		}
	} finally { await rm(root, { recursive: true, force: true }); }
});
