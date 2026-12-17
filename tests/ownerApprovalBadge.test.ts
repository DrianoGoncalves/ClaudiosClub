import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeSummary } from '../client/src/tasks/codeSummary';
import { TasksBoard } from '../client/src/tasks/TasksBoard';
import { TaskService } from '../server/tasks';
import { AUTO_REVIEW_ROUNDS, type StaffProfile, type Task } from '../shared/model';
import { OWNER_APPROVED_NOTE, ownerApprovedAt, ownerOverrulesRejection } from '../shared/ownerApproval';
import { removeTemp } from './support/tmp';

// t-35d179 (refaz o t-3459a9, com o t-da8272): depois de uma reprovação, o "Aprovar entrega" do dono põe "Aprovada por você" no lugar do "Reprovada por <revisor>", no cartão e no resumo
// da seção "Código, revisão e deploy". O teste usa o serviço de verdade (a reprovação, o limite de revisões e a aprovação gravam o histórico) e lê o card como a tela o lê.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-ownerok-'));
});
afterAll(() => removeTemp(root));

const person = (id: string, name: string, over: Partial<StaffProfile> = {}) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [], reportsTo: [], projectId: 'p', ...over }) as unknown as StaffProfile;
const BLOCK = '[BLOQUEADORES]\nR1 | a.ts:1 | quebrou o export | rode o teste do export | bug\n[/BLOQUEADORES]';
const noop = () => {};

/** Ana faz, Rui revisa e reprova até o limite de revisões: o card fica em "revisão" à espera do dono, com a reprovação gravada. */
async function rejectedCard(dirName: string) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = { 'ana-1': person('ana-1', 'Ana'), 'rev-1': person('rev-1', 'Rui', { role: 'Revisor' }) };
  const said = new Map<string, string>();
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId) => `${staffId}-${++n}`,
    sendTo: async (_p, session) => session,
    branchFor: async () => null,
    isWorking: () => false,
    isSessionWorking: () => false,
    lastText: (session) => said.get(session) ?? null,
    notify: async () => {},
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
  });
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  const created = (await svc.create('p', { title: 'Relatório', description: 'desc', acceptance: 'critério', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
  await svc.start('p', created.id);
  const work = (await get(created.id)).sessionId!;
  await svc.onTurnDone(work);
  for (let i = 0; i < AUTO_REVIEW_ROUNDS; i++) {
    const review = (await get(created.id)).review!.sessionId;
    said.set(review, `REPROVADO\n🔴 a.ts:1 quebrou o export\n${BLOCK}`);
    await svc.onTurnDone(review);
    await svc.onTurnDone(work);
  }
  return { svc, get, id: created.id };
}

const staff = [person('rev-1', 'Rui', { role: 'Revisor' })] as StaffProfile[];
/** O quadro com a tarefa aberta: o cartão antes do detalhe, e o detalhe (onde mora o resumo da seção de código). */
function render(task: Task) {
  const out = renderToStaticMarkup(createElement(TasksBoard, { projectId: 'p', projectName: 'Projeto', staff, costs: null, onClose: noop, onOpenStaff: noop, onChanged: noop, initialTasks: [task], initialTaskId: task.id }));
  const at = out.indexOf('<aside class="task-detail">');
  expect(at).toBeGreaterThan(0);
  return { card: out.slice(0, at), detail: out.slice(at) };
}

describe('Aprovar entrega depois de uma reprovação', () => {
  it('o cartão e o resumo da seção de código dizem "Aprovada por você", e não "Reprovada por Rui"', async () => {
    const b = await rejectedCard('limite');
    const before = await b.get(b.id);
    expect(before).toMatchObject({ status: 'review', review: { verdict: 'rejected' } });
    // Antes do clique, o resumo ainda lê a reprovação do Rui.
    expect(codeSummary(before, (id) => (id === 'rev-1' ? 'Rui' : id))).toBe('Reprovada por Rui');
    expect(render(before).detail).toContain('Reprovada por Rui');

    // O fluxo real: o clique do dono (a tela manda `{ status: 'done' }` com o dono) e o card como ficou gravado.
    const approved = (await b.svc.update('p', b.id, { status: 'done' }, true))!;
    expect(approved.status).toBe('done');
    expect(approved.review).toMatchObject({ verdict: 'rejected' }); // o servidor não apaga a reprovação: quem manda é a ordem no histórico
    expect(ownerApprovedAt(approved)).toBe(approved.history.at(-1)!.at);
    expect(ownerOverrulesRejection(approved)).toBe(true);

    const saved = await b.get(b.id);
    const { card, detail } = render(saved);
    expect(card).toContain('Aprovada por você');
    expect(card).not.toContain('Reprovada por');
    expect(detail).toContain('Aprovada por você');
    expect(detail).not.toContain('Reprovada por');
    expect(codeSummary(saved, (id) => id)).toBe('Aprovada por você');
  });

  it('uma reprovação NOVA, depois da aprovação do dono, volta a valer', async () => {
    const b = await rejectedCard('depois');
    const approved = (await b.svc.update('p', b.id, { status: 'done' }, true))!;
    const later = new Date(Date.parse(approved.history.at(-1)!.at) + 60_000).toISOString();
    const again: Task = { ...approved, review: { ...approved.review!, verdict: 'rejected', doneAt: later } };
    expect(ownerOverrulesRejection(again)).toBe(false);
    expect(codeSummary(again, () => 'Rui')).toBe('Reprovada por Rui');
  });

  it('card com worktree própria: a nota do "Aprovar entrega" (antes da junção) também vale como aprovação do dono', () => {
    const at = '2026-12-16T10:00:00.000Z';
    const task = {
      review: { staffId: 'rev-1', sessionId: 's', at: '2026-12-16T09:00:00.000Z', doneAt: '2026-12-16T09:30:00.000Z', verdict: 'rejected' },
      history: [{ at, status: 'review', by: 'auto', note: OWNER_APPROVED_NOTE }],
    } as unknown as Task;
    expect(ownerApprovedAt(task)).toBe(at);
    expect(ownerOverrulesRejection(task)).toBe(true);
    // A junção que fecha o card é do sistema (`by: 'auto'`, "mesclado em ...") e não conta como a aprovação.
    const merged = { ...task, history: [{ at: '2026-12-16T09:45:00.000Z', status: 'done', by: 'auto', note: 'mesclado em main (abc1234)' }] } as unknown as Task;
    expect(ownerApprovedAt(merged)).toBeNull();
    expect(ownerOverrulesRejection(merged)).toBe(false);
  });
});
