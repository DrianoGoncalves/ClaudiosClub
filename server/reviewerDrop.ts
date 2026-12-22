import { isClosed, type EngineOverride, type StaffProfile, type Task, type TaskHandoff, type TaskQuestion, type TurnCapHit } from '../shared/model';
import { ESCALATE_AFTER_MS, failedRetry, retryDue } from './retryPolicy';

// Revisor do Codex cuja conversa caiu (t-1ff57a): a dúvida ao revisor ou o pedido de revisão passa, UMA vez e na hora, ao MESMO revisor no Claude (mesma ficha e contexto, só leitura, o mesmo commit da
// entrega), em vez de ficar parada até o prazo. O fallback "revisor Codex desligado → Claude" (`ReviewerRanOn.why: 'codex-off'`, t-e0fae2) cobria só a revisão. Aqui só a decisão e o estado; o que
// abre a conversa e grava no quadro é do `TaskService`, pelo `DropHost`. Sem importar `tasks.ts` (o módulo é chamado de lá).

/** O Claude no lugar do Codex para o revisor de ficha do Codex: o secundário Claude da ficha, se ela tem um, senão o padrão do Claude (`model` vazio, que não vai à linha de comando). Null se a ficha não é do Codex. */
export function claudeForCodexReviewer(reviewer: StaffProfile): EngineOverride | null {
  if (reviewer.engine !== 'codex') return null;
  const sec = reviewer.fallback?.engine === 'claude' ? reviewer.fallback : null;
  return { engine: 'claude', model: sec?.model ?? '', ...(sec?.effort && { effort: sec.effort }) };
}

/** A conversa caiu e a retomada automática se esgotou (ver `ChatManager.planRetry`)? Só este caso troca de motor: ação cortada pela metade (`cut`) e interrupção manual não. */
export const retryExhausted = (cap: TurnCapHit | null | undefined): boolean => cap?.kind === 'retry' && cap.why === 'exhausted';

/** Desde quando a dúvida ao revisor espera resposta: a troca para o Claude e a devolução por quem pediu recomeçam o prazo (a conversa nova não herda o tempo gasto na anterior). */
export const doubtClock = (q: TaskQuestion): string => [q.askedAt, q.ranOn?.at, q.resentAt].reduce<string>((a, b) => (b && b > a ? b : a), q.askedAt);

/** A dúvida ao revisor, aberta e ainda na conversa `session` do Codex (sem troca feita): a que pode passar ao Claude. */
export const droppableQuestion = (t: Task, session: string): TaskQuestion | null => {
  const q = t.question;
  return !isClosed(t) && q?.to === 'reviewer' && q.status === 'open' && q.managerSession === session && !q.ranOn ? q : null;
};

/** A revisão desta entrega, sem veredito e ainda na conversa `session` do Codex (sem troca feita). `review` vem de `liveReview` (só a da entrega de agora). */
export const droppableReview = (t: Task, review: TaskHandoff | undefined, session: string): TaskHandoff | null =>
  t.status === 'review' && review && review.sessionId === session && !review.verdict && !review.ranOn && !isClosed(t) ? review : null;

/** A troca da dúvida: a conversa antiga sai, a marca `ranOn` entra e o envio ao Claude fica pendente para já (o `sendDoubt` e o tick o fazem, e refazem depois de um reinício). */
export function withDroppedQuestion(t: Task, q: TaskQuestion, who: string, sha: string | null, now: Date, noted: (t: Task, note: string) => Task): Task {
  const at = now.toISOString();
  const ranOn = { engine: 'claude' as const, why: 'codex-dropped' as const, sha, fromSession: q.managerSession!, at };
  const note = `dúvida ao revisor passada a ${who} no Claude (a conversa dele no Codex caiu e a retomada se esgotou)${sha ? `, entrega ${sha.slice(0, 7)}` : ''}`;
  return noted({ ...t, question: { ...q, managerSession: undefined, ranOn, pending: { attempts: 0, nextAt: at, firstAt: at } } }, note);
}

/** O que `ReviewerDrop` precisa do `TaskService` (as gravações e a conversa nova são dele). */
export interface DropHost {
  fresh(projectId: string, taskId: string): Promise<Task | undefined>;
  change(projectId: string, taskId: string, fn: (t: Task) => Task): Promise<Task | null>;
  profile(projectId: string, staffId: string): Promise<StaffProfile | null>;
  /** Acrescenta a nota ao histórico (com o segredo mascarado). */
  noted(t: Task, note: string): Task;
  /** A revisão desta entrega (ver `liveReview`). */
  liveReview(t: Task): TaskHandoff | undefined;
  /** O motivo da parada da conversa, se ela parou (ver `ChatManager.turnCapOf`). */
  turnCap(sessionId: string): TurnCapHit | null;
  /** Espera a decisão de retomada da conversa terminar: só depois dela o motivo da parada existe. */
  settleRetry(sessionId: string): Promise<void>;
  /** A conversa antiga deixa de ser da tarefa e é parada. */
  retire(sessionId: string): Promise<void>;
  /** Manda a dúvida (já marcada) ao Claude; falha vira nova tentativa ou escalada (ver `TaskService.sendDoubt`). */
  sendQuestion(projectId: string, taskId: string, qid: string): Promise<void>;
  /** Pede a MESMA revisão ao mesmo revisor no Claude. `stale`: a tarefa mudou (cancelada, entrega nova, outra revisão), nada foi feito. Falha ao abrir: lança. */
  reopenReview(projectId: string, task: Task, review: TaskHandoff, override: EngineOverride, fromSession: string): Promise<'opened' | 'stale'>;
}

/** Onde a conversa parada está: o que o `TaskService` sabe dela (`where`). */
export interface DropWhere {
  projectId: string;
  taskId: string;
  role: string;
}

export class ReviewerDrop {
  private readonly inFlight = new Set<string>();

  constructor(private readonly host: DropHost) {}

  /** Fim de turno ou saída de uma conversa que o Codex rodou (`onIdle`): se é de dúvida ou de revisão e a retomada se esgotou, passa ao Claude. True se trocou. */
  async onEnded(where: DropWhere, sessionId: string): Promise<boolean> {
    if (where.role !== 'question' && where.role !== 'review') return false;
    await this.host.settleRetry(sessionId).catch(() => {});
    if (!retryExhausted(this.host.turnCap(sessionId))) return false;
    return where.role === 'question' ? this.dropQuestion(where.projectId, where.taskId, sessionId) : this.dropReview(where.projectId, where.taskId, sessionId);
  }

  /** O tick: o que perdeu o aviso do fim de turno (o servidor reiniciou, ou o envio ao Claude falhou). Cada um é isolado: o que falha não segura o próximo. */
  async sweep(projectId: string, tasks: Task[], now: Date): Promise<void> {
    for (const t of tasks) {
      if (isClosed(t)) continue;
      const q = t.question;
      if (q?.to === 'reviewer' && q.status === 'open' && q.managerSession && !q.ranOn && retryExhausted(this.host.turnCap(q.managerSession))) await this.dropQuestion(projectId, t.id, q.managerSession).catch(() => {});
      const r = this.host.liveReview(t);
      if (t.status === 'review' && r && !r.verdict && !r.ranOn && retryExhausted(this.host.turnCap(r.sessionId))) await this.dropReview(projectId, t.id, r.sessionId, now).catch(() => {});
    }
  }

  /** Dúvida ao revisor: marca a troca (uma só, na gravação), tira a conversa antiga e leva a dúvida ao Claude pelo caminho de sempre. */
  async dropQuestion(projectId: string, taskId: string, session: string): Promise<boolean> {
    const key = `drop:${session}`;
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    try {
      const first = await this.host.fresh(projectId, taskId);
      const q = first && droppableQuestion(first, session);
      const reviewer = q?.reviewerId ? await this.host.profile(projectId, q.reviewerId) : null;
      if (!first || !q || !reviewer || !claudeForCodexReviewer(reviewer)) return false;
      const sha = first.checkpoint && first.status !== 'doing' && first.status !== 'planning' ? first.checkpoint.sha : null;
      let marked = false;
      await this.host.change(projectId, taskId, (t) => {
        const x = droppableQuestion(t, session);
        if (!x || x.id !== q.id) return t;
        marked = true;
        return withDroppedQuestion(t, x, reviewer.name, sha, new Date(), this.host.noted);
      });
      if (!marked) return false;
      await this.host.retire(session);
      await this.host.sendQuestion(projectId, taskId, q.id);
      return true;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * Pedido de revisão: a MESMA revisão (mesma entrega e mesmo commit) ao mesmo revisor, no Claude. Falha ao abrir (consumo do Claude, conversa fechando) grava `drop` com backoff e o tick tenta de novo até
   * `ESCALATE_AFTER_MS` desde a primeira falha; depois disso não tenta mais (a revisão sem veredito segue o caminho dela: re-pedido, prazo e quem pediu).
   */
  async dropReview(projectId: string, taskId: string, session: string, now = new Date()): Promise<boolean> {
    const key = `drop:${session}`;
    if (this.inFlight.has(key)) return false;
    this.inFlight.add(key);
    try {
      const t = await this.host.fresh(projectId, taskId);
      const r = t && droppableReview(t, this.host.liveReview(t), session);
      const reviewer = r ? await this.host.profile(projectId, r.staffId) : null;
      const override = reviewer && claudeForCodexReviewer(reviewer);
      if (!t || !r || !override) return false;
      const prev = r.drop?.fromSession === session ? r.drop.retry : undefined;
      if (prev && (!retryDue(prev, now.getTime()) || now.getTime() - Date.parse(prev.firstAt) >= ESCALATE_AFTER_MS)) return false;
      try {
        return (await this.host.reopenReview(projectId, t, r, override, session)) === 'opened';
      } catch (err) {
        await this.host.change(projectId, taskId, (x) => {
          const cur = this.host.liveReview(x);
          if (!cur || cur.sessionId !== session || cur.verdict || cur.ranOn) return x;
          const retry = failedRetry(cur.drop?.fromSession === session ? cur.drop.retry : undefined, err, now);
          const next = { ...x, review: { ...cur, drop: { fromSession: session, retry } } };
          return cur.drop ? next : this.host.noted(next, `não deu para passar a revisão ao Claude (${(err as Error).message}): nova tentativa em instantes`.slice(0, 300));
        });
        return false;
      }
    } finally {
      this.inFlight.delete(key);
    }
  }
}
