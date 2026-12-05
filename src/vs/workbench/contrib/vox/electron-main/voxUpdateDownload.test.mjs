// Aggiornamento della portatile: richiesta a GitHub e scarico dello zip, con rete finta e disco vero (cartella temporanea).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../common/voxI18n.fixture.mjs';

const strip = async file => stripTypeScriptTypes((await fs.readFile(new URL(file, import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, '')).replace(/^export /gm, '');
const { checkVoxUpdate, downloadVoxUpdate } = evaluate('createHash', 'mkdir', 'open', 'rename', 'unlink', 'join',
	await strip('../common/voxUpdate.ts') + await strip('./voxUpdateDownload.ts') + '; return { checkVoxUpdate, downloadVoxUpdate };')(createHash, fs.mkdir, fs.open, fs.rename, fs.unlink, join);

const base = 'https://github.com/angelorau90pro-coder/Vox/releases/download/v1.0.1/';
const zipName = 'Vox-portable-win32-x64-1.0.1.zip';
const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('contenuto dello zip di Vox')]);
const sha = data => createHash('sha256').update(data).digest('hex');
const update = { version: '1.0.1', zipName, zipUrl: base + zipName, sha256Url: base + zipName + '.sha256', size: zip.length, notesUrl: 'x' };
const reply = (data, status = 200, headers = {}) => new Response(data, { status, headers });
const redirect = location => reply(null, 302, { location });

async function setup(t, responses) {
	const folder = await fs.mkdtemp(join(tmpdir(), 'vox-update-'));
	t.after(() => fs.rm(folder, { recursive: true, force: true }));
	const calls = [];
	const rt = { ...fs, createHash, idleTimeout: 2000, fetch: async (url, options) => {
		calls.push(url);
		assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual'); assert.equal(options.credentials, 'omit');
		assert.equal(options.referrerPolicy, 'no-referrer'); assert.equal(options.body, undefined);
		// a GitHub non arriva niente dell'utente: solo il nome del programma e il tipo di risposta voluto
		assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Accept-Encoding', 'User-Agent']); assert.equal(options.headers['Accept-Encoding'], 'identity'); assert.equal(options.headers['User-Agent'], 'Vox');
		const next = responses.shift(); assert.ok(next, 'richiesta inattesa: ' + url);
		return typeof next === 'function' ? next(url, options) : next;
	} };
	const work = join(folder, 'data', 'vox-update');
	return { rt, calls, work, files: () => fs.readdir(work).catch(() => []) };
}

test('controllo: release più nuova, nessuna release, errori di GitHub e di rete', async t => {
	const release = { tag_name: 'v1.0.1', assets: [{ name: zipName, size: 5000, browser_download_url: base + zipName }, { name: zipName + '.sha256', size: 90, browser_download_url: base + zipName + '.sha256' }] };
	let s = await setup(t, [reply(JSON.stringify(release))]);
	const check = await checkVoxUpdate('1.0.0', s.rt);
	assert.equal(check.kind, 'available'); assert.equal(check.update.version, '1.0.1');
	assert.deepEqual(s.calls, ['https://api.github.com/repos/angelorau90pro-coder/Vox/releases/latest']);
	s = await setup(t, [reply(JSON.stringify(release))]);
	assert.equal((await checkVoxUpdate('1.0.1', s.rt)).kind, 'upToDate');
	s = await setup(t, [reply('{"message":"Not Found"}', 404)]);
	assert.deepEqual(await checkVoxUpdate('1.0.0', s.rt), { kind: 'noRelease', current: '1.0.0' });
	s = await setup(t, [reply('limite', 403)]);
	assert.deepEqual(await checkVoxUpdate('1.0.0', s.rt), { kind: 'error', message: 'GitHub ha risposto con l\'errore 403.' });
	s = await setup(t, [reply('<html>')]);
	assert.equal((await checkVoxUpdate('1.0.0', s.rt)).kind, 'error');
	s = await setup(t, [() => { throw new Error('rete assente') }]);
	assert.deepEqual(await checkVoxUpdate('1.0.0', s.rt), { kind: 'error', message: 'rete assente' });
	// un reindirizzamento fuori da GitHub non si segue
	s = await setup(t, [redirect('https://example.org/releases/latest')]);
	assert.match((await checkVoxUpdate('1.0.0', s.rt)).message, /non è consentito: https:\/\/example\.org/);
	assert.equal(s.calls.length, 1);
});

test('scarico: zip accettato solo con dimensione, impronta e formato giusti', async t => {
	const s = await setup(t, [reply(`${sha(zip)}  ${zipName}\n`), redirect('https://release-assets.githubusercontent.com/zip?firma=1'), reply(zip)]);
	const result = await downloadVoxUpdate(update, s.work, s.rt);
	assert.deepEqual(result, { zipPath: join(s.work, zipName), sha256: sha(zip) });
	assert.deepEqual(await fs.readFile(result.zipPath), zip);
	assert.deepEqual(await s.files(), [zipName]);
	assert.deepEqual(s.calls, [update.sha256Url, update.zipUrl, 'https://release-assets.githubusercontent.com/zip?firma=1']);
	// un secondo scarico sostituisce lo zip rimasto da un tentativo precedente
	s.rt.fetch = async url => url.endsWith('.sha256') ? reply(sha(zip)) : reply(zip);
	assert.equal((await downloadVoxUpdate(update, s.work, s.rt)).sha256, sha(zip));
	assert.deepEqual(await s.files(), [zipName]);
});

test('scarico: file sbagliati non restano sul disco', async t => {
	const other = Buffer.concat([zip.subarray(0, zip.length - 1), Buffer.from('X')]);
	const notZip = Buffer.from('MZ' + 'x'.repeat(zip.length - 2));
	const cases = [
		[[reply('non trovato', 404)], /non ha un file SHA-256 valido/],
		[[reply(`${sha(zip)}  altro.zip`)], /non ha un file SHA-256 valido/],
		[[reply(sha(zip)), reply('errore', 500)], /errore 500/],
		[[reply(sha(zip)), reply(zip.subarray(0, 10))], /dimensione sbagliata \(10 byte invece di 30\)/],
		[[reply(sha(zip)), reply(Buffer.concat([zip, zip]))], /dimensione sbagliata/],
		[[reply(sha(zip)), reply(other)], /non corrisponde alla sua impronta/],
		[[reply(sha(notZip)), reply(notZip)], /non è un file zip/],
		[[reply(sha(zip)), redirect('https://example.org/zip')], /non è consentito/],
		// un intermediario che comprime la risposta: i byte non sarebbero quelli pubblicati
		[[reply(sha(zip)), reply(zip, 200, { 'content-encoding': 'gzip' })], /compresso lungo la strada \(gzip\)/],
		[[reply(sha(zip)), ...Array.from({ length: 6 }, () => redirect('https://github.com/x'))], /Troppi reindirizzamenti/],
		[[reply(sha(zip)), () => { throw new Error('rete caduta') }], /rete caduta/],
	];
	for (const [responses, error] of cases) {
		const s = await setup(t, responses);
		await assert.rejects(downloadVoxUpdate(update, s.work, s.rt), error);
		assert.deepEqual(await s.files(), [], String(error));
	}
	assert.equal(zip.length, 30);
});

test('scarico: un server che smette di rispondere non tiene fermo l\'aggiornamento', async t => {
	// come la rete vera: quando la richiesta viene chiusa, la lettura in corso finisce con un errore
	let stream;
	const stalled = new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(zip.subarray(0, 8)) } }));
	const s = await setup(t, [reply(sha(zip)), (url, options) => { options.signal.addEventListener('abort', () => stream.error(new Error('richiesta chiusa'))); return stalled }]);
	s.rt.idleTimeout = 200;
	await assert.rejects(downloadVoxUpdate(update, s.work, s.rt), /GitHub non ha risposto in tempo/);
	assert.deepEqual(await s.files(), []);
});

test('scarico: scritture a pezzi arrivano intere sul disco; un disco che non scrive ferma tutto e chiude la risposta', async t => {
	// un disco lento: ogni scrittura accetta al massimo due byte
	let s = await setup(t, [reply(sha(zip)), reply(zip)]);
	let writes = 0;
	s.rt.open = async (path, flags) => {
		const file = await fs.open(path, flags);
		return { write: (data, offset, length) => { writes++; return file.write(data, offset, Math.min(2, length)) }, close: () => file.close() };
	};
	const result = await downloadVoxUpdate(update, s.work, s.rt);
	assert.deepEqual(await fs.readFile(result.zipPath), zip);
	assert.ok(writes >= zip.length / 2, 'scritture: ' + writes);

	// un disco che non accetta più niente: errore, nessun file, e la risposta di GitHub viene chiusa (non resta appesa)
	let cancelled = false;
	const body = new ReadableStream({ start(controller) { controller.enqueue(zip.subarray(0, 8)) }, cancel() { cancelled = true } });
	s = await setup(t, [reply(sha(zip)), new Response(body)]);
	s.rt.open = async (path, flags) => {
		const file = await fs.open(path, flags);
		return { write: async () => ({ bytesWritten: 0 }), close: () => file.close() };
	};
	await assert.rejects(downloadVoxUpdate(update, s.work, s.rt), /Non è stato possibile scrivere l.aggiornamento sul disco/);
	assert.equal(cancelled, true);
	assert.deepEqual(await s.files(), []);
});
