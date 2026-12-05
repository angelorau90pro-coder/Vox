/*--------------------------------------------------------------------------------------
 *  Vox: aggiornamento della versione portatile dalle release di GitHub (collegamento fra finestra e processo principale).
 *--------------------------------------------------------------------------------------*/

import { ProxyChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { VoxUpdateApplyResult, VoxUpdateCheck, VoxUpdateOutcome } from './voxUpdate.js';

export const VOX_UPDATE_CHANNEL = 'vox-channel-update'

// ciò che una finestra deve dire all'avvio: l'esito dell'ultimo aggiornamento, se c'è stato, e una versione nuova, se c'è
export type VoxUpdateStartup = { outcome: (VoxUpdateOutcome & { logPath: string }) | null, check: VoxUpdateCheck | null }

// Il lavoro si fa nel processo principale (`electron-main/voxUpdateMainService.ts`): la finestra chiede soltanto.
export interface IVoxUpdateService {
	readonly _serviceBrand: undefined;
	// chiede a GitHub qual è l'ultima release; non scarica niente
	check(): Promise<VoxUpdateCheck>;
	// Il controllo all'avvio, una volta sola per ogni avvio di Vox: la prima finestra che lo chiede riceve l'esito
	// dell'ultimo aggiornamento e, se `ask` è vero, la risposta di GitHub; le altre ricevono `null`.
	startup(ask: boolean): Promise<VoxUpdateStartup | null>;
	// la finestra ha mostrato l'esito: non va più detto (se la finestra si chiude prima, lo si dice al prossimo avvio)
	outcomeShown(): Promise<void>;
	// Scarica e verifica la versione indicata, poi chiude Vox e la mette al posto di quella in uso. `version` è quella
	// che l'utente ha appena approvato: se nel frattempo l'ultima release è un'altra non si fa niente. Indirizzi e
	// percorsi li decide il processo principale, mai la finestra. Se tutto va bene Vox si chiude e la risposta non arriva.
	apply(version: string): Promise<VoxUpdateApplyResult>;
}

export const IVoxUpdateService = createDecorator<IVoxUpdateService>('voxUpdateService');

// lato finestra: inoltra tutto al processo principale
export class VoxUpdateService implements IVoxUpdateService {
	readonly _serviceBrand: undefined;
	private readonly _main: IVoxUpdateService;

	constructor(@IMainProcessService mainProcessService: IMainProcessService) {
		this._main = ProxyChannel.toService<IVoxUpdateService>(mainProcessService.getChannel(VOX_UPDATE_CHANNEL));
	}

	check() { return this._main.check() }
	startup(ask: boolean) { return this._main.startup(ask === true) }
	outcomeShown() { return this._main.outcomeShown() }
	apply(version: string) { return this._main.apply(version) }
}

registerSingleton(IVoxUpdateService, VoxUpdateService, InstantiationType.Delayed);
