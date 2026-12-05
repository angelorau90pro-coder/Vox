/*--------------------------------------------------------------------------------------
 *  Vox: aggiornamento della versione portatile dalle release di GitHub (parte pura).
 *--------------------------------------------------------------------------------------*/

// La versione portatile è una cartella: Vox.exe e i file dell'app, con accanto `data` (impostazioni e chat) e
// `ia-locali` (motore e modelli). A ogni versione si pubblica su GitHub una release con lo zip dei soli file dell'app
// e la sua impronta SHA256. Qui stanno le parti che non toccano né la rete né il disco: confronto delle versioni,
// lettura della risposta di GitHub e testo dello script che sostituisce i file a Vox chiuso.

import { t } from './voxI18n.js';

export const VOX_UPDATE_REPOSITORY = 'angelorau90pro-coder/Vox'
export const VOX_UPDATE_LATEST_URL = `https://api.github.com/repos/${VOX_UPDATE_REPOSITORY}/releases/latest`
const DOWNLOAD_PREFIX = `https://github.com/${VOX_UPDATE_REPOSITORY}/releases/download/`

// ciò che nella cartella della portatile è dell'utente e l'aggiornamento non tocca mai
export const VOX_UPDATE_KEEP = ['data', 'ia-locali', 'LEGGIMI-PORTABILE.md', 'versioni-precedenti'] as const
export const VOX_UPDATE_BACKUP_FOLDER = 'versioni-precedenti'
// lo zip dell'app pesa circa 150 MB: oltre questo limite non è il nostro
export const VOX_UPDATE_MAX_ZIP_BYTES = 1024 * 1024 * 1024

export type VoxUpdateInfo = {
	version: string, // «1.0.1»
	zipName: string,
	zipUrl: string,
	sha256Url: string,
	size: number, // byte dello zip
	notesUrl: string, // pagina della release
}

export type VoxUpdateCheck =
	| { kind: 'available', current: string, update: VoxUpdateInfo }
	| { kind: 'upToDate', current: string, latest: string }
	| { kind: 'noRelease', current: string } // nessuna release pubblicata, oppure la release non ha lo zip della portatile
	| { kind: 'notPortable' } // solo la versione portatile per Windows si aggiorna così
	| { kind: 'error', message: string }

/** «1.2.3» o «v1.2.3» → [1, 2, 3]; `null` se non è una versione di tre numeri. */
export function parseVoxVersion(text: unknown): [number, number, number] | null {
	if (typeof text !== 'string') return null
	const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text.trim())
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** Negativo se `a` è più vecchia di `b`, zero se uguali, positivo se più nuova; `null` se una delle due non è una versione. */
export function compareVoxVersions(a: unknown, b: unknown): number | null {
	const x = parseVoxVersion(a), y = parseVoxVersion(b)
	if (!x || !y) return null
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
	return 0
}

export const voxUpdateZipName = (version: string) => `Vox-portable-win32-x64-${version}.zip`

/**
 * Legge la risposta di `releases/latest` di GitHub. Accetta solo una release definitiva il cui tag è una versione,
 * con lo zip della portatile e la sua impronta fra gli allegati, scaricabili dal repository di Vox e da nessun altro posto.
 */
export function voxUpdateFromRelease(release: unknown, currentVersion: string): VoxUpdateCheck {
	if (!parseVoxVersion(currentVersion)) return { kind: 'error', message: t('This copy of Vox has no valid version number: {0}', String(currentVersion)) }
	if (!release || typeof release !== 'object') return { kind: 'noRelease', current: currentVersion }
	const r = release as { tag_name?: unknown, draft?: unknown, prerelease?: unknown, html_url?: unknown, assets?: unknown }
	const parsed = parseVoxVersion(r.tag_name)
	if (!parsed || r.draft === true || r.prerelease === true) return { kind: 'noRelease', current: currentVersion }
	const version = parsed.join('.')
	if ((compareVoxVersions(version, currentVersion) ?? 0) <= 0) return { kind: 'upToDate', current: currentVersion, latest: version }

	const assets = Array.isArray(r.assets) ? r.assets as { name?: unknown, browser_download_url?: unknown, size?: unknown }[] : []
	const zipName = voxUpdateZipName(version)
	const urlOf = (name: string) => {
		const asset = assets.find(a => a && a.name === name)
		const url = asset?.browser_download_url
		// l'indirizzo deve essere proprio quello dell'allegato di questa release: niente altri siti, niente altri percorsi
		return typeof url === 'string' && url === `${DOWNLOAD_PREFIX}v${version}/${name}` ? { url, size: asset?.size } : null
	}
	const zip = urlOf(zipName), sha = urlOf(`${zipName}.sha256`)
	if (!zip || !sha) return { kind: 'noRelease', current: currentVersion }
	const size = typeof zip.size === 'number' && Number.isInteger(zip.size) ? zip.size : -1
	if (size <= 0 || size > VOX_UPDATE_MAX_ZIP_BYTES) return { kind: 'error', message: t('The update on GitHub has an invalid size: {0}', String(zip.size)) }
	const notesUrl = `https://github.com/${VOX_UPDATE_REPOSITORY}/releases/tag/v${version}`
	return { kind: 'available', current: currentVersion, update: { version, zipName, zipUrl: zip.url, sha256Url: sha.url, size, notesUrl } }
}

/** Impronta scritta nel file `.sha256` della release: 64 cifre esadecimali in testa, da sole o seguite dal nome dello zip. */
export function parseSha256File(text: unknown, zipName: string): string | null {
	if (typeof text !== 'string') return null
	const m = /^([0-9a-fA-F]{64})(?:[ \t]+\*?([^\r\n]+))?\s*$/.exec(text.trim())
	if (!m) return null
	if (m[2] !== undefined && m[2].trim() !== zipName) return null
	return m[1].toLowerCase()
}

// gli unici siti con cui parla l'aggiornamento: l'API di GitHub per sapere qual è l'ultima release, GitHub e i suoi
// depositi di allegati (dove GitHub reindirizza) per scaricarla
export const VOX_UPDATE_HOSTS = ['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'] as const
export const VOX_UPDATE_MAX_REDIRECTS = 5

/** Vero solo per un indirizzo https, senza porta né credenziali, di uno dei siti dell'aggiornamento. */
export function isAllowedVoxUpdateURL(url: unknown): boolean {
	if (typeof url !== 'string') return false
	try {
		const { protocol, hostname, port, username, password } = new URL(url)
		if (protocol !== 'https:' || port !== '' || username !== '' || password !== '') return false
		return (VOX_UPDATE_HOSTS as readonly string[]).includes(hostname.toLowerCase())
	} catch {
		return false
	}
}

export type VoxUpdateApplyResult = { ok: true } | { ok: false, message: string }

export const VOX_UPDATE_SCRIPT_NAME = 'aggiorna.ps1'
export const VOX_UPDATE_LOG_NAME = 'aggiornamento.log'
export const VOX_UPDATE_OUTCOME_NAME = 'esito.json'

/** Nome della cartella di riserva dei file di prima: «1.0.0-20261205-153000». */
export function voxUpdateBackupName(oldVersion: string, date: Date): string {
	if (!parseVoxVersion(oldVersion)) throw new Error(`versione non valida: ${String(oldVersion)}`)
	const two = (n: number) => String(n).padStart(2, '0')
	return `${oldVersion}-${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
}

export type VoxUpdateScriptParams = {
	appDir: string, // cartella della portatile (dove sta Vox.exe)
	zipPath: string, // zip già scaricato e verificato
	workDir: string, // cartella di lavoro dell'aggiornamento, dentro `data`
	backupName: string, // da voxUpdateBackupName
	newVersion: string, // la versione che deve esserci nello zip
	sha256: string, // impronta dello zip: lo script la ricontrolla prima di toccare i file
	pid: number, // processo principale di Vox da aspettare
}

/**
 * Argomenti di PowerShell per lo script dell'aggiornamento. I percorsi passano come parametri, mai dentro il testo
 * dello script: così spazi, apici e parentesi nel nome della cartella non possono cambiare ciò che lo script esegue.
 */
export function voxUpdateScriptArgs(scriptPath: string, p: VoxUpdateScriptParams): string[] {
	for (const [name, value] of Object.entries({ scriptPath, appDir: p.appDir, zipPath: p.zipPath, workDir: p.workDir })) {
		// percorso assoluto di Windows, senza virgolette né a capo, e senza barra finale (davanti a una virgoletta la cambierebbe)
		if (typeof value !== 'string' || !/^[A-Za-z]:\\[^"\r\n\u0000]*[^"\r\n\u0000\\]$/.test(value)) throw new Error(`percorso non valido (${name}): ${String(value)}`)
	}
	if (typeof p.backupName !== 'string' || !/^\d+\.\d+\.\d+-\d{8}-\d{6}$/.test(p.backupName)) throw new Error('nome della cartella di riserva non valido')
	if (!parseVoxVersion(p.newVersion) || p.newVersion.trim() !== p.newVersion || p.newVersion.startsWith('v')) throw new Error('versione non valida')
	if (typeof p.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) throw new Error('impronta non valida')
	if (!Number.isInteger(p.pid) || p.pid <= 0) throw new Error('processo non valido')
	return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath,
		'-App', p.appDir, '-Zip', p.zipPath, '-Work', p.workDir, '-Old', p.backupName, '-Version', p.newVersion, '-Sha256', p.sha256, '-ProcessId', String(p.pid), '-Avvia']
}

export type VoxUpdateOutcome = { ok: boolean, version: string, message: string }

/** Esito dell'ultimo aggiornamento, scritto dallo script in `esito.json` e letto da Vox al primo avvio successivo. */
export function parseVoxUpdateOutcome(text: unknown): VoxUpdateOutcome | null {
	if (typeof text !== 'string') return null
	let value: unknown
	try { value = JSON.parse(text.replace(/^﻿/, '')) } catch { return null }
	if (!value || typeof value !== 'object') return null
	const { ok, versione, messaggio } = value as { ok?: unknown, versione?: unknown, messaggio?: unknown }
	if (typeof ok !== 'boolean' || !parseVoxVersion(versione)) return null
	return { ok, version: versione as string, message: typeof messaggio === 'string' ? messaggio.slice(0, 500) : '' }
}

/**
 * Script PowerShell che sostituisce i file dell'app a Vox chiuso; il testo è fisso. Ordine: aspetta la chiusura,
 * ricontrolla l'impronta dello zip, lo estrae in una cartella di prova e controlla che dentro ci sia la versione
 * attesa di Vox, sposta i file vecchi nella cartella di riserva (non li cancella), sposta i nuovi al loro posto,
 * riavvia Vox. Se un passo fallisce rimette a posto i file vecchi, uno per uno. `data`, `ia-locali` e le versioni
 * precedenti non si toccano mai. Scrive che cosa ha fatto in `aggiornamento.log` e l'esito in `esito.json`.
 * Va salvato in UTF-8 con BOM (PowerShell 5.1 lo leggerebbe in ANSI).
 * Limite noto: se il PC si spegne o il disco si stacca proprio durante lo spostamento, i file di prima restano
 * interi nella cartella di riserva indicata nel registro e vanno rimessi a mano accanto a `data`.
 */
export function voxUpdateScript(): string {
	const keep = VOX_UPDATE_KEEP.map(name => `'${name}'`).join(', ')
	return String.raw`# Aggiornamento di Vox portatile. Scritto da Vox a ogni aggiornamento: non modificare.
param(
	[Parameter(Mandatory = $true)][string]$App,
	[Parameter(Mandatory = $true)][string]$Zip,
	[Parameter(Mandatory = $true)][string]$Work,
	[Parameter(Mandatory = $true)][string]$Old,
	[Parameter(Mandatory = $true)][string]$Version,
	[Parameter(Mandatory = $true)][string]$Sha256,
	[int]$ProcessId = 0,
	[int]$Attesa = 60,
	[switch]$NoRestart,
	[switch]$Avvia
)
$ErrorActionPreference = 'Stop'
$keep = @(KEEP_LIST)
$new = Join-Path $Work 'nuova'
$backup = Join-Path (Join-Path $App 'BACKUP_FOLDER') $Old
$log = Join-Path $Work 'LOG_NAME'
$outcome = Join-Path $Work 'OUTCOME_NAME'
# il registro non deve mai fermare il lavoro (disco pieno, file occupato)
function Scrivi($t) { try { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $t" | Add-Content -LiteralPath $log -Encoding utf8 } catch { } }
# un antivirus o l'indicizzazione possono tenere un file per un attimo: si riprova qualche volta
function Sposta($da, $a) {
	# su una destinazione che esiste già Move-Item metterebbe la cartella dentro quella: meglio fermarsi
	if (Test-Path -LiteralPath $a) { throw "esiste già: $a" }
	for ($n = 1; ; $n++) {
		try { Move-Item -LiteralPath $da -Destination $a; return }
		catch { if ($n -ge 5) { throw }; Start-Sleep -Seconds 1 }
	}
}
# processi partiti dalla cartella dell'app; quelli dentro le cartelle dell'utente (il motore delle IA) non contano
function Aperti {
	$prefix = $App.TrimEnd('\') + '\'
	$found = @()
	foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
		$path = $null
		try { $path = $p.Path } catch { }
		if (-not $path -or -not $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
		$mine = $true
		foreach ($name in $keep) { if ($path.StartsWith($prefix + $name + '\', [StringComparison]::OrdinalIgnoreCase)) { $mine = $false } }
		if ($mine) { $found += $p.Id }
	}
	return $found
}
if ($Avvia) {
	# Vox avvia questo script con -Avvia e aspetta che finisca prima di chiudersi: questa copia fa solo partire quella
	# che lavora, in un processo suo. Un figlio diretto di Vox verrebbe chiuso insieme a Vox, e PowerShell avviato da
	# Vox come processo staccato (senza console) non esegue lo script.
	try {
		# i valori entrano in una riga di comando: si accettano solo quelli che non possono spezzarla
		foreach ($value in $PSCommandPath, $App, $Zip, $Work) { if ($value -notmatch '^[A-Za-z]:\\[^"\r\n\0]*[^"\r\n\0\\]\z') { throw "percorso non valido: $value" } }
		if ($Old -notmatch '^\d+\.\d+\.\d+-\d{8}-\d{6}\z') { throw "nome della cartella di riserva non valido: $Old" }
		if ($Version -notmatch '^\d+\.\d+\.\d+\z') { throw "versione non valida: $Version" }
		if ($Sha256 -notmatch '^[0-9a-fA-F]{64}\z') { throw 'impronta non valida' }
		$list = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -App "' + $App + '" -Zip "' + $Zip + '" -Work "' + $Work + '" -Old ' + $Old + ' -Version ' + $Version + ' -Sha256 ' + $Sha256 + ' -ProcessId ' + $ProcessId + ' -Attesa ' + $Attesa
		if ($NoRestart) { $list += ' -NoRestart' }
		# la cartella di lavoro del nuovo processo è quella di PowerShell: Start-Process non trova il programma se la
		# cartella corrente ha parentesi quadre nel nome, e lo script usa solo percorsi completi
		Set-Location -LiteralPath $PSHOME
		Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $list -WindowStyle Hidden
		exit 0
	} catch {
		Scrivi "ERRORE: lo script non è partito: $($_.Exception.Message)"
		exit 1
	}
}
$moved = @(); $placed = @(); $left = @(); $ok = $false; $stillOpen = $false; $problem = ''
try {
	Scrivi "inizio: $Old -> $Version ($(Split-Path -Leaf $Zip))"
	if ($Old -notmatch '^\d+\.\d+\.\d+-\d{8}-\d{6}$') { throw "nome della cartella di riserva non valido: $Old" }
	if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "versione non valida: $Version" }
	if (-not (Test-Path -LiteralPath (Join-Path $App 'Vox.exe'))) { throw "in $App non c'è Vox.exe" }
	# 1. Vox deve essere chiuso
	if ($ProcessId -gt 0) { try { Wait-Process -Id $ProcessId -Timeout $Attesa -ErrorAction SilentlyContinue } catch { } }
	$open = @(Aperti)
	for ($i = 0; $i -lt $Attesa -and $open.Count -gt 0; $i++) { Start-Sleep -Seconds 1; $open = @(Aperti) }
	if ($open.Count -gt 0) { $stillOpen = $true; throw "Vox è ancora aperto (processi $($open -join ', '))" }
	# 2. lo zip è ancora quello verificato da Vox
	$hash = (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash.ToLowerInvariant()
	if ($hash -ne $Sha256.ToLowerInvariant()) { throw "lo zip non è quello verificato (SHA256 $hash)" }
	# 3. si estrae in una cartella di prova, controllando che nessun file esca da lì
	if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force }
	Add-Type -AssemblyName System.IO.Compression.FileSystem
	$root = [IO.Path]::GetFullPath($new).TrimEnd('\') + '\'
	$archive = [IO.Compression.ZipFile]::OpenRead($Zip)
	try {
		foreach ($entry in $archive.Entries) {
			$target = [IO.Path]::GetFullPath((Join-Path $new $entry.FullName))
			if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw "lo zip contiene un percorso non valido: $($entry.FullName)" }
			if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) { [void][IO.Directory]::CreateDirectory($target); continue }
			[void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
			[IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
		}
	} finally { $archive.Dispose() }
	# dentro deve esserci proprio la versione attesa di Vox, e niente che sia dell'utente
	if (-not (Test-Path -LiteralPath (Join-Path $new 'Vox.exe'))) { throw 'nello zip manca Vox.exe' }
	$product = Join-Path $new 'resources\app\product.json'
	if (-not (Test-Path -LiteralPath $product)) { throw 'nello zip manca resources\app\product.json' }
	if (-not (Test-Path -LiteralPath (Join-Path $new 'resources\app\out\main.js') -PathType Leaf)) { throw 'nello zip manca resources\app\out\main.js' }
	$found = [string](Get-Content -LiteralPath $product -Raw -Encoding UTF8 | ConvertFrom-Json).voxVersion
	if ($found -ne $Version) { throw "nello zip c'è la versione «$found», non la $Version" }
	foreach ($name in $keep) { if (Test-Path -LiteralPath (Join-Path $new $name)) { throw "lo zip contiene «$name», che è dell'utente" } }
	# 4. Vox non deve essere stato riaperto nel frattempo
	$open = @(Aperti)
	if ($open.Count -gt 0) { $stillOpen = $true; throw "Vox è stato riaperto durante l'aggiornamento (processi $($open -join ', '))" }
	# 5. i file vecchi vanno nella cartella di riserva (non si cancellano)
	if (Test-Path -LiteralPath $backup) { throw "la cartella di riserva esiste già: $backup" }
	[void](New-Item -ItemType Directory -Path $backup -Force)
	Scrivi "sposto i file di prima in $backup"
	foreach ($item in @(Get-ChildItem -LiteralPath $App -Force)) {
		if ($keep -contains $item.Name) { continue }
		Sposta $item.FullName (Join-Path $backup $item.Name)
		$moved += $item.Name
	}
	Scrivi "file di prima spostati ($($moved.Count) elementi)"
	# 6. i file nuovi al loro posto
	foreach ($item in @(Get-ChildItem -LiteralPath $new -Force)) {
		Sposta $item.FullName (Join-Path $App $item.Name)
		$placed += $item.Name
	}
	$ok = $true
	Scrivi "fatto: versione $Version al suo posto ($($placed.Count) elementi)"
} catch {
	$problem = [string]$_.Exception.Message
	Scrivi "ERRORE: $problem"
	if ($moved.Count -gt 0 -or $placed.Count -gt 0) {
		# Si rimette tutto com'era: via i file nuovi già spostati, poi indietro quelli di prima. Ogni elemento per conto
		# suo: uno che non si sposta non deve lasciare fuori posto gli altri (Vox.exe per primo).
		foreach ($name in $placed) { try { Sposta (Join-Path $App $name) (Join-Path $new $name) } catch { $left += $name } }
		foreach ($name in $moved) {
			if ($left -contains $name) { continue }
			try { Sposta (Join-Path $backup $name) (Join-Path $App $name) } catch { $left += $name }
		}
		if ($left.Count -eq 0) {
			try { if (@(Get-ChildItem -LiteralPath $backup -Force).Count -eq 0) { Remove-Item -LiteralPath $backup -Force } } catch { }
			Scrivi 'rimessa a posto la versione di prima'
		} else {
			$problem = "$problem. Non è stato possibile rimettere a posto: $($left -join ', '). I file di prima sono in $backup"
			Scrivi "ERRORE nel rimettere a posto: $($left -join ', '). I file di prima sono in $backup"
		}
	}
}
if ($ok) {
	try { Remove-Item -LiteralPath $Zip -Force } catch { }
}
# i file estratti non servono più: riuscito (cartella ormai vuota) o no (si riestrae dallo zip al prossimo tentativo)
try { if (Test-Path -LiteralPath $new) { Remove-Item -LiteralPath $new -Recurse -Force } } catch { }
# l'esito per il prossimo avvio di Vox: senza, un aggiornamento fallito passerebbe in silenzio
try { @{ ok = $ok; versione = $Version; messaggio = $problem } | ConvertTo-Json -Compress | Set-Content -LiteralPath $outcome -Encoding utf8 } catch { }
$exe = Join-Path $App 'Vox.exe'
# con un ripristino riuscito a metà Vox non si riavvia: accanto a Vox.exe ci sarebbero file di due versioni
if ($left.Count -gt 0) { Scrivi 'Vox non viene riavviato: la cartella va rimessa a posto a mano' }
elseif (-not $NoRestart -and -not $stillOpen) {
	# con .NET e non con Start-Process, che legge le parentesi quadre nel nome della cartella come caratteri jolly
	try {
		$start = New-Object Diagnostics.ProcessStartInfo
		$start.FileName = $exe
		$start.WorkingDirectory = $App
		[void][Diagnostics.Process]::Start($start)
		Scrivi 'Vox riavviato'
	} catch { Scrivi "ERRORE: Vox non è ripartito: $($_.Exception.Message)" }
}
if ($ok) { exit 0 } else { exit 1 }
`.replace('KEEP_LIST', keep).replace('BACKUP_FOLDER', VOX_UPDATE_BACKUP_FOLDER).replace('LOG_NAME', VOX_UPDATE_LOG_NAME).replace('OUTCOME_NAME', VOX_UPDATE_OUTCOME_NAME).replace(/\r?\n/g, '\r\n')
}
