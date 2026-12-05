/*--------------------------------------------------------------------------------------
 *  Vox: comandi del terminale che installano o scaricano qualcosa dal web.
 *--------------------------------------------------------------------------------------*/

// Un comando che installa un pacchetto o scarica un file porta sul PC codice che l'utente non ha visto: Vox chiede
// sempre conferma, anche con l'approvazione automatica del terminale attiva (lo decide chatThreadService).
// Il riconoscimento è volutamente largo: un falso positivo costa un clic, un falso negativo un'installazione non vista.
// Non è una barriera di sicurezza: un comando costruito apposta per nascondersi (variabili, codifiche) può sfuggire,
// e per questo l'approvazione automatica del terminale resta una scelta dell'utente.

// qualunque indirizzo di rete scritto nel comando
const URL = /\b(?:https?|ftp|sftp|ssh|git):\/\/|\bgit@[\w.-]+:/i

// Limite voluto: i comandi che compilano o provano il progetto (`cargo build`, `go test`, `dotnet build`, `mvn`,
// `gradle`) possono scaricare da soli le dipendenze dichiarate dal progetto, ma non chiedono conferma: sono il lavoro
// di tutti i giorni e chiederla ogni volta toglierebbe senso all'approvazione automatica.

// programmi che scaricano o installano con qualunque argomento
const ALWAYS = new RegExp(String.raw`(?:^|[\s;&|(\x60'"=/\\])(?:` + [
	'curl', 'wget', 'aria2c', 'bitsadmin', 'scp', 'sftp', 'rsync', 'npx', 'pnpx', 'bunx', 'uvx', 'pipx', 'msiexec',
	'Invoke-WebRequest', 'iwr', 'Invoke-RestMethod', 'irm', 'Start-BitsTransfer',
	'Install-Module', 'Install-Package', 'Install-Script', 'Install-PSResource', 'Update-Module', 'Save-Module',
	'Add-AppxPackage', 'Add-AppPackage', 'Add-WindowsCapability', 'Enable-WindowsOptionalFeature',
].join('|') + String.raw`)(?:\.exe|\.cmd|\.bat|\.ps1)?(?=$|[\s;&|)\x60'"])`, 'i')

// programmi che installano o scaricano solo con certi sottocomandi: [programma, sottocomandi]
const WITH_SUBCOMMAND: readonly (readonly [string, string])[] = [
	['npm|pnpm|yarn|bun', 'install|i|in|ins|isntall|add|ci|update|upgrade|up|dlx|create|init|exec|x|link|rebuild|global|audit|dedupe|install-test|it'],
	['pip|pip3|pip3\\.\\d+', 'install|download|wheel'],
	['uv', 'pip|add|sync|tool|run|python|venv|lock'],
	['poetry|pdm|hatch|pipenv|rye', 'install|add|update|sync|lock'],
	['conda|mamba|micromamba', 'install|create|update|upgrade|env'],
	['winget', 'install|add|upgrade|update|import|download'],
	['choco|chocolatey|scoop', 'install|upgrade|update|bucket'],
	['apt|apt-get|aptitude|dnf|yum|zypper|apk|brew|port|snap|flatpak|nix-env|pkg', 'install|add|upgrade|update|dist-upgrade|full-upgrade|reinstall|download|source|build-dep|tap|-i|-iA|-S\\w*'],
	['pacman|yay|paru', '-S\\w*|-U\\w*'],
	['cargo', 'install|add|fetch|update|binstall'],
	['rustup', 'install|update|toolchain|component|target|default'],
	['go', 'install|get|mod'],
	['dotnet', 'add|restore|tool|workload|new'],
	['nuget', 'install|restore|update'],
	['gem', 'install|update|fetch'],
	['bundle|bundler', 'install|add|update'],
	['composer', 'require|install|update|create-project|global'],
	['git', 'clone|pull|fetch|submodule|lfs'],
	// «docker compose up» passa da qui («compose» è una parola in mezzo); «docker compose ps» non scarica niente
	['docker|podman|nerdctl|docker-compose', 'pull|run|build|create|up'],
	['gh', 'download|clone|api|install|upgrade'],
	['code|vox|codium|cursor', '--install-extension'],
	['certutil', '-urlcache|/urlcache'],
	['vcpkg|conan', 'install'],
	['nvm|fnm|volta|pyenv|rbenv|asdf|mise', 'install|use|global'],
	['corepack', 'enable|prepare|install|use'],
	['playwright', 'install'],
	['huggingface-cli|hf', 'download'],
	['ollama', 'pull|run'],
]

// «python -m pip install», «py -m pip…», «python -m venv» resta fuori (non scarica)
const PYTHON_MODULE = /(?:^|[\s;&|(`'"=/\\])(?:python|python3|python3\.\d+|py)(?:\.exe)?["']?\s+(?:-[\w.]+\s+)*-m\s+(?:pip|ensurepip|pipx|uv)\b/i

// «go run modulo@versione» scarica ed esegue un modulo remoto; «go run .» resta lavoro di tutti i giorni
const GO_RUN_REMOTE = /(?:^|[\s;&|(\x60'"=/\\])go(?:\.exe)?["']?\s+run\s+(?:[^\s;&|]+\s+)*?[^\s;&|]+@[^\s;&|]+/i

// classi di .NET usate in PowerShell per scaricare
const DOTNET_DOWNLOAD = /\b(?:Net\.WebClient|Net\.Http\.HttpClient|DownloadFile|DownloadString|DownloadData|WebRequest)\b/i

const SUBCOMMAND_PATTERNS: readonly RegExp[] = WITH_SUBCOMMAND.map(([program, subcommands]) =>
	// fra il programma e il sottocomando possono stare opzioni («npm --prefix x install», «git -C dir clone»)
	new RegExp(String.raw`(?:^|[\s;&|(\x60'"=/\\])(?:${program})(?:\.exe|\.cmd|\.bat|\.ps1)?["']?(?:\s+[^\s;&|]+)*?\s+(?:${subcommands})(?=$|[\s;&|)\x60'"=])`, 'i'))

// Comandi che nascondono ciò che eseguono: PowerShell con il comando codificato («-EncodedCommand», «-enc», «-e») e
// Invoke-Expression, il modo consueto di eseguire uno script appena scaricato. Vox non può leggerli: chiede.
const HIDDEN = /(?:^|[\s;&|(\x60'"=/\\])(?:powershell|pwsh)(?:\.exe)?["']?(?:\s+[^\s;&|]+)*?\s+["']?-e(?:c|n[a-z]*)?["']?[\s:]|(?:^|[\s;&|({\x60'"=])(?:Invoke-Expression|iex)(?=$|[\s;&|)(\x60'"])/i

// `yarn` e `pnpm i` senza altro installano le dipendenze del progetto
const BARE_INSTALLERS = /(?:^|[;&|(]|\n)\s*(?:yarn|bun)(?:\.cmd|\.exe)?\s*(?=$|[;&|)]|\n)/i

/** Vero se il comando installa o scarica qualcosa dal web (pacchetti, programmi, file). */
export function commandInstallsFromWeb(command: string): boolean {
	if (typeof command !== 'string' || !command.trim()) return false
	// accento grave di PowerShell e ^ di cmd spezzano le parole senza cambiarle («i`wr», «cu^rl»)
	const plain = command.replace(/[`^]/g, '')
	for (const text of plain === command ? [command] : [command, plain]) {
		if (URL.test(text) || ALWAYS.test(text) || PYTHON_MODULE.test(text) || DOTNET_DOWNLOAD.test(text) || BARE_INSTALLERS.test(text) || HIDDEN.test(text) || GO_RUN_REMOTE.test(text)) return true
		if (SUBCOMMAND_PATTERNS.some(pattern => pattern.test(text))) return true
	}
	return false
}
