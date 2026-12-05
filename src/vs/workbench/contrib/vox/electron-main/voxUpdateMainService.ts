/*--------------------------------------------------------------------------------------
 *  Vox: aggiornamento della versione portatile dalle release di GitHub (processo principale).
 *--------------------------------------------------------------------------------------*/

// Solo la versione portatile per Windows si aggiorna così: è una cartella che l'utente può scrivere, con `data` e
// `ia-locali` accanto ai file dell'app. Vox non può sostituire i propri file mentre è aperto: scarica e verifica lo
// zip, poi lascia il lavoro a uno script di PowerShell che parte quando la chiusura è certa (`common/voxUpdate.ts`).
import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Event } from '../../../../base/common/event.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { IEnvironmentMainService } from '../../../../platform/environment/electron-main/environmentMainService.js';
import { ILifecycleMainService } from '../../../../platform/lifecycle/electron-main/lifecycleMainService.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { t } from '../common/voxI18n.js';
import { parseVoxUpdateOutcome, VOX_UPDATE_LOG_NAME, VOX_UPDATE_OUTCOME_NAME, VOX_UPDATE_SCRIPT_NAME, VoxUpdateApplyResult, voxUpdateBackupName, VoxUpdateCheck, voxUpdateScript, voxUpdateScriptArgs } from '../common/voxUpdate.js';
import { IVoxUpdateService, VoxUpdateStartup } from '../common/voxUpdateService.js';
import { checkVoxUpdate, downloadVoxUpdate } from './voxUpdateDownload.js';

// Durante lo scambio stanno insieme sul disco lo zip, i file estratti (circa il triplo dello zip) e i file di prima,
// che vengono solo spostati: serve posto per zip ed estrazione, con un po' di margine.
const FREE_SPACE_FACTOR = 4
// quanto si aspetta, in chiusura, che PowerShell abbia fatto partire lo script
const LAUNCH_TIMEOUT = 20_000

export class VoxUpdateMainService implements IVoxUpdateService {
	readonly _serviceBrand: undefined;

	private _busy = false
	private _startupDone = false

	constructor(
		@IProductService private readonly productService: IProductService,
		@IEnvironmentMainService private readonly environmentMainService: IEnvironmentMainService,
		@ILifecycleMainService private readonly lifecycleMainService: ILifecycleMainService,
		@ILogService private readonly logService: ILogService,
	) { }

	// Cartella della portatile e cartella di lavoro dell'aggiornamento (dentro `data`, che non viene mai sostituita);
	// `null` se questa non è la versione portatile per Windows in una cartella di un disco con la sua lettera
	// (non una cartella di rete, non la radice del disco).
	private _portable(): { appDir: string, workDir: string } | null {
		const data = process.env['VSCODE_PORTABLE']
		// lo zip delle release è solo per Windows a 64 bit (x64)
		if (process.platform !== 'win32' || process.arch !== 'x64' || !this.environmentMainService.isBuilt || !data) return null
		const appDir = dirname(process.execPath)
		if (basename(process.execPath).toLowerCase() !== 'vox.exe' || !/^[A-Za-z]:\\.*[^\\]$/.test(appDir)) return null
		if (resolve(data).toLowerCase() !== join(appDir, 'data').toLowerCase()) return null
		return { appDir, workDir: join(appDir, 'data', 'vox-update') }
	}

	async check(): Promise<VoxUpdateCheck> {
		if (!this._portable()) return { kind: 'notPortable' }
		return checkVoxUpdate(this.productService.voxVersion ?? '')
	}

	async startup(ask: boolean): Promise<VoxUpdateStartup | null> {
		const portable = this._portable()
		if (!portable || this._startupDone) return null
		this._startupDone = true
		// l'esito dell'ultimo aggiornamento si dice una volta sola: il file si toglie quando la finestra l'ha mostrato
		let outcome: VoxUpdateStartup['outcome'] = null
		const outcomePath = join(portable.workDir, VOX_UPDATE_OUTCOME_NAME)
		try {
			const parsed = parseVoxUpdateOutcome(await readFile(outcomePath, 'utf8'))
			if (parsed) outcome = { ...parsed, logPath: join(portable.workDir, VOX_UPDATE_LOG_NAME) }
			// un file che non si legge non serve a nessuno; quello buono lo toglie `outcomeShown`, a cose dette
			else await unlink(outcomePath).catch(() => { })
		} catch { /* nessun aggiornamento recente */ }
		// dopo un aggiornamento fallito non si ripropone subito lo stesso: lo chiede l'utente quando vuole
		const check = ask === true && !(outcome && !outcome.ok) ? await checkVoxUpdate(this.productService.voxVersion ?? '') : null
		return { outcome, check }
	}

	async outcomeShown(): Promise<void> {
		const portable = this._portable()
		if (portable) await unlink(join(portable.workDir, VOX_UPDATE_OUTCOME_NAME)).catch(() => { })
	}

	async apply(version: string): Promise<VoxUpdateApplyResult> {
		const portable = this._portable()
		if (!portable) return { ok: false, message: t('Only the portable version for Windows updates itself from here.') }
		if (this._busy) return { ok: false, message: t('An update is already in progress.') }
		this._busy = true
		let listener: IDisposable | undefined
		let quitting = false
		try {
			// si chiede di nuovo a GitHub: indirizzi e dimensioni non arrivano mai dalla finestra
			const check = await checkVoxUpdate(this.productService.voxVersion ?? '')
			if (check.kind === 'error') return { ok: false, message: check.message }
			if (check.kind !== 'available' || check.update.version !== version) return { ok: false, message: t('Version {0} is no longer the latest one: check for updates again.', String(version)) }
			const { update, current } = check
			const { appDir, workDir } = portable

			// prima di scaricare: la cartella si può scrivere, c'è posto e PowerShell di Windows c'è
			try {
				await mkdir(workDir, { recursive: true })
				const probe = join(appDir, `vox-update-${process.pid}.tmp`)
				await writeFile(probe, '')
				await unlink(probe)
			} catch {
				return { ok: false, message: t('The Vox folder cannot be written: {0}', appDir) }
			}
			try {
				const disk = await statfs(appDir)
				const free = Number(disk.bavail) * Number(disk.bsize)
				if (free < update.size * FREE_SPACE_FACTOR) return { ok: false, message: t('Not enough free space for the update: {0} MB are needed.', Math.ceil(update.size * FREE_SPACE_FACTOR / 1024 / 1024)) }
			} catch { /* dischi senza statfs: lo scarico resta possibile */ }
			const powershell = join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
			if (!await stat(powershell).then(info => info.isFile(), () => false)) return { ok: false, message: t('Windows PowerShell was not found: {0}', powershell) }

			const { zipPath, sha256 } = await downloadVoxUpdate(update, workDir)
			const scriptPath = join(workDir, VOX_UPDATE_SCRIPT_NAME)
			// BOM: senza, PowerShell 5.1 leggerebbe lo script in ANSI e rovinerebbe le lettere accentate
			await writeFile(scriptPath, '\uFEFF' + voxUpdateScript(), 'utf8')
			// un esito vecchio non deve passare per quello di questo aggiornamento
			await unlink(join(workDir, VOX_UPDATE_OUTCOME_NAME)).catch(() => { })
			const args = voxUpdateScriptArgs(scriptPath, { appDir, zipPath, workDir, backupName: voxUpdateBackupName(current, new Date()), newVersion: update.version, sha256, pid: process.pid })

			// Lo script parte solo quando la chiusura è certa: se l'utente la annulla (un file non salvato) non succede niente.
			// Vox aspetta (`join`) che questo PowerShell abbia fatto partire, in un processo suo, la copia dello script
			// che lavora: un figlio diretto di Vox verrebbe chiuso insieme a Vox, e PowerShell avviato come processo
			// staccato, senza console, non esegue lo script.
			listener = Event.once(this.lifecycleMainService.onWillShutdown)(e => e.join('vox-update', new Promise<void>(resolve => {
				// la scadenza vale per tutto, scrittura dell'esito compresa: la chiusura non resta mai appesa
				let settled = false
				const timer = setTimeout(() => { settled = true; this.logService.warn('[vox update] lo script non ha risposto in tempo: Vox si chiude lo stesso'); resolve() }, LAUNCH_TIMEOUT)
				const done = () => { clearTimeout(timer); resolve() }
				const outcome = (message: string) => writeFile(join(workDir, VOX_UPDATE_OUTCOME_NAME), JSON.stringify({ ok: false, versione: update.version, messaggio: message }), 'utf8')
					.catch(error => this.logService.error('[vox update] esito non scritto', error))
				const failed = (problem: string) => {
					if (settled) return
					settled = true
					this.logService.error('[vox update] lo script non è partito: ' + problem)
					outcome(t('The update script could not be started ({0})', problem)).then(done)
				}
				// Prima di tutto un esito «non finito», che lo script sostituisce con quello vero quando ha finito: se
				// non parte, o viene fermato a metà, al prossimo avvio Vox lo dice invece di tacere.
				outcome(t('The update did not finish: the script that replaces the files did not start or was stopped')).then(() => {
					// scaduto il tempo la chiusura è già andata avanti: lo script non si avvia più
					if (settled) return
					try {
						const child = spawn(powershell, args, { cwd: workDir, stdio: 'ignore', windowsHide: true })
						child.once('error', error => failed(error.message))
						child.once('exit', (code, signal) => {
							if (code !== 0) return failed(t('error {0}', String(code ?? signal ?? '?')))
							settled = true
							done()
						})
					} catch (error) {
						failed(error instanceof Error ? error.message : String(error))
					}
				})
			})))
			this.logService.info(`[vox update] ${current} -> ${update.version}: zip verificato, chiudo Vox`)
			const veto = await this.lifecycleMainService.quit()
			if (veto) {
				listener.dispose()
				return { ok: false, message: t('Vox was not closed, so the update was not installed. Start the update again when you can close Vox.') }
			}
			// la chiusura è partita: un'altra finestra non deve poter avviare un secondo aggiornamento
			quitting = true
			return { ok: true }
		} catch (error) {
			// l'ascolto non deve restare: farebbe partire lo script a una chiusura successiva, ore dopo
			listener?.dispose()
			this.logService.error('[vox update]', error)
			return { ok: false, message: error instanceof Error ? error.message : String(error) }
		} finally {
			if (!quitting) this._busy = false
		}
	}
}
