// IA locali di Vox non configurate e configurate: stato del fornitore nelle impostazioni, senza avviare il workbench.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { evaluate } from './voxI18n.fixture.mjs';

const source = await readFile(new URL('./voxSettingsService.ts', import.meta.url), 'utf8');
// solo le funzioni pure fra la gestione dei modelli e lo stato predefinito; se i confini cambiano, il test lo dice
const start = source.indexOf('const _modelsWithSwappedInNewModels =');
const end = source.indexOf('const defaultState = () =>', start);
assert.ok(start >= 0 && end > start, 'forma di voxSettingsService.ts cambiata: aggiornare i confini del test');
const body = stripTypeScriptTypes(source.slice(start, end)).replace(/^export /gm, '');

const providerNames = ['voxLocal'];
const featureNames = ['Chat', 'Autocomplete'];
const defaultProviderSettings = { voxLocal: { folder: '' } };
// il modello di completamento delle IA locali, come lo indica il manifesto
const completionModels = new Set(['qwen2.5-coder-7b']);
const load = () => evaluate('providerNames', 'featureNames', 'defaultProviderSettings', 'defaultSettingsOfProvider', 'getModelCapabilities', 'isVoxLocalCompletionModel', 'modelSelectionsEqual',
	body + '; return { isVoxLocalConfigured, _validatedModelState };')(
	providerNames, featureNames, defaultProviderSettings, {},
	(providerName, modelName) => ({ supportsFIM: providerName === 'voxLocal' && completionModels.has(modelName) }),
	modelName => completionModels.has(modelName),
	(a, b) => !!a && !!b && a.providerName === b.providerName && a.modelName === b.modelName,
);

const model = (modelName, isHidden = false) => ({ modelName, type: 'autodetected', isHidden });
const state = ({ folder = '', models = [], flag = true, chat = null, autocomplete = null, oldCli = false } = {}) => ({
	settingsOfProvider: {
		voxLocal: { folder, models, _didFillInProviderSettings: flag },
		// dati rimasti da una versione con le IA in CLI: non sono più un fornitore e non devono dare modelli
		...(oldCli ? { cliAgent: { codexCommand: '', models: [model('codex')], _didFillInProviderSettings: true } } : {}),
	},
	modelSelectionOfFeature: { Chat: chat, Autocomplete: autocomplete },
	globalSettings: { chatMode: 'normal' },
	overridesOfModel: {},
});

test('IA locali: cartella vuota e nessun modello rilevato = non configurate (senza errore); cartella o modelli = configurate', () => {
	const { isVoxLocalConfigured } = load();
	assert.equal(isVoxLocalConfigured({ folder: '', models: [] }), false);
	assert.equal(isVoxLocalConfigured({ folder: '   ', models: [] }), false);
	assert.equal(isVoxLocalConfigured({ folder: undefined, models: [] }), false);
	assert.equal(isVoxLocalConfigured({ folder: 'E:\\Vox\\ia-locali', models: [] }), true);
	assert.equal(isVoxLocalConfigured({ folder: '', models: [model('qwen3.5-9b')] }), true);
});

test('IA locali assenti: il fornitore non risulta configurato, non dà modelli e la chat resta senza modello', () => {
	const { _validatedModelState } = load();
	// stato salvato dalla versione precedente, che considerava voxLocal sempre configurato
	const result = _validatedModelState(state({ chat: { providerName: 'voxLocal', modelName: 'qwen3.5-9b' } }));
	assert.equal(result.settingsOfProvider.voxLocal._didFillInProviderSettings, false);
	assert.ok(!result._modelOptions.some(option => option.selection.providerName === 'voxLocal'));
	assert.deepEqual(result._modelOptions, []);
	assert.equal(result.modelSelectionOfFeature.Chat, null);
});

test('un modello locale sparito si sostituisce solo con un altro modello locale adatto alla funzione', () => {
	const { _validatedModelState } = load();
	const models = [model('qwen2.5-coder-7b'), model('qwen3.5-9b')];
	const result = _validatedModelState(state({
		models,
		chat: { providerName: 'voxLocal', modelName: 'non-più-nel-manifesto' },
		autocomplete: { providerName: 'voxLocal', modelName: 'non-più-nel-manifesto' },
	}));
	// la chat salta il modello di completamento, che è il primo dell'elenco; il completamento prende solo quello
	assert.deepEqual(result.modelSelectionOfFeature.Chat, { providerName: 'voxLocal', modelName: 'qwen3.5-9b' });
	assert.deepEqual(result.modelSelectionOfFeature.Autocomplete, { providerName: 'voxLocal', modelName: 'qwen2.5-coder-7b' });
	// con il solo modello di completamento la chat resta senza modello
	const onlyCompletion = _validatedModelState(state({ models: [model('qwen2.5-coder-7b')], chat: { providerName: 'voxLocal', modelName: 'qwen3.5-9b' } }));
	assert.equal(onlyCompletion.modelSelectionOfFeature.Chat, null);
	// un modello di completamento scelto per la chat non è valido
	const completionInChat = _validatedModelState(state({ models, chat: { providerName: 'voxLocal', modelName: 'qwen2.5-coder-7b' } }));
	assert.deepEqual(completionInChat.modelSelectionOfFeature.Chat, { providerName: 'voxLocal', modelName: 'qwen3.5-9b' });
	// il completamento automatico non accetta un modello da chat
	const wrongAutocomplete = _validatedModelState(state({ models: [model('qwen3.5-9b')], autocomplete: { providerName: 'voxLocal', modelName: 'qwen3.5-9b' } }));
	assert.equal(wrongAutocomplete.modelSelectionOfFeature.Autocomplete, null);
});

test('dati rimasti dalle IA in CLI: non danno modelli e una loro scelta passa al modello locale, o a nessuno', () => {
	const { _validatedModelState } = load();
	const models = [model('qwen2.5-coder-7b'), model('qwen3.5-9b')];
	// una scelta delle IA in CLI sfuggita alla pulizia (cleanRemovedProviders la azzera prima) non resta comunque
	const withLocal = _validatedModelState(state({ models, oldCli: true, chat: { providerName: 'cliAgent', modelName: 'codex' }, autocomplete: { providerName: 'cliAgent', modelName: 'codex' } }));
	assert.ok(withLocal._modelOptions.every(option => option.selection.providerName === 'voxLocal'));
	assert.deepEqual(withLocal.modelSelectionOfFeature, { Chat: { providerName: 'voxLocal', modelName: 'qwen3.5-9b' }, Autocomplete: { providerName: 'voxLocal', modelName: 'qwen2.5-coder-7b' } });
	// i dati salvati delle IA in CLI restano come sono: non si leggono più e non si cancellano
	assert.deepEqual(withLocal.settingsOfProvider.cliAgent, { codexCommand: '', models: [model('codex')], _didFillInProviderSettings: true });
	// senza IA locali la funzione resta senza modello, senza errori
	const noLocal = _validatedModelState(state({ oldCli: true, chat: { providerName: 'cliAgent', modelName: 'codex' } }));
	assert.deepEqual(noLocal._modelOptions, []);
	assert.equal(noLocal.modelSelectionOfFeature.Chat, null);
});

test('IA locali presenti: configurate con i modelli rilevati o con la cartella salvata, e la scelta resta', () => {
	const { _validatedModelState } = load();
	const found = _validatedModelState(state({ flag: false, models: [model('qwen3.5-9b')], chat: { providerName: 'voxLocal', modelName: 'qwen3.5-9b' } }));
	assert.equal(found.settingsOfProvider.voxLocal._didFillInProviderSettings, true);
	assert.ok(found._modelOptions.some(option => option.selection.providerName === 'voxLocal' && option.selection.modelName === 'qwen3.5-9b'));
	assert.deepEqual(found.modelSelectionOfFeature.Chat, { providerName: 'voxLocal', modelName: 'qwen3.5-9b' });
	// cartella scelta ma ancora senza modelli (per esempio file mancanti): configurate, così l'errore vero si vede
	const chosen = _validatedModelState(state({ flag: false, folder: 'E:\\Vox\\ia-locali' }));
	assert.equal(chosen.settingsOfProvider.voxLocal._didFillInProviderSettings, true);
});
