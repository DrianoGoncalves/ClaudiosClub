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
  ownerOf,
  sandboxEnv,
  seedDirOf,
  type SandboxState,
} from './sandboxCore';

// Subida e parada de uma prova de tela (usadas por scripts/sandbox.ts e scripts/piloto.ts). Quem chama decide o que mostrar.

export const SEED_TASKS = ['Exemplo 1: tarefa em Aguardar', 'Exemplo 2: tarefa em Aguardar', 'Exemplo 3: tarefa em Aguardar'];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Pedido HTTP local, com os cabeçalhos do navegador (Host, Origin, cookie) quando o roteiro manda. */
export function call(port: number, method: string, urlPath: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    // `agent: false`: sem conexão reaproveitada, que segura o processo aberto depois do roteiro.
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, timeout: 5000, agent: false }, (res) => {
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

/** Espera a porta responder (qualquer status abaixo de 500) por até `ms`. O Vite demora na primeira subida (reotimiza dependências). */
export async function waitUp(port: number, urlPath: string, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1000)) if (await isUp(port, urlPath)) return true;
  return isUp(port, urlPath);
}

/** O link de pareamento da prova: uso único, 2 min, gravado num arquivo da pasta da prova (nunca na saída nem no log). */
export function writeLink(root: string, vitePort: number, key: Buffer): string {
  const file = path.join(root, LINK_FILE);
  fs.writeFileSync(file, `${pairUrl(`http://claudio.localhost:${vitePort}`, pairCode(key))}\n`, { mode: 0o600 });
  return file;
}

/** Pareia pelo código da prova (o do roteiro, não o do navegador) e devolve o cookie da prova (`myco_pair_prova`) para os pedidos seguintes. */
export async function pairCookie(port: number, key: Buffer): Promise<string> {
  const got = await call(port, 'GET', `/api/pair?code=${encodeURIComponent(pairCode(key))}`, { host: `claudio.localhost:${port}` });
  const cookie = (got.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${PAIR_COOKIE_PROVA}=`))?.split(';')[0];
  if (got.status !== 303 || !cookie) throw new Error(`a prova não aceitou o pareamento do roteiro (${got.status})`);
  return cookie;
}

/** Cabeçalhos de um pedido do navegador pareado; `json` acrescenta o tipo do corpo. */
export function browserHeaders(port: number, cookie: string, json = false): Record<string, string> {
  const host = `claudio.localhost:${port}`;
  return { host, origin: `http://${host}`, 'x-myco': '1', cookie, ...(json ? { 'content-type': 'application/json' } : {}) };
}

/** Cria as tarefas de exemplo (começam em Aguardar e não rodam sozinhas). */
export async function seed(port: number, projectPath: string, cookie: string): Promise<void> {
  const id = encodeProjectDir(path.resolve(projectPath));
  for (const title of SEED_TASKS) {
    const body = JSON.stringify({ title, description: 'Tarefa de exemplo da prova de tela: não começa sozinha.', start: false });
    const r = await call(port, 'POST', `/api/projects/${id}/tasks`, browserHeaders(port, cookie, true), body);
    if (r.status !== 200) throw new Error(`tarefa de exemplo recusada (${r.status}): ${r.text.slice(0, 200)}`);
  }
}

/** Encerra o servidor e o Vite desta prova (só se a linha de comando for a deles) e apaga a pasta. */
export function stopState(s: SandboxState): void {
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
  const project = s.project ? assertSeedDir(s.project, root) : null;
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    if (project) fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    console.log(`Prova encerrada; pasta ${root} apagada${project ? ` (e o projeto de exemplo ${project})` : ''}.`);
  } catch (err) {
    console.error(`Prova encerrada, mas a pasta ficou (${(err as Error).message}): apague-a depois (${root}${project ? `, ${project}` : ''}).`);
  }
}

export interface Sandbox {
  state: SandboxState;
  root: string;
  logs: string;
  key: Buffer;
  link: string;
  /** Encerra a prova (processos dela e pasta). Pode ser chamado mais de uma vez. */
  stop: () => void;
}

export interface StartOptions {
  /** Também cria o projeto de exemplo com as 3 tarefas em Aguardar. */
  seed?: boolean;
  serverPort?: number;
  vitePort?: number;
  /** Um dos processos saiu sozinho: a prova já foi encerrada antes de isto ser chamado. Quem chama decide o que fazer. */
  onDied?: (name: string, code: number | null, logs: string) => void;
}

/** Sobe o servidor e o Vite numa pasta temporária isolada. Se algo falha, encerra o que subiu e lança o erro com o fim dos logs. */
export async function startSandbox(opts: StartOptions = {}): Promise<Sandbox> {
  // Portas antes da pasta: uma porta da 4848 recusa a prova sem deixar pasta para trás.
  const serverPort = opts.serverPort || (await freePort(SEARCH_FROM));
  const vitePort = opts.vitePort || (await freePort(serverPort + 1, [serverPort]));
  assertPorts({ server: serverPort, vite: vitePort });
  const root = assertSandboxRoot(fs.mkdtempSync(path.join(os.tmpdir(), SANDBOX_PREFIX)));
  const logs = path.join(root, 'logs');
  fs.mkdirSync(logs, { recursive: true });
  let state: SandboxState | null = null;
  let stopping = false;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stopping = true;
    if (state) stopState(state);
    else fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    const projectPath = opts.seed ? seedDirOf(root) : null;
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
    const s: SandboxState = {
      root,
      serverPort,
      vitePort,
      server: server.pid ?? 0,
      vite: vite.pid ?? 0,
      ...(projectPath ? { project: projectPath } : {}),
      owner: ownerOf(),
      startedAt: new Date().toISOString(),
    };
    state = s;
    fs.writeFileSync(path.join(root, STATE_FILE), `${JSON.stringify(s, null, 2)}\n`);
    for (const [name, child] of [
      ['servidor', server],
      ['vite', vite],
    ] as const) {
      child.once('exit', (code) => {
        if (stopping) return;
        stop();
        opts.onDied?.(name, code, logs);
      });
    }

    // A primeira subida compila o servidor: na máquina ocupada leva mais de um minuto.
    const up = (await waitUp(serverPort, '/api/health', 240_000)) && (await waitUp(vitePort, '/', 120_000));
    if (!up) throw new Error('a prova não subiu a tempo (veja o fim dos logs abaixo)');
    if (projectPath) await seed(serverPort, projectPath, await pairCookie(serverPort, key));
    const link = writeLink(root, vitePort, key);
    return { state: s, root, logs, key, link, stop };
  } catch (err) {
    // A pasta some ao encerrar: o fim dos logs sai na mensagem, antes.
    const tail = ['servidor.log', 'vite.log']
      .flatMap((name) => {
        const file = path.join(logs, name);
        if (!fs.existsSync(file)) return [];
        return [`--- fim de ${name}`, fs.readFileSync(file, 'utf8').split('\n').slice(-15).join('\n')];
      })
      .join('\n');
    stop();
    throw new Error(`${(err as Error).message}${tail ? `\n${tail}` : ''}`);
  }
}
