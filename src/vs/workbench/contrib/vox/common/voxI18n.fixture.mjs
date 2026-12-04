// Esegue il modulo reale con un locale controllato, senza avviare il workbench.
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const source = await readFile(new URL('./voxI18n.ts', import.meta.url), 'utf8');
const body = stripTypeScriptTypes(source.replace(/^import .*;\r?\n/m, '').replace(/^export /gm, ''));
export const loadI18n = language => new Function('language', body + '; return { it, t };')(language);
export const evaluate = (...args) => new Function('t', ...args).bind(null, loadI18n('it').t);
