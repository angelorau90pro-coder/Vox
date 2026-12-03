/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { t } from '../common/voxI18n.js';
import { Schemas } from '../../../../base/common/network.js';
import { Disposable, DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { IFilesConfigurationService } from '../../../services/filesConfiguration/common/filesConfigurationService.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../../editor/browser/editorBrowser.js';

// import { IUndoRedoService } from '../../../../platform/undoRedo/common/undoRedo.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
// import { throttle } from '../../../../base/common/decorators.js';
import { findDiffs } from './helpers/findDiffs.js';
import { EndOfLinePreference, IModelDecorationOptions, ITextModel } from '../../../../editor/common/model.js';
import { IRange } from '../../../../editor/common/core/range.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IUndoRedoElement, IUndoRedoService, UndoRedoElementType } from '../../../../platform/undoRedo/common/undoRedo.js';
import { RenderOptions } from '../../../../editor/browser/widget/diffEditor/components/diffEditorViewZones/renderLines.js';
// import { IModelService } from '../../../../editor/common/services/model.js';

import * as dom from '../../../../base/browser/dom.js';
import { Widget } from '../../../../base/browser/ui/widget.js';
import { URI } from '../../../../base/common/uri.js';
import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { IConsistentEditorItemService, IConsistentItemService } from './helperServices/consistentItemService.js';
import { voxPrefixAndSuffix, ctrlKStream_userMessage, ctrlKStream_systemMessage, defaultQuickEditFimTags, rewriteCode_systemMessage, rewriteCode_userMessage, searchReplaceGivenDescription_systemMessage, searchReplaceGivenDescription_userMessage, tripleTick, } from '../common/prompt/prompts.js';
import { IVoxCommandBarService } from './voxCommandBarService.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { VOX_ACCEPT_DIFF_ACTION_ID, VOX_REJECT_DIFF_ACTION_ID } from './actionIDs.js';

import { mountCtrlK } from './react/out/quick-edit-tsx/index.js'
import { QuickEditPropsType } from './quickEditActions.js';
import { IModelContentChangedEvent } from '../../../../editor/common/textModelEvents.js';
import { extractCodeFromFIM, extractCodeFromRegular, ExtractedSearchReplaceBlock, extractSearchReplaceBlocks } from '../common/helpers/extractCodeFromResult.js';
import { INotificationService, } from '../../../../platform/notification/common/notification.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { Emitter } from '../../../../base/common/event.js';
import { ILLMMessageService } from '../common/sendLLMMessageService.js';
import { LLMChatMessage } from '../common/sendLLMMessageTypes.js';
import { IEditCodeService, AddCtrlKOpts, StartApplyingOpts, CallBeforeStartApplyingOpts, } from './editCodeServiceInterface.js';
import { IVoxSettingsService } from '../common/voxSettingsService.js';
import { FeatureName } from '../common/voxSettingsTypes.js';
import { IVoxModelService } from '../common/voxModelService.js';
import { deepClone } from '../../../../base/common/objects.js';
import { acceptBg, acceptBorder, buttonFontSize, buttonTextColor, rejectBg, rejectBorder } from '../common/helpers/colors.js';
import { DiffArea, Diff, CtrlKZone, VoxFileSnapshot, DiffAreaSnapshotEntry, diffAreaSnapshotKeys, DiffZone, TrackingZone, ComputedDiff } from '../common/editCodeServiceTypes.js';
import { IConvertToLLMMessageService } from './convertToLLMMessageService.js';
// import { isMacintosh } from '../../../../base/common/platform.js';
// import { VOX_OPEN_SETTINGS_ACTION_ID } from './voxSettingsPane.js';

const numLinesOfStr = (str: string) => str.split('\n').length


export const getLengthOfTextPx = ({ tabWidth, spaceWidth, content }: { tabWidth: number, spaceWidth: number, content: string }) => {
	let lengthOfTextPx = 0;
	for (const char of content) {
		if (char === '\t') {
			lengthOfTextPx += tabWidth
		} else {
			lengthOfTextPx += spaceWidth;
		}
	}

	return lengthOfTextPx
}


const getLeadingWhitespacePx = (editor: ICodeEditor, startLine: number): number => {

	const model = editor.getModel();
	if (!model) {
		return 0;
	}

	// Get the line content, defaulting to empty string if line doesn't exist
	const lineContent = model.getLineContent(startLine) || '';

	// Find the first non-whitespace character
	const firstNonWhitespaceIndex = lineContent.search(/\S/);

	// Extract leading whitespace, handling case where line is all whitespace
	const leadingWhitespace = firstNonWhitespaceIndex === -1
		? lineContent
		: lineContent.slice(0, firstNonWhitespaceIndex);

	// Get font information from editor render options
	const { tabSize: numSpacesInTab } = model.getFormattingOptions();
	const spaceWidth = editor.getOption(EditorOption.fontInfo).spaceWidth;
	const tabWidth = numSpacesInTab * spaceWidth;

	const leftWhitespacePx = getLengthOfTextPx({
		tabWidth,
		spaceWidth,
		content: leadingWhitespace
	});


	return leftWhitespacePx;
};


// Helper function to remove whitespace except newlines
const removeWhitespaceExceptNewlines = (str: string): string => {
	return str.replace(/[^\S\n]+/g, '');
}



// finds block.orig in fileContents and return its range in file
// startingAtLine is 1-indexed and inclusive
// returns 1-indexed lines
const findTextInCode = (text: string, fileContents: string, canFallbackToRemoveWhitespace: boolean, opts: { startingAtLine?: number, returnType: 'lines' }) => {

	const returnAns = (fileContents: string, idx: number) => {
		const startLine = numLinesOfStr(fileContents.substring(0, idx + 1))
		const numLines = numLinesOfStr(text)
		const endLine = startLine + numLines - 1

		return [startLine, endLine] as const
	}

	const startingAtLineIdx = (fileContents: string) => opts?.startingAtLine !== undefined ?
		fileContents.split('\n').slice(0, opts.startingAtLine).join('\n').length // num characters in all lines before startingAtLine
		: 0

	// idx = starting index in fileContents
	let idx = fileContents.indexOf(text, startingAtLineIdx(fileContents))

	// if idx was found
	if (idx !== -1) {
		return returnAns(fileContents, idx)
	}

	if (!canFallbackToRemoveWhitespace)
		return 'Not found' as const

	// try to find it ignoring all whitespace this time
	text = removeWhitespaceExceptNewlines(text)
	fileContents = removeWhitespaceExceptNewlines(fileContents)
	idx = fileContents.indexOf(text, startingAtLineIdx(fileContents));

	if (idx === -1) return 'Not found' as const
	const lastIdx = fileContents.lastIndexOf(text)
	if (lastIdx !== idx) return 'Not unique' as const

	return returnAns(fileContents, idx)
}



// line/col is the location, originalCodeStartLine is the start line of the original code being displayed
type StreamLocationMutable = { line: number, col: number, addedSplitYet: boolean, originalCodeStartLine: number }



class EditCodeService extends Disposable implements IEditCodeService {
	_serviceBrand: undefined;

	// URI <--> model
	diffAreasOfURI: Record<string, Set<string> | undefined> = {}; // uri -> diffareaId

	diffAreaOfId: Record<string, DiffArea> = {}; // diffareaId -> diffArea
	diffOfId: Record<string, Diff> = {}; // diffid -> diff (redundant with diffArea._diffOfId)

	// events

	// uri: diffZones  // listen on change diffZones
	private readonly _onDidAddOrDeleteDiffZones = new Emitter<{ uri: URI }>();
	onDidAddOrDeleteDiffZones = this._onDidAddOrDeleteDiffZones.event;

	// diffZone: [uri], diffs, isStreaming  // listen on change diffs, change streaming (uri is const)
	private readonly _onDidChangeDiffsInDiffZoneNotStreaming = new Emitter<{ uri: URI, diffareaid: number }>();
	private readonly _onDidChangeStreamingInDiffZone = new Emitter<{ uri: URI, diffareaid: number }>();
	onDidChangeDiffsInDiffZoneNotStreaming = this._onDidChangeDiffsInDiffZoneNotStreaming.event;
	onDidChangeStreamingInDiffZone = this._onDidChangeStreamingInDiffZone.event;

	// ctrlKZone: [uri], isStreaming  // listen on change streaming
	private readonly _onDidChangeStreamingInCtrlKZone = new Emitter<{ uri: URI; diffareaid: number }>();
	onDidChangeStreamingInCtrlKZone = this._onDidChangeStreamingInCtrlKZone.event;

	// VOX: con il salvataggio automatico attivo, la modifica che Vox sta ancora scrivendo finiva sul disco a metà (e dopo
	// un errore ci restava finché l'annullamento non veniva salvato a sua volta). Mentre un file ha una modifica in corso
	// il suo salvataggio automatico resta sospeso; alla fine riparte, dopo l'eventuale annullamento, e salva lo stato finale.
	private readonly _autoSaveLockOfFsPath = new Map<string, IDisposable>()
	// l'annullamento in corso per ogni file (dopo un errore o un'interruzione): il salvataggio automatico lo aspetta
	private readonly _rollbackOfFsPath = new Map<string, Promise<void>>()
	// per ogni zona in streaming, la sua voce nella cronologia: chi la interrompe annulla proprio quella (vedi _undoHistory)
	private readonly _historyEltOfDiffZoneId = new Map<number, IUndoRedoElement>()

	private _syncAutoSaveLock(uri: URI) {
		const fsPath = uri.fsPath
		if (this._uriIsStreaming(uri)) {
			if (!this._autoSaveLockOfFsPath.has(fsPath)) this._autoSaveLockOfFsPath.set(fsPath, this._filesConfigurationService.disableAutoSave(uri))
			return
		}
		if (!this._autoSaveLockOfFsPath.has(fsPath)) return
		// la modifica è finita. Dopo un errore l'annullamento parte subito dopo questo evento: si rilascia al giro dopo,
		// e solo quando l'annullamento ha finito, così il salvataggio automatico non scrive la modifica rimasta a metà
		const release = () => {
			if (this._uriIsStreaming(uri)) return // ne è partita un'altra: il blocco resta
			const rollback = this._rollbackOfFsPath.get(fsPath)
			if (rollback) { void rollback.then(release); return }
			this._autoSaveLockOfFsPath.get(fsPath)?.dispose()
			this._autoSaveLockOfFsPath.delete(fsPath)
		}
		setTimeout(release, 0)
	}


	constructor(
		// @IHistoryService private readonly _historyService: IHistoryService, // history service is the history of pressing alt left/right
		@ICodeEditorService private readonly _codeEditorService: ICodeEditorService,
		@IModelService private readonly _modelService: IModelService,
		@IUndoRedoService private readonly _undoRedoService: IUndoRedoService, // undoRedo service is the history of pressing ctrl+z
		@ILLMMessageService private readonly _llmMessageService: ILLMMessageService,
		@IConsistentItemService private readonly _consistentItemService: IConsistentItemService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
		@IConsistentEditorItemService private readonly _consistentEditorItemService: IConsistentEditorItemService,
		@INotificationService private readonly _notificationService: INotificationService,
		// @ICommandService private readonly _commandService: ICommandService,
		@IVoxSettingsService private readonly _settingsService: IVoxSettingsService,
		// @IFileService private readonly _fileService: IFileService,
		@IVoxModelService private readonly _voxModelService: IVoxModelService,
		@IConvertToLLMMessageService private readonly _convertToLLMMessageService: IConvertToLLMMessageService,
		@IFilesConfigurationService private readonly _filesConfigurationService: IFilesConfigurationService,
	) {
		super();

		// VOX: mentre Vox scrive in un file il salvataggio automatico di quel file resta sospeso (vedi _syncAutoSaveLock)
		this._register(this._onDidChangeStreamingInDiffZone.event(({ uri }) => this._syncAutoSaveLock(uri)))
		this._register({ dispose: () => { for (const lock of this._autoSaveLockOfFsPath.values()) lock.dispose(); this._autoSaveLockOfFsPath.clear() } })

		// this function initializes data structures and listens for changes
		// per ogni file, il modello che ha già i suoi ascoltatori
		const registeredModelURIs = new Map<string, ITextModel>()
		const initializeModel = async (model: ITextModel) => {
			// VOX: i modelli dei widget semplici e quelli in memoria (blocchi di codice della chat) non sono file da
			// modificare: seguirli teneva per sempre in memoria un riferimento e un ascoltatore per ogni blocco.
			// (il solo `isForSimpleWidget` non basta: il servizio dei modelli lo ricorda per linguaggio, quindi per
			// un modello senza indirizzo dipende da chi ha creato il primo; lo schema invece è certo)
			if (model.isForSimpleWidget || model.uri.scheme === Schemas.inMemory) return

			await this._voxModelService.initializeModel(model.uri)

			// VOX: chiuso durante l'attesa, il modello non riceverebbe più onWillDispose e terrebbe occupato il file per sempre
			if (model.isDisposed()) return
			// do not add listeners to the same model twice - important, or will see duplicates
			if (registeredModelURIs.has(model.uri.fsPath)) return
			const fsPath = model.uri.fsPath
			registeredModelURIs.set(fsPath, model)
			// VOX: gli ascoltatori di ogni modello stanno in un contenitore suo. Quando il modello si chiude il contenitore si
			// rilascia (senza trattenere il modello vecchio) e il file torna libero, così il modello che lo riapre (per
			// esempio voxModelService.initializeModel dopo un riferimento chiuso) riceve di nuovo i suoi ascoltatori
			const listeners = this._register(new DisposableStore())
			listeners.add(model.onWillDispose(() => {
				if (registeredModelURIs.get(fsPath) === model) registeredModelURIs.delete(fsPath)
				this._store.delete(listeners) // lo toglie dal servizio e lo rilascia
			}))

			if (!(model.uri.fsPath in this.diffAreasOfURI)) {
				this.diffAreasOfURI[model.uri.fsPath] = new Set();
			}

			// when the user types, realign diff areas and re-render them
			listeners.add(
				model.onDidChangeContent(e => {
					// it's as if we just called _write, now all we need to do is realign and refresh
					if (this.weAreWriting) return
					const uri = model.uri
					this._onUserChangeContent(uri, e)
				})
			)

			// when the model first mounts, refresh any diffs that might be on it (happens if diffs were added in the BG)
			this._refreshStylesAndDiffsInURI(model.uri)
		}
		// initialize all existing models + initialize when a new model mounts
		for (let model of this._modelService.getModels()) { initializeModel(model) }
		this._register(this._modelService.onModelAdded(model => { initializeModel(model) }));


		// this function adds listeners to refresh styles when editor changes tab
		let initializeEditor = (editor: ICodeEditor) => {
			const uri = editor.getModel()?.uri ?? null
			if (uri) this._refreshStylesAndDiffsInURI(uri)
		}

		// add listeners for all existing editors + listen for editor being added
		for (let editor of this._codeEditorService.listCodeEditors()) { initializeEditor(editor) }
		this._register(this._codeEditorService.onCodeEditorAdd(editor => { initializeEditor(editor) }))


	}


	private _onUserChangeContent(uri: URI, e: IModelContentChangedEvent) {
		for (const change of e.changes) {
			this._realignAllDiffAreasLines(uri, change.text, change.range)
		}
		this._refreshStylesAndDiffsInURI(uri)

		// if diffarea has no diffs after a user edit, delete it
		const diffAreasToDelete: DiffZone[] = []
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] ?? []) {
			const diffArea = this.diffAreaOfId[diffareaid] ?? null
			const shouldDelete = diffArea?.type === 'DiffZone' && Object.keys(diffArea._diffOfId).length === 0
			if (shouldDelete) {
				diffAreasToDelete.push(diffArea)
			}
		}
		if (diffAreasToDelete.length !== 0) {
			const { onFinishEdit } = this._addToHistory(uri)
			diffAreasToDelete.forEach(da => this._deleteDiffZone(da))
			onFinishEdit()
		}

	}


	public processRawKeybindingText(keybindingStr: string): string {
		return keybindingStr
			.replace(/Enter/g, '↵') // ⏎
			.replace(/Backspace/g, '⌫');
	}

	// private _notifyError = (e: Parameters<OnError>[0]) => {
	// 	const details = errorDetails(e.fullError)
	// 	this._notificationService.notify({
	// 		severity: Severity.Warning,
	// 		message: `Vox Error: ${e.message}`,
	// 		actions: {
	// 			secondary: [{
	// 				id: 'vox.onerror.opensettings',
	// 				enabled: true,
	// 				label: `Open Vox's settings`,
	// 				tooltip: '',
	// 				class: undefined,
	// 				run: () => { this._commandService.executeCommand(VOX_OPEN_SETTINGS_ACTION_ID) }
	// 			}]
	// 		},
	// 		source: details ? `(Hold ${isMacintosh ? 'Option' : 'Alt'} to hover) - ${details}\n\nIf this persists, feel free to [report](https://github.com/angelorau90pro-coder/Vox/issues/new) it.` : undefined
	// 	})
	// }



	// highlight the region
	private _addLineDecoration = (model: ITextModel | null, startLine: number, endLine: number, className: string, options?: Partial<IModelDecorationOptions>) => {
		if (model === null) return
		const id = model.changeDecorations(accessor => accessor.addDecoration(
			{ startLineNumber: startLine, startColumn: 1, endLineNumber: endLine, endColumn: Number.MAX_SAFE_INTEGER },
			{
				className: className,
				description: className,
				isWholeLine: true,
				...options
			}))
		const disposeHighlight = () => {
			if (id && !model.isDisposed()) model.changeDecorations(accessor => accessor.removeDecoration(id))
		}
		return disposeHighlight
	}


	private _addDiffAreaStylesToURI = (uri: URI) => {
		const { model } = this._voxModelService.getModel(uri)

		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]

			if (diffArea.type === 'DiffZone') {
				// add sweep styles to the diffZone
				if (diffArea._streamState.isStreaming) {
					// sweepLine ... sweepLine
					const fn1 = this._addLineDecoration(model, diffArea._streamState.line, diffArea._streamState.line, 'vox-sweepIdxBG')
					// sweepLine+1 ... endLine
					const fn2 = diffArea._streamState.line + 1 <= diffArea.endLine ?
						this._addLineDecoration(model, diffArea._streamState.line + 1, diffArea.endLine, 'vox-sweepBG')
						: null
					diffArea._removeStylesFns.add(() => { fn1?.(); fn2?.(); })

				}
			}

			else if (diffArea.type === 'CtrlKZone' && diffArea._linkedStreamingDiffZone === null) {
				// highlight zone's text
				const fn = this._addLineDecoration(model, diffArea.startLine, diffArea.endLine, 'vox-highlightBG')
				diffArea._removeStylesFns.add(() => fn?.());
			}
		}
	}


	private _computeDiffsAndAddStylesToURI = (uri: URI) => {
		const { model } = this._voxModelService.getModel(uri)
		if (model === null) return
		const fullFileText = model.getValue(EndOfLinePreference.LF)

		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea.type !== 'DiffZone') continue

			const newDiffAreaCode = fullFileText.split('\n').slice((diffArea.startLine - 1), (diffArea.endLine - 1) + 1).join('\n')
			const computedDiffs = findDiffs(diffArea.originalCode, newDiffAreaCode)
			for (let computedDiff of computedDiffs) {
				if (computedDiff.type === 'deletion') {
					computedDiff.startLine += diffArea.startLine - 1
				}
				if (computedDiff.type === 'edit' || computedDiff.type === 'insertion') {
					computedDiff.startLine += diffArea.startLine - 1
					computedDiff.endLine += diffArea.startLine - 1
				}
				this._addDiff(computedDiff, diffArea)
			}

		}
	}



	mostRecentTextOfCtrlKZoneId: Record<string, string | undefined> = {}
	private _addCtrlKZoneInput = (ctrlKZone: CtrlKZone) => {

		const { editorId } = ctrlKZone
		const editor = this._codeEditorService.listCodeEditors().find(e => e.getId() === editorId)
		if (!editor) { return null }

		let zoneId: string | null = null
		let viewZone_: IViewZone | null = null
		const textAreaRef: { current: HTMLTextAreaElement | null } = { current: null }


		const paddingLeft = getLeadingWhitespacePx(editor, ctrlKZone.startLine)

		const itemId = this._consistentEditorItemService.addToEditor(editor, () => {
			const domNode = document.createElement('div');
			domNode.style.zIndex = '1'
			domNode.style.height = 'auto'
			domNode.style.paddingLeft = `${paddingLeft}px`
			const viewZone: IViewZone = {
				afterLineNumber: ctrlKZone.startLine - 1,
				domNode: domNode,
				// heightInPx: 80,
				suppressMouseDown: false,
				showInHiddenAreas: true,
			};
			viewZone_ = viewZone

			// mount zone
			editor.changeViewZones(accessor => {
				zoneId = accessor.addZone(viewZone)
			})

			// mount react
			let disposeFn: (() => void) | undefined = undefined
			this._instantiationService.invokeFunction(accessor => {
				disposeFn = mountCtrlK(domNode, accessor, {

					diffareaid: ctrlKZone.diffareaid,

					textAreaRef: (r) => {
						textAreaRef.current = r
						if (!textAreaRef.current) return

						if (!(ctrlKZone.diffareaid in this.mostRecentTextOfCtrlKZoneId)) { // detect first mount this way (a hack)
							this.mostRecentTextOfCtrlKZoneId[ctrlKZone.diffareaid] = undefined
							setTimeout(() => textAreaRef.current?.focus(), 100)
						}
					},
					onChangeHeight(height) {
						if (height === 0) return // the viewZone sets this height to the container if it's out of view, ignore it
						viewZone.heightInPx = height
						// re-render with this new height
						editor.changeViewZones(accessor => {
							if (zoneId) accessor.layoutZone(zoneId)
						})
					},
					onChangeText: (text) => {
						this.mostRecentTextOfCtrlKZoneId[ctrlKZone.diffareaid] = text;
					},
					initText: this.mostRecentTextOfCtrlKZoneId[ctrlKZone.diffareaid] ?? null,
				} satisfies QuickEditPropsType)?.dispose
			})

			// cleanup
			return () => {
				editor.changeViewZones(accessor => { if (zoneId) accessor.removeZone(zoneId) })
				disposeFn?.()
			}
		})

		return {
			textAreaRef,
			refresh: () => editor.changeViewZones(accessor => {
				if (zoneId && viewZone_) {
					viewZone_.afterLineNumber = ctrlKZone.startLine - 1
					accessor.layoutZone(zoneId)
				}
			}),
			dispose: () => {
				this._consistentEditorItemService.removeFromEditor(itemId)
			},
		} satisfies CtrlKZone['_mountInfo']
	}



	private _refreshCtrlKInputs = async (uri: URI) => {
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea.type !== 'CtrlKZone') continue
			if (!diffArea._mountInfo) {
				diffArea._mountInfo = this._addCtrlKZoneInput(diffArea)
				console.log('MOUNTED CTRLK', diffArea.diffareaid)
			}
			else {
				diffArea._mountInfo.refresh()
			}
		}
	}


	private _addDiffStylesToURI = (uri: URI, diff: Diff) => {
		const { type, diffid } = diff

		const disposeInThisEditorFns: (() => void)[] = []

		const { model } = this._voxModelService.getModel(uri)

		// green decoration and minimap decoration
		if (type !== 'deletion') {
			const fn = this._addLineDecoration(model, diff.startLine, diff.endLine, 'vox-greenBG', {
				minimap: { color: { id: 'minimapGutter.addedBackground' }, position: 2 },
				overviewRuler: { color: { id: 'editorOverviewRuler.addedForeground' }, position: 7 }
			})
			disposeInThisEditorFns.push(() => { fn?.() })
		}


		// red in a view zone
		if (type !== 'insertion') {
			const consistentZoneId = this._consistentItemService.addConsistentItemToURI({
				uri,
				fn: (editor) => {

					const domNode = document.createElement('div');
					domNode.className = 'vox-redBG'

					const renderOptions = RenderOptions.fromEditor(editor)

					const processedText = diff.originalCode.replace(/\t/g, ' '.repeat(renderOptions.tabSize));

					const lines = processedText.split('\n');

					const linesContainer = document.createElement('div');
					linesContainer.style.fontFamily = renderOptions.fontInfo.fontFamily
					linesContainer.style.fontSize = `${renderOptions.fontInfo.fontSize}px`
					linesContainer.style.lineHeight = `${renderOptions.fontInfo.lineHeight}px`
					// linesContainer.style.tabSize = `${tabWidth}px` // \t
					linesContainer.style.whiteSpace = 'pre'
					linesContainer.style.position = 'relative'
					linesContainer.style.width = '100%'

					lines.forEach(line => {
						// div for current line
						const lineDiv = document.createElement('div');
						lineDiv.className = 'view-line';
						lineDiv.style.whiteSpace = 'pre'
						lineDiv.style.position = 'relative'
						lineDiv.style.height = `${renderOptions.fontInfo.lineHeight}px`

						// span (this is just how vscode does it)
						const span = document.createElement('span');
						span.textContent = line || '\u00a0';
						span.style.whiteSpace = 'pre'
						span.style.display = 'inline-block'

						lineDiv.appendChild(span);
						linesContainer.appendChild(lineDiv);
					});

					domNode.appendChild(linesContainer);

					// Calculate height based on number of lines and line height
					const heightInLines = lines.length;
					const minWidthInPx = Math.max(...lines.map(line =>
						Math.ceil(renderOptions.fontInfo.typicalFullwidthCharacterWidth * line.length)
					));

					const viewZone: IViewZone = {
						afterLineNumber: diff.startLine - 1,
						heightInLines,
						minWidthInPx,
						domNode,
						marginDomNode: document.createElement('div'),
						suppressMouseDown: false,
						showInHiddenAreas: false,
					};

					let zoneId: string | null = null
					editor.changeViewZones(accessor => { zoneId = accessor.addZone(viewZone) })
					return () => editor.changeViewZones(accessor => { if (zoneId) accessor.removeZone(zoneId) })
				},
			})

			disposeInThisEditorFns.push(() => { this._consistentItemService.removeConsistentItemFromURI(consistentZoneId) })

		}



		const diffZone = this.diffAreaOfId[diff.diffareaid]
		if (diffZone.type === 'DiffZone' && !diffZone._streamState.isStreaming) {
			// Accept | Reject widget
			const consistentWidgetId = this._consistentItemService.addConsistentItemToURI({
				uri,
				fn: (editor) => {
					let startLine: number
					let offsetLines: number
					if (diff.type === 'insertion' || diff.type === 'edit') {
						startLine = diff.startLine // green start
						offsetLines = 0
					}
					else if (diff.type === 'deletion') {
						// if diff.startLine is out of bounds
						if (diff.startLine === 1) {
							const numRedLines = diff.originalEndLine - diff.originalStartLine + 1
							startLine = diff.startLine
							offsetLines = -numRedLines
						}
						else {
							startLine = diff.startLine - 1
							offsetLines = 1
						}
					}
					else { throw new Error('Vox 1') }

					const buttonsWidget = this._instantiationService.createInstance(AcceptRejectInlineWidget, {
						editor,
						onAccept: () => {
							this.acceptDiff({ diffid })
						},
						onReject: () => {
							this.rejectDiff({ diffid })
						},
						diffid: diffid.toString(),
						startLine,
						offsetLines
					})
					return () => { buttonsWidget.dispose() }
				}
			})
			disposeInThisEditorFns.push(() => { this._consistentItemService.removeConsistentItemFromURI(consistentWidgetId) })
		}

		const disposeInEditor = () => { disposeInThisEditorFns.forEach(f => f()) }
		return disposeInEditor;

	}




	private _getActiveEditorURI(): URI | null {
		const editor = this._codeEditorService.getActiveCodeEditor()
		if (!editor) return null
		const uri = editor.getModel()?.uri
		if (!uri) return null
		return uri
	}

	weAreWriting = false
	private _writeURIText(uri: URI, text: string, range_: IRange | 'wholeFileRange', { shouldRealignDiffAreas, }: { shouldRealignDiffAreas: boolean, }) {
		const { model } = this._voxModelService.getModel(uri)
		if (!model) {
			this._refreshStylesAndDiffsInURI(uri) // at the end of a write, we still expect to refresh all styles. e.g. sometimes we expect to restore all the decorations even if no edits were made when _writeText is used
			return
		}

		const range: IRange = range_ === 'wholeFileRange' ?
			{ startLineNumber: 1, startColumn: 1, endLineNumber: model.getLineCount(), endColumn: Number.MAX_SAFE_INTEGER } // whole file
			: range_

		// realign is 100% independent from written text (diffareas are nonphysical), can do this first
		if (shouldRealignDiffAreas) {
			const newText = text
			const oldRange = range
			this._realignAllDiffAreasLines(uri, newText, oldRange)
		}

		const uriStr = model.getValue(EndOfLinePreference.LF)

		// heuristic check
		const dontNeedToWrite = uriStr === text
		if (dontNeedToWrite) {
			this._refreshStylesAndDiffsInURI(uri) // at the end of a write, we still expect to refresh all styles. e.g. sometimes we expect to restore all the decorations even if no edits were made when _writeText is used
			return
		}

		this.weAreWriting = true
		// VOX: se la scrittura fallisce il segnale non resta acceso: da lì in poi le modifiche a mano, in ogni file, non
		// riallineavano più le zone delle modifiche
		try { model.applyEdits([{ range, text }]) }
		finally { this.weAreWriting = false }

		this._refreshStylesAndDiffsInURI(uri)
	}






	private _getCurrentVoxFileSnapshot = (uri: URI): VoxFileSnapshot => {
		const { model } = this._voxModelService.getModel(uri)
		const snapshottedDiffAreaOfId: Record<string, DiffAreaSnapshotEntry> = {}

		for (const diffareaid in this.diffAreaOfId) {
			const diffArea = this.diffAreaOfId[diffareaid]

			if (diffArea._URI.fsPath !== uri.fsPath) continue

			snapshottedDiffAreaOfId[diffareaid] = deepClone(
				Object.fromEntries(diffAreaSnapshotKeys.map(key => [key, diffArea[key]]))
			) as DiffAreaSnapshotEntry
		}

		const entireFileCode = model ? model.getValue(EndOfLinePreference.LF) : ''

		// this._noLongerNeedModelReference(uri)
		return {
			snapshottedDiffAreaOfId,
			entireFileCode, // the whole file's code
		}
	}


	private _restoreVoxFileSnapshot = async (uri: URI, snapshot: VoxFileSnapshot) => {
		// for each diffarea in this uri, stop streaming if currently streaming
		// VOX: solo quelle di questo file. Prima si fermavano tutte: un Ctrl+Z o un ritorno a un checkpoint su un file
		// interrompeva un Apply o un Ctrl+K in corso su un altro file
		for (const diffareaid in this.diffAreaOfId) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea.type === 'DiffZone' && diffArea._URI.fsPath === uri.fsPath)
				this._stopIfStreaming(diffArea)
		}

		// delete all diffareas on this uri (clearing their styles)
		this._deleteAllDiffAreas(uri)

		const { snapshottedDiffAreaOfId, entireFileCode: entireModelCode } = deepClone(snapshot) // don't want to destroy the snapshot

		// restore diffAreaOfId and diffAreasOfModelId
		for (const diffareaid in snapshottedDiffAreaOfId) {

			const snapshottedDiffArea = snapshottedDiffAreaOfId[diffareaid]

			if (snapshottedDiffArea.type === 'DiffZone') {
				this.diffAreaOfId[diffareaid] = {
					...snapshottedDiffArea as DiffAreaSnapshotEntry<DiffZone>,
					type: 'DiffZone',
					_diffOfId: {},
					_URI: uri,
					_streamState: { isStreaming: false }, // when restoring, we will never be streaming
					_removeStylesFns: new Set(),
				}
			}
			else if (snapshottedDiffArea.type === 'CtrlKZone') {
				this.diffAreaOfId[diffareaid] = {
					...snapshottedDiffArea as DiffAreaSnapshotEntry<CtrlKZone>,
					_URI: uri,
					_removeStylesFns: new Set<Function>(),
					_mountInfo: null,
					_linkedStreamingDiffZone: null, // when restoring, we will never be streaming
				}
			}
			this._addOrInitializeDiffAreaAtURI(uri, diffareaid)
		}
		this._onDidAddOrDeleteDiffZones.fire({ uri })

		// restore file content
		this._writeURIText(uri, entireModelCode,
			'wholeFileRange',
			{ shouldRealignDiffAreas: false }
		)
		// this._noLongerNeedModelReference(uri)
	}

	private _addToHistory(uri: URI, opts?: { onWillUndo?: () => void }) {
		const beforeSnapshot: VoxFileSnapshot = this._getCurrentVoxFileSnapshot(uri)
		let afterSnapshot: VoxFileSnapshot | null = null

		const elt: IUndoRedoElement = {
			type: UndoRedoElementType.Resource,
			resource: uri,
			label: t("Vox Agent"),
			code: 'undoredo.editCode',
			undo: async () => { opts?.onWillUndo?.(); await this._restoreVoxFileSnapshot(uri, beforeSnapshot) },
			redo: async () => { if (afterSnapshot) await this._restoreVoxFileSnapshot(uri, afterSnapshot) }
		}
		this._undoRedoService.pushElement(elt)

		const onFinishEdit = async () => {
			afterSnapshot = this._getCurrentVoxFileSnapshot(uri)
			await this._voxModelService.saveModel(uri)
		}
		return { onFinishEdit, elt }
	}


	public getVoxFileSnapshot(uri: URI) {
		return this._getCurrentVoxFileSnapshot(uri)
	}


	// VOX: il ripristino di un checkpoint («Torna al checkpoint») arriva fino al disco, come le modifiche dell'agente, che si
	// salvano: un file non aperto (per esempio dopo un riavvio) si apre, altrimenti il ripristino lo salterebbe in silenzio,
	// e dopo la scrittura si salva, altrimenti il terminale e le IA in CLI leggerebbero ancora il contenuto dell'agente. I
	// ripristini dello stesso file vanno in fila: con due salti di seguito vince l'ultimo, anche se il primo apre il file
	private readonly _restoreQueueOfURI = new Map<string, Promise<void>>()
	public restoreVoxFileSnapshot(uri: URI, snapshot: VoxFileSnapshot): Promise<void> {
		const key = extUriBiasedIgnorePathCase.getComparisonKey(uri)
		const restore = async () => {
			await this._voxModelService.initializeModel(uri)
			const { model } = this._voxModelService.getModel(uri)
			// il file non si apre (per esempio è stato cancellato), o con lo stesso percorso c'è un altro modello (git, notebook)
			if (!model || !extUriBiasedIgnorePathCase.isEqual(model.uri, uri)) {
				console.warn('Vox: checkpoint not restored, the file could not be opened', uri.fsPath)
				return
			}
			await this._restoreVoxFileSnapshot(uri, snapshot)
			if (!await this._voxModelService.saveModel(uri)) console.warn('Vox: checkpoint restored in the editor but not saved', uri.fsPath)
		}
		const queued = (this._restoreQueueOfURI.get(key) ?? Promise.resolve()).then(restore)
			.catch(e => console.error('Vox: checkpoint restore failed', uri.fsPath, e))
		this._restoreQueueOfURI.set(key, queued)
		queued.finally(() => { if (this._restoreQueueOfURI.get(key) === queued) this._restoreQueueOfURI.delete(key) })
		return queued
	}


	// delete diffOfId and diffArea._diffOfId
	private _deleteDiff(diff: Diff) {
		const diffArea = this.diffAreaOfId[diff.diffareaid]
		if (diffArea.type !== 'DiffZone') return
		delete diffArea._diffOfId[diff.diffid]
		delete this.diffOfId[diff.diffid]
	}

	private _deleteDiffs(diffZone: DiffZone) {
		for (const diffid in diffZone._diffOfId) {
			const diff = diffZone._diffOfId[diffid]
			this._deleteDiff(diff)
		}
	}

	private _clearAllDiffAreaEffects(diffArea: DiffArea) {
		// clear diffZone effects (diffs)
		if (diffArea.type === 'DiffZone')
			this._deleteDiffs(diffArea)

		diffArea._removeStylesFns?.forEach(removeStyles => removeStyles())
		diffArea._removeStylesFns?.clear()
	}


	// clears all Diffs (and their styles) and all styles of DiffAreas, etc
	private _clearAllEffects(uri: URI) {
		for (let diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			this._clearAllDiffAreaEffects(diffArea)
		}
	}


	// delete all diffs, update diffAreaOfId, update diffAreasOfModelId
	private _deleteDiffZone(diffZone: DiffZone) {
		this._clearAllDiffAreaEffects(diffZone)
		delete this.diffAreaOfId[diffZone.diffareaid]
		this._historyEltOfDiffZoneId.delete(diffZone.diffareaid)
		this.diffAreasOfURI[diffZone._URI.fsPath]?.delete(diffZone.diffareaid.toString())
		this._onDidAddOrDeleteDiffZones.fire({ uri: diffZone._URI })
	}

	private _deleteTrackingZone(trackingZone: TrackingZone<unknown>) {
		delete this.diffAreaOfId[trackingZone.diffareaid]
		this.diffAreasOfURI[trackingZone._URI.fsPath]?.delete(trackingZone.diffareaid.toString())
	}

	private _deleteCtrlKZone(ctrlKZone: CtrlKZone) {
		this._clearAllEffects(ctrlKZone._URI)
		ctrlKZone._mountInfo?.dispose()
		delete this.diffAreaOfId[ctrlKZone.diffareaid]
		this.diffAreasOfURI[ctrlKZone._URI.fsPath]?.delete(ctrlKZone.diffareaid.toString())
	}


	private _deleteAllDiffAreas(uri: URI) {
		const diffAreas = this.diffAreasOfURI[uri.fsPath]
		diffAreas?.forEach(diffareaid => {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea.type === 'DiffZone')
				this._deleteDiffZone(diffArea)
			else if (diffArea.type === 'CtrlKZone')
				this._deleteCtrlKZone(diffArea)
		})
		this.diffAreasOfURI[uri.fsPath]?.clear()
	}

	private _addOrInitializeDiffAreaAtURI = (uri: URI, diffareaid: string | number) => {
		if (!(uri.fsPath in this.diffAreasOfURI)) this.diffAreasOfURI[uri.fsPath] = new Set()
		this.diffAreasOfURI[uri.fsPath]?.add(diffareaid.toString())
	}

	private _diffareaidPool = 0 // each diffarea has an id
	private _addDiffArea<T extends DiffArea>(diffArea: Omit<T, 'diffareaid'>): T {
		const diffareaid = this._diffareaidPool++
		const diffArea2 = { ...diffArea, diffareaid } as T
		this._addOrInitializeDiffAreaAtURI(diffArea._URI, diffareaid)
		this.diffAreaOfId[diffareaid] = diffArea2
		return diffArea2
	}

	private _diffidPool = 0 // each diff has an id
	private _addDiff(computedDiff: ComputedDiff, diffZone: DiffZone): Diff {
		const uri = diffZone._URI
		const diffid = this._diffidPool++

		// create a Diff of it
		const newDiff: Diff = {
			...computedDiff,
			diffid: diffid,
			diffareaid: diffZone.diffareaid,
		}

		const fn = this._addDiffStylesToURI(uri, newDiff)
		if (fn) diffZone._removeStylesFns.add(fn)

		this.diffOfId[diffid] = newDiff
		diffZone._diffOfId[diffid] = newDiff

		return newDiff
	}




	// changes the start/line locations of all DiffAreas on the page (adjust their start/end based on the change) based on the change that was recently made
	private _realignAllDiffAreasLines(uri: URI, text: string, recentChange: { startLineNumber: number; endLineNumber: number }) {

		// console.log('recent change', recentChange)

		// compute net number of newlines lines that were added/removed
		const startLine = recentChange.startLineNumber
		const endLine = recentChange.endLineNumber

		const newTextHeight = (text.match(/\n/g) || []).length + 1 // number of newlines is number of \n's + 1, e.g. "ab\ncd"

		// compute overlap with each diffArea and shrink/elongate each diffArea accordingly
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]

			// if the diffArea is entirely above the range, it is not affected
			if (diffArea.endLine < startLine) {
				// console.log('CHANGE FULLY BELOW DA (doing nothing)')
				continue
			}
			// if a diffArea is entirely below the range, shift the diffArea up/down by the delta amount of newlines
			else if (endLine < diffArea.startLine) {
				// console.log('CHANGE FULLY ABOVE DA')
				const changedRangeHeight = endLine - startLine + 1
				const deltaNewlines = newTextHeight - changedRangeHeight
				diffArea.startLine += deltaNewlines
				diffArea.endLine += deltaNewlines
			}
			// if the diffArea fully contains the change, elongate it by the delta amount of newlines
			else if (startLine >= diffArea.startLine && endLine <= diffArea.endLine) {
				// console.log('DA FULLY CONTAINS CHANGE')
				const changedRangeHeight = endLine - startLine + 1
				const deltaNewlines = newTextHeight - changedRangeHeight
				diffArea.endLine += deltaNewlines
			}
			// if the change fully contains the diffArea, make the diffArea have the same range as the change
			else if (diffArea.startLine > startLine && diffArea.endLine < endLine) {
				// console.log('CHANGE FULLY CONTAINS DA')
				diffArea.startLine = startLine
				diffArea.endLine = startLine + newTextHeight
			}
			// if the change contains only the diffArea's top
			else if (startLine < diffArea.startLine && diffArea.startLine <= endLine) {
				// console.log('CHANGE CONTAINS TOP OF DA ONLY')
				const numOverlappingLines = endLine - diffArea.startLine + 1
				const numRemainingLinesInDA = diffArea.endLine - diffArea.startLine + 1 - numOverlappingLines
				const newHeight = (numRemainingLinesInDA - 1) + (newTextHeight - 1) + 1
				diffArea.startLine = startLine
				diffArea.endLine = startLine + newHeight
			}
			// if the change contains only the diffArea's bottom
			else if (startLine <= diffArea.endLine && diffArea.endLine < endLine) {
				// console.log('CHANGE CONTAINS BOTTOM OF DA ONLY')
				const numOverlappingLines = diffArea.endLine - startLine + 1
				diffArea.endLine += newTextHeight - numOverlappingLines
			}
		}

	}



	private _fireChangeDiffsIfNotStreaming(uri: URI) {
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea?.type !== 'DiffZone') continue
			// fire changed diffs (this is the only place Diffs are added)
			if (!diffArea._streamState.isStreaming) {
				this._onDidChangeDiffsInDiffZoneNotStreaming.fire({ uri, diffareaid: diffArea.diffareaid })
			}
		}
	}


	private _refreshStylesAndDiffsInURI(uri: URI) {

		// 1. clear DiffArea styles and Diffs
		this._clearAllEffects(uri)

		// 2. style DiffAreas (sweep, etc)
		this._addDiffAreaStylesToURI(uri)

		// 3. add Diffs
		this._computeDiffsAndAddStylesToURI(uri)

		// 4. refresh ctrlK zones
		this._refreshCtrlKInputs(uri)

		// 5. this is the only place where diffs are changed, so can fire here only
		this._fireChangeDiffsIfNotStreaming(uri)
	}




	// @throttle(100)
	private _writeStreamedDiffZoneLLMText(uri: URI, originalCode: string, llmTextSoFar: string, deltaText: string, latestMutable: StreamLocationMutable) {

		let numNewLines = 0

		// ----------- 1. Write the new code to the document -----------
		// figure out where to highlight based on where the AI is in the stream right now, use the last diff to figure that out
		const computedDiffs = findDiffs(originalCode, llmTextSoFar)

		// if streaming, use diffs to figure out where to write new code
		// these are two different coordinate systems - new and old line number
		let endLineInLlmTextSoFar: number // get file[diffArea.startLine...newFileEndLine] with line=newFileEndLine highlighted
		let startLineInOriginalCode: number // get original[oldStartingPoint...] (line in the original code, so starts at 1)

		const lastDiff = computedDiffs.pop()

		if (!lastDiff) {
			// console.log('!lastDiff')
			// if the writing is identical so far, display no changes
			startLineInOriginalCode = 1
			endLineInLlmTextSoFar = 1
		}
		else {
			startLineInOriginalCode = lastDiff.originalStartLine
			if (lastDiff.type === 'insertion' || lastDiff.type === 'edit')
				endLineInLlmTextSoFar = lastDiff.endLine
			else if (lastDiff.type === 'deletion')
				endLineInLlmTextSoFar = lastDiff.startLine
			else
				throw new Error(`Vox: diff.type not recognized on: ${lastDiff}`)
		}

		// at the start, add a newline between the stream and originalCode to make reasoning easier
		if (!latestMutable.addedSplitYet) {
			this._writeURIText(uri, '\n',
				{ startLineNumber: latestMutable.line, startColumn: latestMutable.col, endLineNumber: latestMutable.line, endColumn: latestMutable.col, },
				{ shouldRealignDiffAreas: true }
			)
			latestMutable.addedSplitYet = true
			numNewLines += 1
		}

		// insert deltaText at latest line and col
		this._writeURIText(uri, deltaText,
			{ startLineNumber: latestMutable.line, startColumn: latestMutable.col, endLineNumber: latestMutable.line, endColumn: latestMutable.col },
			{ shouldRealignDiffAreas: true }
		)
		const deltaNumNewLines = deltaText.split('\n').length - 1
		latestMutable.line += deltaNumNewLines
		const lastNewlineIdx = deltaText.lastIndexOf('\n')
		latestMutable.col = lastNewlineIdx === -1 ? latestMutable.col + deltaText.length : deltaText.length - lastNewlineIdx
		numNewLines += deltaNumNewLines

		// delete or insert to get original up to speed
		if (latestMutable.originalCodeStartLine < startLineInOriginalCode) {
			// moved up, delete
			const numLinesDeleted = startLineInOriginalCode - latestMutable.originalCodeStartLine
			this._writeURIText(uri, '',
				{ startLineNumber: latestMutable.line, startColumn: latestMutable.col, endLineNumber: latestMutable.line + numLinesDeleted, endColumn: Number.MAX_SAFE_INTEGER, },
				{ shouldRealignDiffAreas: true }
			)
			numNewLines -= numLinesDeleted
		}
		else if (latestMutable.originalCodeStartLine > startLineInOriginalCode) {
			const newText = '\n' + originalCode.split('\n').slice((startLineInOriginalCode - 1), (latestMutable.originalCodeStartLine - 1) - 1 + 1).join('\n')
			this._writeURIText(uri, newText,
				{ startLineNumber: latestMutable.line, startColumn: latestMutable.col, endLineNumber: latestMutable.line, endColumn: latestMutable.col },
				{ shouldRealignDiffAreas: true }
			)
			numNewLines += newText.split('\n').length - 1
		}
		latestMutable.originalCodeStartLine = startLineInOriginalCode

		return { endLineInLlmTextSoFar, numNewLines } // numNewLines here might not be correct....
	}




	// called first, then call startApplying
	public addCtrlKZone({ startLine, endLine, editor }: AddCtrlKOpts) {

		// don't need to await this, because in order to add a ctrl+K zone must already have the model open on your screen
		// await this._ensureModelExists(uri)

		const uri = editor.getModel()?.uri
		if (!uri) return


		// check if there's overlap with any other ctrlKZone and if so, focus it
		const overlappingCtrlKZone = this._findOverlappingDiffArea({ startLine, endLine, uri, filter: (diffArea) => diffArea.type === 'CtrlKZone' })
		if (overlappingCtrlKZone) {
			editor.revealLine(overlappingCtrlKZone.startLine) // important
			setTimeout(() => (overlappingCtrlKZone as CtrlKZone)._mountInfo?.textAreaRef.current?.focus(), 100)
			return
		}

		const overlappingDiffZone = this._findOverlappingDiffArea({ startLine, endLine, uri, filter: (diffArea) => diffArea.type === 'DiffZone' })
		if (overlappingDiffZone)
			return

		editor.revealLine(startLine)
		editor.setSelection({ startLineNumber: startLine, endLineNumber: startLine, startColumn: 1, endColumn: 1 })

		const { onFinishEdit } = this._addToHistory(uri)

		const adding: Omit<CtrlKZone, 'diffareaid'> = {
			type: 'CtrlKZone',
			startLine: startLine,
			endLine: endLine,
			editorId: editor.getId(),
			_URI: uri,
			_removeStylesFns: new Set(),
			_mountInfo: null,
			_linkedStreamingDiffZone: null,
		}
		const ctrlKZone = this._addDiffArea(adding)
		this._refreshStylesAndDiffsInURI(uri)

		onFinishEdit()
		return ctrlKZone.diffareaid
	}

	// _remove means delete and also add to history
	public removeCtrlKZone({ diffareaid }: { diffareaid: number }) {
		const ctrlKZone = this.diffAreaOfId[diffareaid]
		if (!ctrlKZone) return
		if (ctrlKZone.type !== 'CtrlKZone') return

		const uri = ctrlKZone._URI
		const { onFinishEdit } = this._addToHistory(uri)
		this._deleteCtrlKZone(ctrlKZone)
		this._refreshStylesAndDiffsInURI(uri)
		onFinishEdit()
	}




	private _getURIBeforeStartApplying(opts: CallBeforeStartApplyingOpts) {
		// SR
		if (opts.from === 'ClickApply') {
			const uri = this._uriOfGivenURI(opts.uri)
			if (!uri) return
			return uri
		}
		else if (opts.from === 'QuickEdit') {
			const { diffareaid } = opts
			const ctrlKZone = this.diffAreaOfId[diffareaid]
			if (ctrlKZone?.type !== 'CtrlKZone') return
			const { _URI: uri } = ctrlKZone
			return uri
		}
		return
	}

	public async callBeforeApplyOrEdit(given: URI | 'current' | CallBeforeStartApplyingOpts) {
		// QuickEdit (Ctrl+K) passa le opzioni con il diffareaid invece di un URI:
		// si risale al file della zona Ctrl+K, altrimenti non verrebbe né aperto né salvato
		const uri = given === 'current' || URI.isUri(given) ? this._uriOfGivenURI(given) : this._getURIBeforeStartApplying(given)
		if (!uri) return
		await this._voxModelService.initializeModel(uri)
		await this._voxModelService.saveModel(uri) // save the URI
	}


	// the applyDonePromise this returns can reject, and should be caught with .catch
	public startApplying(opts: StartApplyingOpts): [URI, Promise<void>] | null {
		let res: [DiffZone, Promise<void>] | undefined = undefined

		if (opts.from === 'QuickEdit') {
			res = this._initializeWriteoverStream(opts) // rewrite
		}
		else if (opts.from === 'ClickApply') {
			if (this._settingsService.state.globalSettings.enableFastApply) {
				const numCharsInFile = this._fileLengthOfGivenURI(opts.uri)
				if (numCharsInFile === null) return null
				if (numCharsInFile < 1000) { // slow apply for short files (especially important for empty files)
					res = this._initializeWriteoverStream(opts)
				}
				else {
					res = this._initializeSearchAndReplaceStream(opts) // fast apply
				}
			}
			else {
				res = this._initializeWriteoverStream(opts) // rewrite
			}
		}

		if (!res) return null
		const [diffZone, applyDonePromise] = res
		return [diffZone._URI, applyDonePromise]
	}


	public instantlyApplySearchReplaceBlocks({ uri, searchReplaceBlocks }: { uri: URI, searchReplaceBlocks: string }) {
		// start diffzone
		const res = this._startStreamingDiffZone({
			uri,
			streamRequestIdRef: { current: null },
			startBehavior: 'keep-conflicts',
			linkedCtrlKZone: null,
			onWillUndo: () => { },
		})
		// il file non è aperto come modello: niente modifica, e chi chiama deve saperlo (lo strumento non dice «riuscito»)
		if (!res) throw new Error(t("Vox could not open {0} to change it.", uri.fsPath))
		const { diffZone, onFinishEdit, historyElt } = res


		const onDone = (failed = false) => {
			diffZone._streamState = { isStreaming: false, }
			this._onDidChangeStreamingInDiffZone.fire({ uri, diffareaid: diffZone.diffareaid })
			this._refreshStylesAndDiffsInURI(uri)
			// VOX: dopo un errore il file non si salva: sul disco finirebbe la modifica arrivata a metà, mentre l'annullamento
			// che segue rimette a posto solo l'editor
			if (!failed) onFinishEdit()

			// auto accept
			if (!failed && this._settingsService.state.globalSettings.autoAcceptLLMChanges) {
				this.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: false, behavior: 'accept' })
			}
		}


		const onError = (e: { message: string; fullError: Error | null; }) => {
			// this._notifyError(e)
			// VOX: l'annullamento avviene anche se la chiusura fallisce (per esempio nell'aggiornamento della grafica)
			try { onDone(true) }
			finally { this._undoHistory(uri, [historyElt]) }
			throw e.fullError || new Error(e.message)
		}

		try {
			this._instantlyApplySRBlocks(uri, searchReplaceBlocks)
		}
		catch (e) {
			onError({ message: e + '', fullError: null })
		}

		onDone()
	}


	public instantlyRewriteFile({ uri, newContent }: { uri: URI, newContent: string }) {
		// start diffzone
		const res = this._startStreamingDiffZone({
			uri,
			streamRequestIdRef: { current: null },
			startBehavior: 'keep-conflicts',
			linkedCtrlKZone: null,
			onWillUndo: () => { },
		})
		// il file non è aperto come modello: niente modifica, e chi chiama deve saperlo (lo strumento non dice «riuscito»)
		if (!res) throw new Error(t("Vox could not open {0} to change it.", uri.fsPath))
		const { diffZone, onFinishEdit, historyElt } = res


		const onDone = (failed = false) => {
			diffZone._streamState = { isStreaming: false, }
			this._onDidChangeStreamingInDiffZone.fire({ uri, diffareaid: diffZone.diffareaid })
			this._refreshStylesAndDiffsInURI(uri)
			if (!failed) onFinishEdit()

			// auto accept
			if (!failed && this._settingsService.state.globalSettings.autoAcceptLLMChanges) {
				this.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: false, behavior: 'accept' })
			}
		}

		// VOX: se la scrittura fallisce il file non resta «in modifica» per sempre: si chiude la modifica senza salvare,
		// si annulla quello che è stato scritto e l'errore arriva a chi ha chiamato
		try { this._writeURIText(uri, newContent, 'wholeFileRange', { shouldRealignDiffAreas: true }) }
		catch (e) { try { onDone(true) } finally { this._undoHistory(uri, [historyElt]) } throw e }
		onDone()
	}


	private _findOverlappingDiffArea({ startLine, endLine, uri, filter }: { startLine: number, endLine: number, uri: URI, filter?: (diffArea: DiffArea) => boolean }): DiffArea | null {
		// check if there's overlap with any other diffAreas and return early if there is
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (!diffArea) continue
			if (!filter?.(diffArea)) continue
			const noOverlap = diffArea.startLine > endLine || diffArea.endLine < startLine
			if (!noOverlap) {
				return diffArea
			}
		}
		return null
	}








	private _startStreamingDiffZone({
		uri,
		startBehavior,
		streamRequestIdRef,
		linkedCtrlKZone,
		onWillUndo,
	}: {
		uri: URI,
		startBehavior: 'accept-conflicts' | 'reject-conflicts' | 'keep-conflicts',
		streamRequestIdRef: { current: string | null },
		linkedCtrlKZone: CtrlKZone | null,
		onWillUndo: () => void,
	}) {
		const { model } = this._voxModelService.getModel(uri)
		if (!model) return

		// treat like full file, unless linkedCtrlKZone was provided in which case use its diff's range

		const startLine = linkedCtrlKZone ? linkedCtrlKZone.startLine : 1
		const endLine = linkedCtrlKZone ? linkedCtrlKZone.endLine : model.getLineCount()
		const range = { startLineNumber: startLine, startColumn: 1, endLineNumber: endLine, endColumn: Number.MAX_SAFE_INTEGER }

		const originalFileStr = model.getValue(EndOfLinePreference.LF)
		let originalCode = model.getValueInRange(range, EndOfLinePreference.LF)


		// add to history as a checkpoint, before we start modifying
		const { onFinishEdit, elt: historyElt } = this._addToHistory(uri, { onWillUndo })

		// clear diffZones so no conflict
		if (startBehavior === 'keep-conflicts') {
			if (linkedCtrlKZone) {
				// ctrlkzone should never have any conflicts
			}
			else {
				// keep conflict on whole file - to keep conflict, revert the change and use those contents as original, then un-revert the file
				this.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: true, behavior: 'reject', _addToHistory: false })
				const oldFileStr = model.getValue(EndOfLinePreference.LF) // use this as original code
				this._writeURIText(uri, originalFileStr, 'wholeFileRange', { shouldRealignDiffAreas: true }) // un-revert
				originalCode = oldFileStr
			}

		}
		else if (startBehavior === 'accept-conflicts' || startBehavior === 'reject-conflicts') {
			const behavior = startBehavior === 'accept-conflicts' ? 'accept' : 'reject'
			this.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: true, behavior, _addToHistory: false })
		}

		const adding: Omit<DiffZone, 'diffareaid'> = {
			type: 'DiffZone',
			originalCode,
			startLine,
			endLine,
			_URI: uri,
			_streamState: {
				isStreaming: true,
				streamRequestIdRef,
				line: startLine,
			},
			_diffOfId: {}, // added later
			_removeStylesFns: new Set(),
		}

		const diffZone = this._addDiffArea(adding)
		this._historyEltOfDiffZoneId.set(diffZone.diffareaid, historyElt)
		this._onDidChangeStreamingInDiffZone.fire({ uri, diffareaid: diffZone.diffareaid })
		this._onDidAddOrDeleteDiffZones.fire({ uri })

		// a few items related to the ctrlKZone that started streaming this diffZone
		if (linkedCtrlKZone) {
			const ctrlKZone = linkedCtrlKZone
			ctrlKZone._linkedStreamingDiffZone = diffZone.diffareaid
			this._onDidChangeStreamingInCtrlKZone.fire({ uri, diffareaid: ctrlKZone.diffareaid })
		}


		return { diffZone, onFinishEdit, historyElt }
	}




	private _uriIsStreaming(uri: URI) {
		const diffAreas = this.diffAreasOfURI[uri.fsPath]
		if (!diffAreas) return false
		for (const diffareaid of diffAreas) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea?.type !== 'DiffZone') continue
			if (diffArea._streamState.isStreaming) return true
		}
		return false
	}


	private _initializeWriteoverStream(opts: StartApplyingOpts): [DiffZone, Promise<void>] | undefined {

		const { from, } = opts
		const featureName: FeatureName = opts.from === 'ClickApply' ? 'Apply' : 'Ctrl+K'
		const overridesOfModel = this._settingsService.state.overridesOfModel
		const modelSelection = this._settingsService.state.modelSelectionOfFeature[featureName]
		const modelSelectionOptions = modelSelection ? this._settingsService.state.optionsOfModelSelection[featureName][modelSelection.providerName]?.[modelSelection.modelName] : undefined


		const uri = this._getURIBeforeStartApplying(opts)
		if (!uri) return

		let startRange: 'fullFile' | [number, number]
		let ctrlKZoneIfQuickEdit: CtrlKZone | null = null

		if (from === 'ClickApply') {
			startRange = 'fullFile'
		}
		else if (from === 'QuickEdit') {
			const { diffareaid } = opts
			const ctrlKZone = this.diffAreaOfId[diffareaid]
			if (ctrlKZone?.type !== 'CtrlKZone') return
			ctrlKZoneIfQuickEdit = ctrlKZone
			const { startLine: startLine_, endLine: endLine_ } = ctrlKZone
			startRange = [startLine_, endLine_]
		}
		else {
			throw new Error(`Vox: diff.type not recognized on: ${from}`)
		}

		const { model } = this._voxModelService.getModel(uri)
		if (!model) return

		let streamRequestIdRef: { current: string | null } = { current: null } // can use this as a proxy to set the diffArea's stream state requestId

		// build messages
		const quickEditFIMTags = defaultQuickEditFimTags // TODO can eventually let users customize modelFimTags
		const originalFileCode = model.getValue(EndOfLinePreference.LF)
		const originalCode = startRange === 'fullFile' ? originalFileCode : originalFileCode.split('\n').slice((startRange[0] - 1), (startRange[1] - 1) + 1).join('\n')
		const language = model.getLanguageId()
		let messages: LLMChatMessage[]
		let separateSystemMessage: string | undefined
		if (from === 'ClickApply') {
			const { messages: a, separateSystemMessage: b } = this._convertToLLMMessageService.prepareLLMSimpleMessages({
				systemMessage: rewriteCode_systemMessage,
				simpleMessages: [{ role: 'user', content: rewriteCode_userMessage({ originalCode, applyStr: opts.applyStr, language }), }],
				featureName,
				modelSelection,
			})
			messages = a
			separateSystemMessage = b
		}
		else if (from === 'QuickEdit') {
			if (!ctrlKZoneIfQuickEdit) return
			const { _mountInfo } = ctrlKZoneIfQuickEdit
			const instructions = _mountInfo?.textAreaRef.current?.value ?? ''

			const startLine = startRange === 'fullFile' ? 1 : startRange[0]
			const endLine = startRange === 'fullFile' ? model.getLineCount() : startRange[1]
			const { prefix, suffix } = voxPrefixAndSuffix({ fullFileStr: originalFileCode, startLine, endLine })
			const userContent = ctrlKStream_userMessage({ selection: originalCode, instructions: instructions, prefix, suffix, fimTags: quickEditFIMTags, language })

			const { messages: a, separateSystemMessage: b } = this._convertToLLMMessageService.prepareLLMSimpleMessages({
				systemMessage: ctrlKStream_systemMessage({ quickEditFIMTags: quickEditFIMTags }),
				simpleMessages: [{ role: 'user', content: userContent, }],
				featureName,
				modelSelection,
			})
			messages = a
			separateSystemMessage = b

		}
		else { throw new Error(`featureName ${from} is invalid`) }

		// if URI is already streaming, return (should never happen, caller is responsible for checking)
		if (this._uriIsStreaming(uri)) return

		// start diffzone
		const res = this._startStreamingDiffZone({
			uri,
			streamRequestIdRef,
			startBehavior: opts.startBehavior,
			linkedCtrlKZone: ctrlKZoneIfQuickEdit,
			onWillUndo: () => {
				if (streamRequestIdRef.current) {
					this._llmMessageService.abort(streamRequestIdRef.current)
				}
			},

		})
		if (!res) return
		const { diffZone, onFinishEdit, historyElt } = res


		// helpers
		const onDone = (failed = false) => {
			console.log('called onDone')
			diffZone._streamState = { isStreaming: false, }
			this._onDidChangeStreamingInDiffZone.fire({ uri, diffareaid: diffZone.diffareaid })

			if (ctrlKZoneIfQuickEdit) {
				const ctrlKZone = ctrlKZoneIfQuickEdit

				ctrlKZone._linkedStreamingDiffZone = null
				this._onDidChangeStreamingInCtrlKZone.fire({ uri, diffareaid: ctrlKZone.diffareaid })
				this._deleteCtrlKZone(ctrlKZone)
			}
			this._refreshStylesAndDiffsInURI(uri)
			// VOX: dopo un errore il file non si salva: sul disco finirebbe la modifica arrivata a metà, mentre l'annullamento
			// che segue rimette a posto solo l'editor
			if (!failed) onFinishEdit()

			// auto accept
			// VOX: non dopo un errore: l'accettazione è un passo a sé nella cronologia, e l'annullamento che segue l'errore
			// toglierebbe solo quella, lasciando nel file la modifica arrivata a metà
			if (!failed && this._settingsService.state.globalSettings.autoAcceptLLMChanges) {
				this.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: false, behavior: 'accept' })
			}
		}

		// throws
		const onError = (e: { message: string; fullError: Error | null; }) => {
			// this._notifyError(e)
			// VOX: l'annullamento avviene anche se la chiusura fallisce (per esempio nell'aggiornamento della grafica)
			try { onDone(true) }
			finally { this._undoHistory(uri, [historyElt]) }
			// VOX: Ctrl+K non mostra l'errore da sé (la zona si chiude e il codice torna com'era): lo si dice qui.
			// Apply invece lo mostra già chi ha chiamato, quando la promessa viene rifiutata
			if (from === 'QuickEdit') this._notificationService.warn(t("Vox: Quick Edit failed: {0}", e.message))
			throw e.fullError || new Error(e.message)
		}

		const extractText = (fullText: string, recentlyAddedTextLen: number) => {
			if (from === 'QuickEdit') {
				return extractCodeFromFIM({ text: fullText, recentlyAddedTextLen, midTag: quickEditFIMTags.midTag })
			}
			else if (from === 'ClickApply') {
				return extractCodeFromRegular({ text: fullText, recentlyAddedTextLen })
			}
			throw new Error('Vox 1')
		}

		// refresh now in case onText takes a while to get 1st message
		this._refreshStylesAndDiffsInURI(uri)

		const latestStreamLocationMutable: StreamLocationMutable = { line: diffZone.startLine, addedSplitYet: false, col: 1, originalCodeStartLine: 1 }

		// allowed to throw errors - this is called inside a promise that handles everything
		const runWriteover = async () => {
			let shouldSendAnotherMessage = true
			while (shouldSendAnotherMessage) {
				shouldSendAnotherMessage = false

				let resMessageDonePromise: () => void = () => { }
				const messageDonePromise = new Promise<void>((res_) => { resMessageDonePromise = res_ })

				// state used in onText:
				let fullTextSoFar = '' // so far (INCLUDING ignored suffix)
				let prevIgnoredSuffix = ''
				let aborted = false
				let weAreAborting = false
				// VOX: l'errore si raccoglie qui e si solleva dopo l'attesa. Sollevarlo dentro onError (chiamato dal canale)
				// lo perdeva: la promessa non finiva mai e chi aveva chiamato non vedeva nessun errore
				const llmErrorRef: { current: { message: string; fullError: Error | null } | null } = { current: null }


				streamRequestIdRef.current = this._llmMessageService.sendLLMMessage({
					messagesType: 'chatMessages',
					messages,
					modelSelection,
					modelSelectionOptions,
					overridesOfModel,
					separateSystemMessage,
					chatMode: null, // not chat
					onText: (params) => {
						if (llmErrorRef.current) return
						const { fullText: fullText_ } = params
						const newText_ = fullText_.substring(fullTextSoFar.length, Infinity)

						const newText = prevIgnoredSuffix + newText_ // add the previously ignored suffix because it's no longer the suffix!
						fullTextSoFar += newText // full text, including ```, etc

						const [croppedText, deltaCroppedText, croppedSuffix] = extractText(fullTextSoFar, newText.length)
						// VOX: un frammento che non si riesce a scrivere è un errore della modifica, come quello del modello: la
						// richiesta si ferma e la modifica si annulla. Prima l'errore si perdeva nel canale e, arrivato il
						// messaggio finale, la modifica rimasta a metà veniva chiusa come riuscita (e accettata, se automatico).
						try {
							const { endLineInLlmTextSoFar } = this._writeStreamedDiffZoneLLMText(uri, originalCode, croppedText, deltaCroppedText, latestStreamLocationMutable)
							diffZone._streamState.line = (diffZone.startLine - 1) + endLineInLlmTextSoFar // change coordinate systems from originalCode to full file

							this._refreshStylesAndDiffsInURI(uri)
						} catch (e) {
							llmErrorRef.current = { message: e + '', fullError: e instanceof Error ? e : null }
							if (streamRequestIdRef.current) {
								weAreAborting = true
								this._llmMessageService.abort(streamRequestIdRef.current)
								weAreAborting = false
							}
							resMessageDonePromise()
							return
						}

						prevIgnoredSuffix = croppedSuffix
					},
					onFinalMessage: (params) => {
						if (llmErrorRef.current) return
						const { fullText } = params
						// console.log('DONE! FULL TEXT\n', extractText(fullText), diffZone.startLine, diffZone.endLine)
						// at the end, re-write whole thing to make sure no sync errors
						const [croppedText, _1, _2] = extractText(fullText, 0)
						// VOX: se la scrittura finale fallisce l'errore si raccoglie come quello del modello: senza, la promessa
						// non finiva mai e il file restava «in modifica» per sempre
						try {
							this._writeURIText(uri, croppedText,
								{ startLineNumber: diffZone.startLine, startColumn: 1, endLineNumber: diffZone.endLine, endColumn: Number.MAX_SAFE_INTEGER }, // 1-indexed
								{ shouldRealignDiffAreas: true }
							)
						} catch (e) {
							llmErrorRef.current = { message: e + '', fullError: e instanceof Error ? e : null }
							resMessageDonePromise()
							return
						}

						onDone()
						resMessageDonePromise()
					},
					onError: (e) => {
						llmErrorRef.current = e
						resMessageDonePromise()
					},
					onAbort: () => {
						if (weAreAborting) return
						// stop the loop to free up the promise, but don't modify state (already handled by whatever stopped it)
						aborted = true
						resMessageDonePromise()
					},
				})
				// errore subito, per esempio nessun modello scelto (sendLLMMessage ritorna null)
				if (llmErrorRef.current) onError(llmErrorRef.current)
				// should never happen, just for safety
				if (streamRequestIdRef.current === null) { return }

				await messageDonePromise
				if (llmErrorRef.current) onError(llmErrorRef.current)
				if (aborted) {
					throw new Error(t("Edit was interrupted by the user."))
				}
			} // end while
		} // end writeover

		const applyDonePromise = new Promise<void>((res, rej) => { runWriteover().then(res).catch(rej) })
		return [diffZone, applyDonePromise]
	}



	_uriOfGivenURI(givenURI: URI | 'current') {
		if (givenURI === 'current') {
			const uri_ = this._getActiveEditorURI()
			if (!uri_) return
			return uri_
		}
		return givenURI
	}
	_fileLengthOfGivenURI(givenURI: URI | 'current') {
		const uri = this._uriOfGivenURI(givenURI)
		if (!uri) return null
		const { model } = this._voxModelService.getModel(uri)
		if (!model) return null
		const numCharsInFile = model.getValueLength(EndOfLinePreference.LF)
		return numCharsInFile
	}


	/**
	 * Generates a human-readable error message for an invalid ORIGINAL search block.
	 */
	private _errContentOfInvalidStr = (
		str: 'Not found' | 'Not unique' | 'Has overlap',
		blockOrig: string,
	): string => {
		const problematicCode = `${tripleTick[0]}\n${JSON.stringify(blockOrig)}\n${tripleTick[1]}`

		// use a switch for better readability / exhaustiveness check
		let descStr: string
		switch (str) {
			case 'Not found':
				descStr = `The edit was not applied. The text in ORIGINAL must EXACTLY match lines of code in the file, but there was no match for:\n${problematicCode}. Ensure you have the latest version of the file, and ensure the ORIGINAL code matches a code excerpt exactly.`
				break
			case 'Not unique':
				descStr = `The edit was not applied. The text in ORIGINAL must be unique in the file being edited, but the following ORIGINAL code appears multiple times in the file:\n${problematicCode}. Ensure you have the latest version of the file, and ensure the ORIGINAL code is unique.`
				break
			case 'Has overlap':
				descStr = `The edit was not applied. The text in the ORIGINAL blocks must not overlap, but the following ORIGINAL code had overlap with another ORIGINAL string:\n${problematicCode}. Ensure you have the latest version of the file, and ensure the ORIGINAL code blocks do not overlap.`
				break
			default:
				descStr = ''
		}
		return descStr
	}


	private _instantlyApplySRBlocks(uri: URI, blocksStr: string) {
		const blocks = extractSearchReplaceBlocks(blocksStr)
		if (blocks.length === 0) throw new Error(t("No Search/Replace blocks were received."))

		const { model } = this._voxModelService.getModel(uri)
		if (!model) throw new Error(t("Error applying the Search/Replace blocks: the file does not exist."))
		const modelStr = model.getValue(EndOfLinePreference.LF)
		// .split('\n').map(l => '\t' + l).join('\n') // for testing purposes only, remember to remove this
		const modelStrLines = modelStr.split('\n')




		const replacements: { origStart: number; origEnd: number; block: ExtractedSearchReplaceBlock }[] = []
		for (const b of blocks) {
			const res = findTextInCode(b.orig, modelStr, true, { returnType: 'lines' })
			if (typeof res === 'string')
				throw new Error(this._errContentOfInvalidStr(res, b.orig))
			let [startLine, endLine] = res
			startLine -= 1 // 0-index
			endLine -= 1

			// including newline before start
			const origStart = (startLine !== 0 ?
				modelStrLines.slice(0, startLine).join('\n') + '\n'
				: '').length

			// including endline at end
			const origEnd = modelStrLines.slice(0, endLine + 1).join('\n').length - 1

			replacements.push({ origStart, origEnd, block: b });
		}
		// sort in increasing order
		replacements.sort((a, b) => a.origStart - b.origStart)

		// ensure no overlap
		for (let i = 1; i < replacements.length; i++) {
			if (replacements[i].origStart <= replacements[i - 1].origEnd) {
				throw new Error(this._errContentOfInvalidStr('Has overlap', replacements[i]?.block?.orig))
			}
		}

		// apply each replacement from right to left (so indexes don't shift)
		let newCode: string = modelStr
		for (let i = replacements.length - 1; i >= 0; i--) {
			const { origStart, origEnd, block } = replacements[i]
			newCode = newCode.slice(0, origStart) + block.final + newCode.slice(origEnd + 1, Infinity)
		}

		this._writeURIText(uri, newCode,
			'wholeFileRange',
			{ shouldRealignDiffAreas: true }
		)
	}

	private _initializeSearchAndReplaceStream(opts: StartApplyingOpts & { from: 'ClickApply' }): [DiffZone, Promise<void>] | undefined {
		const { applyStr, } = opts
		const featureName: FeatureName = 'Apply'
		const overridesOfModel = this._settingsService.state.overridesOfModel
		const modelSelection = this._settingsService.state.modelSelectionOfFeature[featureName]
		const modelSelectionOptions = modelSelection ? this._settingsService.state.optionsOfModelSelection[featureName][modelSelection.providerName]?.[modelSelection.modelName] : undefined

		const uri = this._getURIBeforeStartApplying(opts)
		if (!uri) return

		const { model } = this._voxModelService.getModel(uri)
		if (!model) return

		let streamRequestIdRef: { current: string | null } = { current: null } // can use this as a proxy to set the diffArea's stream state requestId


		// build messages - ask LLM to generate search/replace block text
		const originalFileCode = model.getValue(EndOfLinePreference.LF)
		const userMessageContent = searchReplaceGivenDescription_userMessage({ originalCode: originalFileCode, applyStr: applyStr })

		const { messages, separateSystemMessage: separateSystemMessage } = this._convertToLLMMessageService.prepareLLMSimpleMessages({
			systemMessage: searchReplaceGivenDescription_systemMessage,
			simpleMessages: [{ role: 'user', content: userMessageContent, }],
			featureName,
			modelSelection,
		})

		// if URI is already streaming, return (should never happen, caller is responsible for checking)
		if (this._uriIsStreaming(uri)) return

		// start diffzone
		const res = this._startStreamingDiffZone({
			uri,
			streamRequestIdRef,
			startBehavior: opts.startBehavior,
			linkedCtrlKZone: null,
			onWillUndo: () => {
				if (streamRequestIdRef.current) {
					this._llmMessageService.abort(streamRequestIdRef.current) // triggers onAbort()
				}
			},
		})
		if (!res) return
		const { diffZone, onFinishEdit, historyElt } = res


		// helpers
		type SearchReplaceDiffAreaMetadata = {
			originalBounds: [number, number], // 1-indexed
			originalCode: string,
		}
		const convertOriginalRangeToFinalRange = (originalRange: readonly [number, number]): [number, number] => {
			// adjust based on the changes by computing line offset
			const [originalStart, originalEnd] = originalRange
			let lineOffset = 0
			for (const blockDiffArea of addedTrackingZoneOfBlockNum) {
				const {
					startLine, endLine,
					metadata: { originalBounds: [originalStart2, originalEnd2], },
				} = blockDiffArea
				if (originalStart2 >= originalEnd) continue
				const numNewLines = endLine - startLine + 1
				const numOldLines = originalEnd2 - originalStart2 + 1
				lineOffset += numNewLines - numOldLines
			}
			return [originalStart + lineOffset, originalEnd + lineOffset]
		}


		const onDone = (failed = false) => {
			diffZone._streamState = { isStreaming: false, }
			this._onDidChangeStreamingInDiffZone.fire({ uri, diffareaid: diffZone.diffareaid })
			this._refreshStylesAndDiffsInURI(uri)

			// delete the tracking zones
			for (const trackingZone of addedTrackingZoneOfBlockNum)
				this._deleteTrackingZone(trackingZone)

			// VOX: dopo un errore il file non si salva: sul disco finirebbe la modifica arrivata a metà, mentre l'annullamento
			// che segue rimette a posto solo l'editor
			if (!failed) onFinishEdit()

			// auto accept
			// VOX: non dopo un errore: l'accettazione è un passo a sé nella cronologia, e l'annullamento che segue l'errore
			// toglierebbe solo quella, lasciando nel file la modifica arrivata a metà
			if (!failed && this._settingsService.state.globalSettings.autoAcceptLLMChanges) {
				this.acceptOrRejectAllDiffAreas({ uri, removeCtrlKs: false, behavior: 'accept' })
			}
		}

		const onError = (e: { message: string; fullError: Error | null; }) => {
			// this._notifyError(e)
			// VOX: l'annullamento avviene anche se la chiusura fallisce (per esempio nell'aggiornamento della grafica)
			try { onDone(true) }
			finally { this._undoHistory(uri, [historyElt]) }
			throw e.fullError || new Error(e.message)
		}

		// refresh now in case onText takes a while to get 1st message
		this._refreshStylesAndDiffsInURI(uri)

		// stream style related - TODO replace these with whatever block we're on initially if already started (if add caching of apply S/R blocks)
		let latestStreamLocationMutable: StreamLocationMutable | null = null
		let shouldUpdateOrigStreamStyle = true
		let oldBlocks: ExtractedSearchReplaceBlock[] = []
		const addedTrackingZoneOfBlockNum: TrackingZone<SearchReplaceDiffAreaMetadata>[] = []
		diffZone._streamState.line = 1

		const N_RETRIES = 4

		// allowed to throw errors - this is called inside a promise that handles everything
		const runSearchReplace = async () => {
			// this generates >>>>>>> ORIGINAL <<<<<<< REPLACE blocks and and simultaneously applies it
			let shouldSendAnotherMessage = true
			let nMessagesSent = 0
			let currStreamingBlockNum = 0
			let aborted = false
			let weAreAborting = false
			while (shouldSendAnotherMessage) {
				shouldSendAnotherMessage = false
				nMessagesSent += 1
				if (nMessagesSent >= N_RETRIES) {
					const e = {
						message: t("Tried to Fast Apply {0} times but failed. This may be related to model intelligence, or it may an edit that's too complex. Please retry or disable Fast Apply.", N_RETRIES),
						fullError: null
					}
					onError(e)
					break
				}

				let resMessageDonePromise: () => void = () => { }
				const messageDonePromise = new Promise<void>((res, rej) => { resMessageDonePromise = res })
				// VOX: come per la riscrittura, l'errore si solleva dopo l'attesa e non dentro le funzioni chiamate dal canale
				const llmErrorRef: { current: { message: string; fullError: Error | null } | null } = { current: null }


				const onText = (params: { fullText: string; fullReasoning: string }) => {
					const { fullText } = params
					// blocks are [done done done ... {writingFinal|writingOriginal}]
					//               ^
					//              currStreamingBlockNum

					const blocks = extractSearchReplaceBlocks(fullText)

					for (let blockNum = currStreamingBlockNum; blockNum < blocks.length; blockNum += 1) {
						const block = blocks[blockNum]

						if (block.state === 'writingOriginal') {
							// update stream state to the first line of original if some portion of original has been written
							if (shouldUpdateOrigStreamStyle && block.orig.trim().length >= 20) {
								const startingAtLine = diffZone._streamState.line ?? 1 // dont go backwards if already have a stream line
								const originalRange = findTextInCode(block.orig, originalFileCode, false, { startingAtLine, returnType: 'lines' })
								if (typeof originalRange !== 'string') {
									const [startLine, _] = convertOriginalRangeToFinalRange(originalRange)
									diffZone._streamState.line = startLine
									shouldUpdateOrigStreamStyle = false
								}
							}

							// // starting line is at least the number of lines in the generated code minus 1
							// const numLinesInOrig = numLinesOfStr(block.orig)
							// const newLine = Math.max(numLinesInOrig - 1, 1, diffZone._streamState.line ?? 1)
							// if (newLine !== diffZone._streamState.line) {
							// 	diffZone._streamState.line = newLine
							// 	this._refreshStylesAndDiffsInURI(uri)
							// }


							// must be done writing original to move on to writing streamed content
							continue
						}
						shouldUpdateOrigStreamStyle = true


						// if this is the first time we're seeing this block, add it as a diffarea so we can start streaming in it
						if (!(blockNum in addedTrackingZoneOfBlockNum)) {

							const originalBounds = findTextInCode(block.orig, originalFileCode, true, { returnType: 'lines' })
							// if error
							// Check for overlap with existing modified ranges
							// VOX: il confronto è sulle righe del file originale di tutti e due i blocchi. Prima usava startLine ed
							// endLine dichiarate più sotto (const): dal secondo blocco in poi si andava in ReferenceError e Fast Apply
							// con più blocchi si bloccava
							const hasOverlap = typeof originalBounds !== 'string' && addedTrackingZoneOfBlockNum.some(trackingZone => {
								const [existingStart, existingEnd] = trackingZone.metadata.originalBounds;
								const hasNoOverlap = originalBounds[1] < existingStart || originalBounds[0] > existingEnd
								return !hasNoOverlap
							});

							if (typeof originalBounds === 'string' || hasOverlap) {
								const errorMessage = typeof originalBounds === 'string' ? originalBounds : 'Has overlap' as const

								console.log('--------------Error finding text in code:')
								console.log('originalFileCode', { originalFileCode })
								console.log('fullText', { fullText })
								console.log('error:', errorMessage)
								console.log('block.orig:', block.orig)
								console.log('---------')
								const content = this._errContentOfInvalidStr(errorMessage, block.orig)
								const retryMsg = 'All of your previous outputs have been ignored. Please re-output ALL SEARCH/REPLACE blocks starting from the first one, and avoid the error this time.'
								messages.push(
									{ role: 'assistant', content: fullText }, // latest output
									{ role: 'user', content: content + '\n' + retryMsg } // user explanation of what's wrong
								)

								// REVERT ALL BLOCKS
								currStreamingBlockNum = 0
								latestStreamLocationMutable = null
								shouldUpdateOrigStreamStyle = true
								oldBlocks = []
								for (const trackingZone of addedTrackingZoneOfBlockNum)
									this._deleteTrackingZone(trackingZone)
								addedTrackingZoneOfBlockNum.splice(0, Infinity)

								this._writeURIText(uri, originalFileCode, 'wholeFileRange', { shouldRealignDiffAreas: true })

								// abort and resolve
								shouldSendAnotherMessage = true
								if (streamRequestIdRef.current) {
									weAreAborting = true
									this._llmMessageService.abort(streamRequestIdRef.current)
									weAreAborting = false
								}
								diffZone._streamState.line = 1
								resMessageDonePromise()
								this._refreshStylesAndDiffsInURI(uri)
								return
							}



							const [startLine, endLine] = convertOriginalRangeToFinalRange(originalBounds)

							// console.log('---------adding-------')
							// console.log('CURRENT TEXT!!!', { current: model?.getValue(EndOfLinePreference.LF) })
							// console.log('block', deepClone(block))
							// console.log('origBounds', originalBounds)
							// console.log('start end', startLine, endLine)

							// otherwise if no error, add the position as a diffarea
							const adding: Omit<TrackingZone<SearchReplaceDiffAreaMetadata>, 'diffareaid'> = {
								type: 'TrackingZone',
								startLine: startLine,
								endLine: endLine,
								_URI: uri,
								metadata: {
									originalBounds: [...originalBounds],
									originalCode: block.orig,
								},
							}
							const trackingZone = this._addDiffArea(adding)
							addedTrackingZoneOfBlockNum.push(trackingZone)
							latestStreamLocationMutable = { line: startLine, addedSplitYet: false, col: 1, originalCodeStartLine: 1 }
						} // end adding diffarea


						// should always be in streaming state here
						if (!diffZone._streamState.isStreaming) {
							console.error('DiffZone was not in streaming state in _initializeSearchAndReplaceStream')
							continue
						}

						// if a block is done, finish it by writing all
						if (block.state === 'done') {
							const { startLine: finalStartLine, endLine: finalEndLine } = addedTrackingZoneOfBlockNum[blockNum]
							this._writeURIText(uri, block.final,
								{ startLineNumber: finalStartLine, startColumn: 1, endLineNumber: finalEndLine, endColumn: Number.MAX_SAFE_INTEGER }, // 1-indexed
								{ shouldRealignDiffAreas: true }
							)
							diffZone._streamState.line = finalEndLine + 1
							currStreamingBlockNum = blockNum + 1
							continue
						}

						// write the added text to the file
						if (!latestStreamLocationMutable) continue
						const oldBlock = oldBlocks[blockNum]
						const oldFinalLen = (oldBlock?.final ?? '').length
						const deltaFinalText = block.final.substring(oldFinalLen, Infinity)

						this._writeStreamedDiffZoneLLMText(uri, block.orig, block.final, deltaFinalText, latestStreamLocationMutable)
						oldBlocks = blocks // oldblocks is only used if writingFinal

						// const { endLine: currentEndLine } = addedTrackingZoneOfBlockNum[blockNum] // would be bad to do this because a lot of the bottom lines might be the same. more accurate to go with latestStreamLocationMutable
						// diffZone._streamState.line = currentEndLine
						diffZone._streamState.line = latestStreamLocationMutable.line

					} // end for

					this._refreshStylesAndDiffsInURI(uri)
				}

				streamRequestIdRef.current = this._llmMessageService.sendLLMMessage({
					messagesType: 'chatMessages',
					messages,
					modelSelection,
					modelSelectionOptions,
					overridesOfModel,
					separateSystemMessage,
					chatMode: null, // not chat
					onText: (params) => {
						onText(params)
					},
					onFinalMessage: async (params) => {
						try {
							const { fullText } = params
							onText(params)
							// VOX: onText ha trovato un blocco sbagliato e ha già chiesto di rifare tutto: non si applica niente
							if (shouldSendAnotherMessage) return

							const blocks = extractSearchReplaceBlocks(fullText)
							if (blocks.length === 0) {
								this._notificationService.info(t("Vox: We ran Fast Apply, but the LLM didn't output any changes."))
							}
							this._writeURIText(uri, originalFileCode, 'wholeFileRange', { shouldRealignDiffAreas: true })

							this._instantlyApplySRBlocks(uri, fullText)
							onDone()
							resMessageDonePromise()
						}
						catch (e) {
							llmErrorRef.current = { message: e instanceof Error ? e.message : e + '', fullError: e instanceof Error ? e : null }
							resMessageDonePromise()
						}
					},
					onError: (e) => {
						llmErrorRef.current = e
						resMessageDonePromise()
					},
					onAbort: () => {
						if (weAreAborting) return
						// stop the loop to free up the promise, but don't modify state (already handled by whatever stopped it)
						aborted = true
						resMessageDonePromise()
					},
				})

				// errore subito, per esempio nessun modello scelto (sendLLMMessage ritorna null)
				if (llmErrorRef.current) onError(llmErrorRef.current)
				// should never happen, just for safety
				if (streamRequestIdRef.current === null) { break }

				await messageDonePromise
				if (llmErrorRef.current) onError(llmErrorRef.current)
				if (aborted) {
					throw new Error(t("Edit was interrupted by the user."))
				}
			} // end while

		} // end retryLoop

		const applyDonePromise = new Promise<void>((res, rej) => { runSearchReplace().then(res).catch(rej) })
		return [diffZone, applyDonePromise]
	}


	// VOX: annulla la modifica di Vox indicata (la sua voce nella cronologia), solo se è in cima alla cronologia, cioè
	// l'ultima cosa fatta nel file (il caso normale). Prima si annullava comunque la cima: se l'utente aveva scritto nel
	// file mentre Vox lavorava, «annulla» toglieva la sua digitazione e lasciava nel file la modifica di Vox arrivata a
	// metà. Ora in quel caso non si tocca la cronologia: restano la digitazione e la modifica a metà, con le sue
	// differenze in vista, che l'utente può rifiutare o togliere con «annulla». Annullare più passi fino alla modifica di
	// Vox (provato e scartato) rendeva incoerente «ripeti» e poteva annullare operazioni fatte su più file. Una modifica
	// già annullata non fa annullare altro; senza voci note (caso che non dovrebbe capitare) si annulla la cima, come prima.
	// Restituisce falso se non ha annullato niente. Con `closeAfter` (le zone interrotte), a tentativo finito le zone Ctrl+K
	// ancora collegate si chiudono: l'annullamento riuscito le ripristina scollegate, ma uno rifiutato o fallito le lasciava
	// «in corso» e la richiesta non si poteva rimandare.
	_undoHistory(uri: URI, historyElts: readonly IUndoRedoElement[], closeAfter: readonly number[] = []): boolean {
		const fsPath = uri.fsPath
		if (historyElts.length > 0) {
			const { past } = this._undoRedoService.getElements(uri)
			const top = past[past.length - 1]
			if (!top || !historyElts.includes(top)) return false
		}
		// parte subito, come prima (chi interrompe conta sul fatto che la richiesta al modello si fermi qui)
		let started: Promise<void> | void
		try { started = this._undoRedoService.undo(uri) } catch (e) { started = Promise.reject(e) }
		const rollback: Promise<void> = Promise.resolve(started)
			.catch(e => { console.error('Vox: undoing the edit failed', e) })
			.then(() => {
				if (this._rollbackOfFsPath.get(fsPath) === rollback) this._rollbackOfFsPath.delete(fsPath)
				const stillLinked = closeAfter.length > 0 && [...this.diffAreasOfURI[fsPath] || []].some(id => {
					const area = this.diffAreaOfId[id]
					return area?.type === 'CtrlKZone' && area._linkedStreamingDiffZone !== null && closeAfter.includes(area._linkedStreamingDiffZone)
				})
				if (stillLinked) this._closeInterruptedWithoutUndo(uri, closeAfter)
			})
		this._rollbackOfFsPath.set(fsPath, rollback)
		return true
	}


	// VOX: dopo un'interruzione la riscrittura non chiude la sessione (lo stato lo sistema chi l'ha fermata): di solito lo fa
	// l'annullamento, che ripristina il file e le sue zone. Se l'annullamento non c'è stato (l'utente ha scritto nel file
	// sopra la modifica di Vox), la sessione si chiude qui: le zone Ctrl+K collegate si scollegano e si chiudono (prima
	// restavano «in corso» e non si poteva rimandare la richiesta) e le differenze rimaste si ridisegnano.
	private _closeInterruptedWithoutUndo(uri: URI, diffareaids: readonly number[]) {
		for (const id of [...this.diffAreasOfURI[uri.fsPath] || []]) {
			const area = this.diffAreaOfId[id]
			if (area?.type !== 'CtrlKZone' || area._linkedStreamingDiffZone === null || !diffareaids.includes(area._linkedStreamingDiffZone)) continue
			area._linkedStreamingDiffZone = null
			this._onDidChangeStreamingInCtrlKZone.fire({ uri, diffareaid: area.diffareaid })
			this._deleteCtrlKZone(area)
		}
		this._refreshStylesAndDiffsInURI(uri)
	}


	isCtrlKZoneStreaming({ diffareaid }: { diffareaid: number }) {
		const ctrlKZone = this.diffAreaOfId[diffareaid]
		if (!ctrlKZone) return false
		if (ctrlKZone.type !== 'CtrlKZone') return false
		return !!ctrlKZone._linkedStreamingDiffZone
	}


	private _stopIfStreaming(diffZone: DiffZone) {
		const uri = diffZone._URI

		const streamRequestId = diffZone._streamState.streamRequestIdRef?.current
		if (!streamRequestId) return

		this._llmMessageService.abort(streamRequestId)

		diffZone._streamState = { isStreaming: false, }
		this._onDidChangeStreamingInDiffZone.fire({ uri, diffareaid: diffZone.diffareaid })
	}


	// diffareaid of the ctrlKZone (even though the stream state is dictated by the linked diffZone)
	interruptCtrlKStreaming({ diffareaid }: { diffareaid: number }) {
		const ctrlKZone = this.diffAreaOfId[diffareaid]
		if (ctrlKZone?.type !== 'CtrlKZone') return
		if (!ctrlKZone._linkedStreamingDiffZone) return

		const linkedStreamingDiffZone = this.diffAreaOfId[ctrlKZone._linkedStreamingDiffZone]
		if (!linkedStreamingDiffZone) return
		if (linkedStreamingDiffZone.type !== 'DiffZone') return

		const historyElt = this._historyEltOfDiffZoneId.get(linkedStreamingDiffZone.diffareaid)
		this._stopIfStreaming(linkedStreamingDiffZone)
		if (!this._undoHistory(linkedStreamingDiffZone._URI, historyElt ? [historyElt] : [], [linkedStreamingDiffZone.diffareaid]))
			this._closeInterruptedWithoutUndo(linkedStreamingDiffZone._URI, [linkedStreamingDiffZone.diffareaid])
	}


	interruptURIStreaming({ uri }: { uri: URI }) {
		if (!this._uriIsStreaming(uri)) return
		const historyElts: IUndoRedoElement[] = [], streamingIds: number[] = []
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea?.type !== 'DiffZone' || !diffArea._streamState.isStreaming) continue
			streamingIds.push(diffArea.diffareaid)
			const historyElt = this._historyEltOfDiffZoneId.get(diffArea.diffareaid)
			if (historyElt) historyElts.push(historyElt)
		}
		const undone = this._undoHistory(uri, historyElts, streamingIds)
		// brute force for now is OK
		for (const diffareaid of this.diffAreasOfURI[uri.fsPath] || []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (diffArea?.type !== 'DiffZone') continue
			if (!diffArea._streamState.isStreaming) continue
			this._stopIfStreaming(diffArea)
		}
		if (!undone) this._closeInterruptedWithoutUndo(uri, streamingIds)
	}


	// public removeDiffZone(diffZone: DiffZone, behavior: 'reject' | 'accept') {
	// 	const uri = diffZone._URI
	// 	const { onFinishEdit } = this._addToHistory(uri)

	// 	if (behavior === 'reject') this._revertAndDeleteDiffZone(diffZone)
	// 	else if (behavior === 'accept') this._deleteDiffZone(diffZone)

	// 	this._refreshStylesAndDiffsInURI(uri)
	// 	onFinishEdit()
	// }

	private _revertDiffZone(diffZone: DiffZone) {
		const uri = diffZone._URI

		const writeText = diffZone.originalCode
		const toRange: IRange = { startLineNumber: diffZone.startLine, startColumn: 1, endLineNumber: diffZone.endLine, endColumn: Number.MAX_SAFE_INTEGER }
		this._writeURIText(uri, writeText, toRange, { shouldRealignDiffAreas: true })
	}


	// remove a batch of diffareas all at once (and handle accept/reject of their diffs)
	public acceptOrRejectAllDiffAreas: IEditCodeService['acceptOrRejectAllDiffAreas'] = async ({ uri, behavior, removeCtrlKs, _addToHistory }) => {

		const diffareaids = this.diffAreasOfURI[uri.fsPath]
		if ((diffareaids?.size ?? 0) === 0) return // do nothing

		const { onFinishEdit } = _addToHistory === false ? { onFinishEdit: () => { } } : this._addToHistory(uri)

		for (const diffareaid of diffareaids ?? []) {
			const diffArea = this.diffAreaOfId[diffareaid]
			if (!diffArea) continue

			if (diffArea.type === 'DiffZone') {
				if (behavior === 'reject') {
					this._revertDiffZone(diffArea)
					this._deleteDiffZone(diffArea)
				}
				else if (behavior === 'accept') this._deleteDiffZone(diffArea)
			}
			else if (diffArea.type === 'CtrlKZone' && removeCtrlKs) {
				this._deleteCtrlKZone(diffArea)
			}
		}

		this._refreshStylesAndDiffsInURI(uri)
		onFinishEdit()
	}



	// called on vox.acceptDiff
	public async acceptDiff({ diffid }: { diffid: number }) {

		// TODO could use an ITextModelto do this instead, would be much simpler

		const diff = this.diffOfId[diffid]
		if (!diff) return

		const { diffareaid } = diff
		const diffArea = this.diffAreaOfId[diffareaid]
		if (!diffArea) return

		if (diffArea.type !== 'DiffZone') return

		const uri = diffArea._URI

		// add to history
		const { onFinishEdit } = this._addToHistory(uri)

		const originalLines = diffArea.originalCode.split('\n')
		let newOriginalCode: string

		if (diff.type === 'deletion') {
			newOriginalCode = [
				...originalLines.slice(0, (diff.originalStartLine - 1)), // everything before startLine
				// <-- deletion has nothing here
				...originalLines.slice((diff.originalEndLine - 1) + 1, Infinity) // everything after endLine
			].join('\n')
		}
		else if (diff.type === 'insertion') {
			newOriginalCode = [
				...originalLines.slice(0, (diff.originalStartLine - 1)), // everything before startLine
				diff.code, // code
				...originalLines.slice((diff.originalStartLine - 1), Infinity) // startLine (inclusive) and on (no +1)
			].join('\n')
		}
		else if (diff.type === 'edit') {
			newOriginalCode = [
				...originalLines.slice(0, (diff.originalStartLine - 1)), // everything before startLine
				diff.code, // code
				...originalLines.slice((diff.originalEndLine - 1) + 1, Infinity) // everything after endLine
			].join('\n')
		}
		else {
			throw new Error(`Vox error: ${diff}.type not recognized`)
		}

		// console.log('DIFF', diff)
		// console.log('DIFFAREA', diffArea)
		// console.log('ORIGINAL', diffArea.originalCode)
		// console.log('new original Code', newOriginalCode)

		// update code now accepted as original
		diffArea.originalCode = newOriginalCode

		// delete the diff
		this._deleteDiff(diff)

		// diffArea should be removed if it has no more diffs in it
		if (Object.keys(diffArea._diffOfId).length === 0) {
			this._deleteDiffZone(diffArea)
		}

		this._refreshStylesAndDiffsInURI(uri)

		onFinishEdit()

	}



	// called on vox.rejectDiff
	public async rejectDiff({ diffid }: { diffid: number }) {

		const diff = this.diffOfId[diffid]
		if (!diff) return

		const { diffareaid } = diff
		const diffArea = this.diffAreaOfId[diffareaid]
		if (!diffArea) return

		if (diffArea.type !== 'DiffZone') return

		const uri = diffArea._URI

		// add to history
		const { onFinishEdit } = this._addToHistory(uri)

		let writeText: string
		let toRange: IRange

		// if it was a deletion, need to re-insert
		// (this image applies to writeText and toRange, not newOriginalCode)
		//  A
		// |B   <-- deleted here, diff.startLine == diff.endLine
		//  C
		if (diff.type === 'deletion') {
			// if startLine is out of bounds (deleted lines past the diffarea), applyEdit will do a weird rounding thing, to account for that we apply the edit the line before
			if (diff.startLine - 1 === diffArea.endLine) {
				writeText = '\n' + diff.originalCode
				toRange = { startLineNumber: diff.startLine - 1, startColumn: Number.MAX_SAFE_INTEGER, endLineNumber: diff.startLine - 1, endColumn: Number.MAX_SAFE_INTEGER }
			}
			else {
				writeText = diff.originalCode + '\n'
				toRange = { startLineNumber: diff.startLine, startColumn: 1, endLineNumber: diff.startLine, endColumn: 1 }
			}
		}
		// if it was an insertion, need to delete all the lines
		// (this image applies to writeText and toRange, not newOriginalCode)
		// |A   <-- startLine
		//  B|  <-- endLine (we want to delete this whole line)
		//  C
		else if (diff.type === 'insertion') {
			// console.log('REJECTING:', diff)
			// handle the case where the insertion was a newline at end of diffarea (applying to the next line doesnt work because it doesnt exist, vscode just doesnt delete the correct # of newlines)
			if (diff.endLine === diffArea.endLine) {
				// delete the line before instead of after
				writeText = ''
				toRange = { startLineNumber: diff.startLine - 1, startColumn: Number.MAX_SAFE_INTEGER, endLineNumber: diff.endLine, endColumn: 1 } // 1-indexed
			}
			else {
				writeText = ''
				toRange = { startLineNumber: diff.startLine, startColumn: 1, endLineNumber: diff.endLine + 1, endColumn: 1 } // 1-indexed
			}

		}
		// if it was an edit, just edit the range
		// (this image applies to writeText and toRange, not newOriginalCode)
		// |A    <-- startLine
		//  B|   <-- endLine (just swap out these lines for the originalCode)
		//  C
		else if (diff.type === 'edit') {
			writeText = diff.originalCode
			toRange = { startLineNumber: diff.startLine, startColumn: 1, endLineNumber: diff.endLine, endColumn: Number.MAX_SAFE_INTEGER } // 1-indexed
		}
		else {
			throw new Error(`Vox error: ${diff}.type not recognized`)
		}

		// update the file
		this._writeURIText(uri, writeText, toRange, { shouldRealignDiffAreas: true })

		// originalCode does not change!

		// delete the diff
		this._deleteDiff(diff)

		// diffArea should be removed if it has no more diffs in it
		if (Object.keys(diffArea._diffOfId).length === 0) {
			this._deleteDiffZone(diffArea)
		}

		this._refreshStylesAndDiffsInURI(uri)

		onFinishEdit()

	}

}

registerSingleton(IEditCodeService, EditCodeService, InstantiationType.Eager);




class AcceptRejectInlineWidget extends Widget implements IOverlayWidget {

	public getId(): string {
		return this.ID || ''; // Ensure we always return a string
	}
	public getDomNode(): HTMLElement {
		return this._domNode;
	}
	public getPosition() {
		return null;
	}

	private readonly _domNode: HTMLElement; // Using the definite assignment assertion
	private readonly editor: ICodeEditor;
	private readonly ID: string;
	private readonly startLine: number;

	constructor(
		{ editor, onAccept, onReject, diffid, startLine, offsetLines }: {
			editor: ICodeEditor;
			onAccept: () => void;
			onReject: () => void;
			diffid: string,
			startLine: number,
			offsetLines: number
		},
		@IVoxCommandBarService private readonly _voxCommandBarService: IVoxCommandBarService,
		@IKeybindingService private readonly _keybindingService: IKeybindingService,
		@IEditCodeService private readonly _editCodeService: IEditCodeService,
	) {
		super();

		const uri = editor.getModel()?.uri;
		// Initialize with default values
		this.ID = ''
		this.editor = editor;
		this.startLine = startLine;

		if (!uri) {
			const { dummyDiv } = dom.h('div@dummyDiv');
			this._domNode = dummyDiv
			return;
		}

		this.ID = uri.fsPath + diffid;

		const lineHeight = editor.getOption(EditorOption.lineHeight);

		const getAcceptRejectText = () => {
			const acceptKeybinding = this._keybindingService.lookupKeybinding(VOX_ACCEPT_DIFF_ACTION_ID);
			const rejectKeybinding = this._keybindingService.lookupKeybinding(VOX_REJECT_DIFF_ACTION_ID);

			// Use the standalone function directly since we're in a nested class that
			// can't access EditCodeService's methods
			const acceptKeybindLabel = this._editCodeService.processRawKeybindingText(acceptKeybinding && acceptKeybinding.getLabel() || '');
			const rejectKeybindLabel = this._editCodeService.processRawKeybindingText(rejectKeybinding && rejectKeybinding.getLabel() || '');

			const commandBarStateAtUri = this._voxCommandBarService.stateOfURI[uri.fsPath];
			const selectedDiffIdx = commandBarStateAtUri?.diffIdx ?? 0; // 0th item is selected by default
			const thisDiffIdx = commandBarStateAtUri?.sortedDiffIds.indexOf(diffid) ?? null;

			const showLabel = thisDiffIdx === selectedDiffIdx

			const acceptText = t("Accept{0}", showLabel ? ` ` + acceptKeybindLabel : '');
			const rejectText = t("Reject{0}", showLabel ? ` ` + rejectKeybindLabel : '');

			return { acceptText, rejectText }
		}

		const { acceptText, rejectText } = getAcceptRejectText()

		// Create container div with buttons
		const { acceptButton, rejectButton, buttons } = dom.h('div@buttons', [
			dom.h('button@acceptButton', []),
			dom.h('button@rejectButton', [])
		]);

		// Style the container
		buttons.style.display = 'flex';
		buttons.style.position = 'absolute';
		buttons.style.gap = '4px';
		buttons.style.paddingRight = '4px';
		buttons.style.zIndex = '1';
		buttons.style.transform = `translateY(${offsetLines * lineHeight}px)`;
		buttons.style.justifyContent = 'flex-end';
		buttons.style.width = '100%';
		buttons.style.pointerEvents = 'none';


		// Style accept button
		acceptButton.onclick = onAccept;
		acceptButton.textContent = acceptText;
		acceptButton.style.backgroundColor = acceptBg;
		acceptButton.style.border = acceptBorder;
		acceptButton.style.color = buttonTextColor;
		acceptButton.style.fontSize = buttonFontSize;
		acceptButton.style.borderTop = 'none';
		acceptButton.style.padding = '1px 8px';
		acceptButton.style.fontWeight = '500';
		acceptButton.style.borderBottomLeftRadius = '6px';
		acceptButton.style.borderBottomRightRadius = '6px';
		acceptButton.style.borderTopLeftRadius = '0';
		acceptButton.style.borderTopRightRadius = '0';
		acceptButton.style.cursor = 'pointer';
		acceptButton.style.height = '100%';
		acceptButton.style.boxShadow = '0 2px 3px rgba(0,0,0,0.2)';
		acceptButton.style.pointerEvents = 'auto';


		// Style reject button
		rejectButton.onclick = onReject;
		rejectButton.textContent = rejectText;
		rejectButton.style.backgroundColor = rejectBg;
		rejectButton.style.border = rejectBorder;
		rejectButton.style.color = buttonTextColor;
		rejectButton.style.fontSize = buttonFontSize;
		rejectButton.style.borderTop = 'none';
		rejectButton.style.padding = '1px 8px';
		rejectButton.style.fontWeight = '500';
		rejectButton.style.borderBottomLeftRadius = '6px';
		rejectButton.style.borderBottomRightRadius = '6px';
		rejectButton.style.borderTopLeftRadius = '0';
		rejectButton.style.borderTopRightRadius = '0';
		rejectButton.style.cursor = 'pointer';
		rejectButton.style.height = '100%';
		rejectButton.style.boxShadow = '0 2px 3px rgba(0,0,0,0.2)';
		rejectButton.style.pointerEvents = 'auto';



		this._domNode = buttons;

		const updateTop = () => {
			const topPx = editor.getTopForLineNumber(this.startLine) - editor.getScrollTop()
			this._domNode.style.top = `${topPx}px`
		}
		const updateLeft = () => {
			const layoutInfo = editor.getLayoutInfo();
			const minimapWidth = layoutInfo.minimap.minimapWidth;
			const verticalScrollbarWidth = layoutInfo.verticalScrollbarWidth;
			const buttonWidth = this._domNode.offsetWidth;

			const leftPx = layoutInfo.width - minimapWidth - verticalScrollbarWidth - buttonWidth;
			this._domNode.style.left = `${leftPx}px`;
		}

		// Mount first, then update positions
		setTimeout(() => {
			updateTop()
			updateLeft()
		}, 0)

		this._register(editor.onDidScrollChange(e => { updateTop() }))
		this._register(editor.onDidChangeModelContent(e => { updateTop() }))
		this._register(editor.onDidLayoutChange(e => { updateTop(); updateLeft() }))


		// Listen for state changes in the command bar service
		this._register(this._voxCommandBarService.onDidChangeState(e => {
			if (uri && e.uri.fsPath === uri.fsPath) {

				const { acceptText, rejectText } = getAcceptRejectText()

				acceptButton.textContent = acceptText;
				rejectButton.textContent = rejectText;

			}
		}));

		// mount this widget

		editor.addOverlayWidget(this);
		// console.log('created elt', this._domNode)
	}

	public override dispose(): void {
		this.editor.removeOverlayWidget(this);
		super.dispose();
	}

}





