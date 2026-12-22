import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isInside } from '../server/adapters/claude/paths';
import { PAIR_COOKIE_PROVA } from '../server/pairing';

// Núcleo da prova de tela (scripts/sandbox.ts): regras puras, sem processo nem rede, para o teste conferir o isolamento.

/** O Claudio’s Club do dono: a prova nunca sobe nesta porta. */
export const OWNER_PORT = 4848;
export const SANDBOX_PREFIX = 'myco-prova-';
export const STATE_FILE = 'estado.json';
export const LINK_FILE = 'link-de-pareamento.txt';
/** Onde a busca de porta livre começa (fora da 4848, do Vite do dono em 5173 e da faixa dos cards). */
export const SEARCH_FROM = 45100;
/** Dono de uma prova aberta num terminal sem sessão do Club (`npm run sandbox` à mão). */
export const TERMINAL_OWNER = 'terminal';

export interface SandboxState {
  root: string;
  serverPort: number;
  vitePort: number;
  /** PID do servidor e do Vite (árvore inteira é encerrada pelo `stopProcess`). */
  server: number;
  vite: number;
  /** Projeto de exemplo (`--seed`), fora da temporária: a descoberta do Club ignora pastas dentro dela. */
  project?: string;
  /** Quem abriu a prova (`ownerOf`): `--stop` e `--link` sem `--all` agem só nas provas deste dono. */
  owner?: string;
  startedAt: string;
}

/**
 * Quem está rodando o script: a sessão do Club (MYCO_SESSION_ID) ou o terminal. Não usa o PPID: o `npm run` abre um
 * shell novo a cada chamada, então o PID do pai nunca bate entre o começo e o `--stop`.
 */
export function ownerOf(env: NodeJS.ProcessEnv = process.env): string {
  return env.MYCO_SESSION_ID?.trim() || TERMINAL_OWNER;
}

/** As provas que este dono pode mexer: as dele, ou todas com `all` (`--stop --all`). */
export function ownedStates(states: SandboxState[], owner: string, all = false): SandboxState[] {
  return all ? states : states.filter((s) => s.owner === owner);
}

/** Pasta do projeto de exemplo: irmã das pastas de prova, fora da temporária (ver `SandboxState.project`). */
export function seedDirOf(root: string, base = seedBase()): string {
  return path.join(base, path.basename(path.resolve(root)));
}

function seedBase(): string {
  return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.cache'), 'projetos-prova-tela');
}

/**
 * O projeto de exemplo só é apagado se for uma pasta de prova, filha direta da base (a própria base não entra: ela
 * guarda as de todas as provas), e fora da temporária.
 */
export function assertSeedDir(dir: string, tmp = os.tmpdir(), base = seedBase()): string {
  const d = path.resolve(dir);
  if (!path.basename(d).startsWith(SANDBOX_PREFIX) || path.dirname(d) !== path.resolve(base) || isInside(d, tmp)) {
    throw new Error(`o projeto de exemplo não está numa pasta de prova: ${d}`);
  }
  return d;
}

/** Os lugares do dono: o Club e o Claude Code de quem roda a prova (padrão, ou os que o ambiente aponta). */
export function ownerPlaces(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  return [
    path.join(home, '.myco'),
    path.join(home, '.claude'),
    ...(env.MYCO_HOME ? [env.MYCO_HOME] : []),
    ...(env.MYCO_CLAUDE_HOME ? [env.MYCO_CLAUDE_HOME] : []),
  ];
}

/** A pasta da prova: prefixo `myco-prova-`, dentro da temporária e fora de qualquer lugar do dono. Recusa o resto. */
export function assertSandboxRoot(root: string, tmp = os.tmpdir(), places = ownerPlaces()): string {
  const r = path.resolve(root);
  if (!path.basename(r).startsWith(SANDBOX_PREFIX) || r === path.resolve(tmp) || !isInside(r, tmp)) {
    throw new Error(`a pasta da prova precisa ser ${SANDBOX_PREFIX}* dentro da temporária (${tmp}): ${r}`);
  }
  for (const p of places) {
    if (isInside(r, p) || isInside(p, r)) throw new Error(`a pasta da prova encosta na do dono (${p})`);
  }
  return r;
}

/** As portas da prova: nunca a do dono, e o servidor e o Vite em portas diferentes. */
export function assertPorts(ports: { server: number; vite: number }): void {
  if (ports.server === OWNER_PORT || ports.vite === OWNER_PORT) throw new Error(`a porta ${OWNER_PORT} é a do Claudio’s Club do dono`);
  if (ports.server === ports.vite) throw new Error('o servidor e o Vite precisam de portas diferentes');
}

/**
 * O ambiente do servidor e do Vite da prova: MYCO_HOME, MYCO_CLAUDE_HOME e MYCO_CLAUDE_CONFIG na pasta da prova (o servidor
 * não vê o quadro, os projetos nem a chave do dono), e as portas da prova. Tira o que veio de uma conversa ou de outro vigia.
 */
export function sandboxEnv(base: NodeJS.ProcessEnv, root: string, ports: { server: number; vite: number }): NodeJS.ProcessEnv {
  assertPorts(ports);
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of ['MYCO_TOKEN', 'MYCO_SESSION_ID', 'MYCO_DAEMON']) delete env[k];
  return {
    ...env,
    MYCO_HOME: path.join(root, 'home'),
    MYCO_CLAUDE_HOME: path.join(root, 'claude'),
    MYCO_CLAUDE_CONFIG: path.join(root, 'claude.json'),
    // Cookie próprio da prova: o `myco_pair` vale por host, e o navegador do dono usa o mesmo host (claudio.localhost).
    MYCO_PAIR_COOKIE: PAIR_COOKIE_PROVA,
    // Cookie próprio da prova: o `myco_pair` vale por host, e o navegador do dono usa o mesmo host (claudio.localhost).
    MYCO_PAIR_COOKIE: PAIR_COOKIE_PROVA,
    MYCO_PORT: String(ports.server),
    MYCO_VITE_PORT: String(ports.vite),
    UV_THREADPOOL_SIZE: base.UV_THREADPOOL_SIZE || '16',
  };
}

/** O `~/.claude.json` da prova: só a lista de projetos conhecidos (o resto é do dono e não entra). */
export function claudeConfigFor(projects: string[]): string {
  return `${JSON.stringify({ projects: Object.fromEntries(projects.map((p) => [path.resolve(p), {}])) }, null, 2)}\n`;
}

/** A linha de comando é a deste processo da prova? (o PID pode ter sido reaproveitado por outro programa). */
export function isOurProcess(kind: 'server' | 'vite', cmd: string, ports: { server: number; vite: number }): boolean {
  if (kind === 'vite') return /vite[\\/]bin[\\/]vite\.js/.test(cmd) && cmd.includes(`--port ${ports.vite}`);
  return /server[\\/]index\.ts/.test(cmd) && cmd.includes(`--prova-de-tela ${ports.server}`);
}

/** Primeira porta livre a partir de `from` (sem a do dono, sem as já escolhidas). */
export function freePort(from: number, taken: number[] = [], tries = 200): Promise<number> {
  return new Promise((resolve, reject) => {
    const tryAt = (port: number, left: number) => {
      if (left <= 0) return reject(new Error(`sem porta livre a partir de ${from}`));
      if (port === OWNER_PORT || taken.includes(port)) return tryAt(port + 1, left - 1);
      const probe = net.createServer();
      probe.once('error', () => tryAt(port + 1, left - 1));
      probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(port)));
    };
    tryAt(from, tries);
  });
}

/** Lê o estado de uma prova; null se o arquivo não existe ou não está no formato. */
export function readState(root: string): SandboxState | null {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(root, STATE_FILE), 'utf8')) as SandboxState;
    return typeof s.serverPort === 'number' && typeof s.vitePort === 'number' && typeof s.root === 'string' ? s : null;
  } catch {
    return null;
  }
}

/** As pastas de prova que estão na temporária (com ou sem estado), para `--stop` achar tudo o que é dela. */
export function sandboxRoots(tmp = os.tmpdir()): string[] {
  return fs
    .readdirSync(tmp, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(SANDBOX_PREFIX))
    .map((e) => path.join(tmp, e.name));
}
