import { describe, expect, it } from 'vitest';
import { reviewStageOf, reviewerApproves } from '../server/reviewStage';
import type { DeliveryProof, DeliveryProofs, ProofFailure, Task, TaskHandoff } from '../shared/model';

// t-e7a5a6: a Revisão tem três etapas (provas → revisor → mescla automática) e o card só está aprovado com todas verdes; sem mescla automática, provas + revisor.

const DELIVERY = '2026-11-29T10:00:00.000Z';
const AFTER = '2026-11-29T10:05:00.000Z';
const review = (over: Partial<TaskHandoff> = {}): TaskHandoff => ({ staffId: 'rev-1', sessionId: 's-rev', at: AFTER, doneAt: AFTER, verdict: 'approved', ...over });
const ran = (failures?: ProofFailure[]): DeliveryProof => ({ status: 'ran', ...(failures && { failures, failuresTotal: failures.length }) });
const proofs = (over: Partial<DeliveryProofs> = {}): DeliveryProofs => ({ at: AFTER, typecheck: ran(), tests: ran(), ...over });
/** Uma falha NOVA e que toca a entrega (a que conta contra ela, ver `failureWeight`). */
const counting: ProofFailure = { id: 'tests/a.test.ts > x', file: 'tests/a.test.ts', baseline: 'new', touches: 'src/a.ts' };

const card = (over: Partial<Task> = {}): Task =>
  ({ id: 't-aaaaaa', title: 'Card', status: 'review', history: [], delivery: { at: DELIVERY }, reviewerId: 'rev-1', proofs: proofs(), review: review(), ...over }) as unknown as Task;

describe('reviewStageOf: o card só está aprovado com a revisão inteira verde', () => {
  it('projeto com mescla automática: provas e revisor verdes, mescla ainda por fazer = em revisão na etapa mescla, NÃO aprovado', () => {
    const t = card();
    expect(reviewStageOf(t, t.review, true)).toEqual({ stage: 'merge', proofs: 'pass', reviewer: 'pass', merge: 'pending', approved: false });
  });

  it('projeto com mescla automática: tudo verde e mesclado = aprovado (pronto)', () => {
    const t = card({ status: 'done', merged: { at: AFTER, sha: 'abc1234', branch: 'myco/x', base: 'main' } });
    expect(reviewStageOf(t, t.review, true)).toMatchObject({ stage: 'done', proofs: 'pass', reviewer: 'pass', merge: 'pass', approved: true });
  });

  it('projeto SEM mescla automática: aprovado = provas + revisor (a mescla não se aplica)', () => {
    const t = card();
    expect(reviewStageOf(t, t.review, false)).toEqual({ stage: 'done', proofs: 'pass', reviewer: 'pass', merge: 'na', approved: true });
  });

  it('prova com falha nova que toca a entrega: etapa das provas, não aprovado, mesmo com o veredito aprovado', () => {
    const t = card({ proofs: proofs({ tests: ran([counting]) }) });
    expect(reviewStageOf(t, t.review, false)).toMatchObject({ stage: 'proofs', proofs: 'fail', approved: false });
  });

  it('prova com falha que já existia na base não conta contra o card', () => {
    const t = card({ proofs: proofs({ tests: ran([{ ...counting, baseline: 'base' }]) }) });
    expect(reviewStageOf(t, t.review, false)).toMatchObject({ proofs: 'pass', approved: true });
  });

  it('aguardando as provas (proofWait): etapa das provas, esperando', () => {
    const t = card({ proofWait: { since: AFTER, deliveryAt: DELIVERY, kind: 'queue', reason: 'fila', tries: 0 } as Task['proofWait'], review: undefined });
    expect(reviewStageOf(t, undefined, true)).toMatchObject({ stage: 'proofs', proofs: 'waiting', approved: false });
  });

  it('prova de entrega anterior (gravada antes da entrega) não diz nada sobre esta', () => {
    const t = card({ proofs: proofs({ at: '2026-11-29T09:00:00.000Z', tests: ran([counting]) }) });
    expect(reviewStageOf(t, t.review, false)).toMatchObject({ proofs: 'na', approved: true });
  });

  it('revisor ainda sem veredito: etapa do revisor; reprovado: falhou', () => {
    const open = card({ review: review({ verdict: null, doneAt: undefined }) });
    expect(reviewStageOf(open, open.review, true)).toMatchObject({ stage: 'reviewer', reviewer: 'pending', approved: false });
    const no = card({ review: review({ verdict: 'rejected' }) });
    expect(reviewStageOf(no, no.review, true)).toMatchObject({ stage: 'reviewer', reviewer: 'fail', approved: false });
    // Revisão superada (entrega nova): a da entrega de agora ainda não existe.
    const old = card({ review: review({ superseded: true }) });
    expect(reviewStageOf(old, undefined, true)).toMatchObject({ reviewer: 'pending', approved: false });
  });

  it('mescla devolvida por teste vermelho: o veredito segue gravado (`approved`), mas o revisor fica "superado", a mescla "falhou" e o card NÃO está aprovado', () => {
    const r = review({ overruled: { by: 'merge', at: AFTER, deliveryAt: DELIVERY } });
    const t = card({ review: r });
    expect(r.verdict).toBe('approved');
    expect(reviewerApproves(r)).toBe(false);
    expect(reviewStageOf(t, r, true)).toMatchObject({ reviewer: 'overruled', merge: 'fail', approved: false });
    // Também em projeto sem mescla automática: o revisor superado não aprova.
    expect(reviewStageOf(t, r, false)).toMatchObject({ reviewer: 'overruled', approved: false });
  });

  it('a mescla espera: principal vermelho, card aberto no caminho, principal sujo ou parada; o motivo vai em `mergeWait`', () => {
    const wait = (why: 'main-red' | 'open-card' | 'main-dirty') =>
      card({ autoMerge: { verdict: { sessionId: 's-rev', deliveryAt: DELIVERY }, sha: 'abc', by: 'Rui', since: AFTER, wait: { why, detail: 'x', since: AFTER } } });
    for (const why of ['main-red', 'open-card', 'main-dirty'] as const) {
      const t = wait(why);
      expect(reviewStageOf(t, t.review, true)).toMatchObject({ stage: 'merge', reviewer: 'pass', merge: 'waiting', mergeWait: why, approved: false });
    }
    const stopped = card({ autoMerge: { verdict: { sessionId: 's-rev', deliveryAt: DELIVERY }, sha: 'abc', by: 'Rui', since: AFTER, stopped: { detail: 'x', at: AFTER } } });
    expect(reviewStageOf(stopped, stopped.review, true)).toMatchObject({ merge: 'waiting', mergeWait: 'stopped', approved: false });
  });

  it('só card em revisão ou pronto tem etapas; pronto sem revisão nem mescla (concluído à mão) não tem', () => {
    expect(reviewStageOf(card({ status: 'doing' }), undefined, true)).toBeUndefined();
    expect(reviewStageOf(card({ status: 'done', review: undefined, proofs: undefined }), undefined, true)).toBeUndefined();
  });
});
