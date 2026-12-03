/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { t } from './voxI18n.js';
import { URI } from '../../../../base/common/uri.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IPathService } from '../../../services/path/common/pathService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { IChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { MCPServerOfName, MCPConfigFileJSON, MCPServer, MCPToolCallParams, RawMCPToolCall, MCPServerEventResponse } from './mcpServiceTypes.js';
import { Event, Emitter } from '../../../../base/common/event.js';
import { InternalToolInfo } from './prompt/prompts.js';
import { IVoxSettingsService } from './voxSettingsService.js';
import { MCPUserStateOfName } from './voxSettingsTypes.js';


type MCPServiceState = {
	mcpServerOfName: MCPServerOfName,
	error: string | undefined, // global parsing error
}

export interface IMCPService {
	readonly _serviceBrand: undefined;
	revealMCPConfigFile(): Promise<void>;
	toggleServerIsOn(serverName: string, isOn: boolean): Promise<void>;

	readonly state: MCPServiceState; // NOT persisted
	onDidChangeState: Event<void>;

	getMCPTools(): InternalToolInfo[] | undefined;
	callMCPTool(toolData: MCPToolCallParams): Promise<{ result: RawMCPToolCall }>;
	stringifyResult(result: RawMCPToolCall): string
}

export const IMCPService = createDecorator<IMCPService>('mcpConfigService');



const MCP_CONFIG_FILE_NAME = 'mcp.json';
const MCP_CONFIG_SAMPLE = { mcpServers: {} }
const MCP_CONFIG_SAMPLE_STRING = JSON.stringify(MCP_CONFIG_SAMPLE, null, 2);


// export interface MCPCallToolOfToolName {
// 	[toolName: string]: (params: any) => Promise<{
// 		result: any | Promise<any>,
// 		interruptTool?: () => void
// 	}>;
// }


class MCPService extends Disposable implements IMCPService {
	_serviceBrand: undefined;


	private readonly channel: IChannel // MCPChannel
	private _lastConfigFileNames: string[] = [] // i server dell'ultimo mcp.json applicato da questa finestra
	// le letture di mcp.json mandate al canale e non ancora confermate, per numero d'ordine, con i loro server
	private readonly _pendingConfigFileNames = new Map<number, string[]>()
	private _refreshSeq = 0
	private _confirmedRefreshSeq = 0
	private _refreshQueue: Promise<void> = Promise.resolve()

	// list of MCP servers pulled from mcpChannel
	state: MCPServiceState = {
		mcpServerOfName: {},
		error: undefined,
	}

	// Emitters for server events
	private readonly _onDidChangeState = new Emitter<void>();
	public readonly onDidChangeState = this._onDidChangeState.event;

	// private readonly _onLoadingServersChange = new Emitter<MCPServerEventLoadingParam>();
	// public readonly onLoadingServersChange = this._onLoadingServersChange.event;

	constructor(
		@IFileService private readonly fileService: IFileService,
		@IPathService private readonly pathService: IPathService,
		@IProductService private readonly productService: IProductService,
		@IEditorService private readonly editorService: IEditorService,
		@IMainProcessService private readonly mainProcessService: IMainProcessService,
		@IVoxSettingsService private readonly voxSettingsService: IVoxSettingsService,
	) {
		super();
		this.channel = this.mainProcessService.getChannel('vox-channel-mcp')


		const onEvent = (e: MCPServerEventResponse) => {
			// console.log('GOT EVENT', e)
			this._setMCPServerState(e.response.name, e.response.newServer)
		}
		this._register((this.channel.listen('onAdd_server') satisfies Event<MCPServerEventResponse>)(onEvent));
		this._register((this.channel.listen('onUpdate_server') satisfies Event<MCPServerEventResponse>)(onEvent));
		this._register((this.channel.listen('onDelete_server') satisfies Event<MCPServerEventResponse>)(onEvent));

		this._initialize();
	}


	private async _initialize() {
		try {
			await this.voxSettingsService.waitForInitState;

			// Create .mcpConfig if it doesn't exist
			const mcpConfigUri = await this._getMCPConfigFilePath();
			const fileExists = await this._configFileExists(mcpConfigUri);
			if (!fileExists) {
				await this._createMCPConfigFile(mcpConfigUri);
				console.log('MCP Config file created:', mcpConfigUri.toString());
			}
			await this._addMCPConfigFileWatcher();
			await this._refreshMCPServersReportingErrors();
		} catch (error) {
			console.error('Error initializing MCPService:', error);
		}
	}

	private readonly _setMCPServerState = async (serverName: string, newServer: MCPServer | undefined) => {
		if (newServer === undefined) {
			// Remove the server from the state
			const { [serverName]: removed, ...remainingServers } = this.state.mcpServerOfName;
			this.state = {
				...this.state,
				mcpServerOfName: remainingServers
			}
		} else {
			// Add or update the server
			this.state = {
				...this.state,
				mcpServerOfName: {
					...this.state.mcpServerOfName,
					[serverName]: newServer
				}
			}
		}
		this._onDidChangeState.fire();
	}

	private readonly _setHasError = async (errMsg: string | undefined) => {
		this.state = {
			...this.state,
			error: errMsg,
		}
		this._onDidChangeState.fire();
	}

	// Create the file/directory if it doesn't exist
	private async _createMCPConfigFile(mcpConfigUri: URI): Promise<void> {
		await this.fileService.createFile(mcpConfigUri.with({ path: mcpConfigUri.path }));
		const buffer = VSBuffer.fromString(MCP_CONFIG_SAMPLE_STRING);
		await this.fileService.writeFile(mcpConfigUri, buffer);
	}


	private async _addMCPConfigFileWatcher(): Promise<void> {
		const mcpConfigUri = await this._getMCPConfigFilePath();
		this._register(
			this.fileService.watch(mcpConfigUri)
		)

		this._register(this.fileService.onDidFilesChange(async e => {
			if (!e.contains(mcpConfigUri)) return
			await this._refreshMCPServersReportingErrors();
		}));
	}

	// Client-side functions

	public async revealMCPConfigFile(): Promise<void> {
		try {
			const mcpConfigUri = await this._getMCPConfigFilePath();
			await this.editorService.openEditor({
				resource: mcpConfigUri,
				options: {
					pinned: true,
					revealIfOpened: true,
				}
			});
		} catch (error) {
			console.error('Error opening MCP config file:', error);
		}
	}

	public getMCPTools(): InternalToolInfo[] | undefined {
		const allTools: InternalToolInfo[] = []
		for (const serverName in this.state.mcpServerOfName) {
			const server = this.state.mcpServerOfName[serverName];
			// VOX: solo i server accesi e collegati: gli strumenti di un server spento (o in caricamento) non si offrono al modello
			if (server.status !== 'success') continue
			server.tools?.forEach(tool => {
				allTools.push({
					description: tool.description || '',
					params: this._transformInputSchemaToParams(tool.inputSchema),
					name: tool.name,
					mcpServerName: serverName,
				})
			})
		}
		if (allTools.length === 0) return undefined
		return allTools
	}

	private _transformInputSchemaToParams(inputSchema?: Record<string, any>): { [paramName: string]: { description: string } } {

		// Check if inputSchema is valid
		if (!inputSchema || !inputSchema.properties) return {};

		const params: { [paramName: string]: { description: string } } = {};
		Object.keys(inputSchema.properties).forEach(paramName => {
			const propertyValues = inputSchema.properties[paramName];

			// Check if propertyValues is not an object
			if (typeof propertyValues !== 'object') {
				console.warn(`Invalid property value for ${paramName}: expected object, got ${typeof propertyValues}`);
				return; // in forEach the return is equivalent to continue
			}

			// Add the parameter to the params object
			params[paramName] = {
				description: JSON.stringify(propertyValues.description || '', null, 2) || '',
			}
		});
		return params;
	}

	private async _getMCPConfigFilePath(): Promise<URI> {
		const appName = this.productService.dataFolderName
		const userHome = await this.pathService.userHome();
		const uri = URI.joinPath(userHome, appName, MCP_CONFIG_FILE_NAME)
		return uri
	}

	private async _configFileExists(mcpConfigUri: URI): Promise<boolean> {
		try {
			await this.fileService.stat(mcpConfigUri);
			return true;
		} catch (error) {
			return false;
		}
	}


	private async _parseMCPConfigFile(): Promise<MCPConfigFileJSON | null> {
		const mcpConfigUri = await this._getMCPConfigFilePath();
		try {
			const fileContent = await this.fileService.readFile(mcpConfigUri);
			const contentString = fileContent.value.toString();
			const configFileJson = JSON.parse(contentString);
			if (!configFileJson.mcpServers) {
				throw new Error(t("Missing mcpServers property"));
			}
			return configFileJson as MCPConfigFileJSON;
		} catch (error) {
			const fullError = t("Error parsing MCP config file: {0}", error);
			this._setHasError(fullError)
			return null;
		}
	}


	// Handle server state changes
	// VOX: le letture di mcp.json vanno in fila, una alla volta, e una lettura superata da una più recente (per esempio due
	// salvataggi ravvicinati) non fa niente: prima due letture sovrapposte potevano mandare al canale la configurazione
	// vecchia dopo quella nuova, o cancellare la scelta salvata di un server ancora in mcp.json
	private _refreshMCPServers(): Promise<void> {
		const refreshSeq = ++this._refreshSeq
		this._wakeConfigRetry?.() // una lettura superata in attesa di riprovare lascia subito il posto a questa
		const run = this._refreshQueue.then(() => this._refreshMCPServersInOrder(refreshSeq))
		this._refreshQueue = run.catch(() => { })
		return run
	}

	// VOX: per l'avvio e il guardiano di mcp.json: un errore dell'aggiornamento (per esempio nel salvataggio delle scelte dei server)
	// si mostra fra gli errori MCP invece di diventare un rifiuto non gestito, che nessuno vedeva
	private async _refreshMCPServersReportingErrors(): Promise<void> {
		const run = this._refreshMCPServers()
		const refreshSeq = this._refreshSeq
		try {
			await run
		} catch (error) {
			console.error('Vox: refreshing the MCP servers failed', error)
			// superato da un aggiornamento più recente: l'errore non riguarda più mcp.json com'è adesso
			if (refreshSeq !== this._refreshSeq) return
			this._setHasError(t("Error refreshing MCP servers: {0}", error instanceof Error ? error.message : String(error)))
		}
	}

	// attese prima dei nuovi tentativi di una lettura di mcp.json fallita (in tutto circa 3 secondi)
	private readonly _configRetryDelaysMs: readonly number[] = [250, 750, 2000]
	private _wakeConfigRetry: (() => void) | undefined = undefined

	private async _refreshMCPServersInOrder(refreshSeq: number): Promise<void> {
		if (refreshSeq !== this._refreshSeq) return

		this._setHasError(undefined)

		let newConfigFileJSON = await this._parseMCPConfigFile();
		// VOX: una lettura fallita si riprova qualche volta: un salvataggio a metà (editor che scrive il file in due tempi)
		// faceva fallire la lettura più recente, che aveva già superato quella valida, e al canale non arrivava niente.
		// Ogni tentativo si ferma se nel frattempo è partita una lettura più recente
		for (const waitMs of this._configRetryDelaysMs) {
			if (newConfigFileJSON || refreshSeq !== this._refreshSeq) break
			await new Promise<void>(resolve => {
				const timer = setTimeout(() => wake(), waitMs)
				const wake = () => { clearTimeout(timer); if (this._wakeConfigRetry === wake) this._wakeConfigRetry = undefined; resolve() }
				this._wakeConfigRetry = wake
			})
			if (refreshSeq !== this._refreshSeq) return
			newConfigFileJSON = await this._parseMCPConfigFile();
			if (newConfigFileJSON) this._setHasError(undefined)
		}
		if (refreshSeq !== this._refreshSeq) return
		if (!newConfigFileJSON) { console.log(`Not setting state: MCP config file not found`); return }
		if (!newConfigFileJSON?.mcpServers) { console.log(`Not setting state: MCP config file did not have an 'mcpServers' field`); return }


		// VOX: i server «di prima» sono quelli dell'elenco della finestra più quelli dell'ultimo mcp.json applicato. Mentre un
		// server si riavvia il canale lo toglie per un attimo dall'elenco (evento di cancellazione): tolto da mcp.json proprio
		// allora, non risultava fra i «tolti», e il riavvio in corso lo rimetteva acceso con i suoi strumenti.
		// Contano anche le letture non ancora confermate: un server aggiunto e tolto prima della prima conferma è «di prima».
		const oldConfigFileNames = [...new Set([...Object.keys(this.state.mcpServerOfName), ...this._lastConfigFileNames, ...[...this._pendingConfigFileNames.values()].flat()])]
		const newConfigFileNames = Object.keys(newConfigFileJSON.mcpServers)

		const addedServerNames = newConfigFileNames.filter(serverName => !oldConfigFileNames.includes(serverName)); // in new and not in old
		const removedServerNames = oldConfigFileNames.filter(serverName => !newConfigFileNames.includes(serverName)); // in old and not in new

		// set isOn to any new servers in the config
		const addedUserStateOfName: MCPUserStateOfName = {}
		// VOX: «nuovo» per questa finestra (che a ogni avvio parte senza server) non vuol dire nuovo per l'utente: un server
		// che ha già una scelta salvata la tiene. Prima un server spento dall'utente si riaccendeva a ogni avvio di Vox.
		const savedUserStateOfName = this.voxSettingsService.state.mcpUserStateOfName
		// Vale per ogni server di mcp.json senza una scelta, non solo per gli «aggiunti»: un server tolto e poi rimesso mentre
		// una lettura vecchia è ancora in attesa risulta «aggiornato», e senza scelta l'interruttore lo mostrava spento mentre
		// il canale lo accendeva (la sua scelta predefinita)
		for (const name of newConfigFileNames) { if (!savedUserStateOfName[name]) addedUserStateOfName[name] = { isOn: true } }
		// le scelte salvate cambiano in memoria appena si chiede la scrittura: il controllo subito prima di ognuna basta perché
		// una lettura superata non tocchi le scelte (prima poteva cancellare la scelta «spento» di un server ancora in mcp.json)
		if (refreshSeq !== this._refreshSeq) return
		await this.voxSettingsService.addMCPUserStateOfNames(addedUserStateOfName);

		// delete isOn for any servers that no longer show up in the config
		if (refreshSeq !== this._refreshSeq) return
		await this.voxSettingsService.removeMCPUserStateOfNames(removedServerNames);

		// superata durante le attese: la lettura più recente manderà la configurazione di adesso
		if (refreshSeq !== this._refreshSeq) return

		// set all servers to loading
		for (const serverName in newConfigFileJSON.mcpServers) {
			this._setMCPServerState(serverName, { status: 'loading', tools: [] })
		}
		const updatedServerNames = Object.keys(newConfigFileJSON.mcpServers).filter(serverName => !addedServerNames.includes(serverName) && !removedServerNames.includes(serverName))
		this._pendingConfigFileNames.set(refreshSeq, newConfigFileNames)

		this.channel.call('refreshMCPServers', {
			mcpConfigFileJSON: newConfigFileJSON,
			addedServerNames,
			removedServerNames,
			updatedServerNames,
			userStateOfName: this.voxSettingsService.state.mcpUserStateOfName,
		}).catch(e => { console.error('Vox MCP: refresh failed', e); return undefined })
			.then(done => {
				this._pendingConfigFileNames.delete(refreshSeq)
				if (done !== true) { this._failLoading(Object.keys(newConfigFileJSON.mcpServers)); return }
				// solo a operazione confermata: una rimozione non arrivata al canale si richiede di nuovo alla prossima lettura.
				// E solo se è la lettura più recente fra quelle confermate: una conferma arrivata in ritardo non riporta indietro l'elenco
				if (refreshSeq < this._confirmedRefreshSeq) return
				this._confirmedRefreshSeq = refreshSeq
				this._lastConfigFileNames = newConfigFileNames
			})
	}

	// VOX: il processo principale non ha confermato l'operazione (canale chiuso, errore, server che non conosce): nessun
	// evento aggiornerà lo stato, quindi i server rimasti «in caricamento» mostrano l'errore invece di restarci per sempre
	private _failLoading(serverNames: string[]) {
		for (const serverName of serverNames) {
			if (this.state.mcpServerOfName[serverName]?.status !== 'loading') continue
			this._setMCPServerState(serverName, { status: 'error', error: t("The MCP server could not be updated: reload the window or check mcp.json.") })
		}
	}

	stringifyResult(result: RawMCPToolCall): string {
		let toolResultStr: string
		if (result.event === 'text') {
			toolResultStr = result.text
		} else if (result.event === 'image') {
			toolResultStr = `[Image: ${result.image.mimeType}]`
		} else if (result.event === 'audio') {
			toolResultStr = `[Audio content]`
		} else if (result.event === 'resource') {
			toolResultStr = `[Resource content]`
		} else {
			toolResultStr = JSON.stringify(result)
		}
		return toolResultStr
	}

	// toggle MCP server and update isOn in vox settings
	public async toggleServerIsOn(serverName: string, isOn: boolean): Promise<void> {
		this._setMCPServerState(serverName, { status: 'loading', tools: [] })

		await this.voxSettingsService.setMCPServerState(serverName, { isOn });
		const done = await this.channel.call('toggleMCPServer', { serverName, isOn }).catch(e => { console.error('Vox MCP: toggle failed', e); return undefined })
		if (done !== true) this._failLoading([serverName])
	}


	public async callMCPTool(toolData: MCPToolCallParams): Promise<{ result: RawMCPToolCall }> {
		const result = await this.channel.call<RawMCPToolCall | undefined>('callTool', toolData);
		// VOX: senza risposta (errore interno del canale) si dice che la chiamata è fallita, invece di un TypeError
		if (!result) throw new Error(t("Failed to call tool \"{0}\" on server \"{1}\".", toolData.toolName, toolData.serverName))
		if (result.event === 'error') {
			throw new Error(t("Error: {0}", result.text))
		}
		return { result };
	}

	// public getMCPToolFns(): MCPToolResultType {
	// 	const tools = this.getMCPTools();
	// 	const toolFns: MCPToolResultType = {};

	// 	tools.forEach((tool) => {
	// 		const name = tool.name;
	// 		// Define the tool call function
	// 		const toolFn = async (params: {
	// 			serverName: string,
	// 			toolName: string,
	// 			args: any
	// 		}) => {
	// 			const { serverName, toolName, args } = params;
	// 			const response = await this.callMCPTool({
	// 				serverName,
	// 				toolName,
	// 				params: args,
	// 			});
	// 			return { result: response }
	// 		};
	// 		toolFns[name] = toolFn;
	// 	});

	// 	return toolFns
	// }
}

registerSingleton(IMCPService, MCPService, InstantiationType.Eager);
