import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DeliveryProofs, Rejection, Task } from '../shared/model';
import { ApiError } from '../client/src/api';
import { ApproveSummary } from '../client/src/tasks/ApproveSummary';
import { approveSummary, openBlockers } from '../client/src/tasks/approveLines';
import { footerPlan } from '../client/src/tasks/detailActions';
import { OwnerRejectForm } from '../client/src/tasks/OwnerRejectForm';
import { checkRejectDraft, nextRejectKey, rejectFailure, sendOwnerReject, type OwnerRejectBody, type RejectKey } from '../client/src/tasks/ownerReject';

// "Reprovar" do dono e o resumo antes de aprovar, no rodapé do painel da tarefa em Revisão (rota `owner-reject`, ver tests/ownerReject.test.ts no servidor).
// O que se digita (motivo obrigatório, impedimentos opcionais), a chave de idempotência, os 409 em texto claro e as três linhas do resumo.

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const DELIVERED = ago(30);
const name = (id: string) => (id === 'rui-1' ? 'Rui' : id);

const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't-rej001', title: 'Exportar em CSV', description: 'd', status: 'review', staffId: 'ana-1', sessionId: 'sess-1', plan: null, branch: null, pr: null, history: [], createdAt: ago(90), updatedAt: ago(3), delivery: { at: DELIVERED, summary: 'feito' }, ...over }) as Task;

const rejection = (over: Partial<Rejection> = {}): Rejection => ({
  round: 1,
  at: ago(60),
  deliveryAt: ago(70),
  reviewer: { staffId: 'rui-1', name: 'Rui', sessionId: 's-r' },
  block: 'ok',
  blockers: [
    { id: 'R1', where: 'a.ts:10', problem: 'cubra o arquivo vazio', proof: 'teste' },
    { id: 'R2', where: 'b.ts:5', problem: 'texto em i18n', proof: 'grep' },
  ],
  ...over,
});

const proofs = (over: Partial<DeliveryProofs> = {}): DeliveryProofs => ({
  at: ago(10),
  typecheck: { status: 'ran', exitCode: 0 },
  tests: { status: 'ran', exitCode: 0, counts: { passed: 12, failed: 0, total: 12 } },
  ...over,
});

describe('checkRejectDraft: o que se digita', () => {
  const t0 = task();

  it('o motivo é obrigatório (só espaços não vale) e não pede prova nem arquivo:linha', () => {
    expect(checkRejectDraft(t0, { reason: '', items: [] })).toEqual({ ok: false, error: 'tasks.rejectReasonRequired' });
    expect(checkRejectDraft(t0, { reason: '   \n ', items: [] })).toEqual({ ok: false, error: 'tasks.rejectReasonRequired' });
    expect(checkRejectDraft(t0, { reason: ' refaça o desenho ', items: [] })).toEqual({ ok: true, content: { deliveryAt: DELIVERED, reason: 'refaça o desenho' } });
  });

  it('a entrega que o dono viu vai junto (null sem entrega gravada)', () => {
    expect(checkRejectDraft(task({ delivery: undefined }), { reason: 'x', items: [] })).toEqual({ ok: true, content: { deliveryAt: null, reason: 'x' } });
  });

  it('"+ outro impedimento": cada um com o problema e o "onde" opcional; o em branco é descartado', () => {
    const out = checkRejectDraft(t0, {
      reason: 'faltou coisa',
      items: [
        { problem: ' cubra o arquivo vazio ', where: ' a.ts:10 ' },
        { problem: '', where: '' },
        { problem: 'traduza o texto', where: '' },
      ],
    });
    expect(out).toEqual({ ok: true, content: { deliveryAt: DELIVERED, reason: 'faltou coisa', items: [{ problem: 'cubra o arquivo vazio', where: 'a.ts:10' }, { problem: 'traduza o texto' }] } });
  });

  it('"onde" sem o problema é recusado; texto acima dos tetos do servidor e mais de 10 itens também', () => {
    expect(checkRejectDraft(t0, { reason: 'x', items: [{ problem: '', where: 'a.ts:1' }] })).toEqual({ ok: false, error: 'tasks.rejectItemNeedsProblem' });
    expect(checkRejectDraft(t0, { reason: 'x'.repeat(2001), items: [] })).toEqual({ ok: false, error: 'tasks.rejectTooLong' });
    expect(checkRejectDraft(t0, { reason: 'x', items: [{ problem: 'p'.repeat(601), where: '' }] })).toEqual({ ok: false, error: 'tasks.rejectTooLong' });
    expect(checkRejectDraft(t0, { reason: 'x', items: [{ problem: 'p', where: 'w'.repeat(201) }] })).toEqual({ ok: false, error: 'tasks.rejectTooLong' });
    const eleven = Array.from({ length: 11 }, (_, n) => ({ problem: `p${n}`, where: '' }));
    expect(checkRejectDraft(t0, { reason: 'x', items: eleven })).toEqual({ ok: false, error: 'tasks.rejectTooMany' });
  });
});

describe('a chave de idempotência: retry não duplica', () => {
  const content = { deliveryAt: DELIVERED, reason: 'refaça' };

  it('o mesmo conteúdo reaproveita a chave; conteúdo editado leva chave nova', () => {
    let n = 0;
    const make = () => `owner-reject-k${++n}`;
    const first = nextRejectKey(null, content, make);
    expect(nextRejectKey(first, { ...content }, make)).toBe(first);
    expect(nextRejectKey(first, { ...content, reason: 'outro motivo' }, make).key).toBe('owner-reject-k2');
    expect(nextRejectKey(first, { ...content, deliveryAt: ago(1) }, make).key).toBe('owner-reject-k3');
  });

  it('a chave nova cabe no que o servidor aceita (8 a 100: letras, números e . _ : -)', async () => {
    const sent: OwnerRejectBody[] = [];
    await sendOwnerReject({ task: task(), draft: { reason: 'x', items: [] }, prev: null, post: async (b) => void sent.push(b) });
    expect(sent[0]!.key).toMatch(/^[A-Za-z0-9._:-]{8,100}$/);
  });
});

describe('o envio: motivo, 409 em texto claro e retry', () => {
  const draft = { reason: 'refaça com o outro desenho', items: [{ problem: 'cubra o arquivo vazio', where: 'a.ts:10' }] };
  const conflict = (message: string) => new ApiError(message, null, null, {}, 409);

  it('sem motivo não chama o servidor', async () => {
    let calls = 0;
    const out = await sendOwnerReject({ task: task(), draft: { reason: '  ', items: [] }, prev: null, post: async () => void calls++ });
    expect(out).toEqual({ kind: 'invalid', error: 'tasks.rejectReasonRequired' });
    expect(calls).toBe(0);
  });

  it('manda a entrega vista, o motivo, os itens e a chave', async () => {
    const sent: OwnerRejectBody[] = [];
    const out = await sendOwnerReject({ task: task(), draft, prev: null, post: async (b) => void sent.push(b) });
    expect(out.kind).toBe('sent');
    expect(sent).toEqual([{ deliveryAt: DELIVERED, reason: 'refaça com o outro desenho', items: [{ problem: 'cubra o arquivo vazio', where: 'a.ts:10' }], key: expect.any(String) }]);
  });

  it('resposta perdida e reenvio do mesmo conteúdo: a MESMA chave vai de novo (o servidor devolve a tarefa sem gravar outra reprovação)', async () => {
    const keys: string[] = [];
    let first = true;
    const post = async (b: OwnerRejectBody) => {
      keys.push(b.key);
      if (first) {
        first = false;
        throw new Error('Failed to fetch');
      }
    };
    const a = await sendOwnerReject({ task: task(), draft, prev: null, post });
    expect(a.kind).toBe('failed');
    const prev: RejectKey | null = a.kind === 'invalid' ? null : a.key;
    const b = await sendOwnerReject({ task: task(), draft, prev, post });
    expect(b.kind).toBe('sent');
    expect(keys[1]).toBe(keys[0]);
  });

  it('409 de entrega velha: texto claro e o card é relido; sem repetir o texto cru do servidor', async () => {
    const out = await sendOwnerReject({ task: task(), draft, prev: null, post: async () => Promise.reject(conflict('a entrega mudou desde que você a viu: leia de novo e reprove a entrega atual')) });
    expect(out).toMatchObject({ kind: 'failed', failure: { key: 'tasks.rejectStale', reload: true } });
  });

  it('409 de a tarefa já ter saído de Revisão também manda reler', () => {
    expect(rejectFailure(conflict('a tarefa não está em Revisão (está em doing): leia de novo'))).toMatchObject({ key: 'tasks.rejectStale', reload: true });
  });

  it('409 de revisão em curso (ou veredito sendo aplicado, ou mescla): pede esperar, sem reler', () => {
    for (const m of ['a revisão automática desta entrega está em curso: espere o veredito dela', 'a revisão automática já deu o veredito e ele está sendo aplicado: espere', 'a mescla desta entrega está em andamento: espere terminar']) {
      expect(rejectFailure(conflict(m)), m).toMatchObject({ key: 'tasks.rejectBusy', reload: false });
    }
  });

  it('outro erro (403, 409 desconhecido, rede) mostra a mensagem do servidor como veio', () => {
    expect(rejectFailure(new ApiError('só você reprova', null, null, {}, 403))).toEqual({ key: null, message: 'só você reprova', reload: false });
    expect(rejectFailure(conflict('a chave já foi usada em outra reprovação com outro conteúdo: use uma chave nova'))).toMatchObject({ key: null, reload: false });
    expect(rejectFailure(new Error('Failed to fetch'))).toMatchObject({ key: null, message: 'Failed to fetch' });
  });
});

describe('o botão Reprovar no rodapé', () => {
  const plan = (t: Task, over: Partial<Parameters<typeof footerPlan>[0]> = {}) => footerPlan({ task: t, asks: [], queuePos: 0, canOpenPermission: false, hasChat: true, ...over });

  it('aparece ao lado do Aprovar em Revisão: antes da primária, ou logo depois do Aprovar quando ele desce', () => {
    const p = plan(task());
    expect(p.primary).toBe('approve');
    expect(p.secondary.at(-1)).toBe('reject');
    const down = plan(task(), { planWaiting: true });
    expect(down.primary).toBe('openChat');
    expect(down.secondary.slice(down.secondary.indexOf('approve'), down.secondary.indexOf('approve') + 2)).toEqual(['approve', 'reject']);
  });

  it('vale também com o limite de revisões atingido; fora de Revisão não existe', () => {
    const cap = task({ reviewRounds: 3, capWait: { since: ago(5), deliveryAt: DELIVERED, sha: null, to: 'owner', items: [] } });
    expect(plan(cap).secondary).toContain('reject');
    for (const status of ['todo', 'doing', 'done', 'cancelled', 'waiting'] as const) expect(plan(task({ status })).secondary, status).not.toContain('reject');
  });

  it('só o ícone: o texto vai no title (hover) e no aria-label; motivo obrigatório; nenhum impedimento até pedir', () => {
    const html = renderToStaticMarkup(createElement(OwnerRejectForm, { projectId: 'p', task: task(), onChanged: () => {} }));
    expect(html).toMatch(/<summary class="btn-secondary btn-icon is-reject" title="Reprovar entrega" aria-label="Reprovar entrega">/);
    expect(html).toMatch(/<textarea id="[^"]+" rows="3" required="" maxLength="2000"/);
    expect(html).toContain('Motivo da reprovação (obrigatório)');
    expect(html).toContain('outro impedimento');
    expect(html).not.toContain('<fieldset');
    // Sem motivo digitado o envio fica desligado.
    expect(html).toMatch(/title="Reprovar e devolver ao responsável" aria-label="Reprovar e devolver ao responsável" disabled=""/);
  });
});

describe('o resumo antes de aprovar: bloqueadores, testes e revisão', () => {
  it('só em Revisão, sempre com as três linhas, nesta ordem', () => {
    expect(approveSummary(task({ status: 'doing' }), name)).toEqual([]);
    expect(approveSummary(task(), name).map((l) => l.id)).toEqual(['blockers', 'tests', 'review']);
  });

  it('bloqueadores: nenhum sem reprovação; os da última reprovação abertos enquanto a entrega nova não foi aprovada', () => {
    expect(openBlockers(task())).toEqual([]);
    const rejected = task({ rejections: [rejection()] });
    expect(openBlockers(rejected).map((b) => b.id)).toEqual(['R1', 'R2']);
    const line = approveSummary(rejected, name)[0]!;
    expect(line).toMatchObject({ tone: 'fail', text: '2 bloqueadores ainda abertos' });
    expect(line.items).toHaveLength(2);
  });

  it('bloqueadores: a entrega atual aprovada pelo revisor fecha todos; o item que o revisor retirou sai; o do limite de revisões vale', () => {
    const approved = task({ rejections: [rejection()], review: { staffId: 'rui-1', sessionId: 's', at: ago(20), doneAt: ago(15), verdict: 'approved' } });
    expect(openBlockers(approved)).toEqual([]);
    const withdrawn = task({ rejections: [rejection({ contested: { at: ago(40), items: [{ id: 'R1', where: '', problem: '', answer: '', decision: 'withdraw' }] } })] });
    expect(openBlockers(withdrawn).map((b) => b.id)).toEqual(['R2']);
    const cap = task({ capWait: { since: ago(5), deliveryAt: DELIVERED, sha: null, to: 'owner', items: [{ id: 'R9', where: '', problem: 'sobrou' }] } });
    expect(openBlockers(cap).map((b) => b.id)).toEqual(['R9']);
  });

  it('bloqueadores: a reprovação da MESMA entrega (a atual) não conta, e a do dono sem itens vira um item geral', () => {
    expect(openBlockers(task({ rejections: [rejection({ deliveryAt: DELIVERED })] }))).toEqual([]);
    const owner = rejection({ block: 'absent', blockers: [], raw: 'refaça o desenho', by: 'owner', reason: 'refaça o desenho' });
    expect(openBlockers(task({ rejections: [owner] }))).toEqual([{ id: 'GERAL', where: '', problem: 'refaça o desenho' }]);
    expect(approveSummary(task({ rejections: [owner] }), name)[0]!.text).toBe('1 bloqueador ainda aberto');
  });

  it('testes: as provas desta entrega (testes e tsc); falha nova aparece como nova; prova velha não vale', () => {
    expect(approveSummary(task({ proofs: proofs() }), name)[1]).toMatchObject({ tone: 'ok', text: 'Testes: 12 passaram · tsc limpo' });
    const failed = proofs({
      tests: { status: 'ran', exitCode: 1, counts: { passed: 10, failed: 2, total: 12 }, failures: [{ id: 'a > b', file: 'a.test.ts', baseline: 'new' }, { id: 'c > d', file: 'c.test.ts', baseline: 'base' }] },
      typecheck: { status: 'ran', exitCode: 2, errors: 3 },
    });
    expect(approveSummary(task({ proofs: failed }), name)[1]).toMatchObject({ tone: 'fail', text: 'Testes: 2 falharam (1 novos) · tsc: 3 erros' });
    expect(approveSummary(task({ proofs: proofs({ at: ago(120) }) }), name)[1]).toMatchObject({ tone: 'warn', text: 'Testes: sem resultado desta entrega' });
    expect(approveSummary(task({ proofs: proofs({ tests: { status: 'unavailable', reason: 'fila cheia' } }) }), name)[1]).toMatchObject({ tone: 'warn', text: 'Testes: não rodaram · tsc limpo' });
  });

  it('testes: sem provas do Club, vale o último teste rodado depois da entrega; antes dela não vale', () => {
    const run = (ok: boolean, at: string) => ({ command: 'npm test', ok, output: '', ms: 1, at, counts: ok ? { passed: 5, failed: 0, total: 5 } : { passed: 3, failed: 2, total: 5 } });
    expect(approveSummary(task({ tests: run(true, ago(5)) }), name)[1]).toMatchObject({ tone: 'ok', text: 'Testes: 5 passaram' });
    expect(approveSummary(task({ tests: run(false, ago(5)) }), name)[1]).toMatchObject({ tone: 'fail', text: 'Testes: 2 falharam' });
    expect(approveSummary(task({ tests: run(true, ago(200)) }), name)[1]!.text).toBe('Testes: sem resultado desta entrega');
  });

  it('revisão: aprovada, em andamento, sem veredito, que não conseguiu, de entrega anterior e sem revisão', () => {
    const review = (over: Partial<NonNullable<Task['review']>>) => approveSummary(task({ review: { staffId: 'rui-1', sessionId: 's', at: ago(20), ...over } }), name)[2]!;
    expect(review({ doneAt: ago(10), verdict: 'approved' })).toMatchObject({ tone: 'ok', text: 'Revisada e aprovada por Rui' });
    expect(review({})).toMatchObject({ tone: 'warn', text: 'Revisão de Rui ainda em andamento' });
    expect(review({ doneAt: ago(10), verdict: null })).toMatchObject({ tone: 'warn', text: 'Revisão de Rui respondeu sem veredito' });
    expect(review({ doneAt: ago(10), protocolFail: 'sem bloco' })).toMatchObject({ tone: 'warn', text: 'A revisão de Rui não conseguiu revisar' });
    expect(review({ doneAt: ago(10), verdict: 'approved', superseded: true })).toMatchObject({ tone: 'warn', text: 'Esta entrega não teve revisão' });
    expect(review({ at: ago(60), doneAt: ago(50), verdict: 'approved' })).toMatchObject({ tone: 'warn', text: 'Esta entrega não teve revisão' });
    expect(approveSummary(task(), name)[2]).toMatchObject({ tone: 'warn', text: 'Esta entrega não teve revisão' });
  });

  it('o render mostra as três linhas, os itens abertos (no máximo 3, o resto "e mais N") e o texto completo no hover', () => {
    const many = rejection({ blockers: Array.from({ length: 5 }, (_, n) => ({ id: `R${n + 1}`, where: 'a.ts:1', problem: `problema ${n + 1}`, proof: '' })) });
    const html = renderToStaticMarkup(createElement(ApproveSummary, { lines: approveSummary(task({ rejections: [many], proofs: proofs() }), name) }));
    expect(html).toContain('aria-label="Resumo antes de aprovar"');
    for (const id of ['blockers', 'tests', 'review']) expect(html).toContain(`data-sum="${id}"`);
    expect(html).toContain('5 bloqueadores ainda abertos');
    expect(html).toContain('title="R1 · a.ts:1: problema 1"');
    expect(html).not.toContain('problema 4');
    expect(html).toContain('e mais 2 no card');
  });
});
