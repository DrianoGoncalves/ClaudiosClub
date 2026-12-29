import { AUTO_REVIEW_ROUNDS, awaitsMerge, isClosed } from '../shared/model';
import type { DeliveryPhase, NowActor, NowEvent, NowNext, Task, TaskNow, TaskNowCode, TaskStatus } from '../shared/model';
import { ownerGateOf } from './flowPolicy';
import { mergeDue, mergeQueue } from './mergeOrder';
import { AUTO_MERGE_MAX_TRIES, BACKGROUND_WAIT_MS } from './retryPolicy';
import { blockers, capAcceptedHere, enteredReview, liveReview, markedNoCode, occupant, queueOf, queuePositions, reviewCapped, reworking, stoppedMerge, stuckState, waitsOnSubtasks } from './tasks';

// O estado "agora" de cada card (`Task.now`): o que acontece, desde quando, o que vem a seguir e quem age. Derivado do quadro já lido e de memória: nada de git, nada gravado, e a cancelada
// não calcula nada. Só códigos e referências; o texto é da tela. A tabela estado → código está em docs/arquitetura.md ("Estado agora"); aqui fica a prioridade.

/**
 * A prioridade quando um card tem mais de uma espera ao mesmo tempo: a PRIMEIRA que vale vira `TaskNow.code` e as outras vão para `TaskNow.also`. Três faixas: (1) o que só uma pessoa destrava (decisão, ação do dono);
 * (2) o que se resolve sozinho, mas impede o card de andar; (3) o que está andando ou na vez. O que impede o card de andar vence o que o está andando, e a pessoa vence o automático. As marcas ficam por último.
 */
export const NOW_PRIORITY: readonly TaskNowCode[] = [
  'question-escalated', 'cap-wait', 'merge-stopped', 'owner-gate', 'no-code', 'plan-wait', 'engine-stop', 'wait-cut', 'impasse', 'review-lost', 'permission-wait', 'done-unmerged', 'merged-restart', 'blocked-cancelled', 'blocked-merge', 'waiting',
  'paused', 'usage-limit', 'fallback-blocked', 'blocked', 'question-pending', 'question-open', 'contest', 'proof-wait', 'review-retry', 'merge-wait-card', 'merge-wait-dirty', 'merge-wait-red', 'merge-retry', 'merge-wait-machine', 'resource-wait', 'start-retry', 'held', 'merge-bounced', 'background-wait', 'awaiting-subtasks', 'retry',
  'merging', 'heavy-wait', 'delivering', 'reviewing', 'merge-queued', 'adjusting', 'working', 'planning', 'queued', 'idle', 'live', 'done',
  'cancel-pending', 'cap-accepted',
];
const RANK = new Map(NOW_PRIORITY.map((c, i) => [c, i]));
const MARKS: readonly TaskNowCode[] = ['cancel-pending', 'cap-accepted'];
/** Quantas esperas perdedoras vão em `TaskNow.also` (as marcas entram além delas). */
const ALSO_MAX = 3;

/** O que o estado "agora" lê além do quadro; montado por `TaskService.nowInputs` (memória e uma consulta de consumo por funcionário, nada de git). */
export interface NowInputs {
  /** Agora (ms). */
  at: number;
  /** O quadro da listagem (já com `projectPaused`, `permissionWait` e `retry` derivados). */
  tasks: Task[];
  /** As entregas em processamento (só em memória), com a fase em que cada uma está. */
  deliveries: Array<{ taskId: string; staffId: string; phase: DeliveryPhase; since: string; startedAt: string; holder?: string; holderSince?: string }>;
  /** A mescla (por card) que espera a vez na fila de validação da máquina agora: só em memória (`TaskService.mergeWaits`). Sem a entrada, `merging` é a tentativa rodando. */
  mergeWaits?: Map<string, { since: string; holder?: string; holderSince?: string }>;
  /** A trava de consumo que barra a partida de um funcionário: o card que seria o próximo e quando ela acaba. Só quem tem fila esperando e nada em andamento. */
  usage: Map<string, { taskId: string; resetsAt: string | null }>;
  /** O marco do código que o servidor tem no ar (ms), se o projeto é o próprio Club; null nos outros projetos. */
  buildMark: number | null;
}

interface Cand {
  code: TaskNowCode;
  actor: NowActor;
  actorId?: string;
  since: string | null;
  next: NowNext;
  position?: number;
  of?: number;
  round?: { n: number; max: number };
  reopens?: number;
  holder?: string;
  waiting?: number;
}

/** O contexto de uma listagem: o que se calcula uma vez e vale para todos os cards (índices, fila da mescla, esperas pela suíte). */
export interface NowCtx extends NowInputs {
  byId: Map<string, Task>;
  positions: Map<string, number>;
  queues: Map<string, Task[]>;
  mq(): ReturnType<typeof mergeQueue>;
  proofs(): { waiting: number; holder?: string };
}

/** Uma hora que o quadro guardou, se é uma hora de verdade; nunca uma inventada. */
const iso = (v: string | null | undefined): string | null => (v && Number.isFinite(Date.parse(v)) ? v : null);

/** Quando o card entrou na coluna `status` pela última vez (o `history` guarda as mudanças de coluna). Null: o histórico não mostra (cortado ou card antigo). */
function enteredAt(t: Task, status: TaskStatus): string | null {
  for (let i = t.history.length - 1; i >= 0; i--) {
    if (t.history[i]!.status !== status) continue;
    while (i > 0 && t.history[i - 1]!.status === status) i--;
    return iso(t.history[i]!.at);
  }
  return null;
}

export function nowCtx(inputs: NowInputs): NowCtx {
  const { tasks } = inputs;
  let mq: ReturnType<typeof mergeQueue> | undefined;
  let proofs: { waiting: number; holder?: string } | undefined;
  const queues = new Map<string, Task[]>();
  for (const t of tasks) if (t.status === 'todo' && t.staffId && t.queuedAt && !queues.has(t.staffId)) queues.set(t.staffId, queueOf(tasks, t.staffId));
  return {
    ...inputs,
    byId: new Map(tasks.map((t) => [t.id, t])),
    positions: queuePositions(tasks),
    queues,
    mq: () => (mq ??= mergeQueue(tasks, inputs.at)),
    proofs: () => {
      if (proofs) return proofs;
      const ids = new Set<string>(tasks.filter((t) => t.status === 'review' && t.proofWait).map((t) => t.id));
      let holder: string | undefined;
      for (const d of inputs.deliveries) if (d.phase === 'heavy-wait') {
        ids.add(d.taskId);
        holder ??= d.holder;
      }
      return (proofs = { waiting: ids.size, ...(holder && { holder }) });
    },
  };
}

const requester = (t: Task): { actor: NowActor; actorId?: string } => (t.requestedBy ? { actor: 'manager', actorId: t.requestedBy } : { actor: 'owner' });

/** O estado "agora" de um card: o primeiro que vale na prioridade (`NOW_PRIORITY`), e as outras esperas em `also`. Cancelada: undefined (não calcula nada). */
export function deriveNow(t: Task, c: NowCtx): TaskNow | undefined {
  if (t.status === 'cancelled') return undefined;
  // Pronta que a tela já esconde (arquivada: sem mudança há mais de 7 dias) também não calcula nem pesa na resposta, salvo a que ainda espera o dono juntar o código.
  if (t.archived && !awaitsMerge(t)) return undefined;
  const cands: Cand[] = [];
  const add = (code: TaskNowCode, actor: NowActor, since: string | null, next: NowNext, extra: Partial<Cand> = {}) => void cands.push({ code, actor, since, next, ...extra });
  const marks = new Set<TaskNowCode>();
  if (t.cancelRequest?.status === 'pending') marks.add('cancel-pending');

  if (t.status === 'done') doneState(t, c, add);
  else {
    if (capAcceptedHere(t)) marks.add('cap-accepted');
    common(t, c, add);
    if (t.status === 'waiting') waitingState(t, c, add);
    else if (t.status === 'todo') todoState(t, c, add);
    else if (t.status === 'planning' || t.status === 'doing') workState(t, c, add);
    else if (t.status === 'review') reviewState(t, c, add);
  }
  if (!cands.length) cands.push({ code: 'done', actor: 'system', since: null, next: null });
  cands.sort((a, b) => RANK.get(a.code)! - RANK.get(b.code)!);
  const [first, ...rest] = cands;
  const { code, actor, actorId, since, next, ...extra } = first!;
  const also = [...new Set([...rest.map((x) => x.code).filter((x) => x !== code), ...MARKS.filter((m) => marks.has(m))])];
  const lost = also.filter((x) => !MARKS.includes(x));
  const kept = [...lost.slice(0, ALSO_MAX), ...also.filter((x) => MARKS.includes(x))];
  return { code, actor, ...(actorId && { actorId }), since, next, ...extra, ...(kept.length && { also: kept }) };
}

type Add = (code: TaskNowCode, actor: NowActor, since: string | null, next: NowNext, extra?: Partial<Cand>) => void;

const ev = (event: NowEvent): NowNext => ({ event });

/** O que vale em qualquer coluna aberta: dependência, projeto pausado, mensagem guardada, dúvida. */
function common(t: Task, c: NowCtx, add: Add): void {
  if ((t.status === 'todo' || t.status === 'waiting') && t.blockedBy?.length) {
    const id = blockers(t, c.tasks)[0];
    const dep = id ? c.byId.get(id) : undefined;
    if (id && dep) {
      const acked = t.ackCancelled?.some((a) => a.id === id);
      if (dep.status === 'cancelled' && !acked) add('blocked-cancelled', 'owner', null, { task: id });
      else if (awaitsMerge(dep)) add('blocked-merge', 'owner', null, { task: id });
      else add('blocked', 'system', null, { task: id });
    }
  }
  const pause = t.projectPaused;
  if (pause && (t.status === 'todo' || ((t.status === 'doing' || t.status === 'planning') && t.held?.some((m) => m.auto)) || (t.status === 'review' && t.autoMerge && !t.autoMerge.merging && !t.autoMerge.stopped)))
    add('paused', 'owner', iso(pause.at), pause.mode === 'version' && pause.until ? { at: pause.until } : ev('owner-resume'));
  if (t.status !== 'review' && t.held?.length) {
    const held = [...t.held].sort((a, b) => a.at.localeCompare(b.at));
    const bounced = held.find((m) => m.mergeBounce);
    if (bounced) add('merge-bounced', 'staff', iso(bounced.at), ev('staff-free'), { actorId: t.staffId ?? undefined });
    const plain = held.filter((m) => !m.mergeBounce);
    if (plain.length) add('held', 'system', iso(plain[0]!.at), plain.find((m) => m.nextAt) ? { at: plain.find((m) => m.nextAt)!.nextAt! } : ev('staff-free'));
  }
  const q = t.question;
  if (q && q.status !== 'answered' && (t.status === 'todo' || t.status === 'doing' || t.status === 'planning')) {
    if (q.status === 'escalated') add('question-escalated', 'owner', iso(q.escalatedAt ?? q.askedAt), ev('owner-decision'));
    else if (q.pending && !q.managerSession) add('question-pending', 'system', iso(q.pending.firstAt), { at: q.pending.nextAt });
    else if (q.to === 'reviewer') add('question-open', 'reviewer', iso(q.askedAt), ev('manager-answer'), { actorId: q.reviewerId });
    else add('question-open', 'manager', iso(q.askedAt), ev('manager-answer'), { actorId: t.requestedBy ?? undefined });
  }
}

function waitingState(t: Task, _c: NowCtx, add: Add): void {
  if (t.impasse) add('impasse', requester(t).actor, iso(t.impasse.at), ev('owner-decision'), { actorId: requester(t).actorId });
  if (t.engineStop) add('engine-stop', requester(t).actor, iso(t.engineStop.since), ev('owner-decision'), { actorId: requester(t).actorId });
  if (t.waitCut) add('wait-cut', 'owner', iso(t.waitCut.at), ev('owner-decision'));
  // `updatedAt` não é a hora da espera (qualquer edição o muda): vale a entrada da coluna no histórico.
  if (!t.impasse && !t.engineStop && !t.waitCut) add('waiting', 'owner', enteredAt(t, 'waiting'), ev('owner-decision'));
}

function todoState(t: Task, c: NowCtx, add: Add): void {
  const fb = t.fallbackBlocked;
  if (fb && (fb.until === null || c.at < Date.parse(fb.until))) add('fallback-blocked', 'system', iso(fb.since), fb.until ? { at: fb.until } : ev('next-tick'));
  if (!t.staffId || !t.queuedAt) {
    // Fora da fila: sem responsável ou tirada por você, só você a põe de volta; senão, a varredura a põe na próxima rodada.
    if (!t.blockedBy?.length) add('idle', !t.staffId || t.unqueued ? 'owner' : 'system', null, !t.staffId || t.unqueued ? ev('owner-decision') : ev('next-tick'));
    return;
  }
  const queue = c.queues.get(t.staffId) ?? [];
  const pos = c.positions.get(t.id);
  const rw = t.resourceWait;
  if (rw) add('resource-wait', 'system', iso(rw.since), rw.holder ? { task: rw.holder } : ev('resources'));
  if (t.startRetry) add('start-retry', 'system', iso(t.startRetry.firstAt), { at: t.startRetry.nextAt });
  const limit = c.usage.get(t.staffId);
  if (limit?.taskId === t.id) add('usage-limit', 'system', null, limit.resetsAt ? { at: limit.resetsAt } : ev('next-tick'));
  const busy = occupant(c.tasks, t.staffId);
  const ahead = pos && pos > 1 ? queue[pos - 2] : undefined;
  add('queued', 'staff', iso(t.queuedAt), ahead ? { task: ahead.id } : busy ? { task: busy.id } : ev('next-tick'), { actorId: t.staffId, ...(pos && { position: pos, of: queue.length }) });
}

function workState(t: Task, c: NowCtx, add: Add): void {
  const pw = t.permissionWait;
  if (pw) add('permission-wait', 'owner', iso(pw.since), ev('owner-decision'));
  if (t.status === 'doing') {
    if (t.contest) add('contest', 'reviewer', iso(t.contest.at), t.contest.retry ? { at: t.contest.retry.nextAt } : ev('review-verdict'), { actorId: t.contest.reviewer.staffId });
    if (markedNoCode(t)) {
      const nc = t.noCode!;
      add('no-code', nc.to === 'manager' ? 'manager' : 'owner', iso(nc.since), ev(nc.to === 'manager' ? 'manager-answer' : 'owner-decision'), { actorId: nc.to === 'manager' ? (t.requestedBy ?? undefined) : undefined });
    }
    const bw = t.backgroundWait;
    if (bw && !bw.expiredAt) add('background-wait', 'system', iso(bw.since), { at: new Date(Date.parse(bw.since) + BACKGROUND_WAIT_MS).toISOString() });
    if (waitsOnSubtasks(t, c.tasks)) {
      const open = c.tasks.find((s) => s.parentTaskId === t.id && !isClosed(s));
      add('awaiting-subtasks', 'system', iso(t.awaitingSubtasks!.since), open ? { task: open.id } : null);
    }
    if (t.retry) add('retry', 'system', null, { at: t.retry.at }, { round: { n: t.retry.attempt, max: t.retry.max } });
    const rej = reworking(t);
    if (rej) add('adjusting', 'staff', iso(rej.contested?.at ?? rej.at), null, { actorId: t.staffId ?? undefined, round: { n: t.reviewRounds ?? rej.round, max: AUTO_REVIEW_ROUNDS }, ...(t.capReopens && { reopens: t.capReopens }) });
    else add('working', 'staff', enteredAt(t, 'doing'), null, { actorId: t.staffId ?? undefined });
    return;
  }
  const pl = t.planWait;
  if (pl) {
    const ai = pl.ai;
    add('plan-wait', ai ? (ai.by === 'reviewer' ? 'reviewer' : 'manager') : pl.to === 'manager' ? 'manager' : 'owner', iso(pl.since), ai ? ev('review-verdict') : ev(pl.to === 'manager' ? 'manager-answer' : 'owner-decision'), {
      actorId: ai ? ai.staffId : pl.to === 'manager' ? (t.requestedBy ?? undefined) : undefined,
    });
  }
  add('planning', 'staff', enteredAt(t, 'planning'), null, { actorId: t.staffId ?? undefined });
}

function reviewState(t: Task, c: NowCtx, add: Add): void {
  const d = c.deliveries.find((x) => x.taskId === t.id);
  if (d?.phase === 'heavy-wait') add('heavy-wait', 'system', iso(d.since), ev('heavy-queue'), { ...(d.holder && { holder: d.holder }) });
  else if (d) add('delivering', 'system', iso(d.startedAt), d.phase === 'review' ? ev('review-verdict') : null);
  if (t.proofWait) {
    const p = c.proofs();
    add('proof-wait', 'system', iso(t.proofWait.since), { at: t.proofWait.retry.nextAt }, { waiting: p.waiting, ...(p.holder && { holder: p.holder }) });
  }
  const og = ownerGateOf(t);
  if (og) add('owner-gate', 'owner', iso(og.since), ev('owner-decision'));
  if (stoppedMerge(t)) add('merge-stopped', 'owner', iso(t.autoMerge!.stopped!.at), ev('owner-decision'));
  const cw = t.capWait;
  if (cw) add('cap-wait', cw.to === 'manager' ? 'manager' : 'owner', iso(cw.since), ev(cw.to === 'manager' ? 'manager-answer' : 'owner-decision'), { actorId: cw.to === 'manager' ? (t.requestedBy ?? undefined) : undefined, round: { n: t.reviewRounds ?? AUTO_REVIEW_ROUNDS, max: AUTO_REVIEW_ROUNDS }, ...(t.capReopens && { reopens: t.capReopens }) });
  else if (reviewCapped(t)) add('cap-wait', 'owner', iso(t.review?.doneAt), ev('owner-decision'), { round: { n: t.reviewRounds ?? AUTO_REVIEW_ROUNDS, max: AUTO_REVIEW_ROUNDS }, ...(t.capReopens && { reopens: t.capReopens }) });
  const rr = t.reviewRetry;
  const st = stuckState(t, c.at);
  if (st?.humanAction === 'review') add('review-lost', 'owner', iso(st.since), ev('owner-decision'));
  else if (rr) add('review-retry', 'system', iso(rr.firstAt), { at: rr.nextAt }, { round: { n: rr.attempts, max: AUTO_REVIEW_ROUNDS } });
  if (!t.staffId) add('review-lost', 'owner', null, ev('owner-decision'));
  mergeState(t, c, add);
  const live = liveReview(t);
  if (live && !live.verdict) add('reviewing', 'reviewer', iso(live.at), ev('review-verdict'), { actorId: live.staffId });
  else if (!live && t.reviewerId && !rr) add('reviewing', 'reviewer', iso(enteredReview(t)?.at), ev('review-verdict'), { actorId: t.reviewerId });
  // Sem revisor marcado a revisão é do dono; com veredito aprovado e nada pedido ainda (a política manda o dono concluir, ou a mescla ainda vai ser pedida no tick), também.
  // Com a entrega ainda em processamento ou as provas esperando, a vez ainda não é do dono.
  if (!og && !d && !t.proofWait && !t.autoMerge && !t.capWait && !rr && (!t.reviewerId || live?.verdict === 'approved')) add('owner-gate', 'owner', iso(live?.doneAt ?? enteredReview(t)?.at), ev('owner-decision'));
}

/** A mescla automática de uma entrega aprovada: em curso, esperando algo, na vez (com a posição que a varredura usa) ou parada (esta, na prioridade, em `reviewState`). */
function mergeState(t: Task, c: NowCtx, add: Add): void {
  const am = t.autoMerge;
  if (!am || am.stopped) return;
  if (am.merging) {
    const w = c.mergeWaits?.get(t.id);
    return w ? add('merge-wait-machine', 'system', iso(w.since), ev('heavy-queue'), { ...(w.holder && { holder: w.holder }) }) : add('merging', 'system', iso(am.merging), null);
  }
  const w = am.wait;
  if (w?.why === 'open-card') return add('merge-wait-card', 'system', iso(w.since), ev('card-approved'));
  if (w?.why === 'main-dirty') return add('merge-wait-dirty', 'system', iso(w.since), ev('main-clean'));
  if (w?.why === 'main-red') return add('merge-wait-red', 'system', iso(w.since), ev('main-green'));
  if (!mergeDue(am, c.at) && am.retry) return add('merge-retry', 'system', iso(am.retry.firstAt), { at: am.retry.nextAt }, { round: { n: am.retry.attempts, max: AUTO_MERGE_MAX_TRIES } });
  const { merging, queue } = c.mq();
  const i = queue.findIndex((x) => x.id === t.id);
  const ahead = i > 0 ? queue[i - 1] : undefined;
  add('merge-queued', 'system', iso(am.since), merging ? { task: merging.id } : ahead ? { task: ahead.id } : ev('merge-turn'), i >= 0 ? { position: i + 1, of: queue.length } : {});
}

function doneState(t: Task, c: NowCtx, add: Add): void {
  // Pronta só por datas, sem varrer o quadro nem ler arquivo: o `merged.at` contra o marco do código no ar (só no projeto do próprio Club).
  const at = t.merged ? iso(t.merged.at) : null;
  if (awaitsMerge(t)) return add('done-unmerged', 'owner', lastDoneAt(t), ev('owner-decision'));
  if (t.merged && c.buildMark !== null && at && Date.parse(at) > c.buildMark) return add('merged-restart', 'owner', at, ev('owner-restart'));
  if (t.merged && c.buildMark !== null) return add('live', 'system', at, null);
  add('done', 'system', at ?? lastDoneAt(t), null);
}

/** Quando a tarefa ficou pronta, pelo `history` (nunca `updatedAt`); null se o histórico não mostra. */
function lastDoneAt(t: Task): string | null {
  return enteredAt(t, 'done');
}

/** A listagem com `Task.now` em toda tarefa aberta e pronta. A cancelada sai como veio (mesmo objeto); as outras ganham uma cópia, o quadro lido nunca é alterado. */
export function withNow(list: Task[], inputs: NowInputs): Task[] {
  const c = nowCtx({ ...inputs, tasks: list });
  return list.map((t) => {
    const now = deriveNow(t, c);
    return now ? { ...t, now } : t;
  });
}
