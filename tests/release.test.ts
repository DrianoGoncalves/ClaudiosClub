import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CiStatus } from '../shared/ci';
import type { StaffProfile, Task, TestRun } from '../shared/model';
import { expandScope, hasTasksBlock, nextVersion, parseReleaseBody, releaseBody, releaseProgress, tasksFromSubjects, type ReleaseMode } from '../shared/release';
import { gitDefault } from '../server/autoCommit';
import { ReleaseError, ReleaseService, type ReleaseDeps } from '../server/release';
import { installOwnership, NotOwnerError, ownsProject, ProjectOwnership } from '../server/projectOwner';
import { tempDirs } from './support/tmp';

// Versão com escopo: o dono escolhe as tarefas, as de fora esperam, a versão se prepara sozinha (testes, número, commit local) e publicar e criar a tag são
// botões dele. O histórico vem das tags. Aqui o git e o gh são falsos: o que importa é o que o serviço pede a eles e o que ele grava.

const tmp = tempDirs();

const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({ id, title: `Tarefa ${id}`, status, staffId: 'ana-1', blockedBy: [], ...extra }) as Task;

describe('contas da versão (shared/release.ts)', () => {
  it('o número: a próxima correção depois da maior tag ou do package.json; sem nada, 0.1.0', () => {
    expect(nextVersion(['v1.5.1', 'v1.5.0', '1.5.0', 'v1.4.9', 'lixo'])).toBe('1.5.2');
    expect(nextVersion(['v1.10.0', 'v1.9.3'])).toBe('1.10.1');
    expect(nextVersion([])).toBe('0.1.0');
  });

  it('o número por funcionalidade (minor) sobe a versão e zera a correção; por correção (patch), a de sempre', () => {
    expect(nextVersion(['v1.5.2', '1.5.0'], 'minor')).toBe('1.6.0');
    expect(nextVersion(['v1.5.2', '1.5.0'], 'patch')).toBe('1.5.3');
    expect(nextVersion([], 'minor')).toBe('0.1.0');
  });

  it('o escopo puxa as bloqueadoras abertas em cadeia; pronta e cancelada não entram', () => {
    const tasks = [
      task('t-aaaa01', 'todo', { blockedBy: ['t-bbbb02', 't-done03', 't-canc04'] }),
      task('t-bbbb02', 'review', { blockedBy: ['t-cccc05'] }),
      task('t-done03', 'done'),
      task('t-canc04', 'cancelled'),
      task('t-cccc05', 'waiting'),
    ];
    expect(expandScope(tasks, ['t-aaaa01'])).toEqual(['t-aaaa01', 't-bbbb02', 't-cccc05']);
  });

  it('o progresso: cancelada sai da conta, travada por cancelada impede, pronta conta; só fica pronta com tudo feito', () => {
    const st = { taskIds: ['t-aaaa01', 't-bbbb02', 't-cccc03'] };
    const p = releaseProgress([task('t-aaaa01', 'done'), task('t-bbbb02', 'cancelled'), task('t-cccc03', 'doing', { reworkRounds: 2 })], st);
    expect(p).toMatchObject({ done: 1, total: 2, ready: false });
    expect(p.tasks.map((x) => x.state)).toEqual(['done', 'cancelled', 'pending']);
    expect(p.tasks[2]!.rejections).toBe(2);
    const stuck = releaseProgress([task('t-aaaa01', 'done'), task('t-bbbb02', 'cancelled'), task('t-cccc03', 'todo', { blockedBy: ['t-bbbb02'] })], st);
    expect(stuck.tasks[2]!.state).toBe('stuck');
    expect(stuck.ready).toBe(false);
    expect(releaseProgress([task('t-aaaa01', 'done'), task('t-bbbb02', 'cancelled'), task('t-cccc03', 'done')], st).ready).toBe(true);
  });

  it('o corpo da tag leva o resumo e as tarefas, e o histórico lê de volta', () => {
    const body = releaseBody('Versão 1.5.2', [{ id: 't-aaaa01', title: 'Tela  nova\n de versão' }]);
    expect(body).toBe('Versão 1.5.2\n\nTarefas:\n- t-aaaa01 Tela nova de versão');
    expect(parseReleaseBody(body)).toEqual({ summary: 'Versão 1.5.2', tasks: [{ id: 't-aaaa01', title: 'Tela nova de versão' }] });
    expect(parseReleaseBody('notas antigas\nsem tarefas')).toEqual({ summary: 'notas antigas\nsem tarefas', tasks: [] });
  });

  it('o bloco "Tarefas:": o cabeçalho ou uma linha de tarefa bastam; resumo solto não é bloco', () => {
    expect(hasTasksBlock(releaseBody('x', [{ id: 't-aaaa01', title: 'A' }]))).toBe(true);
    expect(hasTasksBlock('resumo\n\nTarefas:\n')).toBe(true);
    expect(hasTasksBlock('- t-aaaa01 A')).toBe(true);
    expect(hasTasksBlock('Versão 1.6.2\n\nnotas sobre Tarefas: várias')).toBe(false);
    expect(hasTasksBlock('')).toBe(false);
  });

  it('os cards dos títulos dos commits: "(t-xxxxxx)", id repetido uma vez, título do quadro ou o do commit sem o id', () => {
    const subjects = ['Linux: navegador limpo (t-2cb3b6)', 'Merge pull request #84 from x/y', 'Cofre (t-60f77a)', 'Ajuste do navegador (t-2cb3b6)', 'Dois cards (t-aaaa01) (t-bbbb02)', 'Sem id t-cccc03', '(t-dddd04)'];
    expect(tasksFromSubjects(subjects)).toEqual([
      { id: 't-2cb3b6', title: 'Linux: navegador limpo' },
      { id: 't-60f77a', title: 'Cofre' },
      { id: 't-aaaa01', title: 'Dois cards' },
      { id: 't-bbbb02', title: 'Dois cards' },
      { id: 't-dddd04', title: 't-dddd04' },
    ]);
    expect(tasksFromSubjects(subjects, (id) => (id === 't-2cb3b6' ? 'Navegador  limpo\nno Linux' : undefined))[0]).toEqual({ id: 't-2cb3b6', title: 'Navegador limpo no Linux' });
  });
});

/** As fichas: com a permissão e autonomia auto; com a permissão e "aceitar edições"; sem a permissão. */
const PROFILES: Record<string, Partial<StaffProfile>> = {
  'gio-1': { id: 'gio-1', name: 'Giovana', autonomy: 'auto', canRelease: true },
  'edi-1': { id: 'edi-1', name: 'Edi', autonomy: 'acceptEdits', canRelease: true },
  'off-1': { id: 'off-1', name: 'Otto', autonomy: 'auto', canRelease: false },
};
const as = (staffId: string, projectId = 'p') => ({ staffId, projectId });

const PREPARED_SHA = 'a'.repeat(40);
const MERGE_SHA = '9'.repeat(40);
const DEFAULT_REFS = [
  ['v1.5.2', '2026-11-23T10:00:00-03:00', 'b'.repeat(40), 'c'.repeat(40), 'Versão 1.5.2', releaseBody('PR: x', [{ id: 't-aaaa01', title: 'A' }])],
  ['v1.5.1', '2026-11-19T10:00:00-03:00', 'd'.repeat(40), 'e'.repeat(40), "Claudio's Club v1.5.1", 'notas'],
  ['nao-semver', '2026-11-01T10:00:00-03:00', '1'.repeat(40), '', 'x', ''],
];

/** Um projeto numa pasta temporária, com as tarefas na memória e o git e o gh falsos que anotam cada chamada. */
async function setup(
  opts: { tasks?: Task[]; tests?: TestRun | null; typecheck?: TestRun | null; tags?: string[]; merged?: boolean; changed?: string; ci?: CiStatus['state']; refs?: string[][]; log?: string; waiting?: (t: Task) => string | null } = {},
) {
  const dir = await tmp('myco-release-');
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.5.0' }, null, 2) + '\n');
  await fs.writeFile(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'x', version: '1.5.0', packages: { '': { name: 'x', version: '1.5.0' } } }, null, 2) + '\n');
  const h = {
    tasks: opts.tasks ?? [task('t-aaaa01', 'todo', { blockedBy: ['t-bbbb02'] }), task('t-bbbb02', 'doing'), task('t-out003', 'todo')],
    git: [] as string[][],
    gh: [] as string[][],
    created: [] as unknown[],
    started: [] as string[],
    lifted: [] as string[],
    tests: 0,
    proofFiles: [] as Array<string[] | null>,
    mode: 'manual' as ReleaseMode,
  };
  const tags = new Set(opts.tags ?? []);
  const git: ReleaseDeps['tools']['git'] = async (_cwd, args) => {
    h.git.push(args);
    const [cmd] = args;
    if (cmd === 'rev-parse' && args.includes('--verify')) {
      const ref = args.at(-1)!;
      if (tags.has(ref.replace(/^refs\/tags\//, '').replace(/\^\{commit\}$/, ''))) return 'f'.repeat(40);
      throw new Error('não existe');
    }
    if (cmd === 'rev-parse' && args[1] === 'HEAD') return 'a'.repeat(40) + '\n';
    if (cmd === 'rev-parse' && args[1] === '--abbrev-ref') return 'release/1.5.0\n';
    if (cmd === 'status') return '';
    if (cmd === 'remote') return 'https://github.com/dono/club.git\n';
    if (cmd === 'config') return '';
    if (cmd === 'symbolic-ref') return 'origin/main\n';
    if (cmd === 'describe') return 'v1.5.0\n';
    if (cmd === 'diff') return opts.changed ?? 'server/release.ts\nclient/src/x.tsx\nREADME.md\n';
    if (cmd === 'show') return JSON.stringify({ name: 'x', version: '1.5.0' });
    if (cmd === 'log') return opts.log ?? '';
    if (cmd === 'for-each-ref')
      return (opts.refs ?? DEFAULT_REFS)
        .map((r) => `\n${r.join('\0')}\x1e`)
        .join('');
    return '';
  };
  const gh: ReleaseDeps['tools']['gh'] = async (args) => {
    h.gh.push(args);
    if (args[1] === 'create') return 'https://github.com/dono/club/pull/99\n';
    if (args[1] === 'view') return JSON.stringify(opts.merged === false ? { state: 'OPEN', mergeCommit: null } : { state: 'MERGED', mergeCommit: { oid: '9'.repeat(40) } });
    return '';
  };
  const stateDir = await tmp('myco-releases-');
  const deps: ReleaseDeps = {
    stateDir,
    publishMode: async () => h.mode,
    projectPath: async (id) => (id === 'p' ? dir : null),
    projectIds: async () => ['p'],
    readTasks: async () => h.tasks,
    createTask: async (_p, body) => {
      h.created.push(body);
      const id = 't-docs09';
      h.tasks = [...h.tasks, task(id, 'waiting', { title: body.title, staffId: body.staffId })];
      return { id };
    },
    startTask: async (_p, id) => {
      h.started.push(id);
      h.tasks = h.tasks.map((x) => (x.id === id ? { ...x, status: 'todo', queuedAt: 'agora' } : x));
    },
    readProfile: async (_p, id) => (PROFILES[id] as StaffProfile) ?? null,
    runProof: async (_dir, files) => {
      h.tests++;
      h.proofFiles.push(files);
      const ok = (command: string) => ({ command, ok: true, output: 'ok', ms: 1, at: '' }) as TestRun;
      return { typecheck: opts.typecheck === undefined ? ok('npm run typecheck') : opts.typecheck, tests: opts.tests === undefined ? ok('vitest related') : opts.tests };
    },
    tools: { git, gh },
    onScopeLifted: (id) => h.lifted.push(id),
    ...(opts.ci && { ci: async (_p: string, sha: string) => ({ state: opts.ci!, sha, checks: [], checkedAt: '', reason: 'sem rede' }) }),
    ...(opts.waiting && { waitingOf: opts.waiting }),
    log: () => {},
    now: () => new Date('2026-11-23T12:00:00.000Z'),
  };
  const svc = new ReleaseService(deps);
  const set = (id: string, status: Task['status']) => (h.tasks = h.tasks.map((x) => (x.id === id ? { ...x, status } : x)));
  const file = path.join(stateDir, 'p.json');
  /** O dono muda o portão `publish` da política de fluxo (a rota avisa o serviço). */
  const setMode = async (m: ReleaseMode) => {
    h.mode = m;
    await svc.publishModeChanged('p', m);
  };
  return { svc, deps, h, dir, set, file, setMode };
}

async function setupMerge(mode: ReleaseMode) {
  const c = await setup();
  await c.setMode(mode);
  await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
  c.set('t-bbbb02', 'done');
  await c.svc.prepare('p', {}, true);
  await c.svc.settled('p');
  await c.svc.publish('p', true);
  const repo = { full_name: 'dono/club' };
  const remote = {
    pr: {
      number: 99, state: 'open', merged: false, mergeable: true as boolean | null,
      merge_commit_sha: null as string | null, auto_merge: null as object | null, draft: false,
      base: { ref: 'main', repo }, head: { ref: 'release/1.5.2', repo, sha: PREPARED_SHA },
    },
    runs: [{ id: 82, run_number: 2, run_attempt: 3, head_sha: PREPARED_SHA, event: 'pull_request', status: 'completed', pull_requests: [{ number: 99 }] }],
    jobs: [{ name: 'test', status: 'completed', conclusion: 'success' as string | null }],
    rules: [] as Array<{ type: string }>,
    merge: (): void => { markMerged(); },
    read: (): string => JSON.stringify(remote.pr),
    check: () => {},
  };
  const markMerged = () => { Object.assign(remote.pr, { merged: true, state: 'closed', merge_commit_sha: MERGE_SHA }); };
  const gh = c.deps.tools.gh;
  c.deps.tools.gh = async (args, input) => {
    if (args[0] === 'api') {
      c.h.gh.push(args);
      const endpoint = args.at(-1)!;
      if (endpoint.endsWith('/pulls/99')) return remote.read();
      if (endpoint.includes('/rules/branches/main?')) return JSON.stringify([remote.rules]);
      if (endpoint.includes(`/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${PREPARED_SHA}`)) {
        return JSON.stringify({ total_count: remote.runs.length, workflow_runs: remote.runs });
      }
      if (endpoint.endsWith('/actions/runs/82/attempts/3/jobs?per_page=100')) {
        remote.check();
        return JSON.stringify({ total_count: remote.jobs.length, jobs: remote.jobs });
      }
      throw new Error(`consulta inesperada: ${endpoint}`);
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      c.h.gh.push(args);
      remote.merge();
      return '';
    }
    return gh(args, input);
  };
  const request = async () => (await c.svc.merge('p', as('gio-1')))!.release!.mergeRequest!;
  const inbox = () => c.svc.inboxItems(['p'], () => 'Club');
  const commands = () => c.h.gh.filter((args) => args[0] === 'pr' && args[1] === 'merge');
  return { ...c, remote, markMerged, request, inbox, commands };
}

describe('mescla do PR da versão', () => {
  it('staff-pr pede, aparece na caixa e o dono aprova uma vez pelo id; a tag ainda pede outro ok', async () => {
    const c = await setupMerge('staff-pr');
    const request = await c.request();
    const body = { requestId: request.id };
    expect(request).toMatchObject({ version: '1.5.2', sha: PREPARED_SHA, by: { staffId: 'gio-1' } });
    expect(await c.request()).toEqual(request);
    expect(await c.inbox()).toContainEqual(expect.objectContaining({ id: `routine:release:p:merge-request:${request.id}`, kind: 'routine' }));
    expect(c.commands()).toEqual([]);
    for (const decision of ['approve', 'decline'] as const) {
      await expect(c.svc.decideMerge('p', false, body, decision)).rejects.toMatchObject({ status: 403 });
    }
    const [approved, repeated] = await Promise.all([c.svc.decideMerge('p', true, body, 'approve'), c.svc.decideMerge('p', true, body, 'approve')]);
    expect(approved?.release?.mergeRequest).toBeNull();
    expect(repeated?.release).toEqual(approved?.release);
    expect(approved?.release?.mergeLog.at(-1)).toMatchObject({ action: 'merged', by: null, detail: expect.stringMatching(new RegExp(`${MERGE_SHA}.*Giovana.*aprovada por você`)) });
    expect(await c.inbox()).not.toContainEqual(expect.objectContaining({ id: `routine:release:p:merge-request:${request.id}` }));
    await expect(c.svc.decideMerge('p', true, body, 'decline')).rejects.toMatchObject({ status: 409 });
    expect(c.commands()).toHaveLength(1);
    const tag = await c.svc.tag('p', false, as('gio-1'));
    expect(tag?.release?.tagRequest?.by.staffId).toBe('gio-1');
    expect(c.h.git.some((args) => args[0] === 'tag')).toBe(false);
    await c.svc.tag('p', true);
    const restarted = new ReleaseService(c.deps);
    expect((await restarted.decideMerge('p', true, body, 'approve'))?.release).toBeNull();
    expect(c.commands()).toHaveLength(1);
  });

  it('recusa repetida preserva um novo pedido e aprovação do id antigo falha', async () => {
    const c = await setupMerge('staff-pr');
    const body = { requestId: (await c.request()).id };
    expect((await c.svc.decideMerge('p', true, body, 'decline'))?.release?.mergeRequest).toBeNull();
    expect(await c.inbox()).not.toContainEqual(expect.objectContaining({ id: `routine:release:p:merge-request:${body.requestId}` }));
    const next = await c.request();
    expect(next.id).not.toBe(body.requestId);
    expect((await c.svc.decideMerge('p', true, body, 'decline'))?.release?.mergeRequest).toEqual(next);
    await expect(c.svc.decideMerge('p', true, body, 'approve')).rejects.toMatchObject({ status: 409 });
    expect(c.commands()).toEqual([]);
  });

  it('staff-all mescla com argumentos fixos e avisa o dono', async () => {
    const c = await setupMerge('staff-all');
    const result = await c.svc.merge('p', as('gio-1'));
    expect(result?.release?.mergeLog.at(-1)).toMatchObject({ action: 'merged', by: { staffId: 'gio-1' }, detail: expect.stringContaining(MERGE_SHA) });
    expect(c.commands()).toEqual([['pr', 'merge', '99', '-R', 'github.com/dono/club', '--merge', '--match-head-commit', PREPARED_SHA]]);
    expect(await c.inbox()).toContainEqual(expect.objectContaining({ summary: expect.stringMatching(/mesclado em main, executada por Giovana/) }));
  });

  it('recusa manual, conversa de outro projeto, ficha sem permissão e autonomia insuficiente', async () => {
    const c = await setupMerge('manual');
    await expect(c.svc.merge('p', as('gio-1'))).rejects.toThrow(/publicação manual/);
    await c.setMode('staff-all');
    await expect(c.svc.merge('p', as('gio-1', 'outro'))).rejects.toThrow(/token da conversa/);
    await expect(c.svc.merge('p', as('off-1'))).rejects.toThrow(/não tem a permissão/);
    await expect(c.svc.merge('p', as('edi-1'))).rejects.toThrow(/autonomia auto/);
    expect(c.commands()).toEqual([]);
  });

  it.each([
    ['origem do PR', (r) => { r.pr.head.ref = 'outra'; }, /release\/1\.5\.2 para main/],
    ['destino do PR', (r) => { r.pr.base.ref = 'master'; }, /para main/],
    ['repositório do head', (r) => { r.pr.head.repo = { full_name: 'outro/club' }; }, /repositório do projeto/],
    ['head alterado', (r) => { r.pr.head.sha = 'c'.repeat(40); }, /SHA preparado/],
    ['conflito', (r) => { r.pr.mergeable = false; }, /conflito/],
    ['estado de conflito desconhecido', (r) => { r.pr.mergeable = null; }, /ainda não confirmou/],
    ['PR fechado', (r) => { r.pr.state = 'closed'; }, /já está fechado/],
    ['PR já mesclado', (r) => { r.merge(); }, /já foi mesclado/],
    ['fila que escolhe o método de mescla', (r) => { r.rules = [{ type: 'merge_queue' }]; }, /fila de mescla/],
    ['CI pendente', (r) => { r.runs[0]!.status = 'in_progress'; r.jobs = []; }, /pendente/],
    ['job ausente', (r) => { r.jobs = []; }, /job test ausente/],
    ['CI de outro PR', (r) => { r.runs[0]!.pull_requests[0]!.number = 100; }, /job test ausente/],
    ['job neutro', (r) => { r.jobs[0]!.conclusion = 'neutral'; }, /neutral/],
    ['job pulado', (r) => { r.jobs[0]!.conclusion = 'skipped'; }, /skipped/],
    ['job falhou', (r) => { r.jobs[0]!.conclusion = 'failure'; }, /failure/],
    ['job pendente', (r) => { r.jobs[0]!.status = 'queued'; r.jobs[0]!.conclusion = null; }, /queued/],
    ['falha na leitura de CI', (r) => { r.check = () => { throw new Error('sem acesso'); }; }, /não consegui confirmar o job test/],
  ] as Array<[string, (r: Awaited<ReturnType<typeof setupMerge>>['remote']) => void, RegExp]>)('recusa %s', async (_case, change, reason) => {
    const c = await setupMerge('staff-all');
    change(c.remote);
    await expect(c.svc.merge('p', as('gio-1'))).rejects.toThrow(reason);
    expect(c.commands()).toEqual([]);
  });

  it('revalida autorização quando o portão ou a ficha muda durante a consulta do GitHub', async () => {
    const c = await setupMerge('staff-all');
    c.remote.check = () => { c.h.mode = 'staff-pr'; };
    await expect(c.svc.merge('p', as('gio-1'))).rejects.toMatchObject({ status: 403 });
    const { id } = await c.request();
    c.remote.check = () => { c.deps.readProfile = async () => null; };
    await expect(c.svc.decideMerge('p', true, { requestId: id }, 'approve')).rejects.toThrow(/não tem a permissão/);
    expect(c.commands()).toEqual([]);
  });

  it('invalida o pedido quando o head remoto muda durante a checagem do CI', async () => {
    const c = await setupMerge('staff-pr');
    const { id } = await c.request();
    c.remote.check = () => { c.remote.pr.head.sha = 'c'.repeat(40); };
    await expect(c.svc.decideMerge('p', true, { requestId: id }, 'approve')).rejects.toThrow(/SHA preparado/);
    expect((await c.svc.state('p'))?.mergeRequest).toBeNull();
    expect(c.commands()).toEqual([]);
  });

  it('reconcilia timeout que mesclou mesmo após reiniciar e não repete o comando', async () => {
    const c = await setupMerge('staff-pr');
    const body = { requestId: (await c.request()).id };
    c.remote.merge = () => {
      c.markMerged();
      c.remote.read = () => { throw new Error('sem acesso'); };
      throw new Error('timeout');
    };
    await expect(c.svc.decideMerge('p', true, body, 'approve')).rejects.toMatchObject({ status: 409 });
    c.remote.read = () => JSON.stringify(c.remote.pr);
    const restarted = new ReleaseService(c.deps);
    const recovered = await restarted.decideMerge('p', true, body, 'approve');
    expect(recovered?.release?.mergeRequest).toBeNull();
    expect(recovered?.release?.mergeLog.at(-1)?.detail).toContain(MERGE_SHA);
    expect(c.commands()).toHaveLength(1);
  });

  it('depois de falha com PR aberto, uma nova tentativa consulta o PR antes de executar', async () => {
    const c = await setupMerge('staff-all');
    c.remote.merge = () => { throw new Error('comando falhou'); };
    await expect(c.svc.merge('p', as('gio-1'))).rejects.toThrow(/comando falhou/);
    const calls = c.h.gh.length;
    c.remote.merge = c.markMerged;
    await c.svc.merge('p', as('gio-1'));
    expect(c.h.gh[calls]?.at(-1)).toBe('repos/dono/club/pulls/99');
    expect(c.commands()).toHaveLength(2);
  });

  it('voltar a manual limpa o pedido da versão e da caixa', async () => {
    const c = await setupMerge('staff-pr');
    const { id } = await c.request();
    await c.setMode('manual');
    expect((await c.svc.state('p'))?.mergeRequest).toBeNull();
    expect(await c.inbox()).not.toContainEqual(expect.objectContaining({ id: `routine:release:p:merge-request:${id}` }));
    await c.setMode('staff-pr');
    await expect(c.svc.decideMerge('p', true, { requestId: id }, 'approve')).rejects.toMatchObject({ status: 409 });
    expect(c.commands()).toEqual([]);
  });

  it.each(['version', 'sha', 'pr'] as const)('invalida o pedido quando muda %s', async (field) => {
    const c = await setupMerge('staff-pr');
    const { id } = await c.request();
    const json = JSON.parse(await fs.readFile(c.file, 'utf8'));
    if (field === 'version') json.release.version = '1.5.3';
    if (field === 'sha') json.release.prepared.sha = 'c'.repeat(40);
    if (field === 'pr') json.release.published.pr = 'https://github.com/dono/club/pull/100';
    await fs.writeFile(c.file, JSON.stringify(json));
    const restarted = new ReleaseService(c.deps);
    expect((await restarted.state('p'))?.mergeRequest).toBeNull();
    expect(await restarted.inboxItems(['p'], () => 'Club')).not.toContainEqual(expect.objectContaining({ id: `routine:release:p:merge-request:${id}` }));
    await expect(restarted.decideMerge('p', true, { requestId: id }, 'approve')).rejects.toMatchObject({ status: 409 });
    expect(c.commands()).toEqual([]);
  });
});

describe('ReleaseService', () => {
  it('abrir: só pela tela, número livre, só pendentes; puxa a bloqueadora, cria o card de manual em Aguardar e grava', async () => {
    const c = await setup({ tags: ['v1.5.1'] });
    await expect(c.svc.open('p', { version: '1.5.2', taskIds: ['t-aaaa01'] }, false)).rejects.toMatchObject({ status: 403 });
    await expect(c.svc.open('p', { version: '1.5.1', taskIds: ['t-aaaa01'] }, true)).rejects.toThrow(/já existe/);
    await expect(c.svc.open('p', { version: 'um', taskIds: ['t-aaaa01'] }, true)).rejects.toMatchObject({ status: 400 });
    c.set('t-out003', 'done');
    await expect(c.svc.open('p', { version: '1.5.2', taskIds: ['t-out003'] }, true)).rejects.toThrow(/pendente/);
    const v = (await c.svc.open('p', { version: '1.5.2', taskIds: ['t-aaaa01'], docsStaffId: 'luana-1' }, true))!;
    expect(v.release).toMatchObject({ version: '1.5.2', taskIds: ['t-aaaa01', 't-bbbb02', 't-docs09'], docsTaskId: 't-docs09', prepared: null });
    expect(c.h.created).toEqual([expect.objectContaining({ title: 'Manual e doc da versão 1.5.2', staffId: 'luana-1', start: false })]);
    expect(v).toMatchObject({ done: 0, total: 3, ready: false });
    expect([...(await c.svc.scope('p'))!.ids]).toEqual(['t-aaaa01', 't-bbbb02', 't-docs09']);
    // Gravado: outra instância (o reinício) lê o mesmo.
    const again = new ReleaseService(c.deps);
    expect((await again.state('p'))?.taskIds).toEqual(['t-aaaa01', 't-bbbb02', 't-docs09']);
    await expect(c.svc.open('p', { version: '1.5.3', taskIds: ['t-aaaa01'] }, true)).rejects.toThrow(/já há uma versão aberta/);
  });

  it('mudar o escopo: tirar a bloqueadora de quem ainda anda é recusado; pôr puxa as dependências', async () => {
    const c = await setup({ tasks: [task('t-aaaa01', 'todo', { blockedBy: ['t-bbbb02'] }), task('t-bbbb02', 'doing'), task('t-cccc03', 'todo', { blockedBy: ['t-dddd04'] }), task('t-dddd04', 'todo')] });
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-aaaa01'] }, true);
    await expect(c.svc.changeScope('p', { remove: ['t-bbbb02'] }, true)).rejects.toThrow(/depende de t-bbbb02/);
    const v = (await c.svc.changeScope('p', { add: ['t-cccc03'], remove: [] }, true))!;
    expect(v.release!.taskIds).toEqual(['t-aaaa01', 't-bbbb02', 't-cccc03', 't-dddd04']);
    const w = (await c.svc.changeScope('p', { remove: ['t-aaaa01', 't-bbbb02'] }, true))!;
    expect(w.release!.taskIds).toEqual(['t-cccc03', 't-dddd04']);
  });

  it('preparar: só com tudo pronto; roda os testes, sobe o número no package.json e no lock e faz o commit só deles; a trava sai', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-aaaa01'] }, true);
    await expect(c.svc.prepare('p', {}, true)).rejects.toThrow(/faltam 2 de 2/);
    c.set('t-aaaa01', 'done');
    c.set('t-bbbb02', 'done');
    // Por trás: a resposta volta na hora com `preparing`, e a tela acompanha pela leitura.
    expect((await c.svc.prepare('p', {}, true))!.preparing).toBe(true);
    await c.svc.settled('p');
    const v = (await c.svc.view('p'))!;
    expect(v.preparing).toBe(false);
    expect(c.h.tests).toBe(1);
    expect(JSON.parse(await fs.readFile(path.join(c.dir, 'package.json'), 'utf8')).version).toBe('1.5.2');
    const lock = JSON.parse(await fs.readFile(path.join(c.dir, 'package-lock.json'), 'utf8'));
    expect([lock.version, lock.packages[''].version]).toEqual(['1.5.2', '1.5.2']);
    const commit = c.h.git.find((a) => a[0] === 'commit')!;
    expect(commit.slice(0, 4)).toEqual(['commit', '--only', '--allow-empty', '-m']);
    expect(commit).toContain('Versão 1.5.2');
    expect(commit.slice(-3)).toEqual(['--', 'package.json', 'package-lock.json']);
    expect(commit.find((x) => x.includes('- t-aaaa01 Tarefa t-aaaa01'))).toBeTruthy();
    // As provas: tipos e só os testes relacionados aos arquivos de código mudados desde a última tag (o README fica de fora).
    expect(c.h.proofFiles).toEqual([['server/release.ts', 'client/src/x.tsx']]);
    expect(c.h.git.find((a) => a[0] === 'diff')).toEqual(['diff', '--name-only', '--diff-filter=d', 'v1.5.0..HEAD']);
    expect(v.release!.prepared).toEqual({ at: '2026-11-23T12:00:00.000Z', sha: 'a'.repeat(40), branch: 'release/1.5.0', proof: { typecheck: 'ok', tests: 'ok', related: 2 } });
    expect(v.release!.log.map((e) => e.action)).toEqual(['opened', 'prepared']);
    expect(await c.svc.scope('p')).toBeNull();
    expect(c.h.lifted).toEqual(['p']);
    await expect(c.svc.changeScope('p', { add: ['t-out003'] }, true)).rejects.toThrow(/já foi preparada/);
  });

  it('testes vermelhos: nada é commitado, a falha fica gravada e a rotina não tenta de novo; "sem os testes" passa', async () => {
    const c = await setup({ tests: { command: 'npm test', ok: false, output: 'FAIL x.test.ts', ms: 1, at: '' } as TestRun });
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.sweep();
    await c.svc.settled('p');
    const st = (await c.svc.state('p'))!;
    expect(st.prepareError).toMatchObject({ message: 'os testes falharam: nada foi commitado', testsOutput: 'FAIL x.test.ts' });
    expect(c.h.git.some((a) => a[0] === 'commit')).toBe(false);
    await c.svc.sweep();
    await c.svc.settled('p');
    expect(c.h.tests).toBe(1);
    await c.svc.prepare('p', { skipTests: true }, true);
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.prepared).not.toBeNull();
    expect(c.h.tests).toBe(1);
  });

  it('package.json mexido sem commit: recusa antes dos testes; erro imprevisto (disco, git) também fica gravado', async () => {
    const c = await setup();
    const git = c.deps.tools.git;
    c.deps.tools.git = async (cwd, args, o) => (args[0] === 'status' ? ' M package.json\n' : git(cwd, args, o));
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.prepareError?.message).toMatch(/package.json e package-lock.json tem mudança/);
    expect(c.h.tests).toBe(0);
    // Imprevisto: o package.json não é JSON.
    c.deps.tools.git = git;
    await fs.writeFile(path.join(c.dir, 'package.json'), '{ quebrado');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!).toMatchObject({ prepared: null, prepareError: { message: expect.stringMatching(/^a preparação falhou: /) } });
  });

  it('a rotina: o card de manual entra na fila quando as outras ficam prontas; com ele pronto, prepara sozinha', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'], docsStaffId: 'luana-1' }, true);
    await c.svc.sweep();
    expect(c.h.started).toEqual([]);
    c.set('t-bbbb02', 'done');
    await c.svc.sweep();
    expect(c.h.started).toEqual(['t-docs09']);
    expect((await c.svc.state('p'))!.prepared).toBeNull();
    c.set('t-docs09', 'done');
    await c.svc.sweep();
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.prepared?.sha).toBe('a'.repeat(40));
  });

  it('posse do projeto (t-f50944): a rotina de uma versão aberta num projeto de outro servidor não põe card na fila nem prepara; no dono, sim', async () => {
    const c = await setup();
    const alive = new Set([8101, 8102]);
    const mk = (home: string, pid: number) => {
      const o = new ProjectOwnership({ home: path.join(c.dir, '..', `home-${home}`), defaultHome: path.join(c.dir, '..', 'home-main'), pid, isAlive: (p) => alive.has(p), log: () => {} });
      o.open();
      return o;
    };
    const main = mk('main', 8101);
    const teste = mk('teste', 8102);
    try {
      await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'], docsStaffId: 'luana-1' }, true);
      c.set('t-bbbb02', 'done');
      expect((await main.claim(c.dir)).owner).toBe(true); // o principal registrou o projeto
      c.deps.owns = async () => ownsProject(c.dir);
      const before = await fs.readFile(c.file, 'utf8');
      const gitBefore = c.h.git.length;

      installOwnership(teste);
      await c.svc.sweep();
      expect(c.h.started).toEqual([]);
      expect(c.h.git).toHaveLength(gitBefore);
      expect(c.h.tests).toBe(0);
      expect(await fs.readFile(c.file, 'utf8')).toBe(before);
      // gravar o estado da versão também é do dono (a rota já recusa antes, com 423)
      await expect(c.svc.changeScope('p', { add: ['t-out003'] }, true)).rejects.toBeInstanceOf(NotOwnerError);
      expect(await fs.readFile(c.file, 'utf8')).toBe(before);

      installOwnership(main);
      await c.svc.sweep();
      expect(c.h.started).toEqual(['t-docs09']);
    } finally {
      installOwnership(null);
      main.releaseSync();
      teste.releaseSync();
    }
  });

  it('publicar: push do commit da versão para release/<versão> (sem force, sem tags) e o PR para a branch padrão; tag depois da mescla fecha a versão', async () => {
    const c = await setup({ merged: false });
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    await expect(c.svc.publish('p', true)).rejects.toThrow(/ainda não foi preparada/);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await expect(c.svc.publish('p', false)).rejects.toMatchObject({ status: 403 });
    const v = (await c.svc.publish('p', true))!;
    const push = c.h.git.find((a) => a[0] === 'push')!;
    expect(push).toEqual(['push', '--no-verify', '--no-recurse-submodules', '--no-follow-tags', 'origin', `${'a'.repeat(40)}:refs/heads/release/1.5.2`]);
    expect(c.h.gh[0]!.slice(0, 6)).toEqual(['pr', 'create', '-R', 'github.com/dono/club', '--head=release/1.5.2', '--base=main']);
    expect(v.release!.published).toMatchObject({ branch: 'release/1.5.2', pr: 'https://github.com/dono/club/pull/99' });
    // PR ainda aberto: a tag espera.
    await expect(c.svc.tag('p', true)).rejects.toThrow(/ainda não foi mesclado/);
  });

  it('tag: no commit da mescla do PR, anotada com as tarefas, e o push dela; a versão fecha e o histórico a mostra', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await c.svc.publish('p', true);
    const v = (await c.svc.tag('p', true))!;
    const tag = c.h.git.find((a) => a[0] === 'tag')!;
    expect(tag).toEqual(['tag', '-a', 'v1.5.2', '9'.repeat(40), '-F', '-']);
    expect(c.h.git.find((a) => a[0] === 'fetch')).toEqual(['fetch', '--no-tags', 'origin', 'main']);
    expect(c.h.git.filter((a) => a[0] === 'push').at(-1)).toEqual(['push', '--no-verify', 'origin', 'refs/tags/v1.5.2']);
    expect(v.release).toBeNull();
    // A versão fechou; o arquivo (fora do projeto) fica só com o aviso da publicação para a caixa.
    expect(JSON.parse(await fs.readFile(c.file, 'utf8'))).toMatchObject({ release: null, notices: expect.arrayContaining([expect.objectContaining({ text: expect.stringMatching(/tag v1\.5\.2 enviada/) })]) });
    await expect(fs.access(path.join(c.dir, '.myco', 'release.json'))).rejects.toThrow();
    const hist = (await c.svc.history('p'))!;
    expect(hist.entries.map((e) => e.tag)).toEqual(['v1.5.2', 'v1.5.1']);
    expect(hist.entries[0]).toMatchObject({ sha: 'c'.repeat(40), subject: 'Versão 1.5.2', summary: 'PR: x', tasks: [{ id: 't-aaaa01', title: 'A' }] });
    expect(hist.entries[1]).toMatchObject({ summary: 'notas', tasks: [] });
    expect(hist.suggested).toBe('1.5.3');
  });

  describe('histórico de tag criada à mão (sem o bloco "Tarefas:")', () => {
    const sha = (c: string) => c.repeat(40);
    const ref = (tag: string, day: number, commit: string, body: string) => [tag, `2026-11-${day}T10:00:00-03:00`, sha('0'), sha(commit), `Versão ${tag.slice(1)}`, body];
    // Linear: A(v1.6.0) ← a2 ← B(v1.6.1) ← c3b ← c3 ← c2 ← C(v1.6.2) ← D(v1.6.3, com o bloco). Do mais novo ao mais velho, como o `git log` devolve (A fica fora: é o `--not`).
    const refs = [
      ref('v1.6.1', 28, 'b', 'notas à mão'), // a tag mais nova em data, mas a 2ª em versão: a anterior é pela versão, não pela data
      ref('v1.6.3', 27, 'd', releaseBody('PR', [{ id: 't-eeee05', title: 'Do bloco' }])),
      ref('v1.6.2', 26, 'c', ''),
      ref('v1.6.0', 24, 'a', ''),
    ];
    const line = (c: string, parent: string, subject: string) => `${sha(c)}\0${sha(parent)}\0${subject}\n`;
    const log = line('c', '2', 'Versão 1.6.2') + line('2', '3', 'Ajuste do cofre (t-60f77a)') + line('3', '4', 'Cofre do Linux (t-60f77a)') + line('4', 'b', 'Sem card no quadro (t-9999ab)') + line('b', '5', 'Navegador limpo (t-2cb3b6)') + line('5', 'a', 'Posse do projeto (t-f50944)');
    const board = [task('t-60f77a', 'done', { title: 'Cofre no chaveiro do Linux' })];

    it('lista os cards dos commits desde a tag anterior: título do quadro quando existe, o do commit senão, id repetido uma vez; a 1ª tag e a com bloco não mudam', async () => {
      const c = await setup({ refs, log, tasks: board });
      const hist = (await c.svc.history('p'))!;
      const byTag = Object.fromEntries(hist.entries.map((e) => [e.tag, e.tasks]));
      expect(byTag['v1.6.2']).toEqual([
        { id: 't-9999ab', title: 'Sem card no quadro' },
        { id: 't-60f77a', title: 'Cofre no chaveiro do Linux' },
      ]);
      expect(byTag['v1.6.1']).toEqual([
        { id: 't-f50944', title: 'Posse do projeto' },
        { id: 't-2cb3b6', title: 'Navegador limpo' },
      ]);
      expect(byTag['v1.6.0']).toEqual([]); // sem tag anterior
      expect(byTag['v1.6.3']).toEqual([{ id: 't-eeee05', title: 'Do bloco' }]); // o bloco manda
      expect(hist.entries.find((e) => e.tag === 'v1.6.1')!.summary).toBe('notas à mão');
    });

    it('custo: um for-each-ref e um só git log para todas as tags, só com as pontas das tags sem bloco, até a anterior mais velha', async () => {
      const c = await setup({ refs, log, tasks: board });
      await c.svc.history('p');
      expect(c.h.git.filter((a) => a[0] === 'for-each-ref')).toHaveLength(1);
      const logs = c.h.git.filter((a) => a[0] === 'log');
      expect(logs).toHaveLength(1);
      const tips = logs[0]!.slice(logs[0]!.findIndex((a) => a.startsWith('--format=')) + 1, logs[0]!.indexOf('--not'));
      expect(tips.sort()).toEqual([sha('a'), sha('b'), sha('c')]); // v1.6.3 (com bloco) e a tag 1.6.0 como ponta de si mesma não entram
      expect(logs[0]![logs[0]!.indexOf('--not') + 1]).toBe(sha('a'));
    });

    it('sem tag fora do bloco (ou só a 1ª), nenhum git log e o quadro nem é lido', async () => {
      const c = await setup(); // padrão: v1.5.2 com bloco e v1.5.1 (a 1ª, sem anterior)
      const read = vi.spyOn(c.deps, 'readTasks');
      await c.svc.history('p');
      expect(c.h.git.filter((a) => a[0] === 'log')).toHaveLength(0);
      expect(read).not.toHaveBeenCalled();
    });

    it('git log ou quadro que falham: o histórico sai, só sem a lista da tag', async () => {
      const c = await setup({ refs, log, tasks: board });
      const git = c.deps.tools.git;
      c.deps.tools.git = async (cwd, args, o) => {
        if (args[0] === 'log') throw new Error('git caiu');
        return git(cwd, args, o);
      };
      expect(Object.fromEntries((await c.svc.history('p'))!.entries.map((e) => [e.tag, e.tasks.length]))).toEqual({ 'v1.6.0': 0, 'v1.6.1': 0, 'v1.6.2': 0, 'v1.6.3': 1 });
      c.deps.tools.git = git;
      c.deps.readTasks = async () => {
        throw new Error('quadro ilegível');
      };
      const hist = (await c.svc.history('p'))!;
      expect(hist.entries.find((e) => e.tag === 'v1.6.2')!.tasks.map((t) => t.title)).toEqual(['Sem card no quadro', 'Cofre do Linux']);
    });

    it('com git de verdade: tags à mão (anotada, leve, mescla), a com bloco intacta', async () => {
      const c = await setup({ tasks: board });
      const repo = c.dir;
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { stdio: 'pipe' }).toString();
      const commit = (msg: string) => git('commit', '--allow-empty', '-q', '-m', msg);
      git('init', '-q', '-b', 'main');
      commit('Primeiro');
      git('tag', '-a', 'v1.0.0', '-m', 'Versão 1.0.0');
      commit('Cofre (t-60f77a)');
      commit('Outro (t-bbbb02)');
      commit('Cofre de novo (t-60f77a)');
      git('tag', '-a', 'v1.1.0', '-m', 'Versão 1.1.0');
      commit('Só pelo bloco (t-cccc03)');
      git('tag', '-a', 'v1.2.0', '-m', releaseBody('PR', [{ id: 't-dddd04', title: 'Do bloco' }]));
      commit('Leve (t-eeee05)');
      git('tag', 'v1.3.0');
      git('checkout', '-q', '-b', 'lado');
      commit('Do lado (t-ffff06)');
      git('checkout', '-q', 'main');
      commit('Na principal (t-aaaa07)');
      git('merge', '-q', '--no-ff', 'lado', '-m', 'Merge branch lado');
      git('tag', '-a', 'v1.4.0', '-m', 'Versão 1.4.0');
      c.deps.tools.git = gitDefault;
      const hist = (await c.svc.history('p'))!;
      const ids = (tag: string) => hist.entries.find((e) => e.tag === tag)!.tasks.map((t) => t.id);
      expect(ids('v1.0.0')).toEqual([]);
      expect(ids('v1.1.0')).toEqual(['t-60f77a', 't-bbbb02']);
      expect(hist.entries.find((e) => e.tag === 'v1.1.0')!.tasks[0]!.title).toBe('Cofre no chaveiro do Linux');
      expect(hist.entries.find((e) => e.tag === 'v1.1.0')!.tasks[1]!.title).toBe('Outro');
      expect(ids('v1.2.0')).toEqual(['t-dddd04']); // o bloco manda: o commit "Só pelo bloco" não entra
      expect(ids('v1.3.0')).toEqual(['t-eeee05']);
      expect(ids('v1.4.0').sort()).toEqual(['t-aaaa07', 't-ffff06']);
    });
  });

  it('cancelar: a trava sai e a fila anda; arquivo estragado vira "nenhuma versão" com cópia .bad', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    expect((await c.svc.cancel('p', true))!.release).toBeNull();
    expect(await c.svc.scope('p')).toBeNull();
    expect(c.h.lifted).toEqual(['p']);
    await fs.mkdir(path.dirname(c.file), { recursive: true });
    await fs.writeFile(c.file, '{ estragado');
    const fresh = new ReleaseService(c.deps);
    expect(await fresh.state('p')).toBeNull();
    await expect(fs.access(`${c.file}.bad`)).resolves.toBeUndefined();
  });

  it('provas: tipos vermelhos barram; nome de arquivo fora do seguro ou demais roda a suíte inteira; "sem as provas" fica registrado', async () => {
    const c = await setup({ typecheck: { command: 'npm run typecheck', ok: false, output: 'TS2322', ms: 1, at: '' } as TestRun, changed: 'server/a b.ts\nserver/c.ts\n' });
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    expect(c.h.proofFiles).toEqual([null]);
    expect((await c.svc.state('p'))!.prepareError).toMatchObject({ message: 'a checagem de tipos falhou: nada foi commitado', testsOutput: 'TS2322' });
    await c.svc.prepare('p', { skipTests: true }, true);
    await c.svc.settled('p');
    const st = (await c.svc.state('p'))!;
    expect(st.prepared!.proof).toEqual({ typecheck: 'skipped', tests: 'skipped', related: null });
    expect(st.log.at(-1)).toMatchObject({ action: 'prepared', detail: expect.stringMatching(/sem as provas \(liberado por você\)/) });
  });

  it('hotfix: fura a versão (a fila e a mescla o deixam passar) sem segurar a preparação; entra no changelog marcado', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    const v = (await c.svc.changeScope('p', { hotfix: ['t-out003'] }, true))!;
    expect(v.release!.hotfixes).toEqual(['t-out003']);
    expect([...(await c.svc.scope('p'))!.ids].sort()).toEqual(['t-bbbb02', 't-out003']);
    expect(v).toMatchObject({ total: 1 });
    c.set('t-bbbb02', 'done');
    c.set('t-out003', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    const commit = c.h.git.find((a) => a[0] === 'commit')!;
    expect(commit.find((x) => x.includes('- t-out003 [hotfix] Tarefa t-out003'))).toBeTruthy();
  });

  it('descartar a versão preparada: commit novo que volta só o número (o resto do package.json fica), a trava volta; publicada, não', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    // Depois da preparação, outra tarefa mexeu no package.json (e commitou): o descarte não a desfaz.
    const pkg = JSON.parse(await fs.readFile(path.join(c.dir, 'package.json'), 'utf8'));
    await fs.writeFile(path.join(c.dir, 'package.json'), JSON.stringify({ ...pkg, scripts: { novo: 'x' } }, null, 2) + '\n');
    await expect(c.svc.discard('p', false)).rejects.toMatchObject({ status: 403 });
    const v = (await c.svc.discard('p', true))!;
    expect(JSON.parse(await fs.readFile(path.join(c.dir, 'package.json'), 'utf8'))).toMatchObject({ version: '1.5.0', scripts: { novo: 'x' } });
    expect(c.h.git.filter((a) => a[0] === 'commit').at(-1)!.slice(0, 5)).toEqual(['commit', '--only', '--allow-empty', '-m', 'Descarta a versão 1.5.2 (não publicada)']);
    expect(v.release).toMatchObject({ prepared: null });
    expect(await c.svc.scope('p')).not.toBeNull();
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await c.svc.publish('p', true);
    await expect(c.svc.discard('p', true)).rejects.toThrow(/já foi publicada/);
  });

  it('o funcionário pela API: precisa do token deste projeto, da permissão, de autonomia auto e de um modo que deixe; o padrão (manual) recusa', async () => {
    const c = await setup();
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await expect(c.svc.publish('p', false, null)).rejects.toMatchObject({ status: 403 });
    await expect(c.svc.publish('p', false, as('gio-1', 'outro'))).rejects.toMatchObject({ status: 403 });
    await expect(c.svc.publish('p', false, as('off-1'))).rejects.toThrow(/não tem a permissão/);
    await expect(c.svc.publish('p', false, as('edi-1'))).rejects.toThrow(/autonomia auto/);
    await expect(c.svc.publish('p', false, as('gio-1'))).rejects.toThrow(/publicação manual/);
    expect(c.h.git.some((a) => a[0] === 'push')).toBe(false);
    await c.setMode('staff-pr');
    expect((await c.svc.view('p'))!.mode).toBe('staff-pr');
    const v = (await c.svc.publish('p', false, as('gio-1')))!;
    expect(v.release!.published).toMatchObject({ branch: 'release/1.5.2', by: { staffId: 'gio-1', name: 'Giovana' } });
    expect(c.h.gh.find((a) => a[1] === 'create')).toBeTruthy();
    // Rastro: registro e aviso na caixa.
    expect(v.release!.log.at(-1)).toMatchObject({ action: 'published', by: { name: 'Giovana' } });
    const items = await c.svc.inboxItems(['p'], () => 'Club');
    expect(items).toEqual([expect.objectContaining({ kind: 'routine', projectName: 'Club', summary: expect.stringMatching(/PR aberto por Giovana/) })]);
    expect(await c.svc.dismiss(items[0]!.id.replace(/^routine:/, ''))).toBe(true);
    expect(await c.svc.inboxItems(['p'], () => 'Club')).toEqual([]);
  });

  it('modo staff-pr: a tag do funcionário vira pedido (aviso na caixa), e você aprova ou recusa; desligar recusa o pedido pendente', async () => {
    const c = await setup();
    await c.setMode('staff-pr');
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await c.svc.publish('p', false, as('gio-1'));
    const asked = (await c.svc.tag('p', false, as('gio-1')))!;
    expect(asked.release!.tagRequest).toMatchObject({ by: { staffId: 'gio-1' } });
    expect(c.h.git.some((a) => a[0] === 'tag')).toBe(false);
    expect((await c.svc.inboxItems(['p'], () => 'Club')).some((i) => i.id === 'routine:release:p:request')).toBe(true);
    expect((await c.svc.declineTag('p', true))!.release!.tagRequest).toBeNull();
    await c.svc.tag('p', false, as('gio-1'));
    // Você aprova criando a tag: ela diz quem pediu e quem aprovou.
    expect((await c.svc.tag('p', true))!.release).toBeNull();
    const tagged = c.h.git.find((a) => a[0] === 'tag')!;
    expect(tagged).toEqual(['tag', '-a', 'v1.5.2', '9'.repeat(40), '-F', '-']);
    // Desligar com pedido pendente o recusa.
    const d = await setup();
    await d.setMode('staff-pr');
    await d.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    d.set('t-bbbb02', 'done');
    await d.svc.prepare('p', {}, true);
    await d.svc.settled('p');
    await d.svc.publish('p', false, as('gio-1'));
    await d.svc.tag('p', false, as('gio-1'));
    await d.setMode('manual');
    expect((await d.svc.state('p'))!.tagRequest).toBeNull();
    await expect(d.svc.tag('p', false, as('gio-1'))).rejects.toThrow(/publicação manual/);
  });

  it('modo staff-all: o funcionário cria a tag (só com o PR mesclado) e você é avisado', async () => {
    const c = await setup({ merged: false });
    await c.setMode('staff-all');
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await c.svc.publish('p', false, as('gio-1'));
    await expect(c.svc.tag('p', false, as('gio-1'))).rejects.toThrow(/ainda não foi mesclado/);
    const m = await setup();
    await m.setMode('staff-all');
    await m.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    m.set('t-bbbb02', 'done');
    await m.svc.prepare('p', {}, true);
    await m.svc.settled('p');
    await m.svc.publish('p', false, as('gio-1'));
    expect((await m.svc.tag('p', false, as('gio-1')))!.release).toBeNull();
    expect(m.h.git.filter((a) => a[0] === 'push').at(-1)).toEqual(['push', '--no-verify', 'origin', 'refs/tags/v1.5.2']);
    expect((await m.svc.inboxItems(['p'], () => 'Club')).some((i) => /tag v1\.5\.2 enviada por Giovana/.test(i.summary))).toBe(true);
  });

  it('a tag só sai com o CI do commit da mescla verde (ou sem CI): vermelho e rodando recusam; indisponível recusa, menos para você com "force"', async () => {
    const ready = async (ci: CiStatus['state']) => {
      const c = await setup({ ci });
      await c.setMode('staff-all');
      await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
      c.set('t-bbbb02', 'done');
      await c.svc.prepare('p', {}, true);
      await c.svc.settled('p');
      await c.svc.publish('p', true);
      return c;
    };
    await expect((await ready('failure')).svc.tag('p', true)).rejects.toThrow(/CI do commit da mescla \(9999999\) falhou/);
    await expect((await ready('pending')).svc.tag('p', true)).rejects.toThrow(/ainda está rodando/);
    const off = await ready('unavailable');
    await expect(off.svc.tag('p', false, as('gio-1'), { force: true })).rejects.toThrow(/status do CI indisponível \(sem rede\)$/);
    await expect(off.svc.tag('p', true)).rejects.toThrow(/crie a tag mesmo assim/);
    expect(off.h.git.some((a) => a[0] === 'tag')).toBe(false);
    expect((await off.svc.tag('p', true, null, { force: true }))!.release).toBeNull();
    expect((await (await ready('none')).svc.tag('p', true))!.release).toBeNull();
    expect((await (await ready('success')).svc.tag('p', false, as('gio-1')))!.release).toBeNull();
  });

  it('destino: só main ou master; outra branch padrão é recusada antes do push', async () => {
    const c = await setup();
    const git = c.deps.tools.git;
    c.deps.tools.git = async (cwd, args, o) => (args[0] === 'symbolic-ref' ? 'origin/develop\n' : git(cwd, args, o));
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-bbbb02'] }, true);
    c.set('t-bbbb02', 'done');
    await c.svc.prepare('p', {}, true);
    await c.svc.settled('p');
    await expect(c.svc.publish('p', true)).rejects.toThrow(/só publica para main ou master/);
    expect(c.h.git.some((a) => a[0] === 'push')).toBe(false);
  });

  it('projeto que não existe: 404 nas escritas, null nas leituras', async () => {
    const c = await setup();
    expect(await c.svc.view('x')).toBeNull();
    expect(await c.svc.history('x')).toBeNull();
    await expect(c.svc.open('x', { version: '1.0.0', taskIds: ['t-aaaa01'] }, true)).rejects.toBeInstanceOf(ReleaseError);
    vi.restoreAllMocks();
  });

  it('abrir pelo em andamento: só a tela (403 fora dela); pega Fazendo e Revisão, sem começar nem criar nada; o número é a correção ou a funcionalidade', async () => {
    const c = await setup({ tasks: [task('t-doing1', 'doing'), task('t-plan2', 'planning'), task('t-revw3', 'review'), task('t-todo4', 'todo'), task('t-wait5', 'waiting'), task('t-done6', 'done')] });
    const git = c.deps.tools.git;
    c.deps.tools.git = async (cwd, args, o) => (args[0] === 'for-each-ref' ? 'v1.5.2\nv1.5.0\n' : git(cwd, args, o));
    await expect(c.svc.open('p', { bump: 'patch', from: 'in-flight' }, false)).rejects.toMatchObject({ status: 403 });
    await expect(c.svc.open('p', { bump: 'patch', from: 'in-flight' }, false)).rejects.toThrow(/pela tela do Claudio’s Club/);
    const v = (await c.svc.open('p', { bump: 'minor', from: 'in-flight', docsStaffId: null }, true))!;
    expect(v.release).toMatchObject({ version: '1.6.0', taskIds: ['t-doing1', 't-plan2', 't-revw3'], docsTaskId: null });
    expect(v.tasks.map((x) => x.id)).toEqual(['t-doing1', 't-plan2', 't-revw3']);
    expect(v.release!.log[0]).toMatchObject({ action: 'opened', detail: '3 tarefas (em andamento)' });
    expect(c.h.started).toEqual([]);
    expect(c.h.created).toEqual([]);
  });

  it('o corpo do pedido: um número só, tarefas só fora do em andamento; bloqueadora que não começou e nada em andamento são recusados', async () => {
    const c = await setup({ tasks: [task('t-doing1', 'doing', { blockedBy: ['t-todo2'] }), task('t-todo2', 'todo')] });
    await expect(c.svc.open('p', { taskIds: ['t-todo2'] }, true)).rejects.toMatchObject({ status: 400 });
    await expect(c.svc.open('p', { version: '1.5.2', bump: 'patch', taskIds: ['t-todo2'] }, true)).rejects.toMatchObject({ status: 400 });
    await expect(c.svc.open('p', { bump: 'patch', from: 'in-flight', taskIds: ['t-todo2'] }, true)).rejects.toThrow(/não se marcam tarefas/);
    await expect(c.svc.open('p', { version: '1.5.2', taskIds: [] }, true)).rejects.toThrow(/marque ao menos uma tarefa/);
    await expect(c.svc.open('p', { bump: 'patch', from: 'in-flight' }, true)).rejects.toThrow(/t-todo2 bloqueia tarefa em andamento/);
    expect(await c.svc.state('p')).toBeNull();
    const vazio = await setup({ tasks: [task('t-todo9', 'todo')] });
    await expect(vazio.svc.open('p', { bump: 'patch', from: 'in-flight' }, true)).rejects.toThrow(/não há tarefa em Fazendo ou Revisão/);
  });

  it('em andamento: a versão prepara sozinha quando tudo ficou pronto, e só então solta a fila (uma vez)', async () => {
    const c = await setup({ tasks: [task('t-doing1', 'doing'), task('t-fora9', 'todo')] });
    await c.svc.open('p', { bump: 'patch', from: 'in-flight' }, true);
    await c.svc.sweep();
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.prepared).toBeNull();
    expect(await c.svc.scope('p')).not.toBeNull();
    expect(c.h.lifted).toEqual([]);
    c.set('t-doing1', 'done');
    await c.svc.sweep();
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.prepared?.sha).toBe('a'.repeat(40));
    expect(await c.svc.scope('p')).toBeNull();
    expect(c.h.lifted).toEqual(['p']);
    await c.svc.sweep();
    await c.svc.settled('p');
    expect(c.h.lifted).toEqual(['p']);
    expect(c.h.tests).toBe(1);
  });

  it('tarefa presa: a versão mostra o motivo, avisa na caixa uma vez por tarefa e motivo, e tirá-la do escopo deixa o preparo andar', async () => {
    let mins = 15;
    const c = await setup({
      tasks: [task('t-doing1', 'doing'), task('t-rev2', 'review'), task('t-dep3', 'todo', { blockedBy: ['t-canc4'] }), task('t-canc4', 'cancelled')],
      waiting: (t) => (t.status === 'waiting' ? 'em Aguardar' : t.id === 't-rev2' ? `aprovada; falta sua aprovação há ${mins} min` : null),
    });
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-doing1', 't-rev2', 't-dep3'], docsStaffId: 'luana-1' }, true);
    const v = (await c.svc.view('p'))!;
    expect(v.waitingOn).toEqual({ taskId: 't-rev2', reason: 'aprovada; falta sua aprovação há 15 min' });
    expect(v.tasks.find((x) => x.id === 't-dep3')).toMatchObject({ state: 'stuck', waiting: 'depende de tarefa cancelada' });
    expect(v.tasks.find((x) => x.id === 't-docs09')).toMatchObject({ waiting: null });
    const notices = async () => (await c.svc.inboxItems(['p'], () => 'Club')).map((i) => i.summary).filter((s) => /espera t-/.test(s));
    await c.svc.sweep();
    await c.svc.settled('p');
    expect(await notices()).toEqual([expect.stringContaining('espera t-rev2'), expect.stringContaining('espera t-dep3')]);
    // Mesmo motivo com outro número: não repete.
    mins = 16;
    await c.svc.sweep();
    await c.svc.settled('p');
    expect(await notices()).toHaveLength(2);
    // Sai do motivo: some do que a versão espera; travando de novo, avisa de novo.
    const waiting = c.deps.waitingOf!;
    c.deps.waitingOf = (t) => (t.id === 't-rev2' ? null : waiting(t));
    await c.svc.sweep();
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.waitNoticed).toEqual([expect.stringMatching(/^t-dep3\|[0-9a-f]{16}$/)]);
    c.deps.waitingOf = waiting;
    await c.svc.sweep();
    await c.svc.settled('p');
    expect(await notices()).toHaveLength(3);
    // Tirada do escopo (a dependente e a presa), a versão segue: a tarefa que anda termina, o card de manual roda e a versão se prepara.
    await c.svc.changeScope('p', { remove: ['t-rev2', 't-dep3'] }, true);
    expect((await c.svc.view('p'))!.waitingOn).toBeNull();
    c.set('t-doing1', 'done');
    await c.svc.sweep();
    await c.svc.settled('p');
    expect(c.h.started).toEqual(['t-docs09']);
    c.set('t-docs09', 'done');
    await c.svc.sweep();
    await c.svc.settled('p');
    expect((await c.svc.state('p'))!.prepared?.sha).toBe('a'.repeat(40));
    expect(c.h.lifted).toEqual(['p']);
    expect(await notices()).toHaveLength(3);
  });

  it('motivo longo (mescla parada com o detalhe do git): o aviso não quebra o arquivo; recarregado do disco, a versão segue aberta e nada vai para .bad', async () => {
    const longo = `aprovada, mas a mescla automática parou: desisti depois de 3 tentativas: ${'erro do git, linha longa '.repeat(20)}`;
    expect(longo.length).toBeGreaterThan(400);
    const c = await setup({ tasks: [task('t-doing1', 'review')], waiting: (t) => (t.id === 't-doing1' ? longo : null) });
    await c.svc.open('p', { version: '1.5.2', taskIds: ['t-doing1'] }, true);
    await c.svc.sweep();
    await c.svc.settled('p');
    // O reinício do Club: outra instância lê o arquivo do disco.
    const depois = new ReleaseService(c.deps);
    expect(await depois.state('p')).toMatchObject({ version: '1.5.2', waitNoticed: [expect.stringMatching(/^t-doing1\|[0-9a-f]{16}$/)] });
    await expect(fs.access(`${c.file}.bad`)).rejects.toThrow();
    expect((await depois.inboxItems(['p'], () => 'Club')).map((i) => i.summary)).toEqual([expect.stringContaining('espera t-doing1')]);
  });
});
