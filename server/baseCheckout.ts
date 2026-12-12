import { promises as fs } from 'node:fs';
import path from 'node:path';
import { linkDeps, unlinkAll } from './cardWorktree';
import { gitReason, hasWorktree, type GitRun } from './staff/worktree';

/** O `git worktree add` da base baixa todos os arquivos: o mesmo teto dos outros checkouts do Club. */
export const ADD_TIMEOUT_MS = 3 * 60_000;

/** Uma de cada vez por pasta: dois pedidos da mesma base não criam, usam e apagam o mesmo checkout um por cima do outro. */
const exclusive = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = exclusive.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  exclusive.set(key, tail);
  void tail.then(() => {
    if (exclusive.get(key) === tail) exclusive.delete(key);
  });
  return run;
}

/** Tira o checkout da base: as junções saem ANTES (no Windows o git segue a junção ao apagar e levou o conteúdo de `node_modules` do projeto uma vez). Devolve o motivo se não saiu (e nada é apagado). */
async function dropBase(projectDir: string, dir: string, git: GitRun): Promise<string | null> {
  const gone = await unlinkAll(dir);
  if (!gone.ok) return gone.reason;
  try {
    await git(projectDir, ['worktree', 'remove', '--force', dir], ADD_TIMEOUT_MS);
  } catch (err) {
    return gitReason((err as Error).message);
  }
  if (await fs.stat(dir).then(() => true, () => false)) return 'a pasta do checkout da base continua lá (algo a mantém aberta)';
  await git(projectDir, ['worktree', 'prune']).catch(() => '');
  return null;
}

/** Pasta que sobrou de uma criação cortada no meio (não é worktree): as junções saem antes, e só então ela é apagada. Devolve o motivo se não deu. */
async function removeLeftover(dir: string): Promise<string | null> {
  const gone = await unlinkAll(dir);
  if (!gone.ok) return gone.reason;
  return fs.rm(dir, { recursive: true, force: true }).then(() => null, (err: Error) => err.message);
}

/**
 * Roda `fn` num checkout destacado de `sha` (`<projeto>/.claude/worktrees/myco-base-<sha>`, com `node_modules` e `vendor` por junção, só se o git os ignora) e o tira depois, sempre com as junções fora primeiro.
 * Não conseguiu criar ou tirar: o motivo sai como erro (quem chama marca a base como indisponível); o que sobrou fica para a próxima vez, que o reaproveita se for do mesmo commit.
 * Das provas da entrega (deliveryProofs.ts, `myco-base`) e da mescla (`runMergeTests`, em taskCode.ts: o teste vermelho que já falha no principal, `myco-mergebase`). `prefix` separa as pastas E a vez de cada uma
 * (`oneAtATime` é por pasta): as provas entram aqui ANTES da fila pesada e a mescla já está DENTRO dela; com a mesma pasta, uma esperaria a pasta e a outra a fila, e as duas parariam até a trava vencer.
 */
export async function withBase<T>(projectDir: string, sha: string, git: GitRun, timeoutMs: number, fn: (dir: string) => Promise<T>, prefix = 'myco-base'): Promise<T> {
  const dir = path.join(projectDir, '.claude', 'worktrees', `${prefix}-${sha.slice(0, 12)}`);
  return oneAtATime(dir, async () => {
    const same = (await hasWorktree(dir)) && (await git(dir, ['rev-parse', 'HEAD']).catch(() => '')).trim() === sha;
    if (!same) {
      if (await fs.stat(dir).then(() => true, () => false)) {
        const why = (await hasWorktree(dir)) ? await dropBase(projectDir, dir, git) : await removeLeftover(dir);
        if (why) throw new Error(`sobrou um checkout antigo da base e não deu para limpá-lo: ${why}`);
      }
      await git(projectDir, ['worktree', 'prune']).catch(() => '');
      await fs.mkdir(path.dirname(dir), { recursive: true });
      try {
        await git(projectDir, ['worktree', 'add', '--detach', dir, sha], timeoutMs);
      } catch (err) {
        throw new Error(`não deu para criar o checkout da base: ${gitReason((err as Error).message)}`);
      }
    }
    await linkDeps(projectDir, dir, git);
    try {
      return await fn(dir);
    } finally {
      const why = await dropBase(projectDir, dir, git).catch((e: Error) => e.message);
      if (why) console.warn(`[provas] checkout da base ${sha.slice(0, 12)} não saiu: ${why}`);
    }
  });
}
