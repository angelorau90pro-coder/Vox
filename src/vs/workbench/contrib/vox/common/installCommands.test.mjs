// Comandi che installano o scaricano dal web: riconoscimento (funzione pura) e uso in chatThreadService, nel riquadro
// della conferma e nelle istruzioni dell'agente (controlli sul sorgente: la conferma vera si prova nell'app).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';

const read = file => readFile(new URL(file, import.meta.url), 'utf8');
const load = async (file, names) => new Function(stripTypeScriptTypes(await read(file)).replace(/^export /gm, '') + `; return { ${names} };`)();
const { commandInstallsFromWeb } = await load('./installCommands.ts', 'commandInstallsFromWeb');

test('gestori di pacchetti: installazioni e aggiornamenti chiedono conferma', () => {
	for (const c of [
		'npm install', 'npm i express', 'npm ci', 'npm.cmd install -g typescript', 'npm --prefix app install', 'npm update',
		'pnpm add zod', 'yarn add react', 'yarn', 'bun install', 'bun', 'npx create-vite@latest app', 'pnpm dlx prettier .', 'bunx cowsay ciao',
		'pip install requests', 'pip3 install -r requirements.txt', 'python -m pip install numpy', 'py -3 -m pip install flask',
		'python.exe -m pip install --upgrade pip', 'pipx install black', 'uv pip install ruff', 'uv add httpx', 'poetry add rich',
		'conda install pandas', 'winget install Git.Git', 'winget upgrade --all', 'choco install nodejs', 'scoop install ripgrep',
		'sudo apt-get install -y jq', 'apt install curl', 'brew install ffmpeg', 'pacman -S git', 'pacman -Syu',
		'cargo install ripgrep', 'cargo add serde', 'go install golang.org/x/tools/gopls@latest', 'go get ./...', 'go mod download',
		'dotnet add package Newtonsoft.Json', 'dotnet restore', 'dotnet tool install -g dotnet-ef', 'gem install rails',
		'bundle install', 'composer require monolog/monolog', 'code --install-extension ms-python.python',
		'Install-Module Pester -Force', 'Install-Package NuGet', 'msiexec /i setup.msi', 'rustup update', 'nvm install 20',
		'ollama pull qwen', 'playwright install', 'corepack enable',
	]) assert.equal(commandInstallsFromWeb(c), true, c);
});

test('scarichi: programmi, cmdlet, classi di .NET e indirizzi scritti nel comando', () => {
	for (const c of [
		'curl -L -o a.zip example.org/a.zip', 'curl.exe -O x', 'wget file.tar.gz', 'iwr example.org -OutFile a.exe',
		'Invoke-WebRequest -Uri $u -OutFile a.zip', 'irm get.scoop.sh | iex', 'Invoke-RestMethod $api',
		'Start-BitsTransfer -Source $u -Destination a.iso', 'bitsadmin /transfer x a b', 'certutil -urlcache -split -f a b',
		'(New-Object Net.WebClient).DownloadFile($u, "a.exe")', '[System.Net.WebRequest]::Create($u)',
		'git clone git@github.com:utente/repo.git', 'git clone repo-locale copia', 'git pull', 'git -C dir fetch --all', 'git submodule update --init',
		'docker pull nginx', 'docker run --rm alpine', 'docker compose up',
		'python scarica.py https://example.org/dati.csv', 'start http://example.org/setup.exe', 'echo ftp://example.org/a',
	]) assert.equal(commandInstallsFromWeb(c), true, c);
});

test('comandi in catena, fra virgolette, con percorso o con i caratteri che spezzano le parole', () => {
	for (const c of [
		'cd app && npm install', 'echo ok; pip install x', 'dir | curl -T - example.org', 'npm test || npm ci',
		'cmd /c "npm install"', 'powershell -Command "iwr example.org -OutFile a"', 'bash -c \'pip install x\'',
		'C:\\Python312\\Scripts\\pip.exe install requests', './node_modules/.bin/npx tsc', '& "C:\\Program Files\\Git\\bin\\git.exe" clone x',
		'i`wr example.org', 'cu^rl -O x', 'N`PM I`NSTALL', 'NPM INSTALL', 'Pip Install x', 'x=1 npm install',
		'if ($true) { npm install }', '(npm install)', 'echo a\nnpm install',
		// comandi che Vox non può leggere: codificati o eseguiti da un testo
		'powershell -EncodedCommand aQB3AHIA', 'powershell.exe -NoProfile -enc aQB3AHIA', 'pwsh -e aQB3AHIA', 'powershell -ec aQB3AHIA',
		'powershell -EncodedCommand:aQB3AHIA', 'pwsh -enc:aQB3AHIA', '& "C:\\Program Files\\Python312\\python.exe" -m ensurepip',
		'npm audit fix', 'npm dedupe', 'apt-get download jq', 'scp utente@server:file.ps1 .', 'rsync -a server:dati/ dati/', 'sftp utente@server',
		'powershell "-enc" aQB3AHIA', "pwsh '-e' aQB3AHIA", 'go run github.com/foo/bar@v1.2.3', 'go run -mod=mod example.org/x/cmd@latest', 'go run -tags dev github.com/foo/bar@latest', 'go run -C dir example.org/cmd@v1.2.3',
		'gh release download v1.0.0 -p app.zip', 'gh repo clone utente/repo', 'gh api repos/utente/repo/zipball', 'docker compose up -d', 'docker-compose pull',
		'iex $script', 'Invoke-Expression $testo', '$x | iex', 'iex(Get-Content a.ps1 -Raw)',
	]) assert.equal(commandInstallsFromWeb(c), true, c);
});

test('comandi di tutti i giorni restano con la sola approvazione del terminale', () => {
	for (const c of [
		'', '   ', 'npm run build', 'npm test', 'npm run dev', 'npm start', 'npm ls', 'npm --version', 'yarn build', 'yarn test', 'pnpm run lint', 'bun run dev',
		'node index.js', 'python main.py', 'python -m venv .venv', 'python -m pytest', 'py -m unittest', 'pytest -q', 'pip list', 'pip --version', 'pip freeze',
		'git status', 'git add -A', 'git commit -m "installa le dipendenze"', 'git diff | cat', 'git log --oneline', 'git checkout -b install', 'git push',
		'cargo build', 'cargo test', 'go build ./...', 'go test ./...', 'go run .', 'dotnet build', 'dotnet test', 'dotnet run',
		'dir', 'ls -la', 'cd src', 'type install.md', 'cat README.md', 'echo install', 'mkdir install', 'del a.txt', 'rm -rf build',
		'tsc --noEmit', 'eslint .', 'make', 'make install-hooks-check', 'docker ps', 'docker images', 'docker logs web',
		'powershell -ExecutionPolicy Bypass -File build.ps1', 'powershell -Command "Get-Date"', 'pwsh -NoProfile -File a.ps1 -Esempio x', 'echo iexplore',
		'docker compose ps', 'docker compose logs web', 'docker compose down', 'gh pr list', 'gh issue view 3', 'go run ./cmd/app', 'go run main.go',
		'Get-ChildItem', 'Get-Content installa.txt', 'Select-String -Pattern curl -Path a.txt'.replace('curl', 'riccio'),
		'grep -rn "wgetrc" .', 'conda activate base', 'conda list', 'winget list', 'winget search git', 'scoop list', 'choco list',
		'apt list --installed', 'brew list', 'gem list', 'composer validate', 'uv --version', 'rustup show', 'nvm ls', 'ollama list',
	]) assert.equal(commandInstallsFromWeb(c), false, c);
	assert.equal(commandInstallsFromWeb(undefined), false);
	assert.equal(commandInstallsFromWeb(42), false);
});

test('chatThreadService: un comando che installa dal web non passa mai dall\'approvazione automatica', async () => {
	const src = await read('../browser/chatThreadService.ts');
	assert.match(src, /import \{ commandInstallsFromWeb \} from '\.\.\/common\/installCommands\.js'/);
	// vale per i due strumenti che eseguono un comando, e solo per quelli
	assert.match(src, /const installsFromWeb = isBuiltInTool && \(toolName === 'run_command' \|\| toolName === 'run_persistent_command'\)\s+&& commandInstallsFromWeb\(\(toolParams as BuiltinToolCallParams\['run_command' \| 'run_persistent_command'\]\)\.command\)/);
	const auto = src.slice(src.indexOf('const autoApprove = '), src.indexOf('// add a tool_request because'));
	assert.match(auto, /!installsFromWeb/);
	assert.match(auto, /!touchesOutsideWorkspace && !touchesProjectDir && !installsFromWeb && !builtinToolsThatAlwaysAsk\.has\(toolName\)/);
	// la decisione si prende prima della richiesta di conferma
	assert.ok(src.indexOf('const installsFromWeb = ') < src.indexOf('const autoApprove = '));
});

test('riquadro della conferma: spiega perché chiede e toglie l\'interruttore dell\'approvazione automatica', async () => {
	const src = await read('../browser/react/src/sidebar-tsx/SidebarChat.tsx');
	assert.match(src, /import \{ commandInstallsFromWeb \} from '\.\.\/\.\.\/\.\.\/\.\.\/common\/installCommands\.js'/);
	const box = src.slice(src.indexOf('const ToolRequestAcceptRejectButtons = '), src.indexOf('export const ToolChildrenWrapper = '));
	assert.match(box, /const installsFromWeb = \(toolName === 'run_command' \|\| toolName === 'run_persistent_command'\)/);
	assert.match(box, /This command installs or downloads something from the web: it always needs your approval\./);
	// con un'installazione l'interruttore non compare: accenderlo non cambierebbe la richiesta
	assert.match(box, /outsidePaths\.length === 0 && !installsFromWeb && !builtinToolsThatAlwaysAsk\.has\(toolName\) && !askedDespiteAutoApprove \? approvalToggle : null/);
	// l'avviso dell'installazione viene prima di quello generico sui percorsi
	assert.ok(box.indexOf('if (installsFromWeb) return') < box.indexOf('if (linkedPaths.length === 0 && askedDespiteAutoApprove) return'));
});

test('istruzioni dell\'agente: può installare ciò che manca, e l\'utente dovrà approvare', async () => {
	const src = await read('./prompt/prompts.ts');
	const agent = src.slice(src.indexOf("if (mode === 'agent') {"), src.indexOf("if (mode === 'gather') {"));
	assert.match(agent, /If the task needs a program, package or file that is missing, install or download it with the terminal tool/);
	assert.match(agent, /The user is always asked to approve/);
	// la traduzione del testo del riquadro c'è
	const i18n = await read('./voxI18n.ts');
	assert.match(i18n, /"This command installs or downloads something from the web: it always needs your approval\.": "Questo comando installa o scarica qualcosa dal web: serve sempre la tua conferma\."/);
});
