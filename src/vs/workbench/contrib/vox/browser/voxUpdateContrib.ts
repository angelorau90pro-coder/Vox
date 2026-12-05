/*--------------------------------------------------------------------------------------
 *  Vox: aggiornamento della versione portatile (comando «Cerca aggiornamenti» e avviso all'avvio).
 *--------------------------------------------------------------------------------------*/

import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { ServicesAccessor } from '../../../../editor/browser/editorExtensions.js';
import { localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { INotificationService, Severity } from '../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IProgressService, ProgressLocation } from '../../../../platform/progress/common/progress.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import { t } from '../common/voxI18n.js';
import { VoxUpdateCheck, VoxUpdateInfo } from '../common/voxUpdate.js';
import { IVoxUpdateService, VoxUpdateStartup } from '../common/voxUpdateService.js';

export const VOX_CHECK_UPDATE_ACTION_ID = 'vox.update.check'

type Services = { update: IVoxUpdateService, notification: INotificationService, progress: IProgressService, opener: IOpenerService }
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)

// La voce nella barra di stato, in basso a destra: dice la versione in uso, un clic cerca gli aggiornamenti e, quando
// una versione nuova c'è, lo dice in evidenza finché non la si installa. Una per finestra.
let statusEntry: IStatusbarEntryAccessor | undefined
const statusIdle = (current: string): IStatusbarEntry => {
	const text = current ? t('Vox {0}', current) : 'Vox'
	return { name: t('Vox updates'), text, ariaLabel: text, tooltip: t('Vox {0}: click to check for updates.', current), command: VOX_CHECK_UPDATE_ACTION_ID }
}
const statusAvailable = (version: string): IStatusbarEntry => {
	const text = t('$(cloud-download) Vox {0} available', version)
	return { name: t('Vox updates'), text, ariaLabel: t('Vox {0} available', version), tooltip: t('Vox {0} is available: click to see what it does and install it.', version), command: VOX_CHECK_UPDATE_ACTION_ID, kind: 'prominent' }
}

// L'utente decide sempre: l'avviso dice che cosa succede e non parte niente finché non sceglie «Aggiorna e riavvia».
function offerUpdate(update: VoxUpdateInfo, current: string, s: Services) {
	const megabytes = Math.max(1, Math.round(update.size / 1024 / 1024))
	// chi sceglie «Non ora» ritrova la versione nuova nella barra di stato
	statusEntry?.update(statusAvailable(update.version))
	s.notification.prompt(
		Severity.Info,
		t('Vox {0} is available (you have {1}). Updating downloads {2} MB from GitHub, closes Vox and opens it again; your settings, chats and local AI stay where they are, and the files of the current version are kept in the folder "versioni-precedenti".', update.version, current, megabytes),
		[
			{ label: t('Update and Restart'), run: () => { applyUpdate(update, s) } },
			// leggere le note non chiude l'avviso: dopo si può ancora scegliere
			{ label: t('Release Notes'), keepOpen: true, run: () => { s.opener.open(URI.parse(update.notesUrl)) } },
			{ label: t('Not Now'), run: () => { } },
		],
		{ sticky: true },
	)
}

async function applyUpdate(update: VoxUpdateInfo, s: Services) {
	// se tutto va bene Vox si chiude e la risposta non arriva: qui si torna solo con un errore
	let message: string
	try {
		const result = await s.progress.withProgress(
			{ location: ProgressLocation.Notification, title: t('Downloading and checking Vox {0}…', update.version) },
			() => s.update.apply(update.version),
		)
		if (result.ok) return
		message = result.message
	} catch (error) {
		message = messageOf(error)
	}
	s.notification.notify({ severity: Severity.Error, message: t('Vox was not updated: {0}', message), sticky: true })
}

function showCheck(check: VoxUpdateCheck, s: Services) {
	if (check.kind === 'available') return offerUpdate(check.update, check.current, s)
	const message =
		check.kind === 'upToDate' ? t('Vox is up to date (version {0}).', check.current)
			: check.kind === 'noRelease' ? t('There is no update to install: no release with the portable version has been published on GitHub yet (you have version {0}).', check.current)
				: check.kind === 'notPortable' ? t('Only the portable version for Windows updates itself from here.')
					: t('Could not check for updates: {0}', check.message)
	s.notification.notify({ severity: check.kind === 'error' ? Severity.Warning : Severity.Info, message })
}

// dopo un aggiornamento: riuscito o no, Vox lo dice al primo avvio (lo script lavora a Vox chiuso e non può dirlo)
function showOutcome(outcome: NonNullable<VoxUpdateStartup['outcome']>, s: Services) {
	if (outcome.ok) s.notification.notify({ severity: Severity.Info, message: t('Vox was updated to version {0}.', outcome.version) })
	else s.notification.notify({ severity: Severity.Error, sticky: true, message: t('The update to Vox {0} was not installed: {1}. The details are in {2}', outcome.version, outcome.message.replace(/[.\s]+$/, '') || t('Unknown error'), outcome.logPath) })
}

registerAction2(class extends Action2 {
	constructor() {
		super({ id: VOX_CHECK_UPDATE_ACTION_ID, title: ({ ...localize2('voxCheckUpdate', "Vox: Check for Updates"), value: t("Vox: Check for Updates") }), f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const s: Services = { update: accessor.get(IVoxUpdateService), notification: accessor.get(INotificationService), progress: accessor.get(IProgressService), opener: accessor.get(IOpenerService) }
		const check = await s.progress.withProgress({ location: ProgressLocation.Notification, title: t('Checking for Vox updates…') },
			() => s.update.check().catch((error): VoxUpdateCheck => ({ kind: 'error', message: messageOf(error) })))
		showCheck(check, s)
	}
})

const STARTUP_DELAY = 20_000

// All'avvio la versione portatile dice com'è andato l'ultimo aggiornamento e chiede a GitHub se c'è una versione più
// nuova; solo in quel caso lo dice. Errori di rete e «nessuna novità» restano in silenzio. Il processo principale
// risponde a una finestra sola per avvio. Con l'impostazione `update.mode` su `none` o `manual` non chiede niente a
// GitHub: resta il comando «Vox: Cerca aggiornamenti».
export class VoxUpdateContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.voxUpdate';

	constructor(
		@IVoxUpdateService update: IVoxUpdateService,
		@INotificationService notification: INotificationService,
		@IProgressService progress: IProgressService,
		@IOpenerService opener: IOpenerService,
		@IConfigurationService configurationService: IConfigurationService,
		@IStatusbarService statusbarService: IStatusbarService,
		@IProductService productService: IProductService,
	) {
		super();
		const entry = statusEntry = statusbarService.addEntry(statusIdle(productService.voxVersion ?? ''), 'vox.update', StatusbarAlignment.RIGHT, 50)
		this._register({ dispose: () => { entry.dispose(); if (statusEntry === entry) statusEntry = undefined } })
		const timer = setTimeout(async () => {
			const mode = configurationService.getValue<string>('update.mode')
			const startup = await update.startup(mode !== 'none' && mode !== 'manual').catch(() => null)
			if (this._store.isDisposed || !startup) return
			const s: Services = { update, notification, progress, opener }
			if (startup.outcome) { showOutcome(startup.outcome, s); update.outcomeShown().catch(() => { }) }
			if (startup.check?.kind === 'available') offerUpdate(startup.check.update, startup.check.current, s)
		}, STARTUP_DELAY)
		this._register({ dispose: () => clearTimeout(timer) })
	}
}

registerWorkbenchContribution2(VoxUpdateContribution.ID, VoxUpdateContribution, WorkbenchPhase.Eventually);
