import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CiStatus } from '../shared/ci';
import type { StaffProfile, Task, TestRun } from '../shared/model';
import { expandScope, nextVersion, parseReleaseBody, releaseBody, releaseProgress, type ReleaseMode } from '../shared/release';
import { ReleaseError, ReleaseService, type ReleaseDeps } from '../server/release';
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

/** Um projeto numa pasta temporária, com as tarefas na memória e o git e o gh falsos que anotam cada chamada. */
async function setup(opts: { tasks?: Task[]; tests?: TestRun | null; typecheck?: TestRun | null; tags?: string[]; merged?: boolean; changed?: string; ci?: CiStatus['state'] } = {}) {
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
    if (cmd === 'for-each-ref')
      return [
        ['v1.5.2', '2026-11-23T10:00:00-03:00', 'b'.repeat(40), 'c'.repeat(40), 'Versão 1.5.2', releaseBody('PR: x', [{ id: 't-aaaa01', title: 'A' }])].join('\0'),
        ['v1.5.1', '2026-11-19T10:00:00-03:00', 'd'.repeat(40), 'e'.repeat(40), "Claudio's Club v1.5.1", 'notas'].join('\0'),
        ['nao-semver', '2026-11-01T10:00:00-03:00', '1'.repeat(40), '', 'x', ''].join('\0'),
      ]
        .map((r) => `\n${r}\x1e`)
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
});
