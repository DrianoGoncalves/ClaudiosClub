import path from 'node:path';
import type { Task } from '../shared/model';
import { editCopy } from '../scripts/hooks/main-guard-lib.mjs';
import { pathKey } from './adapters/claude/paths';
import { runGit, type GitRun } from './staff/worktree';

// Trabalho do funcionário FORA da cópia do card (`Task.offCopy`): o executor e o revisor têm de olhar a mesma cópia do código (a de `codeAt`). Dois jeitos de fugir dela, vistos pelas
// ferramentas de edição (a regra de onde cada edição cai é `editCopy`, a mesma do hook que barra a principal; edição só por shell não é vista):
//   - `main`: arquivo da pasta principal do projeto (no Claude o hook main-guard.mjs barra antes; no Codex a sandbox só escreve na pasta de trabalho, então só chega aqui o que escapou);
//   - `other`: outra worktree do projeto (o caso do funcionário que cria uma worktree própria porque a do card está na base velha). Aí o código da tarefa fica em outro branch que o `codeAt`.
// Aqui só as funções do registro, do exame no git e do texto; quem grava e avisa é o `TaskService` (`noteOffCopy` e `settleOffCopy`).

export type OffCopy = NonNullable<Task['offCopy']>;

const MAIN_MAX = 40;
const OTHER_MAX = 5;
const OTHER_FILES_MAX = 20;
const SHOWN = 8;

/** Nome de arquivo que cabe numa linha de aviso sem quebrar a linha nem o texto. */
const SAFE = /^[^"`$\\\r\n\0]{1,260}$/;

/**
 * O registro com as edições de `files` (como o motor as deu) que caíram fora da cópia `cwd` do projeto `projectDir`. `own`: a pasta do código do card (`codeAt.path`), que nunca é "outra".
 * Devolve `cur` (o mesmo objeto) quando nada entrou, para quem grava saber que não há o que gravar.
 */
export function addOffCopy(cur: OffCopy | undefined, files: string[], cwd: string, projectDir: string, own?: string): OffCopy | undefined {
  const main = [...(cur?.main ?? [])];
  const other = (cur?.other ?? []).map((o) => ({ ...o, files: [...o.files] }));
  let changed = false;
  for (const f of files) {
    const at = editCopy(f, cwd, projectDir);
    if (!at) continue;
    if (at.kind === 'main') {
      if (!main.includes(at.rel) && main.length < MAIN_MAX) (main.push(at.rel), (changed = true));
      continue;
    }
    if (own && pathKey(own) === pathKey(at.worktree)) continue;
    let entry = other.find((o) => pathKey(o.path) === pathKey(at.worktree));
    if (!entry && other.length < OTHER_MAX) {
      entry = { path: at.worktree, files: [] };
      other.push(entry);
      changed = true;
    }
    if (entry && !entry.files.includes(at.rel) && entry.files.length < OTHER_FILES_MAX) (entry.files.push(at.rel), (changed = true));
  }
  if (!changed) return cur;
  return { ...cur, ...(main.length ? { main } : {}), ...(other.length ? { other } : {}) };
}

/**
 * O que o git diz de cada outra worktree: o branch e o HEAD dela, e se o HEAD tem commit que o branch do card (`codePath`, a worktree do `codeAt`) não tem (`ahead`). Leitura que falha
 * deixa o campo de fora (o aviso sai sem ele); `ahead` fica `true` quando não dá para provar que o HEAD já está no branch do card. Nunca lança.
 */
export async function inspectOther(other: NonNullable<OffCopy['other']>, codePath: string | null, git: GitRun = runGit): Promise<NonNullable<OffCopy['other']>> {
  return Promise.all(
    other.map(async (o) => {
      const branch = (await git(o.path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || null;
      const head = (await git(o.path, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '')).trim() || null;
      let ahead = true;
      if (head && codePath) {
        // Código de saída 1 = o HEAD não é ancestral (há commit só dele); qualquer outra falha também não prova nada: nos dois casos `ahead`.
        ahead = await git(codePath, ['merge-base', '--is-ancestor', head, 'HEAD']).then(
          () => false,
          () => true,
        );
      }
      return { ...o, branch, head: head ? head.slice(0, 12) : null, ahead };
    }),
  );
}

const names = (files: string[]): string => {
  const safe = files.filter((f) => SAFE.test(f));
  const more = files.length - Math.min(safe.length, SHOWN);
  return `${safe.slice(0, SHOWN).map((f) => `\`${f}\``).join(', ')}${more > 0 ? ` e mais ${more}` : ''}`;
};

/** A tarefa tem trabalho em outra worktree que não a do `codeAt` (a mescla automática não pode levar o branch errado). */
export const hasOtherCopy = (t: Pick<Task, 'offCopy'>): boolean => !!t.offCopy?.other?.length;

/** O texto do aviso (pedido de revisão e conversa do executor), uma linha por achado; vazio quando a tarefa não tem nada fora da cópia. `main` é a pasta principal do projeto. */
export function offCopyLines(t: Pick<Task, 'offCopy' | 'codeAt'>, main: string): string[] {
  const oc = t.offCopy;
  const lines: string[] = [];
  const mine = t.codeAt?.path ? `\`${t.codeAt.path}\`${t.codeAt.branch ? ` (branch \`${t.codeAt.branch}\`)` : ''}` : 'a cópia do card';
  if (oc?.main?.length) {
    lines.push(`Edição na pasta principal do projeto (\`${path.resolve(main)}\`), fora da cópia do card: ${names(oc.main)}. O que foi para a principal NÃO está no diff da cópia do card (${mine}) e não entra na mescla: o executor tem de refazer na cópia.`);
  }
  for (const o of oc?.other ?? []) {
    const where = `${o.branch ? `branch \`${o.branch}\`` : 'branch desconhecido'}${o.head ? `, HEAD ${o.head}` : ''}`;
    const commits = o.ahead === false ? 'sem commit que o branch do card não tenha' : 'com commit que o branch do card não tem (ou não dá para provar que tem)';
    lines.push(`Trabalho em outra worktree: \`${o.path}\` (${where}; ${commits}): ${names(o.files)}. O \`codeAt\` do card é ${mine}: a mescla automática ficaria com o branch errado e fica travada até o dono decidir.`);
  }
  return lines;
}
