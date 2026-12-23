import { readFileSync, writeFileSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StaffProfile, Task } from '../shared/model';
import { sandboxVerdict, staffMayPost } from '../server/apiPolicy';
import { resolveCaller, SessionTokens, type Engine } from '../server/callers';
import { renderFicha, type FichaContext } from '../server/staff/ficha';
import { TaskConflictError, TaskError, TaskForbiddenError, TaskService, type TaskServiceDeps } from '../server/tasks';
import { removeTemp } from './support/tmp';

// Quem pediu o card o move entre Aguardar e A fazer (t-b3677a): só o solicitante, só entre as duas colunas, só o que nunca começou e, para A fazer, só o que ELE parou
// (criado com start false ou movido por ele); parado pelo sistema, pelo dono, ou criado pelo dono/extensão/versão, só o dono move. A ficha dos dois motores ensina a rota.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-move-'));
});
afterAll(() => removeTemp(root));

const person = (id: string, name: string, over: Partial<StaffProfile> = {}) =>
  ({ id, name, role: id.startsWith('gio') ? 'Orquestrador' : 'Back-end', autonomy: 'acceptEdits', worktree: false, servers: [], reportsTo: [], ...over }) as unknown as StaffProfile;

/** Gio é o gestor; Ana e Bia reportam a ele; Dav revisa; Rui é de fora. */
function board(dirName: string) {
  const dir = path.join(root, dirName);
  const file = path.join(dir, '.myco', 'tasks.json');
  const people: Record<string, StaffProfile> = {
    'gio-1': person('gio-1', 'Gio'),
    'ana-1': person('ana-1', 'Ana', { reportsTo: ['gio-1'] }),
    'bia-1': person('bia-1', 'Bia', { reportsTo: ['gio-1'] }),
    'dav-1': person('dav-1', 'Dav', { role: 'QA' }),
    'rui-1': person('rui-1', 'Rui'),
  };
  const sent: Array<{ staffId: string; session: string }> = [];
  const working = new Map<string, string>();
  let n = 0;
  const deps: TaskServiceDeps = {
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId) => {
      const session = `s-${++n}`;
      sent.push({ staffId, session });
      working.set(session, staffId);
      return session;
    },
    sendTo: async (_p, sessionId, staffId) => {
      working.set(sessionId, staffId);
      return sessionId;
    },
    sendNotice: async (_p, session) => session,
    branchFor: async () => null,
    isWorking: (_p, staffId, except) => {
      const skip = new Set(Array.isArray(except) ? except : except ? [except] : []);
      return [...working].some(([s, who]) => who === staffId && !skip.has(s));
    },
    lastText: () => null,
    notify: async () => {},
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
    log: () => {},
  };
  const svc = new TaskService(deps);
  /** Cria sem começar (Aguardar), pedida por Gio; `by: null` = pela tela. */
  const make = async (title: string, o: { staff?: string; by?: string | null; start?: boolean; blockedBy?: string[] } = {}) =>
    (await svc.create(
      'p',
      { title, staffId: o.staff ?? 'ana-1', start: o.start ?? false, description: `desc de ${title}`, acceptance: `critério de ${title}`, reviewerId: 'dav-1', ...(o.blockedBy && { blockedBy: o.blockedBy }) },
      o.by === undefined ? 'gio-1' : o.by,
      'c-gio-1',
    ))!;
  /** Ana começa um card (fica ocupada, com conversa): os outros dela entram na fila. */
  const busy = async (title = 'Ocupa a Ana') => {
    const t = await make(title);
    await svc.start('p', t.id);
    return get(t.id);
  };
  const list = async () => (await svc.list('p'))!;
  const get = async (id: string) => (await list()).find((t) => t.id === id)!;
  const raw = () => readFileSync(file, 'utf8');
  /** Muda o arquivo à mão: o que o sistema, o dono ou outro caminho fariam no meio. */
  const edit = (id: string, fn: (t: Record<string, any>) => void) => {
    const all = JSON.parse(raw()) as Array<Record<string, any>>;
    fn(all.find((t) => t.id === id)!);
    writeFileSync(file, JSON.stringify(all, null, 2));
  };
  const tokens = new SessionTokens();
  const as = (staffId: string | null, o: { project?: string; session?: string; engine?: Engine } = {}) => {
    const token = tokens.issue({ staffId, projectId: o.project ?? 'p', sessionId: o.session ?? `c-${staffId}`, engine: o.engine ?? 'claude' });
    const r = resolveCaller(false, token, tokens);
    return r.ok ? r.caller : null;
  };
  const attempt = <T>(p: Promise<T>) => p.then((v) => v as T | unknown, (e: unknown) => e);
  /** O gestor move: `move(t.id, 'todo')`. */
  const move = (id: string, to: unknown) => svc.moveFrom('p', id, as('gio-1', { session: 'c-gio-1' }), { to });
  return { svc, dir, sent, working, make, busy, list, get, raw, edit, as, attempt, move, people };
}
type Board = ReturnType<typeof board>;

/** O card de Gio em Aguardar que o sistema, o dono ou outro caminho deixou parado: `fn` marca o que o parou. */
async function parkedWith(b: Board, fn: (t: Record<string, any>) => void) {
  const t = await b.make('Parado');
  b.edit(t.id, fn);
  return t;
}

describe('(1) Aguardar → A fazer, pelo solicitante', () => {
  it('o card criado com start false entra na fila do responsável (ocupado), com o nome de quem moveu no histórico', async () => {
    const b = board('para-fila');
    await b.busy();
    const t = await b.make('Exportar CSV');
    expect(t).toMatchObject({ status: 'waiting', parkedBy: 'gio-1', requestedBy: 'gio-1' });
    const sentBefore = b.sent.length;
    const out = (await b.move(t.id, 'todo'))!;
    expect(out).toMatchObject({ status: 'todo' });
    expect(out.queuedAt).toBeTruthy();
    expect(out.sessionId).toBeNull();
    expect(out.parkedBy).toBeUndefined();
    expect(b.sent).toHaveLength(sentBefore); // entrou na fila, não abriu conversa
    // A nota da fila ("na fila de Ana…") vem depois: a entrada de quem moveu é a que leva o `staffId`.
    const last = (await b.get(t.id)).history.find((h) => h.staffId === 'gio-1')!;
    expect(last).toMatchObject({ status: 'todo', by: 'auto', staffId: 'gio-1' });
    expect(last.note).toContain('movida de Aguardar para A fazer por Gio (quem pediu a tarefa)');
  });

  it('com o responsável livre segue o caminho normal da partida (começa)', async () => {
    const b = board('para-livre');
    const t = await b.make('Exportar CSV');
    const out = (await b.move(t.id, 'todo'))!;
    expect(out.status).toBe('doing');
    expect(out.sessionId).toBeTruthy();
    expect(b.sent).toHaveLength(1);
  });

  it('card com blockedBy aberto entra na fila e não começa', async () => {
    const b = board('para-bloqueado');
    const dep = await b.make('Antes');
    const t = await b.make('Depois', { blockedBy: [dep.id] });
    const out = (await b.move(t.id, 'todo'))!;
    expect(out.status).toBe('todo');
    expect(out.queuedAt).toBeTruthy();
    expect(out.sessionId).toBeNull();
    expect(b.sent).toHaveLength(0);
  });

  it('o card do follow-up decidido pelo GESTOR (start false) também é dele; o decidido pelo dono, pela tela, não tem solicitante', async () => {
    const b = board('followup');
    const t = (await b.svc.create('p', { title: 'Origem', staffId: 'ana-1', start: false, description: 'd', acceptance: 'a', reviewerId: 'dav-1' }, 'gio-1', 'c-gio-1'))!;
    const f1 = (await b.svc.createFollowUp('p', t.id, b.as('dav-1'), { text: 'Extrair o parser duplicado.', idempotencyKey: 'follow-up-a-12345' }))!;
    const f2 = (await b.svc.createFollowUp('p', t.id, b.as('dav-1'), { text: 'Renomear a função antiga.', idempotencyKey: 'follow-up-b-12345' }))!;
    const byManager = (await b.svc.createFollowUpCard('p', t.id, f1.id, b.as('gio-1', { session: 'c-gio-1' }), false, { staffId: 'ana-1' }))!.task;
    expect(byManager).toMatchObject({ status: 'waiting', requestedBy: 'gio-1', parkedBy: 'gio-1' });
    await b.busy();
    expect((await b.move(byManager.id, 'todo'))!.status).toBe('todo');
    const byOwner = (await b.svc.createFollowUpCard('p', t.id, f2.id, null, true, { staffId: 'ana-1' }))!.task;
    expect(byOwner.requestedBy).toBeUndefined();
    expect(byOwner.parkedBy).toBeUndefined();
    const before = b.raw();
    expect(await b.attempt(b.move(byOwner.id, 'todo'))).toBeInstanceOf(TaskForbiddenError);
    expect(b.raw()).toBe(before);
  });
});

describe('(2) A fazer → Aguardar, pelo solicitante', () => {
  it('tira da fila o card que nunca começou, marca que foi ele e volta a A fazer de novo quando quiser', async () => {
    const b = board('para-aguardar');
    await b.busy();
    const t = await b.make('Exportar CSV');
    await b.move(t.id, 'todo');
    expect((await b.get(t.id)).queuedAt).toBeTruthy();
    const out = (await b.move(t.id, 'waiting'))!;
    expect(out).toMatchObject({ status: 'waiting', parkedBy: 'gio-1', queuedAt: null });
    const last = out.history.at(-1)!;
    expect(last).toMatchObject({ status: 'waiting', by: 'auto', staffId: 'gio-1' });
    expect(last.note).toContain('movida de A fazer para Aguardar por Gio (quem pediu a tarefa)');
    // A marca vale de volta: ele a leva para A fazer outra vez.
    expect((await b.move(t.id, 'todo'))!.status).toBe('todo');
  });

  it('o card em A fazer que o DONO criou (sem solicitante) não é de gestor nenhum: 403', async () => {
    const b = board('aguardar-403');
    await b.busy();
    const owner = await b.make('Do dono', { by: null, start: true });
    expect(owner).toMatchObject({ status: 'todo' });
    expect(owner.requestedBy).toBeUndefined();
    await b.svc.start('p', owner.id);
    expect(await b.attempt(b.move(owner.id, 'waiting'))).toBeInstanceOf(TaskForbiddenError);
  });

  it('duas mudanças juntas: uma vale, a outra já encontra o card na coluna e é 409', async () => {
    const b = board('corrida');
    await b.busy();
    const t = await b.make('Exportar CSV');
    const [x, y] = await Promise.all([b.attempt(b.move(t.id, 'todo')), b.attempt(b.move(t.id, 'todo'))]);
    const errors = [x, y].filter((r) => r instanceof Error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(TaskConflictError);
    expect((errors[0] as Error).message).toContain('já está em “A fazer”');
  });
});

describe('(3) recusado, com o motivo', () => {
  it('quem não pediu o card: o responsável, outro gestor, o revisor, alguém de fora, outro projeto, sem token e a tela levam 403 e nada muda', async () => {
    const b = board('quem-nao-pediu');
    const t = await b.make('Exportar CSV');
    const before = b.raw();
    const callers = [b.as('ana-1', { session: 'c-ana-1' }), b.as('bia-1'), b.as('dav-1'), b.as('rui-1'), b.as('gio-1', { project: 'outro' }), null];
    for (const caller of callers) {
      const err = await b.attempt(b.svc.moveFrom('p', t.id, caller, { to: 'todo' }));
      expect(err, JSON.stringify(caller?.staffId ?? caller)).toBeInstanceOf(TaskForbiddenError);
    }
    expect(b.raw()).toBe(before);
    // Tarefa que não existe é null (a rota responde 404).
    expect(await b.svc.moveFrom('p', 't-000000', b.as('gio-1'), { to: 'todo' })).toBeNull();
  });

  it('parado pelo SISTEMA em Aguardar (motivo, parada do motor, ação cortada, impasse, plano): 409 e só o dono move', async () => {
    const b = board('sistema');
    const marks: Array<[string, (t: Record<string, any>) => void]> = [
      ['consumo (waitReason)', (t) => (t.waitReason = 'limite de consumo de 5 h')],
      ['parada do motor (engineStop)', (t) => (t.engineStop = { why: 'error', engine: 'claude', error: 'x' })],
      ['ação cortada (waitCut)', (t) => (t.waitCut = { at: new Date().toISOString() })],
      ['impasse de revisão', (t) => (t.impasse = { at: new Date().toISOString(), round: 1, why: 'repeated', items: [] })],
      ['plano esperando (planWait)', (t) => (t.planWait = { at: new Date().toISOString() })],
      ['dúvida aberta', (t) => (t.question = { id: 'q1', status: 'open', text: '?' })],
    ];
    for (const [quem, mark] of marks) {
      // O pior caso: o card criado pelo gestor (com a marca dele) que o sistema anotou depois; a defesa dos sinais tem de pegar.
      const t = await parkedWith(b, mark);
      const before = b.raw();
      const err = await b.attempt(b.move(t.id, 'todo'));
      expect(err, quem).toBeInstanceOf(TaskConflictError);
      expect(b.raw(), quem).toBe(before);
    }
    const reason = await parkedWith(b, (t) => (t.waitReason = 'limite de consumo de 5 h'));
    expect(((await b.attempt(b.move(reason.id, 'todo'))) as Error).message).toMatch(/não foi parada por você.*limite de consumo.*só o usuário a move/);
  });

  it('parado pelo DONO (arrastou pela tela para Aguardar): a marca some e o card não é mais do solicitante', async () => {
    const b = board('dono');
    await b.busy();
    const t = await b.make('Exportar CSV');
    await b.move(t.id, 'todo');
    await b.svc.update('p', t.id, { status: 'waiting' }, true);
    const parked = await b.get(t.id);
    expect(parked.status).toBe('waiting');
    expect(parked.parkedBy).toBeUndefined();
    expect(parked.history.at(-1)).toMatchObject({ status: 'waiting', by: 'you' });
    const err = await b.attempt(b.move(t.id, 'todo'));
    expect(err).toBeInstanceOf(TaskConflictError);
    expect((err as Error).message).toMatch(/não foi parada por você.*só o usuário a move/);
    // O dono traz de volta e de novo deixa parado: continua sendo dele.
    await b.svc.update('p', t.id, { status: 'todo' }, true);
    await b.svc.update('p', t.id, { status: 'waiting' }, true);
    expect(await b.attempt(b.move(t.id, 'todo'))).toBeInstanceOf(TaskConflictError);
  });

  it('card que já começou ou teve conversa: 409 (em Fazendo, em Aguardar com conversa, ou com histórico de trabalho)', async () => {
    const b = board('comecou');
    const doing = await b.busy();
    expect(doing.status).toBe('doing');
    for (const to of ['waiting', 'todo']) {
      const err = await b.attempt(b.move(doing.id, to));
      expect(err, to).toBeInstanceOf(TaskConflictError);
      expect((err as Error).message, to).toContain('“Fazendo”');
    }
    const withSession = await parkedWith(b, (t) => (t.sessionId = 's-99'));
    expect(((await b.attempt(b.move(withSession.id, 'todo'))) as Error).message).toContain('já começou');
    const worked = await parkedWith(b, (t) => t.history.push({ at: new Date().toISOString(), status: 'doing', by: 'auto' }));
    expect(((await b.attempt(b.move(worked.id, 'todo'))) as Error).message).toContain('já começou');
    // Parado pelo solicitante e com a conversa gravada de uma tentativa: também não.
    const run = await parkedWith(b, (t) => (t.runId = 'r-1'));
    expect(await b.attempt(b.move(run.id, 'todo'))).toBeInstanceOf(TaskConflictError);
  });

  it('coluna de destino fora de Aguardar/A fazer: 409 com o motivo; valor inventado é 400; já na coluna pedida, 409', async () => {
    const b = board('destino');
    const t = await b.make('Exportar CSV');
    const before = b.raw();
    for (const to of ['planning', 'doing', 'review', 'done', 'cancelled']) {
      const err = await b.attempt(b.move(t.id, to));
      expect(err, to).toBeInstanceOf(TaskConflictError);
      expect((err as Error).message, to).toContain('só se move entre Aguardar e A fazer');
    }
    const bad = await b.attempt(b.move(t.id, 'banana'));
    expect(bad).toBeInstanceOf(TaskError);
    expect(bad).not.toBeInstanceOf(TaskConflictError);
    expect(await b.attempt(b.svc.moveFrom('p', t.id, b.as('gio-1'), {}))).toBeInstanceOf(TaskError);
    expect(((await b.attempt(b.move(t.id, 'waiting'))) as Error).message).toContain('já está em “Aguardar”');
    expect(b.raw()).toBe(before);
  });

  it('a origem fora das duas colunas (Revisão, Finalizado, Cancelada) é 409: o solicitante não passa por elas sem revisão', async () => {
    const b = board('origem');
    for (const status of ['planning', 'review', 'done', 'cancelled']) {
      const t = await parkedWith(b, (x) => (x.status = status));
      const err = await b.attempt(b.move(t.id, 'todo'));
      expect(err, status).toBeInstanceOf(TaskConflictError);
      expect(((err as Error).message), status).toContain('só se move entre Aguardar e A fazer');
    }
  });

  it('o card da versão (manual e doc), o da extensão do Chrome e o criado pelo dono não são elegíveis, nem com `requestedBy` gravado à mão', async () => {
    const b = board('fora-da-regra');
    // O que `release.ts` (manual e doc) e a extensão fazem: `tasks.create(projectId, body)` sem solicitante; a extensão ainda deixa o motivo em Aguardar (`parkTask`).
    const docs = await b.make('Manual e doc da versão 1.0', { by: null });
    const ext = await b.make('Criada pela extensão', { by: null });
    await b.svc.update('p', ext.id, { waitReason: 'criada pela extensão do Chrome' });
    for (const t of [docs, ext]) {
      expect(t.requestedBy).toBeUndefined();
      expect(await b.attempt(b.move(t.id, 'todo')), t.title).toBeInstanceOf(TaskForbiddenError);
    }
    // Com `requestedBy` do gestor gravado depois e sem a marca (cartão do dono que ganhou solicitante), o histórico não é o da criação pelo gestor: 409.
    for (const t of [docs, ext]) {
      b.edit(t.id, (x) => (x.requestedBy = 'gio-1'));
      expect(await b.attempt(b.move(t.id, 'todo')), t.title).toBeInstanceOf(TaskConflictError);
    }
  });
});

describe('o legado: card em Aguardar de antes da marca (`parkedBy`)', () => {
  it('só o caso limpo: criado pelo gestor, sem outra mudança de coluna; edições dele ("editada por") não tiram', async () => {
    const b = board('legado');
    await b.busy();
    const clean = await b.make('Limpo');
    b.edit(clean.id, (t) => delete t.parkedBy);
    expect((await b.get(clean.id)).parkedBy).toBeUndefined();
    expect((await b.move(clean.id, 'todo'))!.status).toBe('todo');

    const edited = await b.make('Editado pelo gestor');
    b.edit(edited.id, (t) => {
      delete t.parkedBy;
      t.history.push({ at: new Date().toISOString(), status: 'waiting', by: 'auto', note: 'editada por Gio: description' });
    });
    expect((await b.move(edited.id, 'todo'))!.status).toBe('todo');

    // Qualquer outra mudança tira: o sistema anotou, o dono mexeu ou o card andou.
    const marks: Array<[string, Record<string, unknown>]> = [
      ['nota do sistema', { status: 'waiting', by: 'auto', note: 'limite de consumo' }],
      ['mexida do dono', { status: 'waiting', by: 'you' }],
      ['já esteve em A fazer', { status: 'todo', by: 'auto', note: 'na fila' }],
    ];
    for (const [quem, entry] of marks) {
      const t = await b.make(quem);
      b.edit(t.id, (x) => {
        delete x.parkedBy;
        x.history.push({ at: new Date().toISOString(), ...entry });
      });
      expect(await b.attempt(b.move(t.id, 'todo')), quem).toBeInstanceOf(TaskConflictError);
    }
  });
});

describe('o resto do caminho não muda', () => {
  it('a edição do funcionário (POST /tasks/:id) continua sem mudar coluna', async () => {
    const b = board('edicao');
    const t = await b.make('Exportar CSV');
    const err = await b.attempt(b.svc.editFrom('p', t.id, b.as('gio-1', { session: 'c-gio-1' }), { status: 'todo' }));
    expect(err).toBeInstanceOf(TaskError);
    expect((await b.get(t.id)).status).toBe('waiting');
  });

  it('a marca `parkedBy` não vem de edição: PATCH da tela não a aceita e o motivo de Aguardar a tira', async () => {
    const b = board('marca');
    const t = await b.make('Exportar CSV');
    await b.svc.update('p', t.id, { parkedBy: 'rui-1', staffId: 'ana-1' }, true);
    expect((await b.get(t.id)).parkedBy).toBe('gio-1');
  });

  it('a rota está liberada aos funcionários e à sandbox do Codex (só POST, no projeto do token) e o index a liga ao serviço', () => {
    const p = '/api/projects/proj-x/tasks/t-1a2b3c/move';
    expect(staffMayPost(p)).toBe(true);
    expect(sandboxVerdict('POST', p, 'proj-x')).toBeNull();
    expect(sandboxVerdict('GET', p, 'proj-x')).toMatchObject({ status: 403 });
    expect(sandboxVerdict('POST', p, 'outro')).toMatchObject({ status: 403 });
    expect(staffMayPost(`${p}/extra`)).toBe(false);
    const src = readFileSync(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    expect(src).toMatch(/tasks\/\$\{ID\}\/move\$`\)[\s\S]{0,400}tasks\.moveFrom\(id!, taskId!, caller, body\)/);
    expect(src).toMatch(/tasks\/\$\{ID\}\/move\$`\)[\s\S]{0,300}if \(fromBrowser\) throw new BadRequest/);
  });
});

describe('a ficha do gestor ensina a mover (Claude com o MCP, Claude sem ele e Codex)', () => {
  const profile = (over: Partial<StaffProfile> = {}) =>
    ({
      id: 'gio-1',
      projectId: 'proj-x',
      name: 'Gio',
      role: 'Orquestrador',
      portrait: null,
      reportsTo: [],
      mission: 'Passar o trabalho',
      firstTask: 'Leia o quadro',
      autonomy: 'acceptEdits',
      agents: [],
      skills: [],
      mcps: null,
      knowledge: [],
      rules: [],
      doneWhen: 'Quadro em dia',
      model: 'opus',
      effort: 'high',
      canHire: false,
      playbook: null,
      worktree: false,
      servers: [],
      browser: false,
      sessions: [],
      createdAt: '2026-10-26T00:00:00.000Z',
      updatedAt: '2026-10-26T00:00:00.000Z',
      ...over,
    }) as StaffProfile;
  const ctx = (over: Partial<FichaContext> = {}): FichaContext => ({
    company: 'Acme',
    projectName: 'painel',
    projectPath: 'C:\\www\\painel',
    managerNames: [],
    fichaPath: '.myco\\staff\\gio-1.md',
    memoryPath: '.myco\\staff\\gio-1.memory.md',
    mycoUrl: 'http://127.0.0.1:4848',
    team: [{ id: 'ana-1', name: 'Ana', role: 'Back-end', mission: 'Servidor.' }],
    ...over,
  });
  const route = (to: string) => `POST http://127.0.0.1:4848/api/projects/proj-x/tasks/<id da tarefa>/move com {"to": "${to}"}`;

  it('Claude com o MCP: a ferramenta e a rota de reserva; as regras (só o que ele pediu, só o que parou, nunca começou, só as duas colunas)', () => {
    const md = renderFicha(profile(), ctx({ tarefa: { mcp: true } }));
    expect(md).toContain('`mcp__myco-tarefa__tarefa_mover` (`tarefa`: o id; `para`: `a-fazer` ou `aguardar`)');
    expect(md).toContain(route('todo'));
    expect(md).toContain(route('waiting'));
    for (const rule of ['VOCÊ pediu (403 nas outras)', 'sem conversa da tarefa', 'só se foi você quem a deixou em Aguardar', 'só o usuário move, pelo Claudio’s Club (409 com o motivo)', 'Planejando, Fazendo, Revisão, Finalizado e Cancelada não se movem por aqui']) {
      expect(md, rule).toContain(rule);
    }
  });

  it('Claude sem o MCP e Codex: só a rota, igual; o Codex não ganha a palavra "revisor"', () => {
    for (const [quem, md] of [
      ['claude sem MCP', renderFicha(profile(), ctx({ tarefa: { mcp: false } }))],
      ['codex', renderFicha(profile({ engine: 'codex' }), ctx())],
    ] as const) {
      expect(md, quem).toContain(route('todo'));
      expect(md, quem).toContain(route('waiting'));
      expect(md, quem).not.toContain('tarefa_mover');
    }
    const paragraph = renderFicha(profile({ engine: 'codex' }), ctx())
      .split('\n')
      .find((l) => l.startsWith('Mover a tarefa que VOCÊ pediu'))!;
    expect(paragraph).toBeTruthy();
    expect(paragraph).not.toMatch(/revisor|agents?\b|Chrome|Monitor|mcp__/i);
  });

  it('sem equipe a seção não existe', () => {
    expect(renderFicha(profile(), ctx({ team: [] }))).not.toContain('/move');
  });
});
