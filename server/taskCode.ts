import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { TaskCode, TaskCodeFile, TestReduction, TestRun } from '../shared/model';
import { cleanEnv } from './auth';
import type { HolderInfo } from '../scripts/hooks/heavy-lock.mjs';
import { HEAVY_HELD_ENV, HEAVY_RANK, HeavyAbortedError, withHeavyLock, type HeavyRunOpts, type HeavyWaitFn } from './heavyQueue';
import { recordSuite } from './proofBaseline';
import { forgetRun, killRunTree, recordRun } from './testRuns';
import { runGit, worktreeFor } from './staff/worktree';
import { ADD_TIMEOUT_MS, withBase } from './baseCheckout';
import { failingOnBase, ISOLATED_TIMEOUT_MS, rerunPlan, retryFailedOnce, TestScan } from './testFailures';
import { findGreen, fingerprint, recordLedger, reusedRun, type LedgerProbe } from './testLedger';
import { CODE_FILE, RELATED_MAX_CHARS, SAFE_TEST_ARG, TEST_CONFIG_FILE, decideScope, reductionText, type ScopeConfig } from './testScope';

// O código de uma tarefa: onde está (worktree do funcionário ou o próprio projeto), o que mudou,
// os testes e a mescla. A pasta `.myco/` (fichas, imagens) fica fora de tudo: não é código.
// Mesclar acontece no checkout principal, em três passos: `merge --no-commit`, testes no resultado
// (é ali que estão as dependências instaladas) e só então o commit; teste vermelho desfaz a mescla.

export class CodeError extends Error {
  constructor(
    message: string,
    /**
     * `no-tests`: não há testes; dá para mesclar confirmando. `tests-timeout`: os testes da mescla passaram do tempo-limite (não é falha de teste; tentar de novo). `no-delivery`: a entrega não tem um
     * commit desta worktree até onde mesclar (recusa, nunca o branch inteiro). `main-dirty`: o checkout principal tem mudança sem commit num arquivo que a mescla altera (os arquivos em `files`), ou uma mescla
     * em andamento (do dono): passa sozinho quando ele commita, guarda ou conclui. `conflict`: conflito (os arquivos em `files`; a mescla foi desfeita).
     * `tests-failed`: os testes ficaram vermelhos com a mescla (a saída em `tests`; a mescla foi desfeita).
     * `main-red`: os testes que falharam com a mescla falham também no principal sem o card (os arquivos em `files`, e `red` com o último commit que tocou cada um): a falha não é do card.
     * `queue-wait`: a mescla esperou a fila de validação da máquina além do teto (`MERGE_QUEUE_WAIT_MS`), ou a tentativa passou do prazo e foi abortada (`MERGING_STALE_MS`): nada foi mesclado e não é falha do card (volta como nova tentativa).
     */
    readonly code: 'no-tests' | 'tests-timeout' | 'no-delivery' | 'main-dirty' | 'conflict' | 'tests-failed' | 'main-red' | 'queue-wait' | null = null,
    readonly tests: TestRun | null = null,
    readonly files: string[] = [],
    readonly red: MainRed | null = null,
  ) {
    super(message);
  }
}

/** O principal vermelho (ver `CodeError` `main-red`): o commit em que ele foi conferido e, por arquivo de teste, o último commit que o tocou (`<sha curto> <assunto>`). */
export interface MainRed {
  sha: string;
  files: Array<{ file: string; commit: string | null }>;
}

const NOT_MYCO = [':(exclude).myco', ':(exclude).myco/**'];
const MAX_DIFF = 200_000;

export interface CodePlace {
  where: 'worktree' | 'project';
  path: string;
  branch: string | null;
  /** A worktree é a de um CARD (server/cardWorktree.ts): o branch só tem o que é do card e a junção é a de `mergeCard`. */
  card?: boolean;
}

/** Onde está o código da tarefa; null quando o projeto não é um repositório git. */
export async function locateCode(projectPath: string, staffId: string | null, ownWorktree: boolean): Promise<CodePlace | null> {
  if (staffId && ownWorktree) {
    const wt = worktreeFor(projectPath, staffId);
    if (await fs.stat(path.join(wt.path, '.git')).then((s) => s.isFile(), () => false)) return { where: 'worktree', path: wt.path, branch: wt.branch };
  }
  if (!(await isRepo(projectPath))) return null;
  return { where: 'project', path: projectPath, branch: (await git(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || null };
}

/** O commit em que o checkout está agora (o ponto em que a tarefa começa, ver `Task.codeAt.base`); null se não deu para ler. */
export async function headSha(dir: string): Promise<string | null> {
  return (await git(dir, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim() || null;
}

/**
 * Fecha a entrega numa worktree: commita o que estiver pendente (com o título da tarefa) e devolve o
 * commit. Fora de worktree, null: no projeto principal o Claudio’s Club não commita por você.
 */
export async function checkpoint(place: CodePlace, title: string, opts: CheckpointOpts = {}): Promise<string | null> {
  return (await checkpointOutcome(place, title, opts)).sha;
}

/** `exclude`: raízes (relativas à worktree) de repos git aninhados, de outro repositório (ver `server/externalCode.ts`): sem elas o `add -A` gravaria um gitlink no branch do card. */
export interface CheckpointOpts {
  exclude?: readonly string[];
}

/** O resultado do checkpoint: o commit, ou `sha` null e, se o git recusou o `add` ou o `commit`, o motivo em `failed` (conflito aberto e fora de worktree não são falha: `failed` ausente). */
export interface CheckpointOutcome {
  sha: string | null;
  failed?: string;
}

/**
 * `checkpoint` com o motivo da falha. O commit que o git recusa (hook, `index.lock`, identidade) NÃO devolve mais o HEAD: com a mudança ainda por commitar, o HEAD é o commit de OUTRA
 * entrega, e guardá-lo como "a entrega desta tarefa" mandava o revisor atrás de um commit que não tem o trabalho (t-804828). Sem commit, o pedido de revisão usa o snapshot (`snapshotDelivery`).
 */
export async function checkpointOutcome(place: CodePlace, title: string, opts: CheckpointOpts = {}): Promise<CheckpointOutcome> {
  if (place.where !== 'worktree') return { sha: null };
  // Conflito aberto (o merge do principal no worktree do card, ver `mergeCard`): o `add -A` commitaria os marcadores `<<<<<<<`. Sem commit: a entrega fica sem checkpoint e a junção a recusa com o motivo.
  if ((await unresolvedFiles(place.path)).length) return { sha: null };
  const skip = (opts.exclude ?? []).map((r) => `:(exclude,literal)${r}`);
  if (await dirtyCount(place.path, skip)) {
    let failed: string | undefined;
    try {
      await git(place.path, ['add', '-A', '--', '.', ...NOT_MYCO, ...skip]);
      await git(place.path, ['commit', '-m', `${title} (Claudio’s Club)`]);
    } catch (err) {
      failed = firstLine((err as Error).message);
    }
    // Recusa que não deixou nada por commitar (ex.: "nothing to commit") não é falha; com sujeira ainda de pé, é.
    if (failed && (await dirtyCount(place.path, skip))) return { sha: null, failed };
  }
  return { sha: (await git(place.path, ['rev-parse', 'HEAD']).catch(() => '')).trim() || null };
}

/** `upTo` só vale se for um commit desta worktree (ancestral do HEAD dela). */
async function validEnd(place: CodePlace, upTo: string | null | undefined): Promise<string | null> {
  if (!upTo || place.where !== 'worktree') return null;
  return (await git(place.path, ['merge-base', '--is-ancestor', upTo, 'HEAD']).then(() => true, () => false)) ? upTo : null;
}

/**
 * O que mudou: na worktree, tudo desde onde ela saiu da base (commits + o que ainda não foi
 * commitado). Com `upTo` (o commit da entrega), só até ele: o resto é da tarefa seguinte.
 */
export async function readCode(projectPath: string, place: CodePlace, upTo?: string | null, only?: string[], opts: { dirty?: boolean } = {}): Promise<TaskCode> {
  const base = (await git(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim() || null;
  const test = await detectTest(projectPath);
  if (place.where === 'project') {
    // `only`: só estes arquivos (os que um funcionário editou numa conversa).
    const keep = only ? new Set(only) : null;
    const files = (await changedFiles(projectPath, 'HEAD')).filter((f) => !keep || keep.has(f.path));
    const diff = keep && !keep.size ? '' : await git(projectPath, ['diff', 'HEAD', '--', ...(keep ? [...keep] : ['.', ...NOT_MYCO])]).catch(() => '');
    return {
      where: 'project',
      path: place.path,
      branch: place.branch,
      base,
      files,
      commits: [],
      uncommitted: files.length,
      ...clip(diff),
      test,
      canMerge: false,
      whyNot: 'as mudanças já estão no próprio projeto (o card foi feito fora de worktree): não há o que mesclar',
    };
  }
  const end = await validEnd(place, upTo);
  const mb = base ? (await git(place.path, ['merge-base', base, end ?? 'HEAD']).catch(() => '')).trim() : '';
  const from = mb || 'HEAD';
  const files = await changedFiles(place.path, from, end);
  const uncommitted = end ? 0 : (await changedFiles(place.path, 'HEAD')).length;
  const log = mb ? await git(place.path, ['log', '--format=%h%x09%s', `${mb}..${end ?? 'HEAD'}`]).catch(() => '') : '';
  const commits = log
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [sha, ...rest] = l.split('\t');
      return { sha: sha!, subject: rest.join('\t') };
    });
  const diff = await git(place.path, ['diff', from, ...(end ? [end] : []), '--', '.', ...NOT_MYCO]).catch(() => '');
  // O principal sujo só atrapalha onde é arquivo DA MESCLA (ela só mexe neles, ver `mergeCode` e `mergeCard`); o resto fica como o dono deixou. `dirty: false`: quem já conferiu (a mescla, que confere antes e sem ler o diff).
  const blocked = opts.dirty === false ? null : await dirtyOverlap(projectPath, files.map((f) => f.path)).then((hit) => (hit.length ? overlapMessage(hit) : null), (err: Error) => err.message);
  const whyNot = !base ? 'o projeto principal está com o HEAD destacado' : blocked ? blocked : !files.length && !commits.length ? 'não há mudanças na worktree' : null;
  return { where: 'worktree', path: place.path, branch: place.branch, base, files, commits, uncommitted, ...clip(diff), test, canMerge: !whyNot, whyNot };
}

/**
 * O que a mescla devolve: o commit, de onde e para onde, a rodada de testes e, se houve, os testes instáveis (ver `runMergeTests`). `ci`: os testes não rodaram na máquina, ficaram para o CI do GitHub ou do PR (o motivo:
 * `CI_MERGE_REASON` no modo CI, ver server/ciMode.ts; ou o de `testScope`). `flaky`: os testes que falharam na rodada e passaram na repetição (`arquivo > suíte > teste`); ausente = nenhum.
 */
export type MergeResult = { sha: string; base: string; branch: string; tests: TestRun | null; ci?: string; flaky?: string[] };

/** A frase do histórico da mescla quando os testes foram reduzidos ao tema do card (vazia se rodaram o comando de sempre). */
export function mergeTestsNote(m: Pick<MergeResult, 'tests'>): string {
  return m.tests?.reduced ? reductionText(m.tests.reduced) : '';
}

/**
 * Mescla a worktree no branch atual do projeto, até `upTo` (o commit da entrega, que tem de ser desta worktree: ancestral do HEAD dela). Sem ele, ou com um que não vale, RECUSA
 * (`CodeError` com `code: 'no-delivery'`): mesclar sem saber até onde levaria o branch inteiro, com o que a tarefa seguinte já começou. Só `wholeBranch` (a mescla do dono da pasta de
 * trabalho inteira, sem tarefa: ver a rota de chat) mescla tudo, e aí o que não foi commitado na worktree é commitado antes (com a mensagem dada). Sem testes, só com `skipTests`
 * (confirmado no Claudio’s Club). `testTimeoutMs`: o tempo-limite dos testes da mescla (padrão `TEST_TIMEOUT_MS`; os testes trocam). Testes cortados no tempo-limite não são falha:
 * `CodeError` com `code: 'tests-timeout'`. `opts.ci` (o modo CI do projeto, ver server/ciMode.ts): mescla sem rodar teste na máquina, e `ci` diz que ficaram para o CI do lote.
 */
export async function mergeCode(
  projectPath: string,
  place: CodePlace,
  title: string,
  opts: { skipTests?: boolean; upTo?: string | null; wholeBranch?: boolean; testTimeoutMs?: number; ci?: boolean; scope?: ScopeConfig | null; exec?: TestExec; taskId?: string; info?: HolderInfo } & QueueOpts = {},
): Promise<MergeResult> {
  if (place.where !== 'worktree' || !place.branch) throw new CodeError('só dá para mesclar o trabalho de uma worktree');
  if (place.card) return mergeCard(projectPath, place, title, opts);
  const end = await validEnd(place, opts.upTo);
  if (!end && !opts.wholeBranch)
    throw new CodeError(
      opts.upTo ? 'o commit da entrega não é desta worktree (não é ancestral do HEAD dela): a mescla foi recusada, não vou levar o branch inteiro' : 'a entrega não tem commit gravado: a mescla foi recusada, não vou levar o branch inteiro',
      'no-delivery',
    );
  // Cedo e barato, antes de ler o diff e de gastar testes: o que a mescla altera contra o que o principal tem sem commit (só os arquivos dela, nunca a contagem de sujos). Fail closed: sem poder calcular, recusa.
  if (end) await assertNoCollision(projectPath, place, end);
  const code = await readCode(projectPath, place, end, undefined, { dirty: false });
  if (!code.canMerge || !code.base) throw new CodeError(code.whyNot ?? 'não dá para mesclar agora');
  // Sem commit de entrega (a pasta de trabalho inteira): o que ainda não foi commitado na worktree também entra, e vale o mesmo gate.
  if (!end) {
    const hit = await dirtyOverlap(projectPath, code.files.map((f) => f.path));
    if (hit.length) throw new CodeError(overlapMessage(hit), 'main-dirty', null, hit);
  }
  // Mescla em andamento no principal (a do dono, na mão): `git merge` recusa, e o `--abort` que segue a uma falha desfaria o trabalho dele.
  if (await mergeInProgress(projectPath)) throw new CodeError(MERGING_MESSAGE, 'main-dirty');
  // Os testes ligados ao que a mescla traz (ver `testScope`); a suíte inteira fica no CI do PR. No modo CI do projeto (server/ciMode.ts) nada roda aqui (`ci`): o lote vai ao CI do GitHub.
  const scope: { command: string | null } | { ci: string } = opts.ci ? { ci: CI_MERGE_REASON } : code.test ? await testScope(projectPath, code.files.map((f) => f.path)) : { command: null };
  const ci = 'ci' in scope ? scope.ci : undefined;
  const test = 'command' in scope ? scope.command : null;
  if (!test && !ci && !opts.skipTests) throw new CodeError('não achei testes neste projeto (npm test, composer test ou phpunit)', 'no-tests');

  if (code.uncommitted && !end) {
    await git(place.path, ['add', '-A', '--', '.', ...NOT_MYCO]);
    await git(place.path, ['commit', '-m', `${title} (Claudio’s Club)`]).catch((err: Error) => {
      throw new CodeError(`não deu para commitar na worktree: ${firstLine(err.message)}`);
    });
  }
  const message = `Merge ${place.branch}: ${title}`;
  try {
    await git(projectPath, ['merge', '--no-ff', '--no-commit', end ?? place.branch]);
  } catch (err) {
    const text = (err as Error).message;
    const conflicts = (await git(projectPath, ['diff', '--name-only', '--diff-filter=U']).catch(() => '')).trim();
    // Só desfaz a mescla que ESTA chamada começou (MERGE_HEAD é o commit dela): uma do dono, que apareceu agora, não é tocada.
    await abortStaleMerge(projectPath, end ?? place.branch).catch(() => false);
    const files = conflicts.split(/\r?\n/).filter(Boolean);
    // O git recusou por mudança do dono que o gate não viu (o que ele tem no índice, ou o principal que andou): espera, como a conferência.
    if (!files.length && WOULD_OVERWRITE.test(text)) {
      const named = overwriteNames(text);
      throw new CodeError(named.length ? overlapMessage(named) : `o git recusou a mescla por mudança sem commit no principal: ${firstLine(text)}`, 'main-dirty', null, named);
    }
    throw new CodeError(files.length ? `conflito ao mesclar em: ${files.join(', ')}` : `não deu para mesclar: ${firstLine(text)}`, files.length ? 'conflict' : null, null, files);
  }
  let tests: TestRun | null = null;
  let flaky: string[] = [];
  if (test) {
    // Na fila pesada como a suíte, mesmo escopado: um arquivo muito importado faz o `related` rodar quase tudo.
    const headBefore = (await git(projectPath, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
    // Qualquer exceção desfaz o `merge --no-commit` (a espera da fila cortada pelo prazo, ver `queue-wait`): senão o principal ficaria em `MERGE_HEAD` e a próxima tentativa esperaria o "dono" para sempre.
    const ran = await runMergeTests(projectPath, test, { timeoutMs: opts.testTimeoutMs, exec: opts.exec, info: opts.info, ...queueOpts(opts), ...(headBefore && { base: { projectDir: projectPath, sha: headBefore } }) }).catch(async (err: unknown) => {
      await git(projectPath, ['merge', '--abort']).catch(() => {});
      throw err;
    });
    tests = ran.run;
    flaky = ran.flaky;
    console.log(`[mescla] ${place.branch}: testes em ${Math.round(tests.ms / 1000)} s de execução (a espera pela vez não entra)`);
    if (!tests.ok) {
      await git(projectPath, ['merge', '--abort']).catch(() => {});
      if (tests.timedOut) throw new CodeError(`os testes passaram do tempo-limite de ${formatLimit(tests.limitMs ?? TEST_TIMEOUT_MS)} com a mescla: nada foi mesclado (não é falha de teste: confira se a máquina está cheia e tente de novo)`, 'tests-timeout', tests);
      if (ran.mainRed) throw new CodeError(`os testes que falharam também falham no principal sem o card (${ran.mainRed.join(', ')}): a falha não é do card, nada foi mesclado`, 'main-red', tests, ran.mainRed, await mainRedOf(projectPath, headBefore, ran.mainRed));
      throw new CodeError('os testes falharam com a mescla: nada foi mesclado', 'tests-failed', tests);
    }
  }
  // Mescla sem mudança nenhuma (a base já tinha tudo): não há o que commitar.
  await git(projectPath, ['commit', '--no-edit', '-m', message]).catch(async (err: Error) => {
    if (!/nothing to commit|nada a submeter/i.test(err.message)) {
      await git(projectPath, ['merge', '--abort']).catch(() => {});
      throw new CodeError(`não deu para concluir a mescla: ${firstLine(err.message)}`);
    }
  });
  const sha = (await git(projectPath, ['rev-parse', '--short', 'HEAD'])).trim();
  await rememberSuite(projectPath, tests, 'HEAD', code.test);
  return { sha, base: code.base, branch: place.branch, tests, ...(ci && { ci }), ...(flaky.length && { flaky }) };
}

/**
 * Guarda a suíte completa da junção para o baseline das provas da entrega (ver proofBaseline.ts): a árvore testada é a do commit `rev` (o HEAD depois de a junção commitar). Nunca derruba a
 * junção: a memória é só ganho de tempo. Rodada escopada (`scopedTestCommand`: só os testes ligados ao que mudou) não é a suíte: o baseline completo diria "não falhava" de teste que nem rodou,
 * então só vale a rodada do comando inteiro do projeto (`full`).
 */
async function rememberSuite(projectPath: string, tests: TestRun | null, rev: string, full: string | null): Promise<void> {
  if (!tests || tests.command !== full || tests.reused) return;
  const sha = (await git(projectPath, ['rev-parse', '--verify', rev]).catch(() => '')).trim();
  if (sha) await recordSuite(projectPath, sha, tests).catch(() => {});
}

/** Quantas vezes a junção do card refaz a atualização + os testes quando o principal anda no meio (commit do dono, outro card junto). Passou disso: erro passageiro, a retentativa refaz. */
const CARD_MERGE_ROUNDS = 3;

/** Quantos merges de sincronização seguidos a ponta do card pode ter sobre a entrega (um por tentativa que não terminou); passou disso, é trabalho de outra coisa. */
const SYNC_CHAIN_MAX = 10;

/** O HEAD de `projectPath` (sha inteiro); vazio se o git não responde. */
export async function headOf(projectPath: string): Promise<string> {
  return (await git(projectPath, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
}

/**
 * A ponta da worktree do card (o HEAD, já à frente do commit da entrega `end`) só tem, desde a entrega, os merges de sincronização que o próprio Club cria em `mergeCard` (`Merge <base> em <branch>`)? O
 * que o funcionário commitou depois da entrega NÃO passa. Cada commit do caminho de primeiros pais, do HEAD até `end`, tem de ser: um merge de dois pais, com o assunto exato do Club, cujo segundo pai já
 * é do principal (ancestral do HEAD dele) e cuja árvore é a de um merge limpo dos dois pais (`merge-tree`): um merge com mudança escondida (ou com conflito resolvido à mão) não é do Club. Sem poder
 * conferir (git sem `merge-tree --write-tree`, falha), recusa: fail closed, o responsável entrega de novo.
 */
async function onlySyncSince(projectPath: string, place: CodePlace, end: string, branch: string): Promise<boolean> {
  try {
    const mainHead = await headOf(projectPath);
    if (!mainHead) return false;
    const log = (await git(place.path, ['log', '--first-parent', '-z', '--format=%H%x09%P%x09%s', `${end}..HEAD`])).split('\0').filter(Boolean);
    if (!log.length || log.length > SYNC_CHAIN_MAX) return false;
    const subject = new RegExp(`^Merge .+ em ${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    let expected = (await git(place.path, ['rev-parse', '--verify', 'HEAD'])).trim();
    for (const line of log) {
      const [sha, parents, ...rest] = line.split('\t');
      const [first, second, ...extra] = (parents ?? '').split(' ').filter(Boolean);
      if (sha !== expected || !first || !second || extra.length || !subject.test(rest.join('\t'))) return false;
      if (!(await git(place.path, ['merge-base', '--is-ancestor', second, mainHead]).then(() => true, () => false))) return false;
      const clean = (await git(place.path, ['merge-tree', '--write-tree', first, second])).split(/\r?\n/)[0]?.trim();
      if (!clean || clean !== (await git(place.path, ['rev-parse', '--verify', `${sha}^{tree}`])).trim()) return false;
      expected = first;
    }
    // O caminho chegou à entrega: o primeiro pai do mais antigo é o commit entregue.
    return expected === (await git(place.path, ['rev-parse', '--verify', end])).trim();
  } catch {
    return false;
  }
}

/** A recusa de `mergeCard` quando a worktree do card mudou depois da entrega (a mescla automática a reconhece por ela: ver `stopCodeOf`, em tasks.ts). */
export const WORKTREE_CHANGED = 'a worktree do card mudou depois da entrega: entregue de novo antes de mesclar';

/** A worktree do card está limpa e, desde a entrega `end`, só andou por merges da base (ver `onlyBaseAfter` e `onlySyncSince`)? As duas recusam na dúvida. */
async function syncedSince(projectPath: string, place: CodePlace, end: string, branch: string): Promise<boolean> {
  // Sem os repos git aninhados sem rastreio: são de outro repositório e o checkpoint os deixa de fora (ver `dirtyCountOwn`). `mergeCard` e `syncedTip` passam por aqui.
  if (await dirtyCountOwn(place.path)) return false;
  const mainHead = (await git(projectPath, ['rev-parse', '--verify', 'HEAD'])).trim();
  return (await onlyBaseAfter(place.path, end, mainHead)) || (await onlySyncSince(projectPath, place, end, branch));
}

/**
 * Para a mescla automática que parou por "a worktree do card mudou depois da entrega" e quer saber se a causa já não vale: a ponta da worktree (o HEAD) se ela de fato só tem a entrega `upTo` e merges
 * da base desde então, sem arquivo sujo, conflito aberto nem merge parado; null em qualquer outro caso (commit próprio, sujeira, entrega que não é desta worktree) e se o git não responde: fail closed.
 * É a mesma conferência que `mergeCard` faz antes de mesclar, sem tocar em nada.
 */
export async function syncedTip(projectPath: string, place: CodePlace, upTo: string | null | undefined): Promise<string | null> {
  try {
    const end = await validEnd(place, upTo);
    if (!end || !place.card || !place.branch) return null;
    if ((await unresolvedFiles(place.path)).length || (await mergeInProgress(place.path))) return null;
    if (!(await syncedSince(projectPath, place, end, place.branch))) return null;
    return (await headOf(place.path)) || null;
  } catch {
    return null;
  }
}

/** Os arquivos com conflito aberto em `dir` (um merge parado no meio); vazio se não há. */
export async function unresolvedFiles(dir: string): Promise<string[]> {
  const out = await git(dir, ['diff', '--name-only', '-z', '--diff-filter=U']).catch(() => '');
  const open = new Set(out.split('\0').filter(Boolean));
  // O índice é a fonte (estágios 1 a 3 do arquivo em conflito): vale mesmo se o `diff` falhar ou for mexido por config.
  const staged = await git(dir, ['ls-files', '-u', '-z']).catch(() => '');
  for (const entry of staged.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab > 0) open.add(entry.slice(tab + 1));
  }
  return [...open];
}

/**
 * Os arquivos que `ours` e `theirs` não conseguem juntar (conflito de conteúdo, apagado × alterado…), SEM tocar worktree nem índice: `merge-tree --write-tree` sai com 1 quando há conflito. `null` se não há conflito ou se o git
 * não sabe dizer (versão sem `--write-tree`, falha): quem chama trata como falha de git, não como conflito.
 */
async function conflictsBetween(dir: string, ours: string, theirs: string): Promise<string[] | null> {
  try {
    await git(dir, ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', ours, theirs]);
    return null;
  } catch (err) {
    if (!(err instanceof GitError) || err.exitCode !== 1) return null;
    // Saída com -z: o id da árvore e os arquivos em conflito, cada um terminado em NUL.
    const [, ...names] = err.stdout.split('\0');
    const files = [...new Set(names.filter(Boolean))];
    return files.length ? files : null;
  }
}

/** O `git` recusou calcular o que a mescla precisa saber: sem isso não há como dizer que nada colide, e a mescla recusa (fail closed) em vez de seguir às cegas. É passageiro: a retentativa refaz. */
const cannotTell = (what: string) => (err: Error): never => {
  throw new CodeError(`não deu para ${what}: ${firstLine(err.message)}`);
};

/** Os arquivos que `git diff <args>` muda, sem `.myco/`. Sem detectar renomeação: o nome velho também some do principal, e o dono pode tê-lo sujo. */
async function diffNames(dir: string, args: string[]): Promise<string[]> {
  const out = await git(dir, ['diff', '--name-only', '-z', '--no-renames', ...args, '--', '.', ...NOT_MYCO]).catch(cannotTell('calcular os arquivos da mescla'));
  return out.split('\0').filter(Boolean);
}

/**
 * A worktree do card está na entrega (`end`) ou só andou por merges da base depois dela? É o que a própria `mergeCard` deixa quando uma tentativa traz o principal e os testes estouram o tempo: a
 * retentativa não pode ler isso como edição do card. Vale quando cada commit de `end` até o HEAD que o principal ainda não tem é um merge de dois pais em cadeia a partir de `end`, o segundo pai
 * já está no principal (`mainHead`) e a árvore do merge é a do merge limpo dos dois pais (sem conflito resolvido à mão nem mudança escondida nele). Qualquer outro commit, ou git que não consiga
 * dizer, é mudança do card: false (fail closed).
 */
async function onlyBaseAfter(dir: string, end: string, mainHead: string): Promise<boolean> {
  const sha = async (rev: string) => (await git(dir, ['rev-parse', '--verify', rev])).trim();
  try {
    if ((await sha('HEAD')) === (await sha(end))) return true;
    const own = (await git(dir, ['rev-list', '--parents', `${end}..HEAD`, `^${mainHead}`])).split(/\r?\n/).filter(Boolean).map((l) => l.trim().split(' '));
    const chain = new Set([await sha(end), ...own.map(([c]) => c!)]);
    for (const [commit, ...parents] of own) {
      const [first, second] = parents;
      if (parents.length !== 2 || !chain.has(first!) || !(await git(dir, ['merge-base', '--is-ancestor', second!, mainHead]).then(() => true, () => false))) return false;
      // `merge-tree` sai com 1 se há conflito (o git() lança): então ou é o merge limpo, ou não é só a base.
      const clean = (await git(dir, ['merge-tree', '--write-tree', first!, second!])).split(/\r?\n/)[0]!.trim();
      if (clean !== (await sha(`${commit}^{tree}`))) return false;
    }
    // Todo commit entre a entrega e o HEAD que o principal não tem passou pela conferência (os que ele já tem não são do card).
    return true;
  } catch {
    return false;
  }
}

/** Os arquivos que mesclar `end` (o commit da entrega, desta worktree) altera: tudo desde onde o branch saiu do HEAD do principal. Recusa (`CodeError`) se o principal já tem sujo algum deles. */
async function assertNoCollision(projectPath: string, place: CodePlace, end: string): Promise<void> {
  const mainHead = (await git(projectPath, ['rev-parse', '--verify', 'HEAD']).catch(cannotTell('ler o HEAD do principal'))).trim();
  const mb = (await git(place.path, ['merge-base', mainHead, end]).catch(cannotTell('achar a base da mescla'))).trim();
  const hit = await dirtyOverlap(projectPath, await diffNames(place.path, [mb, end]));
  if (hit.length) throw new CodeError(overlapMessage(hit), 'main-dirty', null, hit);
}

/**
 * A conferência de colisão que a mescla faz primeiro, para quem quer saber sem gravar nada nem tocar o principal (a espera da mescla automática, a cada rodada): `CodeError` `main-dirty` com os arquivos que
 * colidem. Sem commit de entrega válido (`upTo` que não é desta worktree) não confere: a recusa é do `mergeCode`.
 */
export async function mergeCollision(projectPath: string, place: CodePlace, upTo: string | null | undefined): Promise<void> {
  const end = await validEnd(place, upTo);
  if (end) await assertNoCollision(projectPath, place, end);
}

/** Dos `paths`, os que estão com mudança não commitada (alterados, no índice ou novos sem rastreio, fora `.myco/`) em `dir`. */
async function dirtyOverlap(dir: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const out = await git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.', ...NOT_MYCO]).catch(cannotTell('conferir o que o principal tem sem commit'));
  const fields = out.split('\0').filter(Boolean);
  const dirty = new Set<string>();
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    dirty.add(entry.slice(3));
    // Renomeado ou copiado: o nome de origem vem no campo seguinte, sem o código de duas letras.
    if (/[RC]/.test(entry.slice(0, 2))) dirty.add(fields[++i] ?? '');
  }
  return [...new Set(paths)].filter((p) => dirty.has(p));
}

const overlapMessage = (files: string[]): string =>
  `o principal tem mudança não commitada em ${files.length === 1 ? 'arquivo' : 'arquivos'} que a mescla altera: ${files.slice(0, 8).join(', ')}${files.length > 8 ? ` e mais ${files.length - 8}` : ''}. Commite ou guarde; a mescla segue sozinha quando ficarem limpos`;

const MERGING_MESSAGE = 'o principal está com uma mescla em andamento (a do dono): conclua ou aborte; a mescla segue sozinha depois';

const mergeInProgress = (dir: string): Promise<boolean> => git(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(() => true, () => false);

/** O git recusou por mudança não commitada num arquivo que ele ia sobrescrever (modificado, no índice ou novo sem rastreio). */
const WOULD_OVERWRITE = /would be overwritten|seriam sobrescritas|sobrescrit/i;

/** Os arquivos que a recusa do git (`WOULD_OVERWRITE`) lista, um por linha recuada. */
const overwriteNames = (text: string): string[] => text.split(/\r?\n/).filter((l) => /^\s+\S/.test(l)).map((l) => l.trim());

/** Tempo-limite do `git merge` refeito sem pressa (ver `mergeFailure`): o de 60 s dos demais já matou o primeiro. */
const REMERGE_TIMEOUT_MS = 5 * 60_000;

/**
 * O erro de um `git merge <mainHead>` que falhou na worktree do card `dir`. Conflito (os arquivos em conflito no índice) é `conflict`: a worktree fica com o merge em andamento para o responsável resolver. Sem nada no
 * índice não dá para dizer que não houve conflito: o `git` pode ter morrido antes de gravá-lo (tempo-limite de 60 s com a máquina cheia: sem saída nenhuma, índice intocado). Então tira o merge pela metade e pergunta ao
 * `merge-tree` (que não toca a worktree): se há conflito de verdade, refaz o merge sem pressa para os marcadores voltarem e devolve `conflict`; se não, é falha de git (`CodeError` sem código: nova tentativa), com a linha de erro do git.
 */
async function mergeFailure(dir: string, mainHead: string, message: string, err: unknown): Promise<CodeError> {
  let files = await unresolvedFiles(dir);
  if (!files.length) {
    await git(dir, ['merge', '--abort']).catch(() => {});
    const real = await conflictsBetween(dir, 'HEAD', mainHead);
    if (!real) return new CodeError(`não deu para trazer o principal para a worktree do card: ${gitReason(err)}`);
    await git(dir, ['merge', '--no-edit', '-m', message, mainHead], undefined, REMERGE_TIMEOUT_MS).catch(() => {});
    files = await unresolvedFiles(dir);
    if (!files.length) {
      await git(dir, ['merge', '--abort']).catch(() => {});
      return new CodeError(`o git acusa conflito em ${real.join(', ')} ao trazer o principal para a worktree do card, mas o merge não deixou os marcadores nela: ${gitReason(err)}`);
    }
  }
  return new CodeError(`conflito ao trazer o principal para a worktree do card em: ${files.join(', ')}`, 'conflict', null, files);
}

/**
 * A junção de um card (worktree própria, ver server/cardWorktree.ts): o branch do card só tem o que é dele, então nada de outro card entra. Ordem: confere a entrega (commit `upTo`, worktree limpa
 * e sem merge parado), os arquivos do card que o principal tem sujos (barato, antes de gastar testes), traz o HEAD do principal para o branch do card POR MERGE (rebase reescreveria os commits
 * que `Task.checkpoint(s)` e `integratedSha` conhecem), roda os testes no worktree do card (já com o principal dentro), confere de novo e só então move o principal: `commit-tree` (pais: o HEAD do
 * principal e a ponta do card, árvore da ponta: é o `--no-ff` de sempre, um commit de merge por card) e `merge --ff-only`. O principal só muda no ff, de uma vez: nunca fica meio mesclado, e o
 * git recusa sozinho se algum arquivo que o ff muda tem mudança não commitada; o resto que o dono deixou sujo (inclusive no índice) não é tocado.
 * Conflito ao trazer o principal: NÃO desfaz. O worktree do card fica com o merge em andamento e os marcadores (`CodeError` `conflict` com os arquivos), para o responsável resolver nele.
 */
async function mergeCard(
  projectPath: string,
  place: CodePlace,
  title: string,
  opts: { skipTests?: boolean; upTo?: string | null; testTimeoutMs?: number; ci?: boolean; scope?: ScopeConfig | null; exec?: TestExec; taskId?: string; info?: HolderInfo } & QueueOpts,
): Promise<MergeResult> {
  const branch = place.branch!;
  const end = await validEnd(place, opts.upTo);
  if (!end)
    throw new CodeError(
      opts.upTo ? 'o commit da entrega não é desta worktree (não é ancestral do HEAD dela): a mescla foi recusada, não vou levar o branch inteiro' : 'a entrega não tem commit gravado: a mescla foi recusada, não vou levar o branch inteiro',
      'no-delivery',
    );
  const base = (await git(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim();
  if (!base || base === 'HEAD') throw new CodeError('o projeto principal está com o HEAD destacado');
  // No modo CI (server/ciMode.ts) nada roda na máquina: projeto sem comando de teste local também mescla, e o lote vai ao CI do GitHub.
  const test = opts.ci ? null : await detectTest(projectPath);
  if (!test && !opts.ci && !opts.skipTests) throw new CodeError('não achei testes neste projeto (npm test, composer test ou phpunit)', 'no-tests');

  const parse = async (dir: string, rev: string) => (await git(dir, ['rev-parse', '--verify', rev])).trim();
  const stuck = await unresolvedFiles(place.path);
  if (stuck.length) throw new CodeError(`conflito ainda não resolvido na worktree do card: ${stuck.join(', ')}`, 'conflict', null, stuck);
  if (await git(place.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(() => true, () => false)) {
    throw new CodeError('a worktree do card está com um merge em andamento: termine o commit dele (git commit) e entregue de novo', 'no-delivery');
  }
  // A ponta pode estar à frente da entrega só pelos merges da base (os de sincronização do próprio Club ou outro merge limpo do principal): ver `onlyBaseAfter` e `onlySyncSince`. As duas recusam na dúvida.
  if (!(await syncedSince(projectPath, place, end, branch))) throw new CodeError(WORKTREE_CHANGED, 'no-delivery');

  let tests: TestRun | null = null;
  let ci: string | undefined;
  // Uma repetição por mescla: o principal andar no meio (nova rodada) não dá outra.
  let retried = false;
  const flaky = new Set<string>();
  const flakyOf = () => (flaky.size ? { flaky: [...flaky] } : {});
  for (let round = 0; round < CARD_MERGE_ROUNDS; round++) {
    const mainHead = await parse(projectPath, 'HEAD');
    // Barato e antes dos testes: o que o card muda desde onde saiu, e o dono deixou sujo no principal.
    const early = await dirtyOverlap(projectPath, await diffNames(place.path, [`${mainHead}...HEAD`]));
    if (early.length) throw new CodeError(overlapMessage(early), 'main-dirty', null, early);

    // Traz o principal para o branch do card (a junção do card nunca toca o principal antes do ff).
    const behind = !(await git(place.path, ['merge-base', '--is-ancestor', mainHead, 'HEAD']).then(() => true, () => false));
    if (behind) {
      const message = `Merge ${base} em ${branch}`;
      try {
        await git(place.path, ['merge', '--no-edit', '-m', message, mainHead]);
      } catch (err) {
        throw await mergeFailure(place.path, mainHead, message, err);
      }
    }

    if (opts.ci) {
      ci = CI_MERGE_REASON;
      tests = null;
    } else if (test) {
      // O que o ff leva ao principal, já com ele dentro do card: os testes ligados a isso (ver `testScope`); a suíte inteira fica no CI do PR. No modo CI, nada roda aqui (acima).
      const brought = (await git(place.path, ['diff', '--name-only', '-z', mainHead, 'HEAD']).catch(() => '')).split('\0').filter(Boolean);
      // Projeto que declarou a suíte inteira no CI (`opts.scope`): acima do teto, só o tema do card (tema vazio: nada roda, `ci` diz o motivo, nunca um verde).
      // Sem a declaração e acima do teto de testes diretos (`capLocal`): o tsc e os testes diretos até o teto, o resto no CI do PR (`partial`).
      const scope = await testScope(place.path, brought, { scope: opts.scope, capLocal: true });
      ci = 'ci' in scope ? scope.ci : scope.partial;
      // Na fila pesada como a suíte, mesmo escopado: um arquivo muito importado faz o `related` rodar quase tudo.
      let mainRed: string[] | undefined;
      // O tsc antes dos testes diretos: vermelho ou cortado no tempo, a mescla para aqui (como teste vermelho), com a saída dele.
      const types = 'tsc' in scope && scope.tsc ? await runMergeTests(place.path, scope.tsc, { timeoutMs: opts.testTimeoutMs, exec: opts.exec, retry: false, info: opts.info, ...queueOpts(opts) }) : null;
      if (types && !types.run.ok) tests = types.run;
      else if ('ci' in scope) tests = null;
      else {
        const command = scope.command ?? test;
        // Uma execução verde do próprio Club na MESMA árvore, comando exato, dependências e ambiente (a da entrega, ou a de uma tentativa anterior desta junção) vale: não roda de novo (ver testLedger.ts).
        // Dúvida (worktree suja, árvore que não dá para ler, livro ilegível): roda como sempre.
        const tree = await cleanTree(place.path);
        const probe = tree ? await ledgerProbe(place.path, command, tree).catch(() => null) : null;
        const found = probe ? await findGreen(projectPath, probe, { taskId: opts.taskId }) : null;
        if (found && 'hit' in found) {
          tests = reusedRun(found.hit);
          console.log(`[mescla] ${place.branch}: testes reaproveitados da execução ${found.hit.id.slice(0, 8)} (${found.hit.source}, árvore ${found.hit.tree.slice(0, 12)})`);
          if (scope.reduced) tests = { ...tests, reduced: { ...scope.reduced, ran: tests.files ?? scope.reduced.ran } };
        } else {
          const ran = await runMergeTests(place.path, command, { timeoutMs: opts.testTimeoutMs, exec: opts.exec, retry: !retried, info: opts.info, ...queueOpts(opts), base: { projectDir: projectPath, sha: mainHead } });
          tests = { ...ran.run, notReusedWhy: found ? found.miss : 'a árvore testada ou o ambiente não puderam ser conferidos (worktree com mudança sem commit, sem git ou dependências ilegíveis)' };
          retried ||= ran.retried;
          mainRed = ran.mainRed;
          for (const id of ran.flaky) flaky.add(id);
          console.log(`[mescla] ${place.branch}: testes do card em ${Math.round(tests.ms / 1000)} s de execução (a espera pela vez não entra)`);
          // Verde entra no livro; vermelha de verdade tira a verde da mesma chave. Só a rodada do comando da chave: a repetição dos arquivos que falharam (outro comando) não vale pelo todo.
          if (probe && tests.command === command) await recordLedger(projectPath, probe, tests, { source: 'merge', taskId: opts.taskId });
          // O que a redução rodou é a 1ª rodada: a repetição só leva os arquivos que falharam.
          if (scope.reduced) tests = { ...tests, reduced: { ...scope.reduced, ran: ran.files ?? scope.reduced.ran } };
        }
      }
      if (tests && !tests.ok) {
        if (tests.timedOut) throw new CodeError(`os testes passaram do tempo-limite de ${formatLimit(tests.limitMs ?? TEST_TIMEOUT_MS)} no worktree do card: nada foi mesclado (não é falha de teste: confira se a máquina está cheia e tente de novo)`, 'tests-timeout', tests);
        if (mainRed) throw new CodeError(`os testes que falharam também falham no principal sem o card (${mainRed.join(', ')}): a falha não é do card, nada foi mesclado`, 'main-red', tests, mainRed, await mainRedOf(projectPath, mainHead, mainRed));
        throw new CodeError('os testes falharam no worktree do card com o principal dentro: nada foi mesclado', 'tests-failed', tests);
      }
    }

    // O principal andou durante os testes (commit do dono, outro card): o que foi testado não é mais "o principal + o card". Atualiza e testa de novo.
    if ((await parse(projectPath, 'HEAD')) !== mainHead) continue;

    const tip = await parse(place.path, 'HEAD');
    // Authoritativo: tudo o que o ff muda no principal (o card + o que o merge de sincronização trouxe), contra o que o dono tem sujo.
    const changing = await diffNames(projectPath, [mainHead, tip]);
    const late = await dirtyOverlap(projectPath, changing);
    if (late.length) throw new CodeError(overlapMessage(late), 'main-dirty', null, late);
    // Mescla do dono em andamento no principal: o `--ff-only` recusa, e é espera como o sujo.
    if (await mergeInProgress(projectPath)) throw new CodeError(MERGING_MESSAGE, 'main-dirty');

    // Já está no principal (nada a juntar): não há commit a criar.
    const inMain = await git(projectPath, ['merge-base', '--is-ancestor', tip, mainHead]).then(() => true, () => false);
    if (inMain) {
      await rememberSuite(projectPath, tests, tip, test);
      return { sha: (await git(projectPath, ['rev-parse', '--short', mainHead])).trim(), base, branch, tests, ...(ci && { ci }), ...flakyOf() };
    }
    const tree = await parse(place.path, `${tip}^{tree}`);
    let joined: string;
    try {
      joined = (await git(projectPath, ['commit-tree', tree, '-p', mainHead, '-p', tip, '-m', `Merge ${branch}: ${title}`])).trim();
      await git(projectPath, ['merge', '--ff-only', joined]);
    } catch (err) {
      const text = (err as Error).message;
      // O git recusou o ff por mudança não commitada num arquivo que ele muda (o principal andou entre a conferência e o ff): espera, como a conferência.
      if (WOULD_OVERWRITE.test(text)) {
        const named = overwriteNames(text);
        throw new CodeError(overlapMessage(named.length ? named : changing.slice(0, 8)), 'main-dirty', null, named);
      }
      throw new CodeError(`não deu para juntar o card no principal: ${firstLine(text)}`);
    }
    // A árvore do commit de junção é a da ponta do card (a que os testes viram).
    await rememberSuite(projectPath, tests, joined, test);
    return { sha: (await git(projectPath, ['rev-parse', '--short', 'HEAD'])).trim(), base, branch, tests, ...(ci && { ci }), ...flakyOf() };
  }
  throw new CodeError('o principal andou durante os testes várias vezes seguidas: a junção tenta de novo');
}

/**
 * O commit `end` já está no HEAD do checkout principal? Devolve o commit curto da mescla que o trouxe (ou o dele mesmo, se entrou por fast-forward), ou null se não está. É o que torna a
 * mescla automática idempotente: o processo que caiu depois de commitar a mescla e antes de gravar o card não mescla de novo.
 */
export async function integratedSha(projectPath: string, end: string): Promise<string | null> {
  if (!(await git(projectPath, ['merge-base', '--is-ancestor', end, 'HEAD']).then(() => true, () => false))) return null;
  const merges = (await git(projectPath, ['log', '--merges', '--first-parent', '--ancestry-path', '--format=%h', `${end}..HEAD`]).catch(() => '')).split(/\r?\n/).filter(Boolean);
  return merges.at(-1) ?? (await git(projectPath, ['rev-parse', '--short', end])).trim();
}

/**
 * A entrega `end` só difere da entrega já aprovada (`approved`) pela resolução do conflito com o principal? O diff do card contra a base dele (o merge-base com o HEAD do principal) tem de ser o mesmo
 * nas duas, fora dos arquivos que o card e o principal mudaram (`-U0`, sem a linha `index` nem o número do hunk, que o principal mexe). Vale para merge do principal e para rebase. Qualquer dúvida
 * (commit que o git não acha, falha): false, e a entrega segue o caminho de sempre.
 * ponytail: arquivo mexido pelos dois lados conta como "em conflito" mesmo se o git juntou limpo (lenient), melhorar com `merge-tree --name-only` se isso deixar passar mudança escondida.
 */
export async function onlyConflictResolvedSince(projectPath: string, approved: string, end: string): Promise<boolean> {
  try {
    const mainHead = (await git(projectPath, ['rev-parse', '--verify', 'HEAD'])).trim();
    const baseOf = async (sha: string) => (await git(projectPath, ['merge-base', mainHead, sha])).trim();
    const [oldBase, newBase] = [await baseOf(approved), await baseOf(end)];
    const main = new Set(await diffNames(projectPath, [oldBase, mainHead]));
    const skip = (await diffNames(projectPath, [oldBase, approved])).filter((f) => main.has(f)).map((f) => `:(exclude,literal)${f}`);
    const patch = async (from: string, to: string) =>
      (await git(projectPath, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U0', from, to, '--', '.', ...NOT_MYCO, ...skip]))
        .split(/\r?\n/)
        .filter((l) => !l.startsWith('index ') && !l.startsWith('@@'))
        .join('\n');
    return (await patch(oldBase, approved)) === (await patch(newBase, end));
  } catch {
    return false;
  }
}

/** Os commits que mesclar até `end` traz ao principal (do mais novo ao mais antigo, `end` entre eles): o que está em `end` e não no HEAD do principal. */
export async function commitsToMerge(projectPath: string, end: string): Promise<string[]> {
  return (await git(projectPath, ['rev-list', `HEAD..${end}`])).split(/\r?\n/).filter(Boolean);
}

/**
 * Uma mescla que o processo deixou pela metade no checkout principal (`merge --no-commit` com os testes rodando quando o Club caiu): só se é a deste `end` (MERGE_HEAD igual) ela é desfeita.
 * Mescla em andamento de outra coisa (do dono, na mão) não é tocada. Devolve se desfez.
 */
export async function abortStaleMerge(projectPath: string, end: string): Promise<boolean> {
  const head = (await git(projectPath, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => '')).trim();
  if (!head || head !== (await git(projectPath, ['rev-parse', '--verify', end]).catch(() => '')).trim()) return false;
  await git(projectPath, ['merge', '--abort']);
  return true;
}

export { RELATED_MAX_CHARS };

/** Teto de testes diretos que a entrega roda na máquina no modo CI (ver `testScope`): acima disso, ficam para o CI. */
export const DIRECT_TESTS_MAX = 15;

/** A nota da mescla no modo CI (ver server/ciMode.ts): nada roda na máquina, e o lote empurrado roda a suíte inteira e o tsc no CI do GitHub (server/ciPush.ts). */
export const CI_MERGE_REASON = 'ficaram para o CI do GitHub do lote (suíte inteira e tsc)';

/**
 * O que a entrega e a mescla testam na máquina: `{ command }` (o de `scopedTestCommand`) ou `{ ci }` (o motivo: nada roda localmente, fica para o CI do GitHub). No modo CI do projeto
 * (`opts.ci`, resolvido por server/ciMode.ts no checkout principal: não se confere de novo o workflow aqui, que pode ser a worktree de um card nascido antes dele) só os testes do tema rodam
 * (os diretos, até `DIRECT_TESTS_MAX`); todo o resto fica para o CI: acima do teto, a suíte inteira (configuração mudada, lista longa demais, nome fora do padrão, sem vitest, só remoções) e
 * o tema vazio (só sobraria o `vitest related`, que num arquivo do núcleo puxa quase a suíte). Fora do modo CI, ou com `MYCO_FULL_TESTS=1`: o comando de sempre (SPEC "Desempenho" 9). A
 * mescla no modo CI não chama isto: nada roda (`CI_MERGE_REASON`). A prova local de quando o CI não rodou (`TaskService.ciLocalProof`) chama com `ci`: só o tema, nunca a suíte.
 * `opts.scope`: o projeto DECLAROU (política de fluxo, só o dono) que a suíte inteira roda no CI do PR (ver server/testScope.ts); vale antes do modo CI. Acima do teto de arquivos de teste do
 * `related`, só o tema do card (`command` com `reduced`); tema vazio: `{ ci }` com o motivo e `reduced`, nada roda e nunca é verde. Dentro do teto, segue a regra acima.
 */
export async function testScope(
  dir: string,
  files: readonly string[] | null | undefined,
  opts: { ci?: boolean; scope?: ScopeConfig | null; capLocal?: boolean } = {},
): Promise<{ command: string | null; reduced?: TestReduction; partial?: string; tsc?: string | null; ranked?: string[] } | { ci: string; reduced?: TestReduction }> {
  if (opts.scope && files?.length && process.env.MYCO_FULL_TESTS !== '1') {
    const d = await decideScope(dir, files, opts.scope);
    if (d.kind === 'theme') return { command: d.command, reduced: d.reduced };
    if (d.kind === 'empty') return { ci: d.reason, reduced: d.reduced };
  }
  const r = await scopedTests(dir, files);
  if (opts.ci && !r.direct && process.env.MYCO_FULL_TESTS !== '1') {
    return { ci: r.big ?? (r.related ? 'nenhum teste direto do tema do card: a suíte inteira fica para o CI do GitHub' : 'sem como rodar só os testes do tema (só a suíte inteira cobriria): fica para o CI do GitHub') };
  }
  // Só a mescla local (`capLocal`, t-f616e9): acima do teto de testes diretos, com workflows no projeto (há CI do PR a quem deixar o resto), a lista longa não cabe no tempo-limite e a suíte inteira,
  // menos ainda (a t-4ce360 cortou 5 vezes aos 30 min). Roda o tsc e os `DIRECT_TESTS_MAX` testes mais ligados aos arquivos mudados; o resto fica para o CI do PR. Sem workflows, o comando de sempre.
  if (opts.capLocal && !opts.ci && r.ranked && process.env.MYCO_FULL_TESTS !== '1' && (await hasGithubCi(dir))) {
    const run = r.ranked.slice(0, DIRECT_TESTS_MAX);
    const tsc = await typecheckCommand(dir);
    const partial = `${r.ranked.length} testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: rodei ${tsc ? 'o tsc e ' : ''}os ${run.length} mais ligados aos arquivos mudados; os outros ${r.ranked.length - run.length} ficam para o CI do PR`;
    return { command: `npx vitest run ${run.join(' ')} --passWithNoTests --maxWorkers=2`, partial, tsc };
  }
  // `ranked`: os testes diretos por proximidade do card, quando passam do teto (a entrega começa pelo lote reduzido, ver `testsPlan` em server/deliveryProofs.ts).
  return { command: r.command, ...(r.ranked && { ranked: r.ranked }) };
}

const TYPECHECK_SCRIPTS = ['typecheck', 'type-check', 'tsc', 'check:types', 'types'];

/** O comando de tipos do projeto: o script `typecheck` (e parentes) do package.json ou `npx tsc --noEmit` (tsconfig na raiz e tsc instalado); null se não tem. */
export async function typecheckCommand(dir: string): Promise<string | null> {
  const scripts = ((await readJson(path.join(dir, 'package.json')))?.scripts ?? {}) as Record<string, unknown>;
  const name = TYPECHECK_SCRIPTS.find((n) => typeof scripts[n] === 'string' && (scripts[n] as string).trim());
  if (name) return `npm run ${name}`;
  const isFile = (p: string) => fs.stat(p).then((s) => s.isFile(), () => false);
  const tsc = ['tsc', 'tsc.cmd'].map((n) => path.join(dir, 'node_modules', '.bin', n));
  return (await isFile(path.join(dir, 'tsconfig.json'))) && (await Promise.all(tsc.map(isFile))).some(Boolean) ? 'npx tsc --noEmit' : null;
}

/** O projeto tem CI do GitHub (algum `.github/workflows/*.yml` ou `*.yaml`)? */
export async function hasGithubCi(dir: string): Promise<boolean> {
  const names = await fs.readdir(path.join(dir, '.github', 'workflows')).catch(() => [] as string[]);
  return names.some((n) => /\.ya?ml$/i.test(n));
}

/**
 * O comando de testes da entrega e da mescla. Com vitest e a lista dos arquivos mudados, só os testes diretos deles (os `*.test.ts` da própria lista e os de `tests/`
 * que citam o nome de algum arquivo mudado; nenhum achado: `vitest related`), com no máximo 2 processos de teste:
 * a suíte inteira levava de 10 a 30 min nesta máquina (HDD, 4 núcleos, 8 GB) e roda em 3 min no CI do PR, que segue com ela (assim como o botão "rodar testes" do cartão).
 * Sem vitest, sem lista, com nome estranho ou lista grande demais: o comando de testes do projeto, como antes. `MYCO_FULL_TESTS=1` força a suíte inteira (SPEC "Desempenho" 9).
 * A entrega e a mescla usam `testScope`, que põe o teto de testes diretos e manda ao CI o que é grande demais.
 */
export async function scopedTestCommand(dir: string, files: readonly string[] | null | undefined): Promise<string | null> {
  return (await scopedTests(dir, files)).command;
}

/**
 * `scopedTestCommand` com `big`: o motivo, quando o comando é grande demais para a máquina (mais de `DIRECT_TESTS_MAX` testes diretos, ou a suíte inteira por configuração/lista/nome);
 * `related`: nenhum teste direto (o tema do card está vazio), o comando é o `vitest related`; e `direct`: o comando é só os testes diretos, dentro do teto.
 */
async function scopedTests(dir: string, files: readonly string[] | null | undefined): Promise<{ command: string | null; big?: string; related?: true; direct?: true; ranked?: string[] }> {
  const full = await detectTest(dir);
  if (full !== 'npm test' || !files?.length || process.env.MYCO_FULL_TESTS === '1') return { command: full };
  const suite = (why: string) => ({ command: full, big: `mudança que pede a suíte inteira (${why}): a suíte fica para o CI do GitHub` });
  const pkg = await readJson(path.join(dir, 'package.json'));
  const deps = { ...(pkg?.dependencies as Record<string, unknown> | undefined), ...(pkg?.devDependencies as Record<string, unknown> | undefined) };
  if (!deps.vitest) return { command: full };
  const rel = [...new Set(files.map((f) => f.replaceAll('\\', '/')))];
  if (!rel.every((f) => SAFE_TEST_ARG.test(f) && !f.startsWith('-') && !f.split('/').includes('..'))) return { command: full };
  // Mudança na configuração (dependências, tsconfig, config do vitest/vite, .env) mexe em todos os testes: a suíte inteira.
  if (rel.some((f) => TEST_CONFIG_FILE.test(f))) return suite('configuração mudada');
  // Com código na lista, mas nenhum existente (só remoções, caminho de outro pacote do monorepo), nada se liga a ele: a suíte inteira. Sem código nenhum na lista (só docs/CSS/html), o que liga aos arquivos é um teste de `tests/` que cita o nome deles
  // (ex.: o CSS que o teste da tela lê): roda esses. Nenhum citando: o `related` (passa sem rodar nada), e não a suíte.
  const code = rel.filter((f) => CODE_FILE.test(f));
  let tests: string[];
  // A lista do `vitest related` (quando nenhum teste direto serve): o construtor ÚNICO que a entrega e a mescla usam, então a lista da entrega (`changedFiles`, na ordem das edições, com repetição) e a da mescla (o diff do git,
  // com docs e o que mais mudou) dão a mesma string quando o código é o mesmo, e o livro das execuções (testLedger.ts) compara o comando exato. Com código na lista: só o código que existe, em ordem alfabética (o `related`
  // só segue o grafo de imports do código); sem código (só docs/CSS): a lista inteira, em ordem.
  let seed = [...rel].sort();
  if (code.length) {
    const present = await Promise.all(code.map((f) => fs.access(path.join(dir, f)).then(() => true, () => false)));
    if (!present.some(Boolean)) return { command: full };
    seed = code.filter((_, i) => present[i]).sort();
    // Só os testes diretos: os da própria lista (existentes) e os de `tests/` que citam o nome de algum arquivo mudado. O `related` de um arquivo do núcleo
    // puxava quase a suíte inteira (25+ min nesta máquina), estourava o tempo-limite e travava a fila. Nenhum teste direto: o `related`, para não ficar sem rodar nada.
    const listed = rel.filter((f) => f.endsWith('.test.ts'));
    const listedPresent = await Promise.all(listed.map((f) => fs.access(path.join(dir, f)).then(() => true, () => false)));
    const cited = await testsCiting(dir, rel);
    if (!cited) return suite('teste com nome fora do padrão');
    tests = [...new Set([...listed.filter((_, i) => listedPresent[i]), ...cited])].sort();
  } else {
    const cited = await testsCiting(dir, rel);
    if (!cited) return suite('teste com nome fora do padrão');
    tests = cited;
  }
  const command = tests.length
    ? `npx vitest run ${tests.join(' ')} --passWithNoTests --maxWorkers=2`
    : `npx vitest related ${seed.join(' ')} --run --passWithNoTests --maxWorkers=2`;
  if (tests.length > DIRECT_TESTS_MAX) {
    // `ranked`: os testes por proximidade, para a mescla local (ver `testScope`) e a entrega (lote reduzido e retentativa, ver `testsPlan` em server/deliveryProofs.ts) rodarem os primeiros.
    return { command: command.length > RELATED_MAX_CHARS ? full : command, big: `${tests.length} testes diretos, acima do teto de ${DIRECT_TESTS_MAX}: ficam para o CI do GitHub`, ranked: rankTests(tests, rel) };
  }
  if (command.length > RELATED_MAX_CHARS) return suite('lista longa demais para a linha de comando');
  return tests.length ? { command, direct: true } : { command, related: true };
}

/** Os testes por proximidade dos arquivos `rel`: o da própria lista, depois o de nome parecido com o arquivo mudado, depois o resto (alfabético). */
export function rankTests(tests: readonly string[], rel: readonly string[]): string[] {
  const own = rel.map((f) => f.replaceAll('\\', '/'));
  const stems = own.filter((f) => CODE_FILE.test(f)).map((f) => path.posix.basename(f).replace(CODE_FILE, ''));
  const rank = (t: string) => (own.includes(t) ? 0 : stems.some((s) => path.posix.basename(t).startsWith(s)) ? 1 : 2);
  return [...new Set(tests)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

/**
 * Os testes de `tests/` (o `include` do vitest.config: `*.test.ts`) que citam o nome-base de algum arquivo de `rel` ou, num arquivo de código, o importam sem a extensão
 * (`from '../server/tasks'`). Leitura que falha é ignorada. Devolve null se algum deles tem nome que não vai na linha de comando: aí a suíte inteira, em vez de deixar
 * um teste de fora em silêncio.
 */
async function testsCiting(dir: string, rel: readonly string[]): Promise<string[] | null> {
  const names = [...new Set(rel.map((f) => path.posix.basename(f)))];
  const imports = rel
    .filter((f) => CODE_FILE.test(f))
    .map((f) => new RegExp(`(^|/)${f.replace(CODE_FILE, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.[cm]?[jt]sx?)?['"]`));
  const cites = (text: string) => names.some((n) => text.includes(n)) || imports.some((re) => re.test(text));
  const found: string[] = [];
  const walk = async (sub: string): Promise<void> => {
    const entries = await fs.readdir(path.join(dir, sub), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const rp = `${sub}/${e.name}`;
      if (e.isDirectory()) await walk(rp);
      else if (e.name.endsWith('.test.ts')) {
        const text = await fs.readFile(path.join(dir, rp), 'utf8').catch(() => null);
        if (text !== null && cites(text)) found.push(rp);
      }
    }
  };
  await walk('tests');
  return found.every((f) => SAFE_TEST_ARG.test(f)) ? found.sort() : null;
}

/** O comando de testes do projeto, se houver um claro. */
export async function detectTest(dir: string): Promise<string | null> {
  const pkg = await readJson(path.join(dir, 'package.json'));
  const npmTest = (pkg?.scripts as Record<string, unknown> | undefined)?.test;
  if (typeof npmTest === 'string' && npmTest.trim() && !/no test specified/i.test(npmTest)) return 'npm test';
  const composer = await readJson(path.join(dir, 'composer.json'));
  if ((composer?.scripts as Record<string, unknown> | undefined)?.test) return 'composer test';
  if (await fs.stat(path.join(dir, 'vendor', 'bin', 'phpunit')).then(() => true, () => false)) return process.platform === 'win32' ? 'vendor\\bin\\phpunit' : 'vendor/bin/phpunit';
  return null;
}

/**
 * O tempo que os testes têm (ver `runTests`). A suíte completa (6,8 mil testes) passava dos 10 min de antes: 26 de 49 rodadas de entrega desde 20/11 foram cortadas e saíram
 * como "falhou", e a mescla (`mergeCode`, que aborta se os testes não passam) nunca passava. 30 min dá folga acima da duração medida da suíte, com a máquina cheia. A trava
 * da fila pesada acompanha este valor (`leaseMs` de `runTests`).
 */
export const TEST_TIMEOUT_MS = 30 * 60_000;

/** A margem do prazo da trava da fila pesada sobre o tempo-limite: o dono solta a trava logo depois do corte, e a trava não pode valer como órfã antes disso. */
const LEASE_MARGIN_MS = 60_000;

/** Quanto a rodada espera os pipes depois que o pai saiu (ver `spawnTests`): a sobra da árvore sai em segundos; o que segurar o pipe além disso não trava a fila. */
const EXIT_GRACE_MS = 15_000;

/** O tempo-limite em texto: "30 min" (de 1 min para cima) ou "3 s". */
export function formatLimit(limitMs: number): string {
  return limitMs >= 60_000 ? `${Math.round(limitMs / 60_000)} min` : `${Math.max(1, Math.round(limitMs / 1000))} s`;
}

/** O texto que a saída leva no fim de uma rodada cortada no tempo: quem só lê `output` (a tela, o revisor) vê que não foi falha de teste. */
export function timeoutNote(limitMs: number): string {
  return `[tempo esgotado: a rodada foi cortada aos ${formatLimit(limitMs)} sem terminar. Isto não é falha de teste: não diz nada sobre o código.]`;
}

/**
 * Roda os testes (até `TEST_TIMEOUT_MS`); guarda só o fim da saída. O comando vem de detectTest, nunca do pedido. A suíte completa entra na fila
 * da máquina (uma validação pesada por vez, a mesma do terminal dos funcionários; ver `withHeavyLock`): o tempo de espera não conta
 * no tempo-limite nem no `ms` do resultado. Rodada cortada no tempo-limite volta com `timedOut` (e `ok: false`): é "tempo esgotado", não "falhou".
 * `queueAs`: o comando que decide a fila (padrão: o próprio); a nova rodada só dos arquivos que falharam (ver `isolateFailures`) é leve
 * por si, mas espera a vez como a suíte, para não rodar por cima de outra validação pesada e piorar a carga que causou a falha. `onWait`: avisa quando a suíte começa e quando deixa
 * de esperar a vez (ver `HeavyWaitFn`), para o estado da fila do funcionário mostrar a espera.
 * `signal`: aborta a espera e a rodada em andamento. `o`: a prioridade na fila e o tempo (ver `HeavyRunOpts`): a mescla espera na frente da prova, que espera na frente do terminal.
 */
export function runTests(
  dir: string,
  command: string,
  timeoutMs = TEST_TIMEOUT_MS,
  queueAs = command,
  onWait?: HeavyWaitFn,
  signal?: AbortSignal,
  graceMs = SUMMARY_GRACE_MS,
  o: HeavyRunOpts = {},
): Promise<TestRun> {
  const queuedAt = Date.now();
  // A folga só vale para o comando que é UMA chamada do vitest (ver `singleVitestRun`): em qualquer outro o resumo não é o fim do comando.
  // `waitMs`: do pedido até a vez chegar (a fila de validação pesada); o `ms` da rodada não o conta.
  return withHeavyLock(queueAs, async (held, runSignal) => {
    const waitMs = Date.now() - queuedAt;
    return { ...(await spawnTests(dir, command, timeoutMs, held, runSignal, (await singleVitestRun(dir, command)) ? graceMs : null)), waitMs };
  }, {
    label: `testes de ${path.basename(dir)}`,
    leaseMs: timeoutMs + LEASE_MARGIN_MS,
    onWait,
    signal,
    ...o,
  });
}

/** A prioridade da mescla de card aprovado na fila (antes da prova da entrega, antes do terminal). */
const MERGE_RUN: HeavyRunOpts = { rank: HEAVY_RANK.merge };

/**
 * O teto da espera da mescla pela fila de validação da máquina. 45 min: o titular da trava pode ser uma prova que roda até `TEST_TIMEOUT_MS` (30 min), e a mescla que já é a próxima não pode vencer logo antes de pegar a vez.
 * Antes não havia teto (23/12: `merging` gravado por 2 h 38 min sem progresso, com a fila do projeto parada atrás dela).
 */
export const MERGE_QUEUE_WAIT_MS = 45 * 60_000;

/**
 * Quanto uma marca `autoMerge.merging` pode ficar sem desfecho: o teto da fila + o tempo-limite dos testes da mescla + 15 min de folga (hoje, 90 min). Derivado dos dois prazos: se um mudar, o corte acompanha e nunca fica
 * menor que a soma. Passou disso, a tentativa é abortada e a mescla volta como nova tentativa (ver `TaskService.sweepStaleMerging`).
 */
export const MERGING_STALE_MS = MERGE_QUEUE_WAIT_MS + TEST_TIMEOUT_MS + 15 * 60_000;

/** O que a mescla passa à fila da máquina: o teto da espera (padrão `MERGE_QUEUE_WAIT_MS`), o aborto da tentativa e o aviso de quando ela espera a vez (ver `HeavyWaitFn`). */
export type QueueOpts = { queueWaitMaxMs?: number; signal?: AbortSignal; onWait?: HeavyWaitFn };

const queueOpts = (o: QueueOpts) => ({ waitMaxMs: o.queueWaitMaxMs ?? MERGE_QUEUE_WAIT_MS, signal: o.signal, onWait: o.onWait });

const queueWait = (cause: 'queue' | 'attempt', limitMs: number): CodeError =>
  new CodeError(
    cause === 'queue'
      ? `a mescla esperou ${formatLimit(limitMs)} a fila de validação da máquina sem pegar a vez: nada foi mesclado (não é falha do card), tenta de novo`
      : `a tentativa de mescla passou do prazo de ${formatLimit(MERGING_STALE_MS)} sem terminar: foi abortada, nada foi mesclado (não é falha do card), tenta de novo`,
    'queue-wait',
  );

/** Encadeamento de shell fora das aspas (`&&`, `||`, `;`, `|`, `&`, quebra de linha, substituição): o comando faz mais de uma coisa. */
const SHELL_CHAIN = /[&|;`\r\n]|\$\(/;
const outsideQuotes = (s: string) => s.replace(/"[^"]*"|'[^']*'/g, '""');
const NPM_SCRIPT = /^npm(?:\.cmd)?\s+(?:(?:run|run-script)\s+([\w:.-]+)|(test|t|tst))(?=\s|$)/;
/** Lista de permissão: `vitest …`, `npx vitest …` (com `--no-install`/`-y`) ou o binário do projeto (`node_modules/.bin/vitest`). Qualquer outro executável (pnpm, yarn, bun, make, node script) esconde etapas que não vemos. */
const VITEST_CALL = /^(?:npx(?:\s+(?:--no-install|--yes|-y))*\s+)?(?:\.?[\\/])?(?:node_modules[\\/]\.bin[\\/])?vitest(?:\.cmd)?(?=\s|$)/;

/**
 * O comando é UMA chamada do vitest, e só ela? Lista de permissão (fail closed): o comando direto tem de ser `vitest`/`npx vitest`/o binário em `node_modules/.bin`, e o `npm test` / `npm run X`
 * só vale com o script do `package.json` sendo um `vitest …` sozinho e sem `pre`/`post` dele (o npm os roda antes e depois); nem o comando nem o script têm `&&`/`||`/`;`/`|` fora de aspas.
 * Só então o resumo do vitest é o fim do comando e a folga pode valer; do contrário (`vitest run && tsc`, `posttest`, duas rodadas, `pnpm test`, `make test`, `node scripts/test.mjs`) segue o
 * comportamento de antes. Dúvida (script ilegível, executável que não reconheço) é não.
 */
export async function singleVitestRun(dir: string, command: string): Promise<boolean> {
  const cmd = command.trim();
  if (SHELL_CHAIN.test(outsideQuotes(cmd))) return false;
  const npm = NPM_SCRIPT.exec(cmd);
  if (!npm) return VITEST_CALL.test(cmd);
  const name = npm[1] ?? 'test';
  const scripts = (await readJson(path.join(dir, 'package.json')))?.scripts as Record<string, unknown> | undefined;
  const script = scripts?.[name];
  if (typeof script !== 'string' || SHELL_CHAIN.test(outsideQuotes(script)) || !VITEST_CALL.test(script.trim())) return false;
  return !(`pre${name}` in scripts!) && !(`post${name}` in scripts!);
}

/**
 * Depois do resumo final limpo do vitest, o processo tem este tempo para sair. Com um handle aberto (um teste que deixa servidor, timer ou filho vivo) o vitest imprime o resumo e não sai:
 * a suíte de 6 mil testes passava toda e a rodada era cortada aos 30 min como "tempo esgotado" (t-bc0caf e mais 9 cards). Passado o prazo a árvore é encerrada e a rodada é julgada pelo resumo
 * (`endedAfterSummary`). 30 s: o vitest fecha os workers em poucos segundos; o que passa disso não vai sair sozinho.
 */
export const SUMMARY_GRACE_MS = 30_000;

/** O aviso que a saída leva quando a rodada foi encerrada depois do resumo limpo: quem só lê `output` não vê "tempo esgotado". */
export function summaryNote(graceMs: number): string {
  return `[o vitest imprimiu o resumo sem falhas e o processo não saiu: foi encerrado (folga de ${formatLimit(graceMs)}) e a rodada vale pelo resumo.]`;
}

/** Quem roda o comando de testes (o `testExec`; os testes trocam por um falso). `held`: a chave da trava da fila que esta execução segura. */
export type TestExec = (dir: string, command: string, timeoutMs: number, held: string | null, signal?: AbortSignal) => Promise<TestRun>;

/**
 * O `TestExec` de verdade: `spawnTests` com a mesma regra de folga do `runTests` (ver `singleVitestRun`): a folga pós-resumo só vale quando o comando é UMA chamada do vitest, e vale também para a
 * repetição (`vitest run <arquivos>`). Qualquer outro comando (`vitest run && tsc`, `posttest`, `pnpm test`) não ganha folga: o resumo do vitest não é o fim dele. `graceMs`: a folga (os testes trocam).
 */
export const testExec =
  (graceMs = SUMMARY_GRACE_MS): TestExec =>
  async (dir, command, timeoutMs, held, signal) =>
    spawnTests(dir, command, timeoutMs, held, signal, (await singleVitestRun(dir, command)) ? graceMs : null);

/**
 * Os testes da mescla: como `runTests` (a fila de validação pesada, o limite de saída e o corte no tempo são os dele), mas, se ficam vermelhos só em arquivos que a saída do vitest lista, roda de
 * novo UMA vez só esses arquivos (ver `retryFailedOnce`), no mesmo commit e na mesma pasta e dentro da mesma vez da fila (a trava não solta entre as duas rodadas: sem rajada nem fila dupla). Passou
 * na repetição: `run` é a repetição (verde) e `flaky` traz as falhas da primeira, para o card e a lista de instáveis do projeto; o veredito não muda. Falhou de novo, não deu para extrair os
 * arquivos ou `retry: false` (a mescla já gastou a sua): `run` é a rodada original, e a mescla segue como sempre (devolve com a saída). `retried`: a repetição rodou. `files`: quantos arquivos a 1ª rodada leu
 * (a repetição só leva os que falharam). Na fila com a prioridade da mescla (`MERGE_RUN`), como o `runTests` dela.
 */
export async function runMergeTests(
  dir: string,
  command: string,
  o: { timeoutMs?: number; exec?: TestExec; retry?: boolean; graceMs?: number; base?: { projectDir: string; sha: string }; info?: HolderInfo; waitMaxMs?: number; signal?: AbortSignal; onWait?: HeavyWaitFn } = {},
): Promise<{ run: TestRun; flaky: string[]; retried: boolean; files?: number; mainRed?: string[] }> {
  const timeoutMs = o.timeoutMs ?? TEST_TIMEOUT_MS;
  const exec = o.exec ?? testExec(o.graceMs);
  const queuedAt = Date.now();
  let waitMs = 0;
  // `waitMaxMs`/`signal`: a espera cortada vira `queue-wait` (a mescla volta como nova tentativa), e a rodada abortada no meio pelo prazo da tentativa também; nunca "testes vermelhos".
  const res = await withHeavyLock(
    'npm test',
    async (held, signal) => {
      waitMs = Date.now() - queuedAt;
      const first = await exec(dir, command, timeoutMs, held, signal);
      let retried = false;
      const again =
        first.ok || o.retry === false
          ? null
          : await retryFailedOnce(dir, first, (cmd) => {
              retried = true;
              return exec(dir, cmd, ISOLATED_TIMEOUT_MS, held, signal);
            }).catch(() => null);
      if (again) return { run: { ...again.run, flaky: again.ids }, flaky: again.ids, retried, files: first.files };
      // Vermelha mesmo na repetição: a falha é do card ou já existe no principal? Só os arquivos que falharam, no commit do principal sem o card, ainda dentro da mesma vez da fila.
      let mainRed: string[] | undefined;
      if (!first.ok && o.base) {
        const plan = await rerunPlan(dir, first, { themed: true }).catch(() => null);
        if (plan) {
          const base = o.base;
          mainRed = await withBase(base.projectDir, base.sha, runGit, ADD_TIMEOUT_MS, (baseDir) => exec(baseDir, plan.command, ISOLATED_TIMEOUT_MS, held, signal), 'myco-mergebase')
            .then((baseRun) => failingOnBase(first, plan.files, baseRun) ?? undefined)
            .catch(() => undefined); // base indisponível não prova nada: a falha segue sendo do card
        }
      }
      return { run: first, flaky: [], retried, files: first.files, ...(mainRed && { mainRed }) };
    },
    { label: `testes de ${path.basename(dir)}`, leaseMs: timeoutMs + 2 * ISOLATED_TIMEOUT_MS + ADD_TIMEOUT_MS + LEASE_MARGIN_MS, ...MERGE_RUN, info: o.info, waitMaxMs: o.waitMaxMs, signal: o.signal, onWait: o.onWait },
  ).catch((err: unknown) => {
    if (err instanceof HeavyAbortedError) throw queueWait(o.signal?.aborted ? 'attempt' : 'queue', o.waitMaxMs ?? MERGE_QUEUE_WAIT_MS);
    throw err;
  });
  if (o.signal?.aborted && !res.run.ok) throw queueWait('attempt', o.waitMaxMs ?? MERGE_QUEUE_WAIT_MS);
  // A espera da vez (a fila de validação pesada) vai na rodada: é a medida da mescla (`TestRun.waitMs`).
  return { ...res, run: { ...res.run, waitMs } };
}

/** O `main-red` com o último commit que tocou cada arquivo de teste no principal (`sha`). Nunca lança: sem git, o arquivo sai sem commit. */
async function mainRedOf(projectPath: string, sha: string, files: string[]): Promise<MainRed> {
  const out: MainRed['files'] = [];
  for (const file of files) {
    const line = (await git(projectPath, ['log', '-1', '--format=%h %s', sha, '--', file]).catch(() => '')).trim();
    out.push({ file, commit: line ? line.slice(0, 200) : null });
  }
  return { sha: sha.slice(0, 12), files: out };
}

/**
 * `held`: a chave da trava da fila que esta execução segura; vai no ambiente dela (ver `HEAVY_HELD_ENV`). `signal`: abortado com a rodada em andamento, a árvore de processos sai e a rodada volta com
 * `aborted` (e `ok: false`); abortado antes de rodar, não roda (ver `withHeavyLock`). `graceMs`: a folga pós-resumo (null = sem folga); quem decide é `runTests` (`singleVitestRun`).
 * Exportada só para os testes da folga, que precisam de um processo falso que imprime o resumo: nada em produção chama sem passar por `runTests`.
 */
export function spawnTests(dir: string, command: string, timeoutMs: number, held: string | null, signal?: AbortSignal, graceMs: number | null = SUMMARY_GRACE_MS): Promise<TestRun> {
  const started = Date.now();
  return new Promise((resolve) => {
    let out = '';
    // No Unix o `sh -c` vira líder do próprio grupo; no Windows o `cmd /c` é só o pai do npm/vitest. No tempo esgotado a árvore inteira sai
    // (`killRunTree`, ver `testRuns`): `child.kill()` mataria só o shell, o vitest seguiria e o `close` esperaria o fim dele nos pipes.
    const unix = process.platform !== 'win32';
    const child = spawn(command, { cwd: dir, shell: true, env: { ...cleanEnv(), CI: '1', ...(held && { [HEAVY_HELD_ENV]: held }) }, windowsHide: true, detached: unix });
    // Windows: a rodada fica registrada (raiz, data de criação e este servidor) para a recolha achar a árvore se o servidor cair. `born`: o
    // instante a partir do qual um descendente pode ter nascido (o início da rodada, ou a data de criação da raiz quando o registro a conhece).
    let born = started;
    const runId = randomUUID();
    const recorded =
      process.platform === 'win32' && child.pid
        ? recordRun(runId, child.pid, process.pid)
            .then((created) => {
              if (created) born = Math.max(born, Date.parse(created));
              return created;
            })
            .catch(() => null)
        : null;
    // O fim da saída (6 mil caracteres) perde o começo: a lista dos arquivos com falha vem da leitura da saída inteira, à medida que chega.
    const scan = new TestScan();
    const keep = (stream: 0 | 1) => (d: Buffer) => {
      const text = d.toString('utf8');
      out = (out + text).slice(-6000);
      scan.feed(text, stream);
      // O resumo inteiro já saiu: o processo tem `graceMs` para sair. Ao fim da folga o resumo é relido (erro tardio, de outro fluxo, ainda derruba).
      // Saída nova depois da linha "Duration" (outra etapa, `posttest`, outra rodada) cancela a folga: o resumo não era o fim do comando.
      if (grace && scan.lateLines()) clearTimeout(grace);
      if (graceMs !== null && !grace && scan.summarySeen()) {
        grace = setTimeout(() => {
          if (!scan.greenSummary()) return;
          lingered = true;
          const notes = scan.teardownNotes();
          console.warn(`[testes] o processo não saiu ${graceMs} ms depois do resumo limpo do vitest; árvore encerrada (algum teste deixa handle aberto): ${command} em ${dir}${notes.length ? `; avisos do vitest: ${notes.join(' | ')}` : ''}`);
          stop();
        }, graceMs);
      }
    };
    let grace: NodeJS.Timeout | undefined;
    let lingered = false;
    child.stdout.on('data', keep(0));
    child.stderr.on('data', keep(1));
    let cut = false;
    let aborted = false;
    const stop = () => {
      if (child.pid) void killRunTree(child.pid, child.exitCode === null && child.signalCode === null, born);
      else child.kill();
    };
    let done = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      cut = true;
      stop();
    }, timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
      if (recorded) void recorded.then(() => forgetRun(runId));
      scan.end();
      const read = scan.result();
      // Encerrada por nós (a folga, ou o corte que veio depois do resumo) com o resumo limpo por inteiro: vale pelo resumo. Abortada nunca vale.
      const afterSummary = graceMs !== null && (lingered || cut) && !aborted && code !== 0 && scan.greenSummary();
      // Cortada só se o corte valeu: a suíte que acabou limpa (código 0) no instante do corte passou.
      const timedOut = cut && !aborted && code !== 0 && !afterSummary;
      const abortedRun = aborted && code !== 0;
      const output = timedOut ? `${out.trim()}\n${timeoutNote(timeoutMs)}`.trim() : afterSummary ? `${out.trim()}\n${summaryNote(graceMs!)}`.trim() : out.trim();
      resolve({
        command,
        ok: code === 0 || afterSummary,
        output,
        ms: Date.now() - started,
        at: new Date().toISOString(),
        // O código da árvore morta por nós não diz nada: sem ele, quem lê assume 0 (ver `deliveryProofs`).
        ...(code !== null && !afterSummary && { exitCode: code }),
        ...(afterSummary && { endedAfterSummary: true }),
        ...(read.files !== undefined && { files: read.files }),
        ...(read.counts && { counts: read.counts }),
        ...(read.failureIds && { failureIds: read.failureIds }),
        ...(read.typeErrors && { typeErrors: read.typeErrors, typeErrorsTotal: read.typeErrorsTotal }),
        ...(code !== 0 && read.failedFiles && { failedFiles: read.failedFiles }),
        ...(timedOut && { timedOut: true, limitMs: timeoutMs }),
        ...(abortedRun && { aborted: true }),
      });
    };
    child.on('close', (code) => finish(code));
    // O pai saiu com filho ou neto ainda vivo (o `close` espera os pipes deles): a sobra sai agora, sem esperar o tempo-limite. Quem ficou
    // sem pai na lista (um elo do meio que já saiu) não sai; mas um neto que segura o pipe não pode travar a fila: passado o prazo de
    // graça, a rodada fecha com o código do pai e solta os pipes.
    child.on('exit', (code) => {
      if (process.platform !== 'win32' || !child.pid) return; // Unix: sem mudança (o grupo já cobre)
      void killRunTree(child.pid, false, born);
      graceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, EXIT_GRACE_MS);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener('abort', onAbort);
      resolve({ command, ok: false, output: err.message, ms: Date.now() - started, at: new Date().toISOString(), spawnFailed: true });
    });
  });
}

/** De `from` até o que está no disco, ou até o commit `to` (aí sem os arquivos novos não commitados). */
export async function changedFiles(dir: string, from: string, to?: string | null): Promise<TaskCodeFile[]> {
  const range = to ? [from, to] : [from];
  const numstat = await git(dir, ['diff', '--numstat', ...range, '--', '.', ...NOT_MYCO]).catch(() => '');
  const status = await git(dir, ['diff', '--name-status', ...range, '--', '.', ...NOT_MYCO]).catch(() => '');
  const kinds = new Map(
    status
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => {
        const parts = l.split('\t');
        return [parts.at(-1)!, parts[0]!.charAt(0)] as const;
      }),
  );
  const files: TaskCodeFile[] = numstat
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [a, d, ...p] = l.split('\t');
      const file = p.join('\t').replace(/^.*=> /, '').replace(/[{}]/g, '');
      return { path: file, status: kinds.get(file) ?? 'M', add: a === '-' ? 0 : Number(a), del: d === '-' ? 0 : Number(d) };
    });
  if (to) return files;
  const untracked = await git(dir, ['ls-files', '--others', '--exclude-standard', '--', '.', ...NOT_MYCO]).catch(() => '');
  for (const f of untracked.split(/\r?\n/).filter(Boolean)) files.push({ path: f, status: '?', add: 0, del: 0 });
  return files;
}

async function dirtyCount(dir: string, extra: readonly string[] = []): Promise<number> {
  const out = await git(dir, ['status', '--porcelain', '--', '.', ...NOT_MYCO, ...extra]).catch(() => '');
  return out.split(/\r?\n/).filter(Boolean).length;
}

/**
 * `dirtyCount` sem os repos git aninhados sem rastreio (`?? pasta/` com `.git` dentro): são de outro repositório e o checkpoint do card os deixa de fora (ver `checkpoint`, `exclude`), então a worktree
 * do card entregue os tem sempre "sujos". Num card sem repo aninhado dá o mesmo número.
 */
async function dirtyCountOwn(dir: string): Promise<number> {
  const out = await git(dir, ['status', '--porcelain', '-z', '--', '.', ...NOT_MYCO]).catch(() => '');
  let count = 0;
  for (const entry of out.split('\0').filter(Boolean)) {
    if (entry.startsWith('?? ') && entry.endsWith('/') && (await fs.stat(path.join(dir, entry.slice(3), '.git')).then(() => true, () => false))) continue;
    count++;
  }
  return count;
}

/** A árvore git (hash do tree) do HEAD de `dir`, só com a worktree limpa (fora de `.myco`): suja ou sem git é null, porque o que rodou então não é o que o commit guarda. */
export async function cleanTree(dir: string): Promise<string | null> {
  if (await dirtyCount(dir)) return null;
  return (await git(dir, ['rev-parse', '--verify', 'HEAD^{tree}']).catch(() => '')).trim() || null;
}

/** A chave de uma rodada de `command` em `dir` (ver testLedger.ts): a árvore dada, o comando exato e o fingerprint das dependências e do ambiente de `dir`. */
export async function ledgerProbe(dir: string, command: string, tree: string): Promise<LedgerProbe> {
  return { tree, command, ...(await fingerprint(dir)) };
}

// ---- o snapshot da entrega para o revisor (ver `snapshotDelivery`) ----

const REVIEW_REF = 'refs/myco/review/';
/** Id de tarefa que vira nome de ref: só o que o git aceita sem surpresa. */
const TASK_REF_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** O diff que o pedido de revisão embute: acima disso o resto fica por conta do revisor, pelo comando. */
export const REVIEW_DIFF_MAX = 40_000;
/** Quem assina o commit do snapshot (o `commit-tree` não lê a identidade do usuário do repositório quando ela falta). */
const SNAPSHOT_IDENTITY = { GIT_AUTHOR_NAME: 'Claudio’s Club', GIT_AUTHOR_EMAIL: 'club@myco.invalid', GIT_COMMITTER_NAME: 'Claudio’s Club', GIT_COMMITTER_EMAIL: 'club@myco.invalid' };

/** O ref do snapshot de revisão de uma tarefa. Vive em `refs/myco/`, fora de `refs/heads` e `refs/tags`: nenhum push de branch (sempre com refspec explícito, ver gitMcp e release) o leva. */
export const reviewRefOf = (taskId: string): string => `${REVIEW_REF}${taskId}`;

/** O snapshot da entrega: um commit só com o que a tarefa mexeu (sobre o HEAD da worktree), gravado em `ref` no repositório comum (qualquer pasta do projeto o lê). */
export interface DeliverySnapshot {
  sha: string;
  ref: string;
  /** De onde o diff começa (a base comum com o branch do projeto; o HEAD se não houver). */
  from: string;
  /** Os arquivos da tarefa que estavam sujos na worktree e entraram no snapshot. */
  files: string[];
  /** O diff de `from` até o snapshot, nos arquivos da tarefa (cortado em REVIEW_DIFF_MAX). */
  diff: string;
  truncated: boolean;
}

/** O que o snapshot achou: o commit (null: nada da tarefa está sujo na worktree) e os arquivos sujos que NÃO estão na lista da tarefa e por isso ficaram de fora. */
export interface SnapshotResult {
  snapshot: DeliverySnapshot | null;
  outside: string[];
}

const pathKeyOf = (p: string): string => {
  const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
};

/** Os caminhos que o `git status` diz sujos (fora `.myco/`), com o de origem quando é renomeação ou cópia. */
async function dirtyPaths(dir: string): Promise<Array<{ path: string; orig?: string }>> {
  const tokens = (await git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.', ...NOT_MYCO])).split('\0').filter(Boolean);
  const out: Array<{ path: string; orig?: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const xy = t.slice(0, 2);
    const entry: { path: string; orig?: string } = { path: t.slice(3) };
    if (/[RC]/.test(xy)) entry.orig = tokens[++i];
    out.push(entry);
  }
  return out;
}

/**
 * O trabalho de uma tarefa que está na worktree sem commit (staged ou não, novo ou apagado), como um COMMIT que o revisor consegue citar e ler de qualquer pasta do projeto: o que o `checkpoint`
 * não conseguiu commitar, ou o que ainda está sujo depois dele. É montado num índice temporário (`GIT_INDEX_FILE`) e gravado com `commit-tree` + `update-ref refs/myco/review/<tarefa>`: o índice, o HEAD e a árvore do
 * funcionário não mudam, nenhum hook roda, e o commit só leva os arquivos da tarefa (`only`, a lista que o Club registrou na edição; sem lista, a worktree toda). Sujo FORA da lista (edição por shell ou script, ou de
 * outra tarefa na mesma worktree) não entra, e vem em `outside` para o pedido de revisão dizer. Lança se o git falha; quem chama diz que o snapshot não saiu.
 */
export async function snapshotDelivery(place: CodePlace, taskId: string, only: readonly string[] | null, title: string, base: string | null): Promise<SnapshotResult> {
  if (place.where !== 'worktree' || !TASK_REF_ID.test(taskId)) return { snapshot: null, outside: [] };
  const keep = only?.length ? new Set(only.map(pathKeyOf)) : null;
  const dirty = await dirtyPaths(place.path);
  const listed = (d: { path: string; orig?: string }) => !keep || keep.has(pathKeyOf(d.path)) || (!!d.orig && keep.has(pathKeyOf(d.orig)));
  const scoped = dirty.filter(listed);
  const outside = dirty.filter((d) => !listed(d)).map((d) => d.path);
  if (!scoped.length) return { snapshot: null, outside };
  const gitDir = (await git(place.path, ['rev-parse', '--absolute-git-dir'])).trim();
  const index = path.join(gitDir, `myco-review-${taskId}-${randomUUID().slice(0, 8)}.idx`);
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: index };
  try {
    // O HEAD é lido UMA vez: a leitura da árvore, a comparação e o pai do commit são do mesmo commit, mesmo que outra conversa commite na worktree no meio.
    const head = (await git(place.path, ['rev-parse', 'HEAD'])).trim();
    await git(place.path, ['read-tree', head], env);
    const literal = (p: string) => `:(literal)${p}`;
    const names = [...new Set(scoped.flatMap((d) => [d.path, ...(d.orig ? [d.orig] : [])]))];
    await git(place.path, ['add', '-A', '--', ...(keep ? names.map(literal) : ['.', ...NOT_MYCO])], env);
    const tree = (await git(place.path, ['write-tree'], env)).trim();
    if (tree === (await git(place.path, ['rev-parse', `${head}^{tree}`])).trim()) return { snapshot: null, outside };
    const sha = (await git(place.path, ['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', head, '-m', `Snapshot da entrega para revisão: ${title}`], env)).trim();
    const ref = reviewRefOf(taskId);
    await git(place.path, ['update-ref', ref, sha]);
    const mb = base ? (await git(place.path, ['merge-base', base, sha]).catch(() => '')).trim() : '';
    const from = mb || head;
    const specs = keep ? [...new Set([...only!, ...names])].map(literal) : ['.', ...NOT_MYCO];
    const diff = await git(place.path, ['diff', from, sha, '--', ...specs]).catch(() => '');
    return { snapshot: { sha, ref, from, files: scoped.map((d) => d.path), diff: diff.slice(0, REVIEW_DIFF_MAX), truncated: diff.length > REVIEW_DIFF_MAX }, outside };
  } finally {
    // O git que morre no meio (timeout, queda) deixa `<índice>.lock` junto do índice temporário.
    await fs.rm(index, { force: true }).catch(() => {});
    await fs.rm(`${index}.lock`, { force: true }).catch(() => {});
  }
}

/** O ref do snapshot de `taskId` ainda aponta para o commit `sha`? (A conferência do Club quando o revisor diz que não achou a entrega.) */
export async function reviewRefHolds(projectPath: string, taskId: string, sha: string): Promise<boolean> {
  if (!TASK_REF_ID.test(taskId)) return false;
  const at = (await git(projectPath, ['rev-parse', '--verify', '--quiet', `${reviewRefOf(taskId)}^{commit}`]).catch(() => '')).trim();
  return !!at && at === sha;
}

/** O commit `sha` existe no repositório do projeto (os objetos das worktrees são os mesmos)? */
export async function commitExists(projectPath: string, sha: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) return false;
  return git(projectPath, ['cat-file', '-e', `${sha}^{commit}`]).then(() => true, () => false);
}

/** `sha` é um commit desta worktree (ancestral do HEAD dela)? É o "checkpoint válido" da entrega: só então o pedido de revisão dispensa o snapshot (com a worktree limpa). */
export async function checkpointHolds(place: CodePlace, sha: string): Promise<boolean> {
  return !!(await validEnd(place, sha));
}

/** Os snapshots de revisão do repositório: o id da tarefa e o commit para o qual o ref aponta agora. */
export async function reviewRefShas(projectPath: string): Promise<Map<string, string>> {
  const out = await git(projectPath, ['for-each-ref', '--format=%(objectname) %(refname)', REVIEW_REF]).catch(() => '');
  const found = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const [sha, ref] = line.trim().split(' ');
    if (sha && ref?.startsWith(REVIEW_REF)) found.set(ref.slice(REVIEW_REF.length), sha);
  }
  return found;
}

/** Os ids de tarefa que têm snapshot de revisão no repositório. */
export async function listReviewRefs(projectPath: string): Promise<string[]> {
  return [...(await reviewRefShas(projectPath)).keys()];
}

/**
 * Apaga o snapshot de `taskId` (o commit solto some no próximo `gc`). Sem ele, nada a fazer. `onlyIf`: só apaga se o ref ainda aponta para esse commit (o `update-ref -d` confere): um snapshot refeito
 * entre a leitura e a limpeza (card reaberto e revisado de novo) é outro commit e fica.
 */
export async function dropReviewRef(projectPath: string, taskId: string, onlyIf?: string): Promise<void> {
  if (!TASK_REF_ID.test(taskId)) return;
  await git(projectPath, ['update-ref', '-d', reviewRefOf(taskId), ...(onlyIf ? [onlyIf] : [])]).catch(() => {});
}

/** Arquivos que o `git status` pode listar para `codeTouchedSince` conferir um a um: acima disso não há como provar nada e vale "mexeu". */
const TOUCHED_FILES_MAX = 2000;

/**
 * Algo do código foi mexido desde `sinceMs` (epoch ms)? É a prova de "nenhuma edição" do card sem código (ver `TaskService.holdNoCode`), e só `false` prova: vale `true` se algum arquivo
 * que o `git status` lista (alterado, apagado ou novo, fora `.myco/`) foi modificado depois de `sinceMs` (apagado não tem data: conta), se o commit do HEAD é de depois (alguém commitou) ou
 * se não deu para saber (git falhou, lista grande demais). No projeto compartilhado a mexida de outra tarefa também conta: é conservador, nunca acusa quem editou. Sem acesso ao
 * repositório (`place` já veio dele), o chamador não chega aqui.
 */
export async function codeTouchedSince(place: CodePlace, sinceMs: number): Promise<boolean> {
  try {
    // `%ct` é em segundos: o commit do mesmo segundo do início conta como depois.
    const committed = Number((await git(place.path, ['log', '-1', '--format=%ct']).catch(() => '')).trim()) * 1000;
    if (committed + 999 >= sinceMs) return true;
    const root = (await git(place.path, ['rev-parse', '--show-toplevel'])).trim();
    const fields = (await git(place.path, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.', ...NOT_MYCO])).split('\0').filter(Boolean);
    if (fields.length > TOUCHED_FILES_MAX) return true;
    for (let i = 0; i < fields.length; i++) {
      const entry = fields[i]!;
      // Renomeado ou copiado: o nome de origem vem no campo seguinte, sem o código de duas letras.
      if (/[RC]/.test(entry.slice(0, 2))) i++;
      const stat = await fs.lstat(path.join(root, entry.slice(3))).catch(() => null);
      if (!stat || stat.mtimeMs >= sinceMs) return true;
    }
    return false;
  } catch {
    return true;
  }
}

async function isRepo(dir: string): Promise<boolean> {
  return (await git(dir, ['rev-parse', '--is-inside-work-tree']).catch(() => '')).trim() === 'true';
}

function clip(diff: string): { diff: string; truncated: boolean } {
  return diff.length > MAX_DIFF ? { diff: diff.slice(0, MAX_DIFF), truncated: true } : { diff, truncated: false };
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  const raw = await fs.readFile(file, 'utf8').catch(() => null);
  try {
    return raw ? (JSON.parse(raw.replace(/^﻿/, '')) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const firstLine = (s: string) => s.split(/\r?\n/).find((l) => l.trim())?.trim() ?? s;

const GIT_TIMEOUT_MS = 60_000;

/** A falha de um `git`: a mensagem traz a saída dele (ou, sem saída, por que acabou: tempo-limite, sinal, código), nunca só a linha de comando do Node. `exitCode` é o do git; `killed`, que o tempo-limite o encerrou. */
class GitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly killed: boolean,
    readonly stdout = '',
  ) {
    super(message);
  }
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { env: { ...cleanEnv(), ...env }, windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
      const out = (stderr || stdout || '').trim();
      const exitCode = typeof e.code === 'number' ? e.code : null;
      // O Node só devolve "Command failed: <comando>" quando o git morreu sem escrever nada: dizer por que (o tempo-limite perde a mescla no meio, antes do conflito chegar ao índice).
      const why = e.killed ? `git passou de ${Math.round(timeoutMs / 1000)} s e foi encerrado` : e.signal ? `git encerrado pelo sinal ${e.signal}` : !out && exitCode !== null ? `git saiu com código ${exitCode} sem mensagem` : '';
      reject(new GitError(why ? (out ? `${why}: ${out}` : why) : out || err.message, exitCode, Boolean(e.killed), stdout));
    });
  });
}

/** A linha que diz o que o git reclamou: a primeira de erro (`CONFLICT`, `error:`, `fatal:`), senão a primeira com texto. A primeira cega de uma mescla é "Auto-merging <arquivo>", que não diz nada. */
const gitReason = (err: unknown): string => {
  const text = err instanceof Error ? err.message : String(err);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /^(CONFLICT|error|fatal|git passou|git encerrado|git saiu)\b/i.test(l)) ?? lines[0] ?? text;
};
