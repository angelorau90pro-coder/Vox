// Aggiornamento della versione portatile: confronto delle versioni, lettura della release di GitHub, indirizzi
// consentiti, argomenti dello script e, su Windows, lo script vero eseguito su una portatile finta.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate } from './voxI18n.fixture.mjs';

const read = file => fs.readFile(new URL(file, import.meta.url), 'utf8');
const names = 'VOX_UPDATE_KEEP, VOX_UPDATE_HOSTS, VOX_UPDATE_LATEST_URL, parseVoxVersion, compareVoxVersions, voxUpdateZipName, voxUpdateFromRelease, parseSha256File, isAllowedVoxUpdateURL, voxUpdateBackupName, voxUpdateScriptArgs, voxUpdateScript, parseVoxUpdateOutcome';
const u = evaluate(stripTypeScriptTypes((await read('./voxUpdate.ts')).replace(/^import .*;\r?\n/gm, '')).replace(/^export /gm, '') + `; return { ${names} };`)();

const base = 'https://github.com/angelorau90pro-coder/Vox/releases/download/';
const release = (version, extra = {}) => ({
	tag_name: `v${version}`, draft: false, prerelease: false,
	assets: [
		{ name: `Vox-portable-win32-x64-${version}.zip`, size: 150_000_000, browser_download_url: `${base}v${version}/Vox-portable-win32-x64-${version}.zip` },
		{ name: `Vox-portable-win32-x64-${version}.zip.sha256`, size: 100, browser_download_url: `${base}v${version}/Vox-portable-win32-x64-${version}.zip.sha256` },
	], ...extra,
});

test('versioni: lettura e confronto numerico', () => {
	assert.deepEqual(u.parseVoxVersion('1.2.3'), [1, 2, 3]);
	assert.deepEqual(u.parseVoxVersion(' v10.0.12 '), [10, 0, 12]);
	for (const bad of ['', '1.2', '1.2.3.4', '1.2.x', 'v', '1.2.3-beta', '1..3', null, undefined, 123, '1.2.3\n4']) assert.equal(u.parseVoxVersion(bad), null, String(bad));
	assert.ok(u.compareVoxVersions('1.0.10', '1.0.9') > 0); // non è un confronto fra testi
	assert.ok(u.compareVoxVersions('1.9.9', '2.0.0') < 0);
	assert.equal(u.compareVoxVersions('v1.0.0', '1.0.0'), 0);
	assert.equal(u.compareVoxVersions('1.0', '1.0.0'), null);
});

test('release di GitHub: più nuova, uguale, più vecchia, assente', () => {
	const check = u.voxUpdateFromRelease(release('1.0.1'), '1.0.0');
	assert.equal(check.kind, 'available');
	assert.deepEqual(check.update, {
		version: '1.0.1', zipName: 'Vox-portable-win32-x64-1.0.1.zip', size: 150_000_000,
		zipUrl: `${base}v1.0.1/Vox-portable-win32-x64-1.0.1.zip`, sha256Url: `${base}v1.0.1/Vox-portable-win32-x64-1.0.1.zip.sha256`,
		notesUrl: 'https://github.com/angelorau90pro-coder/Vox/releases/tag/v1.0.1',
	});
	assert.deepEqual(u.voxUpdateFromRelease(release('1.0.0'), '1.0.0'), { kind: 'upToDate', current: '1.0.0', latest: '1.0.0' });
	assert.equal(u.voxUpdateFromRelease(release('0.9.0'), '1.0.0').kind, 'upToDate'); // mai indietro
	for (const nothing of [null, undefined, 'x', {}, { tag_name: 'ultima' }, release('1.0.1', { draft: true }), release('1.0.1', { prerelease: true }), release('1.0.1', { assets: [] }), release('1.0.1', { assets: 'x' })]) {
		assert.deepEqual(u.voxUpdateFromRelease(nothing, '1.0.0'), { kind: 'noRelease', current: '1.0.0' });
	}
	assert.equal(u.voxUpdateFromRelease(release('1.0.1'), 'sconosciuta').kind, 'error');
});

test('release di GitHub: allegati con un indirizzo o una dimensione diversi dal previsto non si accettano', () => {
	const withZipUrl = url => { const r = release('1.0.1'); r.assets[0].browser_download_url = url; return r };
	for (const url of [
		'https://example.org/Vox-portable-win32-x64-1.0.1.zip',
		'http://github.com/angelorau90pro-coder/Vox/releases/download/v1.0.1/Vox-portable-win32-x64-1.0.1.zip',
		'https://github.com/altro/Vox/releases/download/v1.0.1/Vox-portable-win32-x64-1.0.1.zip',
		`${base}v1.0.2/Vox-portable-win32-x64-1.0.1.zip`,
		`${base}v1.0.1/../v1.0.1/Vox-portable-win32-x64-1.0.1.zip`,
		`${base}v1.0.1/Vox-portable-win32-x64-1.0.1.zip?x=1`,
		null, 42,
	]) assert.equal(u.voxUpdateFromRelease(withZipUrl(url), '1.0.0').kind, 'noRelease', String(url));
	// lo zip di un'altra versione o di un altro sistema non conta
	const other = release('1.0.1'); other.assets[0].name = 'Vox-portable-win32-x64-1.0.2.zip';
	assert.equal(u.voxUpdateFromRelease(other, '1.0.0').kind, 'noRelease');
	const noSha = release('1.0.1'); noSha.assets.pop();
	assert.equal(u.voxUpdateFromRelease(noSha, '1.0.0').kind, 'noRelease');
	for (const size of [0, -1, 1.5, '150', undefined, 2 * 1024 * 1024 * 1024]) {
		const r = release('1.0.1'); r.assets[0].size = size;
		assert.equal(u.voxUpdateFromRelease(r, '1.0.0').kind, 'error', String(size));
	}
});

test('file .sha256: impronta da sola o seguita dal nome dello zip', () => {
	const hash = 'a'.repeat(64), zip = 'Vox-portable-win32-x64-1.0.1.zip';
	assert.equal(u.parseSha256File(hash, zip), hash);
	assert.equal(u.parseSha256File(`${hash.toUpperCase()}\r\n`, zip), hash);
	assert.equal(u.parseSha256File(`${hash}  ${zip}\n`, zip), hash);
	assert.equal(u.parseSha256File(`${hash} *${zip}`, zip), hash);
	for (const bad of ['', 'a'.repeat(63), 'g'.repeat(64), `${hash}  altro.zip`, `${hash}\n${hash}`, `<html>${hash}</html>`, null, 5]) assert.equal(u.parseSha256File(bad, zip), null, String(bad));
});

test('indirizzi: solo https verso GitHub e i suoi depositi di allegati', () => {
	assert.equal(u.isAllowedVoxUpdateURL(u.VOX_UPDATE_LATEST_URL), true);
	for (const host of u.VOX_UPDATE_HOSTS) assert.equal(u.isAllowedVoxUpdateURL(`https://${host}/x`), true, host);
	assert.equal(u.isAllowedVoxUpdateURL('https://GITHUB.com/x'), true);
	for (const url of [
		'http://github.com/x', 'https://github.com:444/x', 'https://utente:parola@github.com/x', 'https://github.com.example.org/x',
		'https://example.org/github.com', 'https://raw.githubusercontent.com/x', 'https://evil.objects.githubusercontent.com/x',
		'https://gist.github.com/x', 'file:///C:/x', 'ftp://github.com/x', '', 'github.com', null, undefined, 7,
	]) assert.equal(u.isAllowedVoxUpdateURL(url), false, String(url));
});

test('script: i percorsi passano come parametri e i valori strani si rifiutano', () => {
	const ok = { appDir: 'D:\\Programmi (miei)\\Vox d\'oggi', zipPath: 'D:\\Programmi (miei)\\Vox d\'oggi\\data\\vox-update\\Vox-portable-win32-x64-1.0.1.zip',
		workDir: 'D:\\Programmi (miei)\\Vox d\'oggi\\data\\vox-update', backupName: '1.0.0-20261205-153000', newVersion: '1.0.1', sha256: 'b'.repeat(64), pid: 4321 };
	const script = 'D:\\Programmi (miei)\\Vox d\'oggi\\data\\vox-update\\aggiorna.ps1';
	const args = u.voxUpdateScriptArgs(script, ok);
	assert.deepEqual(args.slice(0, 8), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script]);
	assert.deepEqual(args.slice(8), ['-App', ok.appDir, '-Zip', ok.zipPath, '-Work', ok.workDir, '-Old', ok.backupName, '-Version', '1.0.1', '-Sha256', ok.sha256, '-ProcessId', '4321', '-Avvia']);
	// niente -Command: il testo dello script non si compone mai con i percorsi
	assert.ok(!args.includes('-Command') && !args.includes('-EncodedCommand'));
	for (const bad of [
		{ appDir: 'Vox' }, { appDir: '\\\\server\\Vox' }, { appDir: 'D:\\Vox\\' }, { appDir: 'D:\\Vo"x' }, { appDir: 'D:\\Vox\nx' }, { zipPath: '' }, { workDir: 5 },
		{ backupName: '1.0.0' }, { backupName: '..\\..\\x-20261205-153000' }, { backupName: '1.0.0-20261205-153000; calc' },
		{ newVersion: 'v1.0.1' }, { newVersion: '1.0' }, { newVersion: '1.0.1; calc' }, { newVersion: undefined },
		{ sha256: 'B'.repeat(64) }, { sha256: 'b'.repeat(63) }, { pid: 0 }, { pid: 1.5 }, { pid: '12' },
	]) assert.throws(() => u.voxUpdateScriptArgs(script, { ...ok, ...bad }), JSON.stringify(bad));
	assert.throws(() => u.voxUpdateScriptArgs('aggiorna.ps1', ok));
	assert.equal(u.voxUpdateBackupName('1.0.0', new Date(2026, 11, 5, 9, 7, 3)), '1.0.0-20261205-090703');
	assert.throws(() => u.voxUpdateBackupName('x', new Date()));

	const text = u.voxUpdateScript();
	assert.equal(text, u.voxUpdateScript()); // testo fisso
	assert.match(text, /^# Aggiornamento di Vox portatile\./);
	assert.match(text, /\$keep = @\('data', 'ia-locali', 'LEGGIMI-PORTABILE\.md', 'versioni-precedenti'\)/);
	assert.ok(!/KEEP_LIST|BACKUP_FOLDER|LOG_NAME|OUTCOME_NAME/.test(text));
	// dopo un ripristino riuscito a metà Vox non si riavvia
	assert.match(text, /if \(\$left\.Count -gt 0\) \{ Scrivi 'Vox non viene riavviato/);
	// il ripristino tratta ogni elemento per conto suo e il registro non può fermare il lavoro
	assert.match(text, /foreach \(\$name in \$moved\) \{\s+if \(\$left -contains \$name\) \{ continue \}\s+try \{/);
	assert.match(text, /function Scrivi\(\$t\) \{ try \{/);
	assert.ok(!/Invoke-Expression|\biex\b|Remove-Item -LiteralPath \$App\b|Remove-Item -LiteralPath \$backup -Recurse/.test(text));
	assert.ok(!/(?<!\r)\n/.test(text)); // fine riga di Windows
});

test('servizio principale: rifà il controllo, parte solo a chiusura certa e non usa valori della finestra', async () => {
	const src = await read('../electron-main/voxUpdateMainService.ts');
	const apply = src.slice(src.indexOf('async apply(version: string)'));
	// la finestra passa solo la versione approvata; il resto viene da un controllo nuovo
	assert.match(apply, /const check = await checkVoxUpdate\(this\.productService\.voxVersion \?\? ''\)/);
	assert.match(apply, /check\.kind !== 'available' \|\| check\.update\.version !== version/);
	// lo script parte nell'evento di chiusura, e l'ascolto si toglie se la chiusura è annullata
	assert.ok(apply.indexOf('Event.once(this.lifecycleMainService.onWillShutdown)') < apply.indexOf('await this.lifecycleMainService.quit()'));
	assert.match(apply, /if \(veto\) \{\s+listener\.dispose\(\)/);
	assert.match(apply, /\} catch \(error\) \{\s+\/\/[^\n]*\n\s+listener\?\.dispose\(\)/); // neanche dopo un errore resta in ascolto
	// PowerShell si cerca prima di scaricare e di chiudere: se manca lo dice la finestra ancora aperta
	assert.ok(apply.indexOf('Windows PowerShell was not found') < apply.indexOf('await downloadVoxUpdate('));
	// Vox aspetta il PowerShell che fa partire lo script (non staccato: senza console non lo eseguirebbe) e, se non parte, lo scrive nell'esito
	assert.match(apply, /onWillShutdown\)\(e => e\.join\('vox-update', new Promise<void>\(resolve => \{/);
	assert.match(apply, /spawn\(powershell, args, \{ cwd: workDir, stdio: 'ignore', windowsHide: true \}\)/);
	assert.ok(!apply.includes('detached'));
	assert.match(apply, /if \(code !== 0\) return failed\(t\('error \{0\}', String\(code \?\? signal \?\? '\?'\)\)\)/);
	assert.match(apply, /writeFile\(join\(workDir, VOX_UPDATE_OUTCOME_NAME\), JSON\.stringify\(\{ ok: false, versione: update\.version, messaggio: /);
	// prima di avviare lo script si scrive un esito «non finito», che lo script sostituisce: un mancato avvio non passa in silenzio
	assert.ok(apply.indexOf("outcome(t('The update did not finish") < apply.indexOf('spawn(powershell, args'));
	// la scadenza copre anche la scrittura dell'esito, e dopo l'avvio della chiusura non parte un secondo aggiornamento
	assert.match(apply, /const timer = setTimeout\(\(\) => \{ settled = true; this\.logService\.warn\([^)]*\); resolve\(\) \}, LAUNCH_TIMEOUT\)/);
	assert.match(apply, /\.then\(\(\) => \{\s+\/\/[^\n]*\n\s+if \(settled\) return\s+try \{\s+const child = spawn\(/);
	assert.match(apply, /quitting = true\s+return \{ ok: true \}/);
	assert.match(apply, /if \(!quitting\) this\._busy = false/);
	assert.match(apply, /join\(process\.env\['SystemRoot'\] \|\| 'C:\\\\Windows', 'System32', 'WindowsPowerShell', 'v1\.0', 'powershell\.exe'\)/);
	assert.match(apply, /writeFile\(scriptPath, '\\uFEFF' \+ voxUpdateScript\(\), 'utf8'\)/);
	// solo la portatile per Windows, impacchettata, con `data` accanto a Vox.exe
	const portable = src.slice(src.indexOf('private _portable()'), src.indexOf('async check()'));
	assert.match(portable, /process\.platform !== 'win32' \|\| process\.arch !== 'x64' \|\| !this\.environmentMainService\.isBuilt \|\| !data/);
	assert.ok(portable.includes(String.raw`!/^[A-Za-z]:\\.*[^\\]$/.test(appDir)`)); // non una cartella di rete, non la radice
	// il controllo all'avvio risponde a una finestra sola
	assert.match(src, /if \(!portable \|\| this\._startupDone\) return null\s+this\._startupDone = true/);
	assert.match(portable, /resolve\(data\)\.toLowerCase\(\) !== join\(appDir, 'data'\)\.toLowerCase\(\)/);
	// registrazione nel processo principale e nella finestra
	const app = await read('../../../../code/electron-main/app.ts');
	assert.match(app, /services\.set\(IVoxUpdateService, new SyncDescriptor\(VoxUpdateMainService, undefined, false\)\)/);
	assert.match(app, /registerChannel\(VOX_UPDATE_CHANNEL, voxUpdateChannel\)/);
	const contribution = await read('../browser/vox.contribution.ts');
	assert.match(contribution, /import '\.\/voxUpdateContrib\.js'/);
	assert.match(contribution, /import '\.\.\/common\/voxUpdateService\.js'/);
});

test('finestra: l\'aggiornamento parte solo dal pulsante e l\'avviso all\'avvio si può spegnere', async () => {
	const src = await read('../browser/voxUpdateContrib.ts');
	// `apply` si chiama in un posto solo: dentro applyUpdate, che parte dal pulsante «Aggiorna e riavvia»
	assert.equal(src.match(/\.apply\(/g).length, 1);
	assert.equal(src.match(/applyUpdate\(/g).length, 2); // definizione e pulsante
	assert.match(src, /\{ label: t\('Update and Restart'\), run: \(\) => \{ applyUpdate\(update, s\) \} \}/);
	assert.match(src, /\{ label: t\('Release Notes'\), keepOpen: true,/);
	assert.match(src, /update\.startup\(mode !== 'none' && mode !== 'manual'\)/);
	assert.match(src, /if \(startup\.check\?\.kind === 'available'\) offerUpdate\(/);
	// la voce nella barra di stato: sempre visibile, un clic cerca gli aggiornamenti, in evidenza se c'è una versione nuova
	assert.match(src, /statusbarService\.addEntry\(statusIdle\(productService\.voxVersion \?\? ''\), 'vox\.update', StatusbarAlignment\.RIGHT, 50\)/);
	assert.equal(src.match(/command: VOX_CHECK_UPDATE_ACTION_ID/g).length, 2);
	assert.match(src, /statusEntry\?\.update\(statusAvailable\(update\.version\)\)/);
	// l'esito si toglie dal disco solo dopo che una finestra l'ha mostrato
	assert.match(src, /if \(startup\.outcome\) \{ showOutcome\(startup\.outcome, s\); update\.outcomeShown\(\)/); // all'avvio errori e «nessuna novità» restano in silenzio
});

test('impostazioni: il pulsante «Cerca aggiornamenti» lancia lo stesso comando della barra di stato', async () => {
	const settings = await read('../browser/react/src/vox-settings-tsx/Settings.tsx');
	const contrib = await read('../browser/voxUpdateContrib.ts');
	const i18n = await read('./voxI18n.ts');
	// l'interfaccia React non importa il modulo del comando: l'identificativo scritto lì deve restare quello registrato
	const id = contrib.match(/export const VOX_CHECK_UPDATE_ACTION_ID = '([^']+)'/)[1];
	const button = settings.match(/<VoxButtonBgDarken[^>]*onClick=\{\(\) => \{ commandService\.executeCommand\('([^']+)'\) \}\}>\s*\{t\("Check for Updates"\)\}<\/VoxButtonBgDarken>/);
	assert.ok(button, 'pulsante assente');
	assert.equal(button[1], id);
	// sta nella scheda «Generali», con il suo titolo e la spiegazione di che cosa fa
	const general = settings.slice(settings.indexOf('{/* General section */}'), settings.indexOf('{/* MCP section */}'));
	assert.ok(general.includes(button[0]) && general.includes('{t("Updates")}'));
	for (const text of ['Updates', 'Check for Updates', 'The portable version of Vox updates itself from the releases published on GitHub. Your settings, chats and local AI stay where they are.']) {
		assert.ok(settings.includes(`t(${JSON.stringify(text)})`), text);
		assert.match(i18n, new RegExp(`\\n\\t${JSON.stringify(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: "[^"\\n]+",`), text);
	}
});

// ---- lo script vero, su una portatile finta ----
const windows = process.platform === 'win32';
const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const exists = file => fs.stat(file).then(() => true, () => false);

async function portable(t) {
	// nome con spazio, parentesi, apice e altri segni ammessi da Windows: i percorsi passano come parametri e non devono dare problemi
	const root = await fs.mkdtemp(join(tmpdir(), "vox agg (prova) d'oggi & 100% $x [1],=~#@-"));
	t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
	const app = join(root, 'Vox portatile'), work = join(app, 'data', 'vox-update'), source = join(root, 'nuova versione');
	const write = async (file, text) => { await fs.mkdir(join(file, '..'), { recursive: true }); await fs.writeFile(file, text) };
	await write(join(app, 'Vox.exe'), 'vecchio');
	await write(join(app, 'resources', 'app', 'product.json'), '{"voxVersion":"1.0.0"}');
	await write(join(app, 'solo-nella-vecchia.txt'), 'x');
	await write(join(app, 'data', 'user-data', 'impostazioni.json'), 'le mie impostazioni');
	await write(join(app, 'ia-locali', 'modelli', 'modello.gguf'), 'GGUF il mio modello');
	await write(join(app, 'LEGGIMI-PORTABILE.md'), 'leggimi');
	await write(join(app, 'versioni-precedenti', '0.9.0-20261101-100000', 'Vox.exe'), 'ancora più vecchio');
	await fs.mkdir(work, { recursive: true });
	await write(join(source, 'Vox.exe'), 'nuovo');
	await write(join(source, 'resources', 'app', 'product.json'), '{"voxVersion":"1.0.1"}');
	await write(join(source, 'resources', 'app', 'out', 'main.js'), '// avvio');
	await write(join(source, 'solo-nella-nuova.txt'), 'y');
	const zip = join(work, 'Vox-portable-win32-x64-1.0.1.zip');
	const makeZip = async (from = source) => {
		execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:VOX_DA, $env:VOX_A)'],
			{ env: { ...process.env, VOX_DA: from, VOX_A: zip } });
		return createHash('sha256').update(await fs.readFile(zip)).digest('hex');
	};
	const script = join(work, 'aggiorna.ps1');
	await fs.writeFile(script, '\uFEFF' + u.voxUpdateScript(), 'utf8');
	const run = (sha256, ...extra) => spawnSync(powershell, [...u.voxUpdateScriptArgs(script, { appDir: app, zipPath: zip, workDir: work, backupName: '1.0.0-20261205-153000', newVersion: '1.0.1', sha256, pid: 999999 }).filter(a => a !== '-Avvia'), '-Attesa', '1', '-NoRestart', ...extra], { encoding: 'utf8' });
	// come fa Vox in chiusura: con -Avvia lo script fa solo partire, in un processo suo, la copia che lavora
	const launch = sha256 => spawnSync(powershell, [...u.voxUpdateScriptArgs(script, { appDir: app, zipPath: zip, workDir: work, backupName: '1.0.0-20261205-153000', newVersion: '1.0.1', sha256, pid: 999999 }), '-Attesa', '1', '-NoRestart'], { cwd: work, encoding: 'utf8', stdio: 'ignore', windowsHide: true });
	const text = file => fs.readFile(join(app, file), 'utf8');
	const untouched = async () => {
		assert.equal(await text('data/user-data/impostazioni.json'), 'le mie impostazioni');
		assert.equal(await text('ia-locali/modelli/modello.gguf'), 'GGUF il mio modello');
		assert.equal(await text('LEGGIMI-PORTABILE.md'), 'leggimi');
		assert.equal(await text('versioni-precedenti/0.9.0-20261101-100000/Vox.exe'), 'ancora più vecchio');
	};
	const stillOld = async () => {
		assert.equal(await text('Vox.exe'), 'vecchio');
		assert.equal(await text('resources/app/product.json'), '{"voxVersion":"1.0.0"}');
		assert.equal(await text('solo-nella-vecchia.txt'), 'x');
		assert.equal(await exists(join(app, 'solo-nella-nuova.txt')), false);
		assert.equal(await exists(join(app, 'versioni-precedenti', '1.0.0-20261205-153000')), false);
		await untouched();
	};
	const outcome = async () => u.parseVoxUpdateOutcome(await fs.readFile(join(work, 'esito.json'), 'utf8'));
	return { app, work, source, zip, makeZip, run, launch, text, untouched, stillOld, write, outcome, log: () => fs.readFile(join(work, 'aggiornamento.log'), 'utf8') };
}

test('script: sostituisce i file dell\'app, conserva quelli di prima e non tocca data e ia-locali', { skip: !windows }, async t => {
	const p = await portable(t);
	const result = p.run(await p.makeZip());
	assert.equal(result.status, 0, result.stderr + result.stdout + await p.log().catch(() => ''));
	assert.equal(await p.text('Vox.exe'), 'nuovo');
	assert.equal(await p.text('resources/app/product.json'), '{"voxVersion":"1.0.1"}');
	assert.equal(await p.text('solo-nella-nuova.txt'), 'y');
	// un file che c'era solo nella versione di prima non resta in mezzo a quella nuova
	assert.equal(await exists(join(p.app, 'solo-nella-vecchia.txt')), false);
	// la versione di prima è intera nella cartella di riserva
	const old = 'versioni-precedenti/1.0.0-20261205-153000/';
	assert.equal(await p.text(old + 'Vox.exe'), 'vecchio');
	assert.equal(await p.text(old + 'resources/app/product.json'), '{"voxVersion":"1.0.0"}');
	assert.equal(await p.text(old + 'solo-nella-vecchia.txt'), 'x');
	await p.untouched();
	// zip e cartella di prova non restano; il registro racconta che cosa è successo, con le lettere accentate intere
	assert.equal(await exists(p.zip), false);
	assert.equal(await exists(join(p.work, 'nuova')), false);
	assert.match(await p.log(), /inizio: 1\.0\.0-20261205-153000 -> 1\.0\.1 \(Vox-portable-win32-x64-1\.0\.1\.zip\)[\s\S]*sposto i file di prima in[\s\S]*fatto: versione 1\.0\.1 al suo posto \(3 elementi\)/);
	assert.deepEqual(await p.outcome(), { ok: true, version: '1.0.1', message: '' });
});

test('script: avviato come fa Vox (-Avvia) finisce subito e il lavoro lo fa un processo a parte', { skip: !windows }, async t => {
	const p = await portable(t);
	const started = Date.now();
	const result = p.launch(await p.makeZip());
	assert.equal(result.status, 0, await p.log().catch(() => 'nessun registro'));
	// chi avvia non aspetta lo scambio: l'esito arriva dopo, scritto dalla copia che lavora
	let outcome = null;
	for (let i = 0; i < 120 && !outcome; i++) { await new Promise(resolve => setTimeout(resolve, 500)); outcome = await p.outcome().catch(() => null) }
	assert.deepEqual(outcome, { ok: true, version: '1.0.1', message: '' }, 'dopo ' + (Date.now() - started) + ' ms: ' + await p.log().catch(() => 'nessun registro'));
	assert.equal(await p.text('Vox.exe'), 'nuovo');
	assert.equal(await p.text('versioni-precedenti/1.0.0-20261205-153000/Vox.exe'), 'vecchio');
	await p.untouched();
	// un valore che non può stare in una riga di comando ferma l'avvio con un errore, senza far partire niente
	const bad = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(p.work, 'aggiorna.ps1'), '-App', p.app, '-Zip', p.zip, '-Work', p.work, '-Old', 'x y', '-Version', '1.0.1', '-Sha256', 'a'.repeat(64), '-Avvia'], { encoding: 'utf8' });
	assert.equal(bad.status, 1);
	assert.match(await p.log(), /ERRORE: lo script non è partito: nome della cartella di riserva non valido: x y/);
});

test('script: zip con un\'impronta diversa, senza Vox.exe o con una cartella dell\'utente → niente cambia', { skip: !windows }, async t => {
	const p = await portable(t);
	await p.makeZip();
	let result = p.run('0'.repeat(64));
	assert.equal(result.status, 1);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: lo zip non è quello verificato/);
	const failed = await p.outcome();
	assert.equal(failed.ok, false); assert.equal(failed.version, '1.0.1'); assert.match(failed.message, /lo zip non è quello verificato/);

	await fs.rm(p.zip);
	await fs.rm(join(p.source, 'Vox.exe'));
	result = p.run(await p.makeZip());
	assert.equal(result.status, 1);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: nello zip manca Vox\.exe/);

	await fs.rm(p.zip);
	await p.write(join(p.source, 'Vox.exe'), 'nuovo');
	await p.write(join(p.source, 'data', 'user-data', 'impostazioni.json'), 'impostazioni di un altro');
	result = p.run(await p.makeZip());
	assert.equal(result.status, 1);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: lo zip contiene «data», che è dell'utente/);

	// lo zip di un'altra versione, o senza i file dell'app, non prende il posto di quella che funziona
	await fs.rm(p.zip);
	await fs.rm(join(p.source, 'data'), { recursive: true });
	await p.write(join(p.source, 'resources', 'app', 'product.json'), '{"voxVersion":"1.0.2"}');
	result = p.run(await p.makeZip());
	assert.equal(result.status, 1);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: nello zip c'è la versione «1\.0\.2», non la 1\.0\.1/);
	// la versione giusta ma senza il file da cui parte l'app
	await fs.rm(p.zip);
	await p.write(join(p.source, 'resources', 'app', 'product.json'), '{"voxVersion":"1.0.1"}');
	await fs.rm(join(p.source, 'resources', 'app', 'out', 'main.js'));
	result = p.run(await p.makeZip());
	assert.equal(result.status, 1);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: nello zip manca resources\\app\\out\\main\.js/);
	await fs.rm(p.zip);
	await fs.rm(join(p.source, 'resources'), { recursive: true });
	result = p.run(await p.makeZip());
	assert.equal(result.status, 1);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: nello zip manca resources\\app\\product\.json/);
});

test('script: se un file non si può spostare, rimette a posto la versione di prima', { skip: !windows }, async t => {
	const p = await portable(t);
	const sha256 = await p.makeZip();
	// un file dell'app tenuto aperto senza permesso di rinomina, come farebbe un programma che lo sta usando
	const holder = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command',
		'$f = [IO.File]::Open($env:VOX_FILE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read); Write-Output pronto; Start-Sleep -Seconds 120'],
		{ env: { ...process.env, VOX_FILE: join(p.app, 'solo-nella-vecchia.txt') }, stdio: ['ignore', 'pipe', 'ignore'] });
	t.after(() => holder.kill());
	await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('exit', () => reject(new Error('il blocco non è partito'))) });
	const result = p.run(sha256);
	holder.kill();
	await new Promise(resolve => holder.once('exit', resolve));
	assert.equal(result.status, 1, result.stderr + result.stdout);
	await p.stillOld();
	assert.match(await p.log(), /ERRORE: [\s\S]*rimessa a posto la versione di prima/);
	// lo zip verificato resta: l'aggiornamento si può riprovare
	assert.equal(await exists(p.zip), true);
	assert.equal((await p.outcome()).ok, false);
});

test('esito dell\'ultimo aggiornamento: si legge solo un file scritto dallo script', () => {
	assert.deepEqual(u.parseVoxUpdateOutcome('\uFEFF{"ok":true,"versione":"1.0.1","messaggio":""}'), { ok: true, version: '1.0.1', message: '' });
	assert.deepEqual(u.parseVoxUpdateOutcome('{"ok":false,"versione":"1.0.1","messaggio":"lo zip non è quello verificato"}'), { ok: false, version: '1.0.1', message: 'lo zip non è quello verificato' });
	assert.equal(u.parseVoxUpdateOutcome(JSON.stringify({ ok: false, versione: '1.0.1', messaggio: 'x'.repeat(2000) })).message.length, 500);
	for (const bad of ['', 'x', 'null', '[]', '{"ok":"true","versione":"1.0.1"}', '{"ok":true}', '{"ok":true,"versione":"ultima"}', null, 5]) assert.equal(u.parseVoxUpdateOutcome(bad), null, String(bad));
});

test('script: a lavoro finito riavvia Vox anche da una cartella con parentesi quadre nel nome', { skip: !windows }, async t => {
	const p = await portable(t);
	assert.ok(p.app.includes('[1]'));
	// un programma vero al posto di Vox.exe: finisce subito da solo
	await fs.copyFile(join(process.env.SystemRoot || 'C:/Windows', 'System32', 'whoami.exe'), join(p.source, 'Vox.exe'));
	const sha256 = await p.makeZip();
	const args = u.voxUpdateScriptArgs(join(p.work, 'aggiorna.ps1'), { appDir: p.app, zipPath: p.zip, workDir: p.work, backupName: '1.0.0-20261205-153000', newVersion: '1.0.1', sha256, pid: 999999 }).filter(a => a !== '-Avvia');
	const result = spawnSync(powershell, [...args, '-Attesa', '1'], { cwd: p.work, encoding: 'utf8' });
	assert.equal(result.status, 0, result.stderr + result.stdout);
	const log = await p.log();
	assert.match(log, /Vox riavviato/);
	assert.doesNotMatch(log, /ERRORE/);
});
