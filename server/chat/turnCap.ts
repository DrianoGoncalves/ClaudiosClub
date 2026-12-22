import type { TurnCapHit } from '../../shared/model';
import { maskSecretQuery } from './secrets';

// Teto por turno: um turno de conversa que passa de N ferramentas ou de M minutos é interrompido (como o botão Parar) e o
// dono é avisado (ver process.ts e codexProcess.ts). Aqui só a conta: sem processo e sem relógio próprio (o relógio entra
// de fora, e os testes o trocam). Ferramenta conta uma vez por id, mesmo que o evento chegue de novo. O tempo parado
// esperando sua permissão ou resposta não conta, nem o tempo esperando a vez na fila de validação pesada (o hook do terminal,
// ver heavy-guard.mjs): quem espera a máquina não trabalha. O comando que roda de fato conta.

export interface TurnCaps {
  /** Ferramentas por turno; 0 = sem teto. */
  maxTools: number;
  /** Minutos por turno; 0 = sem teto. */
  maxMinutes: number;
}

/** Motivos que param o relógio do turno. */
type Hold = 'pending' | 'queue';

export class TurnBudget {
  private ids = new Set<string>();
  private startedAt: number | null = null;
  /** Por que o relógio está parado agora (pedido seu, espera da vez). */
  private holds = new Set<Hold>();
  /** Tempo parado (qualquer motivo), já fechado, e desde quando está parado agora (null = não está). */
  private pausedMs = 0;
  private pausedAt: number | null = null;
  /** Só a espera da vez na fila de validação: fechada e desde quando (para a nota do teto). */
  private queueMs = 0;
  private queueAt: number | null = null;
  private caps: TurnCaps | null = null;
  private fired = false;

  /** Há turno sendo contado agora. */
  get active(): boolean {
    return this.startedAt !== null;
  }

  /** Começa a contar do zero. Se já há turno contado, não faz nada (a mensagem que entra na fila segue o mesmo turno). */
  begin(now: number): void {
    if (this.startedAt !== null) return;
    this.startedAt = now;
    this.reset();
    this.fired = false;
  }

  /** O turno acabou: para de contar. */
  end(): void {
    this.startedAt = null;
    this.reset();
  }

  private reset(): void {
    this.ids.clear();
    this.holds.clear();
    this.pausedMs = 0;
    this.pausedAt = null;
    this.queueMs = 0;
    this.queueAt = null;
  }

  /** Os tetos de agora (lidos da configuração a cada turno). */
  setCaps(caps: TurnCaps): void {
    this.caps = caps;
  }

  /** Conta uma ferramenta do turno (o id dedupa). */
  countTool(id: string): void {
    if (this.startedAt !== null) this.ids.add(id);
  }

  /** Pausa enquanto há pedido seu pendente (permissão ou pergunta); volta a contar quando não há mais. */
  setPaused(paused: boolean, now: number): void {
    this.hold('pending', paused, now);
  }

  /** Espera a vez na fila de validação pesada (o hook do terminal): o relógio para como no pedido seu, e o tempo vai para a nota do teto. */
  setQueued(waiting: boolean, now: number): void {
    this.hold('queue', waiting, now);
  }

  private hold(reason: Hold, on: boolean, now: number): void {
    if (this.startedAt === null || this.holds.has(reason) === on) return;
    if (on) {
      this.holds.add(reason);
      if (this.holds.size === 1) this.pausedAt = now;
      if (reason === 'queue') this.queueAt = now;
      return;
    }
    this.holds.delete(reason);
    if (this.holds.size === 0 && this.pausedAt !== null) {
      this.pausedMs += now - this.pausedAt;
      this.pausedAt = null;
    }
    if (reason === 'queue' && this.queueAt !== null) {
      this.queueMs += now - this.queueAt;
      this.queueAt = null;
    }
  }

  /** Tempo contado do turno (sem as pausas e a espera da vez), em ms. */
  elapsedMs(now: number): number {
    if (this.startedAt === null) return 0;
    const paused = this.pausedMs + (this.pausedAt === null ? 0 : now - this.pausedAt);
    return Math.max(0, now - this.startedAt - paused);
  }

  /** Minutos do turno que foram espera da vez na fila de validação (arredondados). */
  queueMinutes(now: number): number {
    const open = this.queueAt === null ? 0 : now - this.queueAt;
    return Math.round((this.queueMs + open) / 60_000);
  }

  /** Estourou algum teto? Devolve o teto uma vez só por turno (depois disso, null). */
  check(now: number): TurnCapHit | null {
    if (this.startedAt === null || this.fired || !this.caps) return null;
    const { maxTools, maxMinutes } = this.caps;
    if (maxTools > 0 && this.ids.size > maxTools) return this.hit({ kind: 'tools', limit: maxTools });
    if (maxMinutes > 0 && this.elapsedMs(now) > maxMinutes * 60_000) return this.hit({ kind: 'minutes', limit: maxMinutes, queueMin: this.queueMinutes(now) });
    return null;
  }

  private hit(h: TurnCapHit): TurnCapHit {
    this.fired = true;
    return h;
  }
}

/** A mensagem que o botão "Continuar" do aviso do teto de minutos manda à conversa (ver `TaskService.continueCapped`). */
export const CAP_CONTINUE_TEXT = 'Continue de onde parou. Se estava travado ou repetindo a mesma ação, pare, resuma o estado e entregue o que tiver.';

const ENGINE_NAME = { claude: 'Claude', codex: 'Codex' } as const;
/** Como o dono entra de novo no motor: o comando do CLI dele. */
const LOGIN_HINT = { claude: 'rode `claude` no terminal e use /login', codex: 'rode `codex login` no terminal' } as const;

/**
 * A parada é presumida (lida do transcript: a última ação ficou sem resultado) e não um fato do motor ou do teto? "Parou no meio de…" depois do reinício (`restart`) ou da queda (`retry` com
 * `why: 'cut'`). Um turno que termina normal depois dela a desmente.
 */
export const presumedStop = (hit: TurnCapHit | null | undefined): boolean => hit?.kind === 'restart' || (hit?.kind === 'retry' && hit.why === 'cut');

/** O aviso do teto (ou do corte pelo reinício, ou do erro do motor), no chat e na caixa de entrada. */
export function capText(hit: TurnCapHit): string {
  if (hit.kind === 'permissionTimeouts') return `Turno parado após ${hit.limit} negações de permissão por prazo. Mande mensagem para seguir`;
  if (hit.kind === 'engine') {
    return hit.why === 'auth'
      ? `Erro de autenticação do ${ENGINE_NAME[hit.engine]} (${hit.error}): o turno não foi entregue. Entre de novo (${LOGIN_HINT[hit.engine]}) e mande mensagem para seguir`
      : `O ${ENGINE_NAME[hit.engine]} terminou o turno com erro (${hit.error}): o turno não foi entregue. Mande mensagem para seguir`;
  }
  if (hit.kind === 'restart') return `Não retomada: a conversa parou no meio de "${maskSecretQuery(hit.action)}". Confira se aconteceu e mande mensagem para seguir`;
  if (hit.kind === 'retry') {
    return hit.why === 'cut'
      ? `Não retomada sozinha (${hit.error}): a conversa parou no meio de "${maskSecretQuery(hit.action)}". Confira se aconteceu e mande mensagem para seguir`
      : `A conversa caiu (${hit.error}) e não voltou depois de ${hit.attempts} ${hit.attempts === 1 ? 'tentativa' : 'tentativas'} automáticas. Mande mensagem para seguir`;
  }
  if (hit.kind === 'tools') return `Turno parado: passou de ${hit.limit} ferramentas (limite em Configurações)`;
  return `Turno parado: passou de ${hit.limit} minutos (limite em Configurações).${queueNote(hit.queueMin)}`;
}

/** Quanto do turno foi espera da vez na fila de validação (o teto não conta essa espera). Sem o dado (caso guardado por versão antiga), não diz nada. */
const queueNote = (min: number | undefined): string => (min === undefined ? '' : ` Esperou ${min} min na fila de validação da máquina.`);

/** O motivo curto, na tarefa que vai para Aguardar. */
export function capReason(hit: TurnCapHit): string {
  if (hit.kind === 'permissionTimeouts') return `turno parado após ${hit.limit} negações de permissão por prazo`;
  if (hit.kind === 'engine') {
    return hit.why === 'auth'
      ? `erro de autenticação do ${ENGINE_NAME[hit.engine]} (${hit.error}): sem entrega; o dono precisa entrar de novo no ${ENGINE_NAME[hit.engine]}`
      : `o ${ENGINE_NAME[hit.engine]} terminou o turno com erro (${hit.error}): sem entrega`;
  }
  if (hit.kind === 'restart') return `a conversa parou no meio de "${maskSecretQuery(hit.action)}": confira se aconteceu antes de retomar`;
  if (hit.kind === 'retry') {
    return hit.why === 'cut'
      ? `a conversa caiu (${hit.error}) no meio de "${maskSecretQuery(hit.action)}": confira se aconteceu antes de retomar`
      : `a conversa caiu (${hit.error}) e não voltou depois de ${hit.attempts} ${hit.attempts === 1 ? 'tentativa' : 'tentativas'} automáticas`;
  }
  if (hit.kind === 'tools') return `turno parado: passou de ${hit.limit} ferramentas`;
  return `turno parado: passou de ${hit.limit} minutos${hit.queueMin === undefined ? '' : ` (${hit.queueMin} min na fila de validação, fora do teto)`}`;
}
