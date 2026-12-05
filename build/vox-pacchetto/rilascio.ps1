# Prepara lo zip di una release di Vox: è quello che la versione portatile scarica per aggiornarsi
# (src/vs/workbench/contrib/vox/common/voxUpdate.ts). Dentro ci sono solo i file dell'app, mai `data` né `ia-locali`.
#
#   powershell -ExecutionPolicy Bypass -File build\vox-pacchetto\rilascio.ps1
#   powershell -ExecutionPolicy Bypass -File build\vox-pacchetto\rilascio.ps1 -Pubblica
#
# Senza -Pubblica crea solo i due file (zip e .sha256) nella cartella di uscita. Con -Pubblica crea anche la release
# su GitHub con `gh`: il tag v<versione> deve essere già su GitHub (push di main e del tag), così la release indica
# proprio i sorgenti del pacchetto; la versione è `voxVersion`
# del product.json del pacchetto. La portatile si aggiorna solo se questo numero è più alto del suo.
param(
	[string]$Pacchetto = (Join-Path $PSScriptRoot '..\..\..\VSCode-win32-x64'),
	[string]$Uscita = (Join-Path $PSScriptRoot '..\..\.build\vox-rilascio'),
	[string]$Repository = 'angelorau90pro-coder/Vox',
	[string]$Note = '',
	[switch]$Pubblica
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$Pacchetto = (Resolve-Path -LiteralPath $Pacchetto).Path
if (-not (Test-Path -LiteralPath (Join-Path $Pacchetto 'Vox.exe'))) { throw "in $Pacchetto non c'è Vox.exe: prima va fatto il pacchetto" }
# gli stessi nomi di VOX_UPDATE_KEEP: lo script dell'aggiornamento rifiuta uno zip che li contiene
foreach ($nome in 'data', 'ia-locali', 'LEGGIMI-PORTABILE.md', 'versioni-precedenti') {
	if (Test-Path -LiteralPath (Join-Path $Pacchetto $nome)) { throw "il pacchetto contiene «$nome», che è dell'utente e non va in una release" }
}
$prodotto = Get-Content -LiteralPath (Join-Path $Pacchetto 'resources\app\product.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$versione = [string]$prodotto.voxVersion
if ($versione -notmatch '^\d+\.\d+\.\d+$') { throw "voxVersion non valida nel pacchetto: $versione" }

[void](New-Item -ItemType Directory -Path $Uscita -Force)
$Uscita = (Resolve-Path -LiteralPath $Uscita).Path
$nomeZip = "Vox-portable-win32-x64-$versione.zip"
$zip = Join-Path $Uscita $nomeZip
$impronta = "$zip.sha256"
# Uno zip già preparato (stesso comando senza -Pubblica) si riusa, dopo aver rifatto tutti i controlli qui sotto;
# se il pacchetto è cambiato nel frattempo va spostato e rifatto.
$riuso = Test-Path -LiteralPath $zip
if ($riuso) {
	if (-not (Test-Path -LiteralPath $impronta)) { throw "esiste $zip ma non la sua impronta: spostalo e rifallo" }
	# il file più recente del pacchetto, non uno solo: basta un file rifatto dopo lo zip perché lo zip non valga più
	$ultimo = Get-ChildItem -LiteralPath $Pacchetto -Recurse -File -Force | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
	if ((Get-Item -LiteralPath $zip).LastWriteTimeUtc -lt $ultimo.LastWriteTimeUtc) { throw "$zip è più vecchio del pacchetto ($($ultimo.FullName)): spostalo e rifallo" }
	Write-Host "Vox ${versione}: riuso $zip"
} else {
	if (Test-Path -LiteralPath $impronta) { throw "esiste $impronta senza lo zip: spostala prima" }
	Write-Host "Vox ${versione}: comprimo $Pacchetto ..."
	# i nomi nello zip con la barra dritta, anche dove .NET userebbe ancora quella rovesciata
	try { [AppContext]::SetSwitch('Switch.System.IO.Compression.ZipFile.UseBackslash', $false) } catch { }
	[IO.Compression.ZipFile]::CreateFromDirectory($Pacchetto, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
}

# controllo di ciò che si pubblica: Vox.exe in cima, stessi file del pacchetto, nomi con la barra dritta
$archivio = [IO.Compression.ZipFile]::OpenRead($zip)
try {
	$voci = @($archivio.Entries | Where-Object { -not $_.FullName.EndsWith('/') })
	if (-not ($voci | Where-Object { $_.FullName -eq 'Vox.exe' })) { throw 'nello zip Vox.exe non è in cima' }
	if ($voci | Where-Object { $_.FullName.Contains('\') }) { throw 'nello zip ci sono nomi con la barra rovesciata' }
	$file = @(Get-ChildItem -LiteralPath $Pacchetto -Recurse -File -Force)
	if ($voci.Count -ne $file.Count) { throw "lo zip ha $($voci.Count) file, il pacchetto $($file.Count)" }
	# versione e commit si leggono anche dentro lo zip: è lui che si pubblica, non la cartella del pacchetto
	$lettore = New-Object IO.StreamReader(($voci | Where-Object { $_.FullName -eq 'resources/app/product.json' }).Open(), [Text.Encoding]::UTF8)
	try { $nelloZip = $lettore.ReadToEnd() | ConvertFrom-Json } finally { $lettore.Dispose() }
	if ([string]$nelloZip.voxVersion -ne $versione -or [string]$nelloZip.commit -ne [string]$prodotto.commit) { throw "lo zip contiene Vox $($nelloZip.voxVersion) del commit $($nelloZip.commit), il pacchetto è un altro: sposta lo zip e rifallo" }
} finally { $archivio.Dispose() }

$dimensione = (Get-Item -LiteralPath $zip).Length
if ($dimensione -gt 1GB) { throw "lo zip pesa $dimensione byte: Vox rifiuta gli aggiornamenti oltre 1 GB" }
$sha = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
if ($riuso) {
	# il contenuto esatto, nome dello zip compreso: è il file che Vox legge prima di fidarsi dello zip
	if (([string](Get-Content -LiteralPath $impronta -Raw -Encoding UTF8)).Trim() -cne "$sha  $nomeZip") { throw "l'impronta in $impronta non è quella di $zip" }
} else {
	# due spazi e nome del file, senza BOM e con la sola fine riga di Unix: il formato di sha256sum
	[IO.File]::WriteAllText($impronta, "$sha  $nomeZip`n", (New-Object Text.UTF8Encoding($false)))
}

Write-Host "zip:      $zip"
Write-Host "byte:     $dimensione ($($voci.Count) file)"
Write-Host "SHA256:   $sha"

if (-not $Pubblica) {
	Write-Host "Non pubblicato. Per pubblicare: stesso comando con -Pubblica, dopo il push di main e del tag v$versione."
	exit 0
}
$tag = "v$versione"
# Il tag su GitHub deve indicare proprio il commit da cui è nato il pacchetto (`commit` nel suo product.json):
# altrimenti la release mostrerebbe sorgenti diversi dai file che distribuisce.
$commit = [string]$prodotto.commit
if ($commit -notmatch '^[0-9a-f]{40}$') { throw "nel product.json del pacchetto manca il commit: il pacchetto va rifatto da un commit" }
$righe = @(& git ls-remote "https://github.com/$Repository.git" "refs/tags/$tag" "refs/tags/$tag^{}")
if ($LASTEXITCODE -ne 0) { throw "git ls-remote ha risposto con l'errore $LASTEXITCODE" }
if ($righe.Count -eq 0) { throw "su GitHub non c'è il tag ${tag}: prima il push di main e del tag" }
# un tag annotato ha due righe: quella che finisce con ^{} dà il commit
$riga = @($righe | Where-Object { $_ -match '\^\{\}$' }) + $righe | Select-Object -First 1
$remoto = ($riga -split '\s+')[0]
if ($remoto -ne $commit) { throw "il tag $tag su GitHub indica $remoto, il pacchetto è nato da ${commit}: rifai il pacchetto dal commit del tag" }
$argomenti = @('release', 'create', $tag, $zip, $impronta, '--repo', $Repository, '--title', "Vox $versione", '--latest', '--verify-tag')
if ($Note) { $argomenti += @('--notes-file', (Resolve-Path -LiteralPath $Note).Path) } else { $argomenti += @('--notes', "Vox $versione. Le novità sono nel file CHANGELOG.md.") }
& gh @argomenti
if ($LASTEXITCODE -ne 0) { throw "gh ha risposto con l'errore $LASTEXITCODE" }
Write-Host "Pubblicata la release $tag su $Repository."
