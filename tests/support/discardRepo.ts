import { execFileSync } from 'node:child_process';
import { mkdirSync, promises as fs, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Autonomy } from '../../shared/model';
import type { Caller } from '../../server/callers';
import { DiscardService, type DiscardDeps } from '../../server/discard/service';
import { ensureDiscardDir } from '../../server/discard/dirs';

// Repositório git de verdade + MYCO_HOME de mentira + um DiscardService ligado a eles, para os testes do descarte de funcionário.

export interface Fixture {
  root: string;
  home: string;
  origin: string;
  /** `git` no projeto. */
  git: (...args: string[]) => string;
  write: (rel: string, text: string) => Promise<void>;
  read: (rel: string) => Promise<string>;
  exists: (rel: string) => Promise<boolean>;
  /** O relógio do serviço (ms). */
  clock: { now: number };
  busy: Set<string>;
  notices: { sessionId: string; text: string }[];
  service: DiscardService;
  /** Um serviço novo sobre a mesma pasta do Club (o servidor reiniciou): o que estava em disco é relido. */
  reload: () => DiscardService;
}

export const PROJECT = 'p1';

export const sh = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Teste', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });

/** Cria o projeto (a.txt, sub/b.txt, .gitignore com `ignored.log`), um remoto `origin` com o mesmo commit e a pasta do Club. */
export async function makeFixture(base: string, deps: Partial<DiscardDeps> = {}): Promise<Fixture> {
  mkdirSync(path.join(base, 'proj', 'sub'), { recursive: true });
  const root = realpathSync(path.join(base, 'proj'));
  return setup(base, root, deps);
}

async function setup(base: string, root: string, deps: Partial<DiscardDeps>): Promise<Fixture> {
  const home = path.join(base, 'home');
  const origin = path.join(base, 'origin.git');
  mkdirSync(home, { recursive: true });
  mkdirSync(origin, { recursive: true });
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  sh(root, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(root, 'a.txt'), 'a\n');
  writeFileSync(path.join(root, 'sub', 'b.txt'), 'b\n');
  writeFileSync(path.join(root, '.gitignore'), 'ignored.log\n');
  sh(root, 'add', '.');
  sh(root, 'commit', '-q', '-m', 'um');
  sh(root, 'remote', 'add', 'origin', origin);
  sh(root, 'push', '-q', '-u', 'origin', 'main');
  sh(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  ensureDiscardDir(home);

  const clock = { now: Date.parse('2026-12-21T12:00:00Z') };
  const busy = new Set<string>();
  const notices: { sessionId: string; text: string }[] = [];
  const build = () =>
    new DiscardService({
      home,
      projectPath: async (id) => (id === PROJECT ? root : null),
      staffName: async (_p, staffId) => `Nome de ${staffId}`,
      conversationName: async (_p, sessionId) => `Conversa ${sessionId}`,
      isBusy: (id) => busy.has(id),
      notify: async (_p, sessionId, _s, text) => {
        notices.push({ sessionId, text });
      },
      now: () => clock.now,
      log: () => {},
      ...deps,
    });
  const service = build();
  return {
    root,
    home,
    origin,
    git: (...args) => sh(root, ...args),
    write: async (rel, text) => {
      await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
      await fs.writeFile(path.join(root, rel), text);
    },
    read: (rel) => fs.readFile(path.join(root, rel), 'utf8'),
    exists: (rel) => fs.lstat(path.join(root, rel)).then(() => true, () => false),
    clock,
    busy,
    notices,
    service,
    reload: build,
  };
}

/** Quem chama, como o servidor o registra pelo token. */
export const caller = (sessionId: string, autonomy: Autonomy | undefined, staffId: string | null = 'ana'): Caller => ({ staffId, projectId: PROJECT, sessionId, engine: 'claude', autonomy, sandbox: false });

/** Uma edição do Claude no fluxo da ferramenta (o `Write` de um arquivo inteiro, ou o `Edit` de um trecho). */
export const writeEdit = (root: string, rel: string, content: string) => ({ file: path.join(root, rel), tool: 'Write', input: { file_path: path.join(root, rel), content } });
export const editEdit = (root: string, rel: string, oldS: string, newS: string) => ({ file: path.join(root, rel), tool: 'Edit', input: { file_path: path.join(root, rel), old_string: oldS, new_string: newS } });
