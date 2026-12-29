import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { safeRepoRel } from './staff/gitSafe';
import { gitReason, hasWorktree, runGit, type GitRun, type Worktree } from './staff/worktree';

// A worktree de um CARD: cada tarefa que edita código trabalha numa cópia git só dela (`<projeto>/.claude/worktrees/myco-card-<id>`, branch `myco-card/<id>`), criada a partir do HEAD do
// checkout principal quando o card começa. Diferente da worktree da ficha (staff/worktree.ts), que é uma por funcionário e serve a todos os cards dele, esta nasce e morre com o card:
// aprovado e junto (ou cancelado) ela é apagada. O `myco-` no nome mantém as sessões dela ligadas ao projeto (ver `mycoWorktreeParents`); o branch fica fora de `myco/` para não colidir
// com o de uma ficha. As dependências (`node_modules`, `vendor`) entram por junção para as do projeto, sem copiar, e só quando o git as ignora (senão apareceriam como mudança do card).

/** Os ids de tarefa que viram nome de pasta e de branch: nada de separador, ponto duplo ou espaço. */
const SAFE_TASK_ID = /^[a-z0-9][a-z0-9-]{0,59}$/i;

/** Pastas de dependências ligadas por junção ao projeto. */
export const LINKED_DEPS = ['node_modules', 'vendor'] as const;

/** O `git worktree add` baixa todos os arquivos: num projeto grande, com a máquina carregada, passa dos 30 s dos outros comandos. */
const ADD_TIMEOUT_MS = 5 * 60_000;

/** O espaço livre mínimo para abrir uma worktree: o maior entre este piso e cinco vezes o tamanho dos arquivos versionados. */
export const MIN_FREE_BYTES = 1024 ** 3;
const FREE_FACTOR = 5;

/** A faixa de portas que o Club reserva aos servidores de tela dos cards (uma por card; ver `allocateCardPort`). */
export const CARD_PORTS = { from: 43000, to: 43999 } as const;

/** Quantas entradas a procura por junções percorre antes de desistir (fail closed: sem ter olhado tudo, não se apaga a pasta). */
const SCAN_MAX = 300_000;

export class CardWorktreeError extends Error {}

export const cardWorktreeFor = (projectPath: string, taskId: string): Worktree => {
  if (!SAFE_TASK_ID.test(taskId)) throw new CardWorktreeError(`id de tarefa inválido para nome de pasta: ${taskId.slice(0, 40)}`);
  return { path: path.join(projectPath, '.claude', 'worktrees', `myco-card-${taskId}`), branch: `myco-card/${taskId}` };
};

/** O ref em que o trabalho de um card cancelado fica guardado depois de o branch sair (`git branch resgate refs/myco/cancelled/<id>` o traz de volta). */
export const rescueRefFor = (taskId: string): string => `refs/myco/cancelled/${taskId}`;

/** `blocked`: o projeto USA worktree por card e ela não pôde nascer agora (disco, git sem resposta): o card não começa no principal. Sem ele, o projeto não comporta worktree (sem git, sem commit). */
export type CardAvailability = { ok: true } | { ok: false; reason: string; blocked?: 'disk' | 'git' };

/** O espaço livre, em bytes, no disco da pasta (null se não deu para ler). */
export type FreeBytes = (dir: string) => Promise<number | null>;

export const freeBytes: FreeBytes = async (dir) => {
  try {
    const s = await fs.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
};

/** O tamanho, em bytes, dos arquivos versionados no HEAD (`ls-tree -r -l`): é o que uma worktree nova baixa. 0 se não deu para ler. */
async function trackedBytes(git: GitRun, projectPath: string): Promise<number> {
  const out = await git(projectPath, ['ls-tree', '-r', '-l', 'HEAD']).catch(() => '');
  let total = 0;
  for (const line of out.split('\n')) {
    const size = Number(/^\S+\s+\S+\s+\S+\s+(\d+)\t/.exec(line)?.[1]);
    if (Number.isFinite(size)) total += size;
  }
  return total;
}

/** O projeto aguenta uma worktree de card agora? É repositório git, tem commit e tem disco. Quando não, o motivo (a tarefa edita no principal, como antes, e o motivo fica no card). */
export async function cardWorktreeAvailable(projectPath: string, git: GitRun = runGit, free: FreeBytes = freeBytes): Promise<CardAvailability> {
  const inside = await git(projectPath, ['rev-parse', '--is-inside-work-tree']).catch(() => '');
  if (inside.trim() !== 'true') {
    // Tem `.git` mas o git não respondeu (ocupado, timeout): não é "sem git", e cair no principal contornaria o isolamento do card.
    if (await fs.stat(path.join(projectPath, '.git')).then(() => true, () => false)) return { ok: false, blocked: 'git', reason: 'o git do projeto não respondeu' };
    return { ok: false, reason: 'o projeto não é um repositório git' };
  }
  if (!(await git(projectPath, ['rev-parse', '--verify', '--quiet', 'HEAD']).then(() => true, () => false))) return { ok: false, reason: 'o repositório ainda não tem nenhum commit' };
  const left = await free(projectPath);
  if (left !== null) {
    const need = Math.max(MIN_FREE_BYTES, FREE_FACTOR * (await trackedBytes(git, projectPath)));
    if (left < need) return { ok: false, blocked: 'disk', reason: `pouco espaço em disco (${mb(left)} livres, a worktree pede ${mb(need)})` };
  }
  return { ok: true };
}

const mb = (n: number): string => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);

export interface CardWorktree extends Worktree {
  /** O HEAD de onde o card partiu (o do principal quando a worktree nasceu; o branch, se já existia). */
  base: string | null;
  /** As pastas de dependências ligadas por junção. */
  linked: string[];
}

/** Uma criação por worktree de cada vez (como `ensureWorktree`): o segundo `worktree add` falharia com "already exists" depois de a pasta já existir. */
const creating = new Map<string, Promise<CardWorktree>>();

/**
 * Cria a worktree do card se ainda não existir (idempotente: reinício, retomada e ajuste reencontram a mesma). Parte do HEAD do principal de agora. Pasta parcial (o Club caiu no meio do
 * `worktree add`) é refeita; branch que sobrou sem pasta é reaproveitado. Erro de git vira `CardWorktreeError` com a explicação: quem chama cai no principal, com o motivo.
 */
export function ensureCardWorktree(projectPath: string, taskId: string, git: GitRun = runGit): Promise<CardWorktree> {
  const key = cardWorktreeFor(projectPath, taskId).path;
  const running = creating.get(key);
  if (running) return running;
  const run = create(projectPath, taskId, git).finally(() => creating.delete(key));
  creating.set(key, run);
  return run;
}

/** A worktree de um repo extra declarado (ver server/projectRepos.ts), dentro da do card: `rel` é o caminho do clone relativo ao projeto, e o mesmo caminho dentro da worktree do card. */
export interface RepoWorktree extends CardWorktree {
  rel: string;
  /** O clone de que a worktree saiu. */
  clone: string;
}

export function repoWorktreeFor(projectPath: string, rel: string, taskId: string): { clone: string; wt: Worktree } {
  if (safeRepoRel(rel) !== rel) throw new CardWorktreeError(`caminho de repositório inválido: ${String(rel).slice(0, 60)}`);
  const card = cardWorktreeFor(projectPath, taskId);
  const sub = rel.split('/');
  return { clone: path.join(projectPath, ...sub), wt: { path: path.join(card.path, ...sub), branch: card.branch } };
}

const creatingRepo = new Map<string, Promise<RepoWorktree>>();

/**
 * A worktree do repo extra `rel` para o card: `git worktree add` a partir do clone, no mesmo caminho relativo dentro da worktree do card (o agente vê `<card>/_refactor_app/ai-webapp`, como o
 * `<principal>/_refactor_app/ai-webapp`). Idempotente como `ensureCardWorktree`; a worktree do card já tem de existir. Parte do HEAD do clone (sem `fetch`: o clone pode estar atrás do remoto).
 */
export function ensureRepoWorktree(projectPath: string, rel: string, taskId: string, git: GitRun = runGit): Promise<RepoWorktree> {
  const { clone, wt } = repoWorktreeFor(projectPath, rel, taskId);
  const running = creatingRepo.get(wt.path);
  if (running) return running;
  const run = (async () => {
    if (!(await hasWorktree(cardWorktreeFor(projectPath, taskId).path))) throw new CardWorktreeError('a worktree do card ainda não existe');
    return { ...(await createAt(clone, wt, git, true)), rel, clone };
  })().finally(() => creatingRepo.delete(wt.path));
  creatingRepo.set(wt.path, run);
  return run;
}

const create = (projectPath: string, taskId: string, git: GitRun): Promise<CardWorktree> => createAt(projectPath, cardWorktreeFor(projectPath, taskId), git, false);

/**
 * `repoDir`: o repositório de que a worktree sai (o projeto, ou o clone de um repo extra). `nested`: a worktree de um repo extra, dentro da worktree do card: o caminho pode já existir por
 * obra do repo da raiz (que o versiona), então pasta com conteúdo que não é worktree NÃO é apagada (seria apagar arquivo do card), e a criação para com o motivo.
 */
async function createAt(repoDir: string, wt: Worktree, git: GitRun, nested: boolean): Promise<CardWorktree> {
  const projectPath = repoDir;
  const head = async (dir: string) => (await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')).trim() || null;
  if (await hasWorktree(wt.path)) return { ...wt, base: await head(wt.path), linked: await linkDeps(projectPath, wt.path, git) };
  // Pasta que não é worktree (criação cortada no meio): sai antes de refazer, junções primeiro (ver `unlinkAll`).
  if (nested && (await fs.readdir(wt.path).then((n) => n.length > 0, () => false))) {
    throw new CardWorktreeError(`o caminho ${wt.path} já existe na worktree do card com conteúdo que não é do repositório extra (o repositório da raiz versiona essa pasta?)`);
  }
  if (!nested && (await fs.stat(wt.path).then(() => true, () => false))) {
    const gone = await unlinkAll(wt.path);
    if (!gone.ok) throw new CardWorktreeError(`sobrou uma pasta incompleta em ${wt.path} e não deu para limpá-la: ${gone.reason}`);
    await fs.rm(wt.path, { recursive: true, force: true });
  }
  await git(projectPath, ['worktree', 'prune']).catch(() => '');
  let branchExists = await git(projectPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`]).then(() => true, () => false);
  // Branch que sobrou de uma tentativa antiga, sem nenhum commit do card (já está todo no principal): não carrega trabalho nenhum, e reaproveitá-lo faria o card nascer de uma base velha. Sai e nasce de novo
  // do HEAD de agora. Com commit próprio (trabalho do card, ex.: a pasta apagada por fora) é reaproveitado: o que ele tem não se perde.
  if (branchExists && (await git(projectPath, ['merge-base', '--is-ancestor', wt.branch, 'HEAD']).then(() => true, () => false))) {
    await git(projectPath, ['branch', '-D', wt.branch]).catch(() => '');
    branchExists = false;
  }
  await fs.mkdir(path.dirname(wt.path), { recursive: true });
  try {
    await git(projectPath, branchExists ? ['worktree', 'add', wt.path, wt.branch] : ['worktree', 'add', '-b', wt.branch, wt.path, 'HEAD'], ADD_TIMEOUT_MS);
  } catch (err) {
    throw new CardWorktreeError(`não deu para criar a worktree do card: ${gitReason((err as Error).message)}`);
  }
  return { ...wt, base: await head(wt.path), linked: await linkDeps(projectPath, wt.path, git) };
}

/**
 * No Windows a junção é vista como diretório, e `node_modules/` no .gitignore a cobre. No Linux/macOS o link é um symlink (arquivo para o git) e essa regra
 * não o cobre: apareceria como `?? node_modules` e o `add -A` da entrega o commitaria. Por isso a regra sem a barra final vai para o info/exclude do
 * repositório (compartilhado com as worktrees). Se não der para gravar, lança e o link fica de fora (ver `linkDeps`).
 */
async function ignoreLinkName(projectPath: string, name: string, git: GitRun): Promise<void> {
  const file = path.resolve(projectPath, (await git(projectPath, ['rev-parse', '--git-path', 'info/exclude'])).trim());
  const rule = `/${name}`;
  const current = await fs.readFile(file, 'utf8').catch(() => '');
  if (!current.split(/\r?\n/).includes(rule)) await fs.appendFile(file, `${current && !current.endsWith('\n') ? '\n' : ''}${rule}\n`);
}

/** Liga por junção as dependências que o projeto tem e o git ignora. O que falhar fica de fora (o card instala por conta própria): nunca derruba a criação. Devolve os nomes ligados. */
export async function linkDeps(projectPath: string, wtPath: string, git: GitRun): Promise<string[]> {
  const linked: string[] = [];
  for (const name of LINKED_DEPS) {
    const src = path.join(projectPath, name);
    const dest = path.join(wtPath, name);
    try {
      if (!(await fs.stat(src)).isDirectory()) continue;
      // Já existe (a worktree reencontrada): só confere.
      if (await fs.lstat(dest).then(() => true, () => false)) {
        if ((await fs.lstat(dest)).isSymbolicLink()) linked.push(name);
        continue;
      }
      // Só se o git ignora: o link não pode aparecer como mudança do card (e entrar no commit da entrega).
      await git(projectPath, ['check-ignore', '-q', name]);
      await ignoreLinkName(projectPath, name, git);
      await fs.symlink(src, dest, 'junction');
      // Fora do Windows a junção vira link simbólico, que o git vê como arquivo: `node_modules/` (com barra) não o casa. Ignora pelo nome, sem barra, no
      // info/exclude do repositório (fora do git; `/` na frente prende à raiz). Se nem assim o git do card o ignora, o link sai.
      if (!(await ignored(git, wtPath, name))) {
        const exclude = path.resolve(wtPath, (await git(wtPath, ['rev-parse', '--git-path', 'info/exclude'])).trim());
        const current = await fs.readFile(exclude, 'utf8').catch(() => '');
        if (!current.split(/\r?\n/).includes(`/${name}`)) {
          await fs.mkdir(path.dirname(exclude), { recursive: true });
          await fs.appendFile(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}/${name}\n`);
        }
        if (!(await ignored(git, wtPath, name))) {
          await fs.unlink(dest);
          continue;
        }
      }
      linked.push(name);
    } catch {
      // sem a pasta, não ignorada ou sem permissão: o card segue sem ela
    }
  }
  return linked;
}

const ignored = (git: GitRun, dir: string, name: string): Promise<boolean> => git(dir, ['check-ignore', '-q', name]).then(() => true, () => false);

/**
 * Todo link simbólico e toda junção sob `root`, sem descer neles. No Windows o git SEGUE junções ao apagar a pasta (`worktree remove`, `rm -r`): a junção de `node_modules` apagou o conteúdo da
 * pasta do projeto uma vez. Então os links saem ANTES, e quem apaga só apaga se não restou nenhum. Passou de `SCAN_MAX` entradas: devolve `complete: false` (não se apaga sem ter olhado).
 */
async function findLinks(root: string): Promise<{ links: string[]; complete: boolean }> {
  const links: string[] = [];
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (dir === root && name === '.git') continue;
      if (++seen > SCAN_MAX) return { links, complete: false };
      const full = path.join(dir, name);
      const st = await fs.lstat(full).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) links.push(full);
      else if (st.isDirectory()) stack.push(full);
    }
  }
  return { links, complete: true };
}

/** Remove cada link (sem seguir): `rmdir` apaga a junção sem tocar no destino; `unlink` cobre o link simbólico de arquivo. Confere que sumiram. */
export async function unlinkAll(root: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { links, complete } = await findLinks(root);
  if (!complete) return { ok: false, reason: 'a pasta tem arquivos demais para conferir se há junções nela' };
  for (const link of links) {
    await fs.rmdir(link).catch(() => fs.unlink(link)).catch(() => {});
    if (await fs.lstat(link).then(() => true, () => false)) return { ok: false, reason: `não deu para desfazer o link ${path.relative(root, link)}` };
  }
  return { ok: true };
}

export interface CardRemoval {
  removed: boolean;
  /** O que impediu (pasta em uso, link que não saiu, git que falhou): a limpeza fica pendente e é refeita. */
  reason?: string;
  /** O branch ficou (não está todo no principal e a remoção não era para descartar). */
  branchKept?: boolean;
  /** O resgate do trabalho de um card cancelado não foi confirmado: nada foi apagado (a pasta e o branch seguem com o trabalho). */
  rescueFailed?: boolean;
}

/**
 * Guarda o que há na worktree do card cancelado em `refs/myco/cancelled/<id>` e CONFERE: sem mudança por commitar, com o HEAD lido e o ref apontando para ele. Qualquer falha devolve o motivo,
 * e quem chama não apaga nada (a pasta é a única cópia do que não foi commitado). Arquivo ignorado pelo git (build, dependências) não entra, como sempre.
 */
async function rescueWork(projectPath: string, wtPath: string, taskId: string, git: GitRun, keep = false): Promise<{ ok: true } | { ok: false; reason: string }> {
  const scope = ['--', '.', ':(exclude).myco', ':(exclude).myco/**'];
  try {
    // Os links ainda estão aqui, mas `node_modules`/`vendor` são ignorados: o `add -A` não os leva.
    await git(wtPath, ['add', '-A', ...scope]);
    const pending = async () => (await git(wtPath, ['status', '--porcelain', ...scope])).trim();
    if (await pending()) await git(wtPath, ['-c', 'user.name=Claudio’s Club', '-c', 'user.email=club@localhost', 'commit', '-q', '-m', keep ? `Card ${taskId}: trabalho guardado` : `Cancelado (${taskId}): trabalho guardado`]);
    if (await pending()) return { ok: false, reason: 'ficou mudança sem commit na pasta' };
    const tip = await headOf(git, wtPath);
    if (!tip) return { ok: false, reason: 'não consegui ler o HEAD da pasta' };
    // `keep` (worktree de repo extra): o branch fica no clone com o trabalho; não há ref de cancelado.
    if (keep) return { ok: true };
    await git(projectPath, ['update-ref', rescueRefFor(taskId), tip]);
    const saved = (await git(projectPath, ['rev-parse', '--verify', rescueRefFor(taskId)])).trim();
    return saved === tip ? { ok: true } : { ok: false, reason: 'o ref de resgate não aponta para o trabalho' };
  } catch (err) {
    return { ok: false, reason: gitReason((err as Error).message) };
  }
}

/**
 * Apaga a worktree do card e o branch. `discard`: card cancelado, o trabalho não vai ao principal: o que está na pasta é commitado e guardado em `refs/myco/cancelled/<id>` antes de o branch sair,
 * para um cancelamento por engano não perder nada. Sem `discard` (card junto ao principal), o branch só sai se já está todo nele (`branch -d`). Ordem fixa: links, worktree, branch. Falha no meio
 * devolve o motivo e não apaga o que vem depois; chamar de novo continua de onde parou.
 */
export async function removeCardWorktree(projectPath: string, taskId: string, opts: { discard?: boolean; git?: GitRun; repos?: string[] } = {}): Promise<CardRemoval> {
  const git = opts.git ?? runGit;
  const wt = cardWorktreeFor(projectPath, taskId);
  const there = await fs.stat(wt.path).then((s) => s.isDirectory(), () => false);
  if (there) {
    // As worktrees dos repos extras moram DENTRO da do card: saem antes, com o trabalho guardado no branch do clone. Sem elas fora, a pasta do card (e o trabalho) não é apagada.
    for (const rel of opts.repos ?? []) {
      const done = await removeRepoWorktree(projectPath, rel, taskId, git);
      if (done) return { removed: false, reason: done };
    }
    if (opts.discard && (await hasWorktree(wt.path))) {
      // O que não foi commitado também fica no resgate; sem ele confirmado, nada é apagado (a pasta fica e a limpeza é refeita).
      const rescued = await rescueWork(projectPath, wt.path, taskId, git);
      if (!rescued.ok) return { removed: false, rescueFailed: true, reason: `não deu para guardar o trabalho do card antes de apagar (${rescued.reason}); a pasta e o branch ficam como estão` };
    }
    const gone = await unlinkAll(wt.path);
    if (!gone.ok) return { removed: false, reason: gone.reason };
    try {
      await git(projectPath, ['worktree', 'remove', '--force', wt.path], ADD_TIMEOUT_MS);
    } catch (err) {
      return { removed: false, reason: gitReason((err as Error).message) };
    }
    // `worktree remove` pode deixar a pasta (arquivo aberto no Windows): sem ela inteira fora, a limpeza não terminou.
    if (await fs.stat(wt.path).then(() => true, () => false)) return { removed: false, reason: 'a pasta da worktree continua lá (algo a mantém aberta)' };
  }
  await git(projectPath, ['worktree', 'prune']).catch(() => '');
  const exists = await git(projectPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${wt.branch}`]).then(() => true, () => false);
  if (!exists) return { removed: true };
  try {
    await git(projectPath, ['branch', opts.discard ? '-D' : '-d', wt.branch]);
  } catch {
    return { removed: true, branchKept: true };
  }
  return { removed: true };
}

/**
 * Tira a worktree do repo extra `rel` do card: o que está nela é commitado no branch `myco-card/<id>` do clone (e CONFERIDO) antes de a pasta sair, e o branch NUNCA é apagado aqui (é o
 * trabalho que ainda não foi publicado nem mesclado). Devolve o motivo se algo impediu (nada mais é apagado), ou null.
 */
async function removeRepoWorktree(projectPath: string, rel: string, taskId: string, git: GitRun): Promise<string | null> {
  const { clone, wt } = repoWorktreeFor(projectPath, rel, taskId);
  if (!(await hasWorktree(wt.path))) return null;
  // Sem o clone (apagado por fora) não há de onde guardar nem como remover: a pasta fica, e a limpeza avisa.
  if (!(await fs.stat(path.join(clone, '.git')).then(() => true, () => false))) return `o clone ${rel} não existe mais: o trabalho do card nesse repositório fica em ${wt.path}`;
  const kept = await rescueWork(clone, wt.path, taskId, git, true);
  if (!kept.ok) return `não deu para guardar o trabalho do card em ${rel} antes de apagar (${kept.reason}); a pasta fica como está`;
  const gone = await unlinkAll(wt.path);
  if (!gone.ok) return gone.reason;
  try {
    await git(clone, ['worktree', 'remove', '--force', wt.path], ADD_TIMEOUT_MS);
  } catch (err) {
    return gitReason((err as Error).message);
  }
  return (await fs.stat(wt.path).then(() => true, () => false)) ? `a pasta ${rel} da worktree continua lá (algo a mantém aberta)` : null;
}

const headOf = async (git: GitRun, dir: string): Promise<string> => (await git(dir, ['rev-parse', 'HEAD'])).trim();

/** Os ids dos cards que têm pasta de worktree em `<projeto>/.claude/worktrees` (para a varredura de órfãs). */
export async function listCardWorktrees(projectPath: string): Promise<string[]> {
  const names = await fs.readdir(path.join(projectPath, '.claude', 'worktrees')).catch(() => [] as string[]);
  return names.filter((n) => n.startsWith('myco-card-')).map((n) => n.slice('myco-card-'.length)).filter((id) => SAFE_TASK_ID.test(id));
}

/** A porta está livre em 127.0.0.1? */
export type PortProbe = (port: number) => Promise<boolean>;

export const portIsFree: PortProbe = (port) =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

/** Uma porta da faixa do Club que nenhum outro card tem (`taken`) e que está livre agora; começa de um ponto que depende do card, para dois cards não disputarem a mesma. Null se a faixa acabou. */
export async function allocateCardPort(taskId: string, taken: Iterable<number>, probe: PortProbe = portIsFree): Promise<number | null> {
  const used = new Set(taken);
  const size = CARD_PORTS.to - CARD_PORTS.from + 1;
  let seed = 0;
  for (const ch of taskId) seed = (seed * 31 + ch.charCodeAt(0)) % size;
  for (let i = 0; i < size; i++) {
    const port = CARD_PORTS.from + ((seed + i) % size);
    if (!used.has(port) && (await probe(port))) return port;
  }
  return null;
}
