/*--------------------------------------------------------------------------------------
 *  Vox: aggiornamento della versione portatile, la parte che parla con GitHub e scrive lo zip sul disco.
 *--------------------------------------------------------------------------------------*/

// A GitHub arriva solo la richiesta dell'ultima release e dei suoi due allegati: nessun dato dell'utente.
// Rete e disco passano da `rt`, così le prove non toccano né l'una né l'altro.
import { createHash } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../common/voxI18n.js';
import { isAllowedVoxUpdateURL, parseSha256File, VOX_UPDATE_LATEST_URL, VOX_UPDATE_MAX_REDIRECTS, VoxUpdateCheck, voxUpdateFromRelease, VoxUpdateInfo } from '../common/voxUpdate.js';

export type VoxUpdateRuntime = {
	fetch: typeof fetch, open: typeof open, rename: typeof rename, unlink: typeof unlink, mkdir: typeof mkdir,
	createHash: typeof createHash, idleTimeout?: number,
}
const runtime: VoxUpdateRuntime = { fetch, open, rename, unlink, mkdir, createHash };

const IDLE_TIMEOUT_MS = 60_000
const MAX_TEXT_BYTES = 2 * 1024 * 1024 // risposta dell'API e file dell'impronta: testi piccoli

// Una richiesta che segue a mano i reindirizzamenti, uno per volta, e solo verso i siti dell'aggiornamento.
// Restituisce la risposta e un `touch` da chiamare a ogni pezzo ricevuto: senza dati per un minuto la richiesta si chiude.
async function request(url: string, accept: string, rt: VoxUpdateRuntime): Promise<{ response: Response, touch: () => void, done: () => void, timedOut: () => boolean }> {
	if (!isAllowedVoxUpdateURL(url)) throw new Error(t('The update address is not allowed: {0}', url))
	const controller = new AbortController()
	let timer: ReturnType<typeof setTimeout> | undefined
	const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), rt.idleTimeout ?? IDLE_TIMEOUT_MS) }
	const done = () => clearTimeout(timer)
	try {
		for (let redirects = 0; ; redirects++) {
			touch()
			const response = await rt.fetch(url, { method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', headers: { 'User-Agent': 'Vox', 'Accept': accept, 'Accept-Encoding': 'identity' }, signal: controller.signal })
			if (![301, 302, 303, 307, 308].includes(response.status)) return { response, touch, done, timedOut: () => controller.signal.aborted }
			await response.body?.cancel().catch(() => { })
			const location = response.headers.get('location')
			if (redirects >= VOX_UPDATE_MAX_REDIRECTS) throw new Error(t('Too many redirects while downloading the update.'))
			try { url = location ? new URL(location, url).href : '' } catch { url = '' }
			if (!isAllowedVoxUpdateURL(url)) throw new Error(t('The update address is not allowed: {0}', url))
		}
	} catch (error) {
		done()
		if (controller.signal.aborted) throw new Error(t('GitHub did not answer in time.'))
		throw error
	}
}

async function readText(url: string, accept: string, rt: VoxUpdateRuntime): Promise<{ status: number, text: string }> {
	const { response, touch, done, timedOut } = await request(url, accept, rt)
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
	try {
		if (!response.body) return { status: response.status, text: '' }
		reader = response.body.getReader()
		const chunks: Uint8Array[] = []
		let size = 0
		for (; ;) {
			const { done: finished, value } = await reader.read()
			if (finished) break
			touch()
			size += value.byteLength
			if (size > MAX_TEXT_BYTES) { await reader.cancel().catch(() => { }); throw new Error(t('The answer from GitHub is too large.')) }
			chunks.push(value)
		}
		return { status: response.status, text: Buffer.concat(chunks).toString('utf8') }
	} catch (error) {
		// la risposta la chiude chi la sta leggendo: lo stream, bloccato dal lettore, rifiuterebbe
		await (reader ? reader.cancel() : response.body?.cancel())?.catch(() => { })
		if (timedOut()) throw new Error(t('GitHub did not answer in time.'))
		throw error
	} finally { done() }
}

/** Chiede a GitHub qual è l'ultima release e dice se è più nuova della versione in uso. */
export async function checkVoxUpdate(currentVersion: string, rt: VoxUpdateRuntime = runtime): Promise<VoxUpdateCheck> {
	try {
		const { status, text } = await readText(VOX_UPDATE_LATEST_URL, 'application/vnd.github+json', rt)
		// 404: il repository non ha ancora nessuna release
		if (status === 404) return { kind: 'noRelease', current: currentVersion }
		if (status !== 200) return { kind: 'error', message: t('GitHub answered with error {0}.', status) }
		let release: unknown
		try { release = JSON.parse(text) } catch { return { kind: 'error', message: t('The answer from GitHub cannot be read.') } }
		return voxUpdateFromRelease(release, currentVersion)
	} catch (error) {
		return { kind: 'error', message: error instanceof Error ? error.message : String(error) }
	}
}

/**
 * Scarica lo zip della release in `workDir` e lo accetta solo se dimensione e impronta SHA256 sono quelle pubblicate
 * e se è davvero uno zip. Restituisce il percorso del file e la sua impronta. Un file sbagliato non resta sul disco.
 * L'impronta sta nella stessa release dello zip: protegge da uno scarico rovinato o troncato, non da chi riuscisse
 * a pubblicare una release al posto dell'autore.
 */
export async function downloadVoxUpdate(update: VoxUpdateInfo, workDir: string, rt: VoxUpdateRuntime = runtime): Promise<{ zipPath: string, sha256: string }> {
	const published = await readText(update.sha256Url, 'application/octet-stream', rt)
	const expected = published.status === 200 ? parseSha256File(published.text, update.zipName) : null
	if (!expected) throw new Error(t('The update has no valid SHA-256 file.'))

	await rt.mkdir(workDir, { recursive: true })
	const zipPath = join(workDir, update.zipName), partial = zipPath + '.parziale'
	const { response, touch, done, timedOut } = await request(update.zipUrl, 'application/octet-stream', rt)
	let complete = false
	// chi legge la risposta: va chiuso lui (non lo stream, che gli appartiene) se qualcosa va storto a metà
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
	try {
		if (response.status !== 200 || !response.body) throw new Error(t('GitHub answered with error {0}.', response.status))
		// un intermediario che comprime la risposta cambierebbe i byte: dimensione e impronta non tornerebbero mai
		const encoding = (response.headers.get('content-encoding') ?? '').trim().toLowerCase()
		if (encoding !== '' && encoding !== 'identity') throw new Error(t('The update arrived compressed in transit ({0}): it cannot be checked.', encoding))
		const hash = rt.createHash('sha256')
		const file = await rt.open(partial, 'w')
		let size = 0, magic = Buffer.alloc(0)
		try {
			reader = response.body.getReader()
			for (; ;) {
				const { done: finished, value } = await reader.read()
				if (finished) break
				touch()
				size += value.byteLength
				// più lungo di quanto pubblicato: non è il nostro zip, inutile continuare
				if (size > update.size) { await reader.cancel().catch(() => { }); break }
				if (magic.length < 4) magic = Buffer.concat([magic, Buffer.from(value)]).subarray(0, 4)
				hash.update(value)
				// una scrittura può fermarsi a metà: si continua finché il pezzo è tutto sul disco
				for (let offset = 0; offset < value.byteLength;) {
					const { bytesWritten } = await file.write(value, offset, value.byteLength - offset)
					if (bytesWritten <= 0) throw new Error(t('The update could not be written to disk.'))
					offset += bytesWritten
				}
			}
		} finally { await file.close() }
		const sha256 = hash.digest('hex')
		if (size !== update.size) throw new Error(t('The downloaded update has the wrong size ({0} bytes instead of {1}).', size, update.size))
		if (sha256 !== expected) throw new Error(t('The downloaded update does not match its SHA-256.'))
		if (magic.length < 4 || magic[0] !== 0x50 || magic[1] !== 0x4b || magic[2] !== 0x03 || magic[3] !== 0x04) throw new Error(t('The downloaded update is not a zip file.'))
		await rt.unlink(zipPath).catch(() => { })
		await rt.rename(partial, zipPath)
		complete = true
		return { zipPath, sha256 }
	} catch (error) {
		if (timedOut()) throw new Error(t('GitHub did not answer in time.'))
		throw error
	} finally {
		done()
		if (!complete) {
			await (reader ? reader.cancel() : response.body?.cancel())?.catch(() => { })
			await rt.unlink(partial).catch(() => { })
		}
	}
}
