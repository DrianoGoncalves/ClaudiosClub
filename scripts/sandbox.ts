// Prova de tela (docs/prova-de-tela.md): sobe um Claudio’s Club descartável para provar a tela clicando no app real.
// Servidor e Vite numa porta livre, com MYCO_HOME e MYCO_CLAUDE_HOME numa pasta temporária. Nunca usa a 4848 nem o do dono.
//   npm run sandbox                 sobe e fica no ar até Ctrl+C
//   npm run sandbox -- --seed       também cria um projeto de exemplo com 3 tarefas em Aguardar
//   npm run sandbox -- --link       gera um link de pareamento novo da sua prova (o de antes vale 2 min)
//   npm run sandbox -- --stop       encerra as provas suas no ar (só os processos delas) e apaga a pasta
//   npm run sandbox -- --stop --all encerra todas as provas no ar, de qualquer sessão
//   "Suas" = as abertas pela mesma sessão do Club (MYCO_SESSION_ID); sem sessão, as abertas num terminal.
//   Portas: --port N (servidor), --vite-port N (Vite). Sem elas, as primeiras livres a partir de 45100.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encodeProjectDir } from '../server/adapters/claude/paths';
import { PAIR_COOKIE_PROVA, pairCode, pairUrl, readOrCreatePairKey } from '../server/pairing';
import { ROOT, VITE, commandLine, isAlive, stopProcess } from './lib';
import {
  LINK_FILE,
  SANDBOX_PREFIX,
  SEARCH_FROM,
  STATE_FILE,
  assertPorts,
  assertSandboxRoot,
  assertSeedDir,
  claudeConfigFor,
  freePort,
  isOurProcess,
  ownedStates,
  ownerOf,
  readState,
  sandboxEnv,
  sandboxRoots,
  seedDirOf,
  type SandboxState,
} from './sandboxCore';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const numberArg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) || 0 : 0;
};

const SEED_TASKS = ['Exemplo 1: tarefa em Aguardar', 'Exemplo 2: tarefa em Aguardar', 'Exemplo 3: tarefa em Aguardar'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Pedido HTTP local, com os cabeçalhos do navegador (Host, Origin, cookie) quando o roteiro manda. */
function call(port: number, method: string, urlPath: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, timeout: 5000 }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('timeout', () => req.destroy(new Error('sem resposta')));
    req.on('error', reject);
    req.end(body);
  });
}

async function isUp(port: number, urlPath: string): Promise<boolean> {
  return call(port, 'GET', urlPath, { host: `claudio.localhost:${port}` }).then(
    (r) => r.status > 0 && r.status < 500,
    () => false,
  );
}

async function waitUp(port: number, urlPath: string, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) if (await isUp(port, urlPath)) return true;
  return isUp(port, urlPath);
}

/** O link de pareamento da prova: uso único, 2 min, gravado num arquivo da pasta da prova (nunca na saída nem no log). */
function writeLink(root: string, vitePort: number, key: Buffer): string {
  const file = path.join(root, LINK_FILE);
  fs.writeFileSync(file, `${pairUrl(`http://claudio.localhost:${vitePort}`, pairCode(key))}\n`, { mode: 0o600 });
  return file;
}

/** Cria as tarefas de exemplo pelo pareamento da própria prova (um código só do roteiro, outro é o do navegador). */
async function seed(port: number, projectPath: string, key: Buffer): Promise<void> {
  const host = `claudio.localhost:${port}`;
  const got = await call(port, 'GET', `/api/pair?code=${encodeURIComponent(pairCode(key))}`, { host });
  const cookie = (got.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${PAIR_COOKIE_PROVA}=`))?.split(';')[0];
  if (got.status !== 303 || !cookie) throw new Error(`a prova não aceitou o pareamento do roteiro (${got.status})`);
  const id = encodeProjectDir(path.resolve(projectPath));
  for (const title of SEED_TASKS) {
    const body = JSON.stringify({ title, description: 'Tarefa de exemplo da prova de tela: não começa sozinha.', start: false });
    const headers = { host, origin: `http://${host}`, 'x-myco': '1', cookie, 'content-type': 'application/json' };
    const r = await call(port, 'POST', `/api/projects/${id}/tasks`, headers, body);
    if (r.status !== 200) throw new Error(`tarefa de exemplo recusada (${r.status}): ${r.text.slice(0, 200)}`);
  }
}

/** Encerra o servidor e o Vite desta prova (só se a linha de comando for a deles) e apaga a pasta. */
function stopState(s: SandboxState): void {
  const ports = { server: s.serverPort, vite: s.vitePort };
  for (const [kind, pid] of [
    ['server', s.server],
    ['vite', s.vite],
  ] as const) {
    if (!pid || !isAlive(pid)) continue;
    // Disco ocupado: a leitura da linha de comando pode passar do prazo. Sem ela, não dá para provar que é o da prova: não mata.
    const cmd = commandLine(pid, 30_000);
    if (!cmd.trim()) {
      console.log(`Não consegui ler a linha de comando do PID ${pid} (${kind}): não encerrei. Tente \`--stop\` de novo.`);
      continue;
    }
    if (!isOurProcess(kind, cmd, ports)) {
      console.log(`PID ${pid} (${kind}) não é mais da prova: não encerrei.`);
      continue;
    }
    stopProcess(pid);
  }
  for (let i = 0; i < 50 && [s.server, s.vite].some((pid) => pid && isAlive(pid)); i++) sleepSync(100);
  const root = assertSandboxRoot(s.root);
  const project = s.project ? assertSeedDir(s.project) : null;
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    if (project) fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    console.log(`Prova encerrada; pasta ${root} apagada${project ? ` (e o projeto de exemplo ${project})` : ''}.`);
  } catch (err) {
    console.error(`Prova encerrada, mas a pasta ficou (${(err as Error).message}): apague-a depois (${root}${project ? `, ${project}` : ''}).`);
  }
}

function stopAll(owner: string, all: boolean): void {
  const roots = sandboxRoots();
  const states = roots.map((r) => readState(r)).filter((s): s is SandboxState => s !== null);
  // Antes de encerrar: a prova que está rodando pode apagar a pasta dela no meio do caminho.
  const orphans = roots.filter((r) => !readState(r));
  const mine = ownedStates(states, owner, all);
  if (!mine.length) console.log(all ? 'Nenhuma prova de tela no ar.' : `Nenhuma prova de tela sua no ar (dono: ${owner}). Use --stop --all para todas.`);
  for (const s of mine) stopState(s);
  // Sem estado não dá para saber de quem é: só listada, e só com --all.
  if (all) for (const r of orphans) console.log(`Pasta sem estado (sobra de prova que caiu): ${r}. Apague-a à mão.`);
}

function relink(owner: string): void {
  const live = ownedStates(
    sandboxRoots()
      .map((r) => readState(r))
      .filter((s): s is SandboxState => s !== null && isAlive(s.server)),
    owner,
  ).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  if (!live.length) return console.log('Nenhuma prova de tela sua no ar: rode npm run sandbox.');
  const s = live[0]!;
  const file = writeLink(s.root, s.vitePort, readOrCreatePairKey(path.join(s.root, 'home', 'secrets', 'pairing.key')));
  console.log(`Link de pareamento novo (vale 2 min): ${file}`);
}

async function start(owner: string): Promise<void> {
  // Portas antes da pasta: uma porta da 4848 recusa a prova sem deixar pasta para trás.
  const serverPort = numberArg('port') || (await freePort(SEARCH_FROM));
  const vitePort = numberArg('vite-port') || (await freePort(serverPort + 1, [serverPort]));
  assertPorts({ server: serverPort, vite: vitePort });
  const root = assertSandboxRoot(fs.mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX)));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  let state: SandboxState | null = null;
  let stopping = false;
  const finish = (code: number) => {
    stopping = true;
    if (state) stopState(state);
    else fs.rmSync(root, { recursive: true, force: true });
    process.exit(code);
  };
  process.on('SIGINT', () => finish(0));
  process.on('SIGTERM', () => finish(0));

  try {
    const projectPath = flag('seed') ? seedDirOf(root) : null;
    if (projectPath) {
      fs.mkdirSync(projectPath, { recursive: true });
      spawnSync('git', ['init', '-q'], { cwd: projectPath, windowsHide: true });
    }
    fs.writeFileSync(path.join(root, 'claude.json'), claudeConfigFor(projectPath ? [projectPath] : []));
    // O quadro só mostra as pastas fixadas em `extraProjects` (ou com equipe): sem isto, o projeto de exemplo não aparece.
    fs.mkdirSync(path.join(root, 'home'), { recursive: true });
    fs.writeFileSync(path.join(root, 'home', 'config.json'), `${JSON.stringify({ extraProjects: projectPath ? [projectPath] : [] }, null, 2)}\n`);
    const env = sandboxEnv(process.env, root, { server: serverPort, vite: vitePort });
    const key = readOrCreatePairKey(path.join(root, 'home', 'secrets', 'pairing.key'));
    const log = (name: string) => fs.openSync(path.join(logs, name), 'a');
    // No Unix, o grupo próprio deixa `stopProcess` encerrar a árvore (no Windows, o taskkill /T faz isso).
    const common = { cwd: ROOT, env, windowsHide: true, detached: process.platform !== 'win32' } as const;
    const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts', '--prova-de-tela', String(serverPort)], {
      ...common,
      stdio: ['ignore', log('servidor.log'), log('servidor.log')],
    });
    const vite = spawn(process.execPath, [VITE, '--port', String(vitePort), '--strictPort'], {
      ...common,
      stdio: ['ignore', log('vite.log'), log('vite.log')],
    });
    state = {
      root,
      serverPort,
      vitePort,
      server: server.pid ?? 0,
      vite: vite.pid ?? 0,
      ...(projectPath ? { project: projectPath } : {}),
      owner,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`);
    for (const [name, child] of [
      ['servidor', server],
      ['vite', vite],
    ] as const) {
      child.once('exit', (code) => {
        if (stopping) return;
        console.error(`O ${name} da prova saiu (código ${code}). Logs em ${logs}.`);
        finish(1);
      });
    }

    // A primeira subida compila o servidor: na máquina ocupada leva mais de um minuto.
    const up = (await waitUp(serverPort, '/api/health', 240_000)) && (await waitUp(vitePort, '/', 120_000));
    if (!up) throw new Error('a prova não subiu a tempo (veja o fim dos logs abaixo)');
    if (projectPath) await seed(serverPort, projectPath, key);

    const link = writeLink(root, vitePort, key);
    console.log('Prova de tela no ar. Ctrl+C encerra; `npm run sandbox -- --stop` de outro terminal.');
    console.log(`Navegador limpo: http://claudio.localhost:${vitePort}`);
    console.log(`Link de pareamento (uso único, vale 2 min): ${link}`);
    console.log('Link vencido: npm run sandbox -- --link');
    if (projectPath) console.log(`Projeto de exemplo: ${projectPath} (3 tarefas em Aguardar)`);
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    // A pasta some ao encerrar: o fim dos logs sai aqui, antes.
    for (const name of ['servidor.log', 'vite.log']) {
      const file = path.join(logs, name);
      if (!fs.existsSync(file)) continue;
      console.error(`--- fim de ${name}\n${fs.readFileSync(file, 'utf8').split('\n').slice(-15).join('\n')}`);
    }
    finish(1);
  }
}

const owner = ownerOf();
if (flag('stop')) stopAll(owner, flag('all'));
else if (flag('link')) relink(owner);
else await start(owner);
