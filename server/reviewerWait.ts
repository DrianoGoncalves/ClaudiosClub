import { z } from 'zod';
import { isClosed, type StaffProfile, type Task, type TaskHandoff, type TaskQuestion, type TaskReviewerWait } from '../shared/model';
import type { Caller } from './callers';
import { ESCALATE_AFTER_MS, REVIEW_WAIT_MS, failedRetry, retryDue } from './retryPolicy';

// Revisor sem resposta no prazo (t-1ff57a, parte 2): a dúvida ao revisor ou a revisão sem veredito não vai mais direto ao usuário. Vai a quem pediu a tarefa (`requestedBy`), que só ENCAMINHA: devolve ao
// mesmo revisor, pede a outro ou passa ao usuário. Ele não responde a dúvida nem aprova no lugar do revisor, e não tira o 🔴: a reprovação vale até um veredito válido. Passado o prazo dele, vai ao usuário.
// Mesmo desenho do `capWait` (limite de revisões, t-e0fae2: quem decide, aviso com retry, prazo e escalada); não é o mesmo código porque o fim é outro (encaminhar, não decidir a tarefa) e o `capWait`
// guarda os 🔴 e a entrega que a decisão julga. O estado `Task.reviewerWait` só existe com o gestor (`to: 'manager'`); depois de escalada fica como MARCA (`to: 'owner'`), para o tick não abri-la de novo.
// Sem importar `tasks.ts` (o módulo é chamado de lá): os erros, o envio e a conversa vêm pelo `WaitHost`.

/** Quantas vezes quem pediu pode encaminhar (devolver ao revisor ou pedir a outro) na mesma tarefa: depois disso a espera vai direto ao usuário, sem ciclo. */
export const REVIEWER_FORWARDS_MAX = 2;

const REVIEWER_ID = /^[a-z0-9-]{1,40}$/;
const REASON_MAX = 2000;

/**
 * O corpo de `POST .../tasks/:id/reviewer-forward`: `{ action: 'again' }` (devolver ao mesmo revisor, numa conversa nova), `{ action: 'other', reviewerId }` (pedir a outro revisor) ou
 * `{ action: 'escalate', reason? }` (passar ao usuário). Campo desconhecido é recusado (400).
 */
export const ForwardBody = z.discriminatedUnion(
  'action',
  [
    z.object({ action: z.literal('again') }).strict(),
    z.object({ action: z.literal('other'), reviewerId: z.string({ message: 'reviewerId: diga o id do outro revisor' }).regex(REVIEWER_ID, 'reviewerId: id de funcionário inválido') }).strict(),
    z.object({ action: z.literal('escalate'), reason: z.string().trim().max(REASON_MAX, `reason: no máximo ${REASON_MAX} caracteres`).optional() }).strict(),
  ],
  { message: "action: 'again' (devolver ao revisor), 'other' (pedir a outro, com reviewerId) ou 'escalate' (passar ao usuário)" },
);
export type Forward = z.infer<typeof ForwardBody>;

/** A espera de `t` que ainda vale: a da dúvida aberta (mesma `questionId`) ou a da revisão sem veredito (mesma conversa). Qualquer outra é velha (o tick a limpa). */
export function liveReviewerWait(t: Task, review: TaskHandoff | undefined): TaskReviewerWait | undefined {
  const w = t.reviewerWait;
  if (!w || isClosed(t)) return undefined;
  if (w.kind === 'doubt') return t.question && t.question.id === w.questionId && t.question.status !== 'answered' ? w : undefined;
  return t.status === 'review' && review && review.sessionId === w.sessionId && !review.verdict ? w : undefined;
}

/**
 * A revisão desta entrega ficou sem veredito além do prazo? O motivo, ou null. Dois jeitos: o revisor foi re-pedido uma vez (ver `chaseReviews`) e segue sem veredito (respondeu de novo sem ele, ou não
 * respondeu em `REVIEW_WAIT_MS`: é a condição de `stuckState`); ou a conversa dele no Claude não abriu em `ESCALATE_AFTER_MS` (`TaskHandoff.drop`, ver `ReviewerDrop`).
 */
export function silentReview(t: Task, review: TaskHandoff | undefined, now: number): string | null {
  // `protocolFail`: a revisão respondeu sem conseguir revisar (REPROVADO sem o bloco, de novo): o card espera o usuário (ver `stuckState`), não é revisor sem resposta.
  if (t.status !== 'review' || !review || !t.reviewerId || t.reviewerId !== review.staffId || review.verdict || review.protocolFail) return null;
  if (review.drop && now - Date.parse(review.drop.retry.firstAt) >= ESCALATE_AFTER_MS) return `o Claude não abriu a conversa do revisor em ${ESCALATE_AFTER_MS / 60_000} min (${review.drop.retry.lastError ?? 'sem detalhe'})`;
  if (review.reasked && review.reaskAt && ((review.doneAt && review.doneAt > review.reaskAt) || now - Date.parse(review.reaskAt) >= REVIEW_WAIT_MS)) return 'o revisor não deu o veredito (APROVADO ou REPROVADO), nem depois de pedido de novo';
  return null;
}

/** As funções de texto não confiável do `tasks.ts` (o texto de funcionário no aviso entra entre cercas, ver `untrustedMarked`). */
export interface TextFmt {
  line(text: string | null | undefined, max?: number): string;
  marked(intro: string, mark: string, text: string | null | undefined): string;
}

/**
 * O que quem pediu lê quando o revisor não responde: o que aconteceu, a dúvida (ou o que a revisão pede, dado de funcionário entre cercas), que a reprovação segue valendo e os três encaminhamentos:
 * devolver ao mesmo revisor, pedir a outro e passar ao usuário. Pela ferramenta `tarefa_encaminhar_revisor` no Claude com o MCP `myco-tarefa` (o curl costuma ser barrado pelo classificador do modo auto),
 * com o curl como alternativa; no Codex, só o curl. `api` é o endereço da API do motor DELE (a sandbox do Codex alcança outro); `use`, se o MCP chega a ele (`tarefaMcpOn`).
 */
export function reviewerWaitText(
  o: { api: string; use: boolean; title: string; fmt: TextFmt; withTool: (use: boolean, taskId: string, acao: 'devolver' | 'outro' | 'escalar', extra: string, curl: string) => string },
  t: Task,
  w: TaskReviewerWait,
  who: { reviewer: StaffProfile | null; worker: StaffProfile | null },
): string {
  const post = (json: string) => `curl -s -X POST -H "x-myco: 1" -H "x-myco-token: $MYCO_TOKEN" -H "content-type: application/json" -d '${json}' ${o.api}/tasks/${t.id}/reviewer-forward`;
  const reviewer = who.reviewer?.name ?? 'O revisor';
  const worker = who.worker?.name ?? 'O responsável';
  const head =
    w.kind === 'doubt'
      ? `[MyCo] ${reviewer} não respondeu à dúvida de ${worker} sobre a reprovação da tarefa “${o.title}” (id \`${t.id}\`): ${w.why}. A tarefa de ${worker} espera a resposta dele.`
      : `[MyCo] ${reviewer} não deu o veredito da revisão da tarefa “${o.title}” (id \`${t.id}\`): ${w.why}. A entrega de ${worker} espera a revisão.`;
  const doubt = w.kind === 'doubt' ? o.fmt.marked(`A dúvida de ${worker}`, 'DA DÚVIDA', t.question?.text ?? t.question?.questions?.map((x) => x.question).join('\n')) : '';
  return [
    head,
    doubt,
    'Você só ENCAMINHA: não responde a dúvida, não aprova nem tira o 🔴 no lugar do revisor. A reprovação vale até um veredito válido. Escolha:',
    `- Devolver ao mesmo revisor, numa conversa nova dele (o prazo recomeça): ${o.withTool(o.use, t.id, 'devolver', '', post('{"action": "again"}'))}.`,
    `- Pedir a outro revisor (informe o id dele, que não pode ser ${worker}): ${o.withTool(o.use, t.id, 'outro', '<id do outro revisor>', post('{"action": "other", "reviewerId": "<id do outro revisor>"}'))}.`,
    `- Passar ao usuário: ${o.withTool(o.use, t.id, 'escalar', '<o motivo, opcional>', post('{"action": "escalate"}'))}.`,
    `Sem encaminhamento em ${ESCALATE_AFTER_MS / 60_000} min, o pedido vai para a caixa do usuário.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** O que `ReviewerWaits` precisa do `TaskService`: as gravações, as conversas e os erros (404, 403 e 409 da rota) são dele. */
export interface WaitHost {
  fresh(projectId: string, taskId: string): Promise<Task | undefined>;
  change(projectId: string, taskId: string, fn: (t: Task) => Task): Promise<Task | null>;
  profile(projectId: string, staffId: string): Promise<StaffProfile | null>;
  /** Acrescenta a nota ao histórico (com o segredo mascarado). */
  noted(t: Task, note: string): Task;
  liveReview(t: Task): TaskHandoff | undefined;
  /** Há como avisar quem pediu (TaskServiceDeps.notify)? Sem isso a espera vai ao usuário. */
  canNotify(): boolean;
  /** Leva o texto à conversa de quem pediu (a dele, ou a mais recente se aquela não existe mais). */
  notify(projectId: string, staffId: string, text: string, sessionId?: string | null): Promise<void>;
  /** O texto do aviso: as ferramentas, o curl e o endereço da API são do motor de quem lê. */
  text(projectId: string, t: Task, w: TaskReviewerWait, who: { reviewer: StaffProfile | null; worker: StaffProfile | null; manager: StaffProfile }): string;
  /** A conversa que não vale mais deixa de ser da tarefa e é parada. */
  retire(sessionId: string): Promise<void>;
  /** Manda a dúvida (já marcada) ao revisor; falha vira nova tentativa ou escalada (ver `TaskService.sendDoubt`). */
  sendQuestion(projectId: string, taskId: string, qid: string): Promise<void>;
  /** Pede a revisão da entrega ao revisor `reviewerId` (conversa nova). `again`: o mesmo revisor de novo (no Claude, se a revisão anterior já era dele). `stale`: a tarefa mudou, nada foi feito. */
  askReview(projectId: string, task: Task, review: TaskHandoff, reviewerId: string, again: boolean): Promise<'opened' | 'stale'>;
  /** A dúvida passou ao usuário sem edição: a fila do funcionário anda (ver `TaskService.freeQueue`). */
  freeQueue(projectId: string, t: Task): void;
  /** Os erros da rota (403, 409 e 400), que `tasks.ts` define. */
  errors: { forbidden(message: string): Error; conflict(message: string): Error; invalid(message: string): Error };
}

export class ReviewerWaits {
  private readonly inFlight = new Set<string>();

  constructor(private readonly host: WaitHost) {}

  /** Quem encaminha: o gestor que pediu a tarefa (ainda na equipe, que não é o responsável nem o revisor, com como avisá-lo e dentro do teto de encaminhamentos) ou o usuário. */
  async decider(projectId: string, t: Task, reviewerId: string | undefined): Promise<'manager' | 'owner'> {
    if (!t.requestedBy || t.requestedBy === t.staffId || t.requestedBy === reviewerId || (t.reviewerForwards ?? 0) >= REVIEWER_FORWARDS_MAX || !this.host.canNotify()) return 'owner';
    return (await this.host.profile(projectId, t.requestedBy)) ? 'manager' : 'owner';
  }

  /**
   * A dúvida ao revisor passou do prazo sem resposta (`escalateDoubts`): abre a espera de quem pediu e o avisa. True se a espera dele existe (agora ou de antes): quem chama não escala ao usuário. False: quem
   * decide é o usuário (sem quem pediu, ou ele é o responsável ou o revisor, ou já esgotou os encaminhamentos, ou uma espera anterior desta dúvida já foi ao usuário), e quem chama escala como sempre.
   */
  async openDoubt(projectId: string, t: Task, why: string): Promise<boolean> {
    const q = t.question;
    if (!q || q.to !== 'reviewer' || q.status !== 'open' || isClosed(t)) return false;
    if (t.reviewerWait?.kind === 'doubt' && t.reviewerWait.questionId === q.id) return t.reviewerWait.to === 'manager';
    if ((await this.decider(projectId, t, q.reviewerId)) !== 'manager') return false;
    const at = new Date().toISOString();
    let opened = false;
    await this.host.change(projectId, t.id, (x) => {
      if (x.question?.id !== q.id || x.question.status !== 'open' || x.reviewerWait?.questionId === q.id) return x;
      opened = true;
      return this.host.noted({ ...x, reviewerWait: { kind: 'doubt', since: at, to: 'manager', why, questionId: q.id, notifyRetry: { attempts: 0, nextAt: at, firstAt: at } } }, `dúvida ao revisor sem resposta: ${why}; quem pediu encaminha`);
    });
    if (opened) await this.deliver(projectId, t.id);
    return true;
  }

  /** O tick: abre a espera da revisão sem veredito, leva o aviso (com retry), escala o que passou do prazo e limpa a espera que já não vale. Cada tarefa é isolada. */
  async chase(projectId: string, tasks: Task[], now: Date): Promise<void> {
    const at = now.getTime();
    for (const t of tasks) {
      try {
        await this.chaseOne(projectId, t, at);
      } catch {
        // A próxima rodada refaz (o que decide vem do estado gravado).
      }
    }
  }

  private async chaseOne(projectId: string, t: Task, at: number): Promise<void> {
    const review = this.host.liveReview(t);
    const w = liveReviewerWait(t, review);
    if (t.reviewerWait && !w) {
      // Velha (dúvida respondida ou escalada por outro caminho, revisão com veredito ou trocada): sai.
      await this.host.change(projectId, t.id, (x) => (x.reviewerWait?.since === t.reviewerWait!.since && !liveReviewerWait(x, this.host.liveReview(x)) ? { ...x, reviewerWait: undefined } : x));
      return;
    }
    if (!w) {
      const reason = review && !isClosed(t) ? silentReview(t, review, at) : null;
      if (reason) await this.openReview(projectId, t, review!, reason);
      return;
    }
    if (w.to !== 'manager') return;
    if (w.deliveredAt) {
      if (at - Date.parse(w.deliveredAt) >= ESCALATE_AFTER_MS) await this.escalate(projectId, t.id, w.since, `ninguém encaminhou em ${ESCALATE_AFTER_MS / 60_000} min`);
    } else if (w.notifyRetry && w.notifyRetry.attempts > 0 && at - Date.parse(w.notifyRetry.firstAt) >= ESCALATE_AFTER_MS) {
      await this.escalate(projectId, t.id, w.since, `o aviso a quem pediu não chegou em ${ESCALATE_AFTER_MS / 60_000} min`);
    } else if (retryDue(w.notifyRetry, at)) await this.deliver(projectId, t.id);
  }

  /** A revisão sem veredito: abre a espera de quem pediu (uma por conversa de revisão: com a marca já gravada, nada). Quem decide é o usuário: nada a gravar, o `stuckState` já o avisa. */
  private async openReview(projectId: string, t: Task, review: TaskHandoff, why: string): Promise<void> {
    if (t.reviewerWait?.sessionId === review.sessionId) return;
    if ((await this.decider(projectId, t, review.staffId)) !== 'manager') return;
    const at = new Date().toISOString();
    let opened = false;
    await this.host.change(projectId, t.id, (x) => {
      const r = this.host.liveReview(x);
      if (!r || r.sessionId !== review.sessionId || r.verdict || x.reviewerWait?.sessionId === review.sessionId) return x;
      opened = true;
      return this.host.noted({ ...x, reviewerWait: { kind: 'review', since: at, to: 'manager', why, sessionId: review.sessionId, notifyRetry: { attempts: 0, nextAt: at, firstAt: at } } }, `revisão sem veredito: ${why}; quem pediu encaminha`);
    });
    if (opened) await this.deliver(projectId, t.id);
  }

  /** Leva o aviso à conversa de quem pediu (a dele, ou a mais recente se aquela não existe mais). Chegou: `deliveredAt`, daqui contam os 30 min. Falhou: backoff; esgotado, ao usuário. Um por vez por card. */
  async deliver(projectId: string, taskId: string): Promise<void> {
    const key = `rwait:${projectId}:${taskId}`;
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      const t = await this.host.fresh(projectId, taskId);
      const w = t && liveReviewerWait(t, this.host.liveReview(t));
      if (!t || !w || w.to !== 'manager' || !w.notifyRetry) return;
      const [manager, worker, reviewer] = await Promise.all([
        t.requestedBy ? this.host.profile(projectId, t.requestedBy) : null,
        t.staffId ? this.host.profile(projectId, t.staffId) : null,
        (w.kind === 'doubt' ? t.question?.reviewerId : t.reviewerId) ? this.host.profile(projectId, (w.kind === 'doubt' ? t.question?.reviewerId : t.reviewerId)!) : null,
      ]);
      if (!manager || !this.host.canNotify()) {
        await this.escalate(projectId, taskId, w.since, manager ? 'sem como avisar quem pediu agora' : 'quem pediu não está mais no projeto');
        return;
      }
      try {
        await this.host.notify(projectId, manager.id, this.host.text(projectId, t, w, { reviewer, worker, manager }), t.requestedSession ?? null);
        const at = new Date().toISOString();
        await this.host.change(projectId, taskId, (x) => (x.reviewerWait?.since === w.since ? { ...x, reviewerWait: { ...x.reviewerWait, deliveredAt: at, notifyRetry: undefined } } : x));
      } catch (err) {
        const now = new Date();
        if (now.getTime() - Date.parse(w.notifyRetry.firstAt) >= ESCALATE_AFTER_MS) await this.escalate(projectId, taskId, w.since, `o aviso a quem pediu não chegou: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
        else await this.host.change(projectId, taskId, (x) => (x.reviewerWait?.since === w.since && x.reviewerWait.notifyRetry ? { ...x, reviewerWait: { ...x.reviewerWait, notifyRetry: failedRetry(x.reviewerWait.notifyRetry, err, now) } } : x));
      }
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * A espera passa ao usuário (aviso que não chegou, prazo sem encaminhamento ou o gestor passou adiante): a espera vira marca (`to: 'owner'`) e o que o usuário já via continua: a dúvida vira `escalated` (item da
   * caixa, a fila do funcionário anda) e a revisão sem veredito segue em `stuckState` ("ficou sem veredito"). Só vale para esta espera (`since`) e enquanto é do gestor.
   */
  async escalate(projectId: string, taskId: string, since: string, why: string): Promise<void> {
    const at = new Date().toISOString();
    let freed: Task | null = null;
    const out = await this.host.change(projectId, taskId, (t) => {
      const w = t.reviewerWait;
      if (!w || w.since !== since || w.to !== 'manager') return t;
      const mark = { ...t, reviewerWait: { ...w, to: 'owner' as const, escalatedAt: at, notifyRetry: undefined } };
      if (w.kind === 'review') return this.host.noted(mark, `revisor sem veredito: foi para você (${why})`);
      const q = t.question;
      if (!q || q.id !== w.questionId || q.status !== 'open') return this.host.noted(mark, `dúvida ao revisor: foi para você (${why})`);
      return (freed = this.host.noted({ ...mark, question: { ...q, status: 'escalated', escalatedAt: at, pending: undefined } }, `dúvida ao revisor sem resposta: foi para você (${why})`));
    });
    if (out && freed) this.host.freeQueue(projectId, out);
  }

  /**
   * O encaminhamento de quem pediu (ou do usuário): `again` (devolve ao MESMO revisor numa conversa nova, com o prazo recomeçando), `other` (pede a outro revisor: na dúvida, o outro a recebe; na revisão, ele
   * revisa a entrega e o veredito dele move a tarefa) ou `escalate`. NENHUM responde a dúvida, aprova ou tira o 🔴: a reprovação vale até um veredito válido. Só o usuário (`fromBrowser`) ou quem pediu a
   * tarefa, com o token da conversa dele, e este só enquanto a espera é dele (`to: 'manager'`: depois de escalada, 403); o responsável, o revisor e os outros levam 403. Sem espera aberta (já encaminhada, respondida,
   * outra entrega, cancelada): 409. Cada devolução ou pedido a outro gasta um dos `REVIEWER_FORWARDS_MAX`.
   */
  async forward(projectId: string, taskId: string, caller: Caller | null, fromBrowser: boolean, body: unknown): Promise<Task | null> {
    const me = fromBrowser ? null : (caller?.staffId ?? null);
    const { forbidden, conflict, invalid } = this.host.errors;
    if (!fromBrowser && (!me || caller?.projectId !== projectId)) throw forbidden('só o usuário (pelo Claudio’s Club) ou quem pediu a tarefa, com o token da conversa dele (x-myco-token), encaminha o revisor sem resposta');
    const parsed = ForwardBody.safeParse(body ?? {});
    if (!parsed.success) throw invalid(parsed.error.issues[0]?.message ?? 'pedido inválido');
    const input = parsed.data;
    const first = await this.host.fresh(projectId, taskId);
    if (!first) return null;
    if (!fromBrowser && first.requestedBy !== me) throw forbidden('só quem pediu a tarefa (ou o usuário) encaminha o revisor sem resposta dela');
    const w = liveReviewerWait(first, this.host.liveReview(first));
    if (!w) throw conflict('a tarefa não está esperando encaminhamento de revisor sem resposta: leia de novo');
    if (!fromBrowser && w.to !== 'manager') throw forbidden('o pedido passou ao usuário (sem encaminhamento no prazo, ou o aviso não chegou): só ele decide agora');
    const who = fromBrowser ? 'o usuário' : ((await this.host.profile(projectId, me!))?.name ?? me!);
    if (input.action === 'escalate') {
      await this.escalate(projectId, taskId, w.since, input.reason ? `${who}: ${input.reason}` : `${who} passou ao usuário`);
      return (await this.host.fresh(projectId, taskId)) ?? null;
    }
    const current = w.kind === 'doubt' ? first.question?.reviewerId : first.reviewerId;
    const other = input.action === 'other' ? input.reviewerId : undefined;
    if (other !== undefined) {
      if (other === first.staffId) throw invalid('o revisor precisa ser outro funcionário, não quem faz a tarefa');
      // Quem pediu a tarefa só encaminha: como revisor ele responderia a dúvida ou aprovaria no lugar do revisor (e fecharia o ciclo que `decider` evita).
      if (other === first.requestedBy) throw invalid('quem pediu a tarefa não pode ser o revisor: ele só encaminha, não responde nem aprova no lugar do revisor');
      if (other === current) throw invalid('esse já é o revisor: use `again` para devolver a ele');
      if (!(await this.host.profile(projectId, other))) throw invalid('revisor não encontrado neste projeto');
    }
    const gone = () => conflict('o encaminhamento já foi feito ou a tarefa mudou: leia de novo');
    if ((first.reviewerForwards ?? 0) >= REVIEWER_FORWARDS_MAX) throw conflict(`já foram ${REVIEWER_FORWARDS_MAX} encaminhamentos nesta tarefa: passe ao usuário (escalate)`);
    if (w.kind === 'doubt') await this.resendDoubt(projectId, first, w, other, who, gone);
    else await this.reaskReview(projectId, first, w, other, who, gone);
    return (await this.host.fresh(projectId, taskId)) ?? null;
  }

  /** Dúvida: a mesma pergunta vai ao mesmo revisor (ou a outro) numa conversa nova; a antiga deixa de valer, o prazo recomeça, a espera sai. */
  private async resendDoubt(projectId: string, first: Task, w: TaskReviewerWait, other: string | undefined, who: string, gone: () => Error): Promise<void> {
    const q = first.question!;
    const oldSession = q.managerSession;
    const at = new Date().toISOString();
    const to = other ?? q.reviewerId!;
    const name = (await this.host.profile(projectId, to))?.name ?? 'o revisor';
    let applied = false;
    await this.host.change(projectId, first.id, (t) => {
      const x = t.question;
      if (!x || x.id !== q.id || x.status !== 'open' || t.reviewerWait?.since !== w.since || t.reviewerWait.to !== 'manager') return t;
      applied = true;
      // Outro revisor não herda a troca para o Claude do anterior (a ficha dele decide o motor); o mesmo revisor a mantém.
      const { ranOn, ...rest } = x;
      const question: TaskQuestion = { ...rest, reviewerId: to, managerSession: undefined, resentAt: at, pending: { attempts: 0, nextAt: at, firstAt: at }, ...(other === undefined && ranOn && { ranOn }) };
      return this.host.noted({ ...t, question, reviewerWait: undefined, reviewerForwards: (t.reviewerForwards ?? 0) + 1 }, other ? `${who} passou a dúvida a ${name}` : `${who} devolveu a dúvida a ${name}: conversa nova`);
    });
    if (!applied) throw gone();
    if (oldSession) await this.host.retire(oldSession);
    await this.host.sendQuestion(projectId, first.id, q.id);
  }

  /** Revisão: a revisão é pedida de novo ao mesmo revisor (ou a outro) numa conversa nova; a antiga deixa de valer e a espera sai com o novo pedido. */
  private async reaskReview(projectId: string, first: Task, w: TaskReviewerWait, other: string | undefined, who: string, gone: () => Error): Promise<void> {
    const review = this.host.liveReview(first);
    if (!review || review.sessionId !== w.sessionId) throw gone();
    const opened = await this.host.askReview(projectId, first, review, other ?? review.staffId, other === undefined);
    if (opened !== 'opened') throw gone();
    await this.host.retire(review.sessionId);
    const name = (await this.host.profile(projectId, other ?? review.staffId))?.name ?? 'o revisor';
    await this.host.change(projectId, first.id, (t) =>
      t.reviewerWait?.since === w.since ? this.host.noted({ ...t, reviewerWait: undefined, reviewerForwards: (t.reviewerForwards ?? 0) + 1 }, other ? `${who} pediu a revisão a ${name}` : `${who} devolveu a revisão a ${name}: conversa nova`) : t,
    );
  }
}
