import { promises as fs } from 'node:fs';
import { z } from 'zod';
import type {
  UpdateDoneNotice,
  UpdateFailureKind,
  UpdateFailureNotice,
  UpdateStatus,
  WhenFreeAction,
  WhenFreeEnded,
  WhenFreeMode,
  WhenFreeOperation,
  WhenFreeState,
  WhenFreeSummary,
  WhenFreeWaiting,
} from '../shared/model';
import { writeAtomic } from './atomicWrite';
import { UpdateBlockedError, UpdateError } from './selfUpdate';

// Reiniciar ou atualizar o Claudio’s Club só quando ninguém está trabalhando, para não cortar turno nem gastar o limite de uso de novo (a conversa cortada volta e relê tudo).
//
// Dois modos, uma máquina de estados (uma espera por vez, só na memória):
//   - manual: o dono pediu e escolheu esperar. Segura trabalho novo (fila de tarefas, "continue", despertador, retomada por falha: ver `NewWorkGate`), tem prazo (vencido, CANCELA: nada é
//     aplicado) e "aplicar agora". As mensagens dele e o que as conversas em turno pedem uns aos outros seguem (seguir isso travaria quem trabalha); as rotinas também (segurá-las as perderia).
//   - auto: a opção `autoUpdateWhenFree` (desligada por padrão; só o dono liga, na tela). Há versão nova publicada? Espera o primeiro momento livre natural: não segura nada enquanto espera e não tem prazo. Só depois de fechar o Club (a janela do git e do npm) segura a fila e os três agendadores, para a pendência que vencer ali não levar `ChatClosingError`.
// "Livre" = nenhuma conversa em turno ou com segundo plano (a que só espera uma resposta ou permissão sua NÃO conta: nada roda, e ela volta com o pedido refeito), nenhuma mensagem a caminho
// (`ChatManager.inFlight`) e nenhuma operação do próprio Club em curso (mescla, testes, fila de commits, versão, despacho de deploy: server/activity.ts), por 15 s seguidos.
//
// A corrida entre "está livre" e o desligamento: com o servidor ainda aberto, busca a versão (rede). Daí, numa rodada SÍNCRONA (sem `await` no meio), fecha para trabalho novo (`close`) e confere de
// novo; se algo entrou no último instante, abre outra vez (`reopen`) e segue esperando, sem cortar nada. Só com o servidor já fechado roda o merge e o npm install (a atualização), e logo reinicia:
// conversa nova ou MCP novo nunca sobe do disco novo sob o código velho. Falha no merge ou no npm: abre de novo, grava o aviso (não reinicia) e o automático não repete a mesma versão.

export const WHEN_FREE_POLL_MS = 3_000;
/** Quanto tempo seguido tudo precisa estar livre antes de aplicar: cobre a emenda entre o fim de um turno e a abertura da revisão, ou da mensagem seguinte. */
export const WHEN_FREE_SETTLE_MS = 15_000;
export const WHEN_FREE_DEFAULT_MINUTES = 30;
export const WHEN_FREE_MAX_MINUTES = 240;

/** Segura trabalho novo enquanto a espera manual dura. A fila de tarefas e os três agendadores de "continue" (ver `holdOr`) perguntam a ele. */
export class NewWorkGate {
  private on = false;
  holding(): boolean {
    return this.on;
  }
  set(on: boolean): void {
    this.on = on;
  }
}

/**
 * A opção `paused` de um agendador (`AutoContinue`): pausado pelo projeto OU segurado pela espera. A pendência segue no disco e sai depois (nada se perde). Não serve às rotinas: lá `paused`
 * DESCARTA a ocorrência (server/routines.ts).
 */
export const holdOr =
  (gate: NewWorkGate, paused: (projectId: string) => Promise<boolean>) =>
  async (projectId: string): Promise<boolean> =>
    gate.holding() || paused(projectId);

/** O pedido foi recusado (status HTTP e o motivo, já para o dono). */
export class WhenFreeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Uma conversa aberta que ainda faz algo (`ChatManager.interruptible`). */
export interface FreeChat {
  sessionId: string;
  busy: boolean;
  background: boolean;
  /** Só esperando você, sem segundo plano: não impede. */
  waiting?: boolean;
}

export interface ApplyWhenFreeDeps {
  /** Rodando com o vigia: sem ele não há reinício. */
  daemon: boolean;
  /** Onde ficam os avisos (`<MYCO_HOME>/update-notice.json`). */
  file: string;
  chats: () => FreeChat[];
  /** Mensagens e aberturas a caminho (`ChatManager.inFlight`). */
  inFlight: () => number;
  /** Operações do Club em curso (`ActivityLedger.kinds`). */
  operations: () => WhenFreeOperation[];
  gate: NewWorkGate;
  /** Fecha para trabalho novo e desfaz (`ChatManager.closing`/`reopen`). */
  close: () => void;
  reopen: () => void;
  /** Um Reiniciar ou Parar já está saindo: esta espera não manda mais nada. */
  leaving: () => boolean;
  /** A versão daqui e a mais nova que o git já conhece, sem rede. */
  localStatus: () => Promise<UpdateStatus>;
  /** Busca as versões no remoto (rede) e devolve o estado. */
  fetchStatus: () => Promise<UpdateStatus>;
  /** `SelfUpdater.apply`: busca, avança (fast-forward) e instala se precisar. */
  apply: () => Promise<{ from: string; to: string; installed: boolean }>;
  /** `shutdown(false, why)`: grava o pedido de reinício e sai (o vigia sobe de novo). */
  restart: (why: string) => Promise<void>;
  /** A opção `autoUpdateWhenFree` do config, lida do disco (só na hora de decidir, nunca em polling). */
  autoEnabled: () => Promise<boolean>;
  now?: () => number;
  pollMs?: number;
  settleMs?: number;
  log?: (line: string) => void;
}

const Body = z.object({ action: z.enum(['restart', 'update']), maxMinutes: z.number().int('use um número inteiro de minutos').min(1, 'mínimo 1 minuto').max(WHEN_FREE_MAX_MINUTES, `máximo ${WHEN_FREE_MAX_MINUTES} minutos`).optional() }).strict();

const NoticeFile = z.object({
  version: z.literal(1),
  done: z
    .object({
      from: z.string(),
      to: z.string(),
      at: z.string(),
      mode: z.enum(['manual', 'auto']),
      installed: z.boolean(),
      notes: z.string().nullable(),
      commits: z.array(z.object({ hash: z.string(), at: z.string(), subject: z.string() })),
    })
    .nullable(),
  failure: z
    .object({
      at: z.string(),
      mode: z.enum(['manual', 'auto']),
      action: z.enum(['restart', 'update']),
      target: z.string().nullable(),
      kind: z.enum(['unsupported', 'fetch', 'uptodate', 'diverged', 'apply', 'local-changes', 'install', 'unexpected']),
      error: z.string(),
      changedCode: z.boolean(),
      hint: z.string(),
    })
    .nullable(),
  autoBlockedTarget: z.string().nullable(),
});

interface Notices {
  done: UpdateDoneNotice | null;
  failure: UpdateFailureNotice | null;
  /** A versão que o automático não tenta mais (falhou nela, ou o dono cancelou a espera): só uma versão mais nova o arma de novo. */
  autoBlockedTarget: string | null;
}

interface Pending {
  mode: WhenFreeMode;
  action: WhenFreeAction;
  phase: WhenFreeWaiting['phase'];
  target: string | null;
  since: number;
  deadline: number | null;
  freeSince: number | null;
}

/** Por que não dá para atualizar com este estado do git (a mesma palavra do `applyUpdate`). `fetched`: o estado veio de uma busca agora, então um erro de rede vale. */
function preflight(s: UpdateStatus, fetched: boolean): { kind: UpdateFailureKind; message: string } | null {
  if (!s.supported) return { kind: 'unsupported', message: 'o Claudio’s Club não está num clone git do GitHub' };
  if (fetched && s.error) return { kind: 'fetch', message: `não consegui buscar as versões: ${s.error}` };
  if (!s.latest || s.behind === 0) return { kind: 'uptodate', message: 'já está na versão mais nova' };
  if (s.diverged) return { kind: 'diverged', message: `este código tem commits que a ${s.latest} não tem: atualize pelo terminal (git merge ${s.latest})` };
  return null;
}

/** O que fazer agora, para cada tipo de falha. */
function hintFor(kind: UpdateFailureKind, mode: WhenFreeMode): string {
  switch (kind) {
    case 'unsupported':
      return 'Atualizar sozinho precisa do Claudio’s Club num clone git do GitHub.';
    case 'fetch':
      return 'Confira a conexão e o acesso ao GitHub. O Club não foi reiniciado e segue na versão de antes; use Atualizar quando a rede voltar.';
    case 'uptodate':
      return 'Já está na versão mais nova: nada a atualizar.';
    case 'diverged':
      return 'Este código tem commits que a versão publicada não tem, então não dá para só avançar. O Club não foi reiniciado; junte pelo terminal (git merge) e use Atualizar.';
    case 'apply':
      return 'O Club não foi reiniciado e segue na versão de antes. Corrija o que a mensagem diz (por exemplo, guarde ou desfaça as mudanças com git stash) e use Atualizar.';
    case 'local-changes':
      // Nada foi descartado (só o dono descarta mudança própria, e só pelo Atualizar): o servidor reabriu e segue na versão de antes.
      return `Há arquivos do Claudio’s Club mudados à mão que a versão nova não tem. Nada foi descartado; o Club não foi reiniciado e segue na versão de antes. Abra Atualizar: ele mostra a lista, e você escolhe “descartar e atualizar” (com cópia de segurança) ou guarda as mudanças com git stash.${mode === 'auto' ? ' A atualização automática não tenta esta versão de novo.' : ''}`;
    case 'install':
      return 'O código novo já está no lugar e o Club segue no ar, sem reiniciar. Pare o Club (botão Parar ou npm run daily:stop) e rode npm run setup na pasta dele: o setup instala e sobe o Club de novo.';
    case 'unexpected':
      return 'O Club não foi reiniciado. Veja o log do servidor e use Atualizar de novo.';
  }
}

const clip = (text: string, max = 500) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export class ApplyWhenFree {
  private p: Pending | null = null;
  private ended: WhenFreeEnded | null = null;
  private notices: Notices = { done: null, failure: null, autoBlockedTarget: null };
  private timer: NodeJS.Timeout | null = null;
  /** `fire` em andamento (busca, e depois fechar e aplicar): uma de cada vez. */
  private firing = false;

  constructor(private readonly deps: ApplyWhenFreeDeps) {}

  private now = () => this.deps.now?.() ?? Date.now();
  private log = (line: string) => (this.deps.log ?? ((l) => console.log(`[atualizar] ${l}`)))(line);
  private iso = (ms: number) => new Date(ms).toISOString();

  /** Lê os avisos que o reinício anterior deixou. Arquivo ausente ou estragado: começa sem aviso. */
  async load(): Promise<void> {
    const raw = await fs.readFile(this.deps.file, 'utf8').catch(() => null);
    if (!raw) return;
    try {
      const parsed = NoticeFile.parse(JSON.parse(raw.replace(/^﻿/, '')));
      this.notices = { done: parsed.done, failure: parsed.failure, autoBlockedTarget: parsed.autoBlockedTarget };
    } catch {
      this.log(`${this.deps.file} estragado; começo sem avisos`);
    }
  }

  private async persist(): Promise<void> {
    const body = { version: 1, done: this.notices.done, failure: this.notices.failure, autoBlockedTarget: this.notices.autoBlockedTarget };
    try {
      await writeAtomic(this.deps.file, JSON.stringify(body, null, 2) + '\n');
    } catch (err) {
      // O aviso é só informação: não impede reiniciar nem abrir de novo.
      this.log(`não consegui gravar o aviso (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /** Trabalho novo está sendo seguro por esta espera (só a manual). */
  holding(): boolean {
    return this.deps.gate.holding();
  }

  private measure() {
    const chats = this.deps.chats();
    const blocking = chats.filter((c) => !c.waiting);
    const inFlight = this.deps.inFlight();
    const operations = this.deps.operations();
    return { blocking, waitingOwner: chats.length - blocking.length, inFlight, operations, free: blocking.length === 0 && inFlight === 0 && operations.length === 0 };
  }

  private waitingView(): WhenFreeWaiting | null {
    const p = this.p;
    if (!p) return null;
    const m = this.measure();
    return {
      mode: p.mode,
      action: p.action,
      phase: p.phase,
      target: p.target,
      since: this.iso(p.since),
      deadline: p.deadline === null ? null : this.iso(p.deadline),
      holding: this.deps.gate.holding(),
      left: {
        busy: m.blocking.filter((c) => c.busy).length,
        background: m.blocking.filter((c) => !c.busy && c.background).length,
        inFlight: m.inFlight,
        operations: m.operations,
      },
      sessionIds: m.blocking.map((c) => c.sessionId),
      waitingOwner: m.waitingOwner,
      freeSince: p.freeSince === null ? null : this.iso(p.freeSince),
    };
  }

  /** O estado para a tela. Tudo da memória (conversas, operações e avisos já lidos): pode ser lido em polling. */
  state(): WhenFreeState {
    return { supported: this.deps.daemon, waiting: this.waitingView(), ended: this.ended, done: this.notices.done, failure: this.notices.failure };
  }

  /** O que `GET /api/server` leva (o resto está em `state`). */
  summary(): WhenFreeSummary {
    return { waiting: !!this.p, notice: this.notices.failure ? 'failed' : this.notices.done ? 'done' : null };
  }

  // ---- pedidos do dono ----

  /** "Quando todos ficarem livres": o dono escolheu esperar. Troca uma espera automática em curso; não troca uma que já está aplicando. */
  async request(body: unknown): Promise<WhenFreeState> {
    const parsed = Body.safeParse(body ?? {});
    if (!parsed.success) throw new WhenFreeError(400, parsed.error.issues[0]?.message ?? 'pedido inválido');
    const { action, maxMinutes } = parsed.data;
    if (!this.deps.daemon) throw new WhenFreeError(400, 'esperar todos ficarem livres precisa do Claudio’s Club em segundo plano (npm run daily:start): sem o vigia não há reinício');
    if (this.deps.leaving()) throw new WhenFreeError(409, 'o Claudio’s Club já está saindo');
    if (this.p && this.p.phase !== 'waiting') throw new WhenFreeError(409, 'o Club já está aplicando: espere ele reiniciar');
    let target: string | null = null;
    if (action === 'update') {
      // Sem rede: só confere que há versão e que dá para avançar; a busca vem na hora de aplicar. Evita esperar à toa por algo que já não vai dar.
      const s = await this.deps.localStatus();
      const bad = preflight(s, false);
      if (bad) throw new WhenFreeError(409, bad.message);
      target = s.latest;
      // O estado pode ter mudado durante a leitura.
      if (this.p && this.p.phase !== 'waiting') throw new WhenFreeError(409, 'o Club já está aplicando: espere ele reiniciar');
    }
    const now = this.now();
    this.p = { mode: 'manual', action, phase: 'waiting', target, since: now, deadline: now + (maxMinutes ?? WHEN_FREE_DEFAULT_MINUTES) * 60_000, freeSince: null };
    this.ended = null;
    this.deps.gate.set(true);
    this.log(`${action === 'update' ? 'atualizar' : 'reiniciar'} quando todos ficarem livres: esperando (até ${this.iso(this.p.deadline!)})`);
    this.schedule();
    return this.state();
  }

  /** Desiste de esperar. Não dá depois que começou a aplicar (já fechado para trabalho novo, mexendo no git). */
  cancel(): WhenFreeState {
    const p = this.p;
    if (!p) return this.state();
    if (p.phase !== 'waiting') throw new WhenFreeError(409, 'o Club já está aplicando: não dá mais para cancelar');
    this.end('cancelled');
    return this.state();
  }

  /** "Aplicar agora": sem esperar ficar livre (corta o que estiver rodando, como o Reiniciar de hoje). Responde logo; o resto segue em segundo plano e a tela acompanha pelo estado. */
  applyNow(): WhenFreeState {
    const p = this.p;
    if (!p) throw new WhenFreeError(409, 'não há espera em curso');
    if (p.phase !== 'waiting') throw new WhenFreeError(409, 'o Club já está aplicando');
    if (this.firing) throw new WhenFreeError(409, 'o Club está conferindo a versão: tente de novo em alguns segundos');
    this.clearTimer();
    void this.fire(true);
    return this.state();
  }

  /** O dono viu o aviso ("atualização feita" ou falha). */
  async ack(): Promise<WhenFreeState> {
    this.notices = { ...this.notices, done: null, failure: null };
    await this.persist();
    return this.state();
  }

  /** Já fechado para trabalho novo, mexendo no git ou saindo: um Reiniciar, Parar ou Atualizar imediato nesta hora cortaria a instalação no meio. */
  applying(): boolean {
    return !!this.p && this.p.phase !== 'waiting';
  }

  /** Um Reiniciar, Parar ou Atualizar imediato assumiu: esta espera sai de cena, sem aviso (o dono mesmo decidiu). */
  abandon(): void {
    if (this.p && this.p.phase !== 'waiting') return;
    this.release();
  }

  // ---- automático ----

  /** O dono mudou a opção. Ligada: confere já se há versão nova. Desligada: desiste da espera automática em curso. */
  async configChanged(on: boolean, status: UpdateStatus | null): Promise<void> {
    if (!on) {
      if (this.p?.mode === 'auto' && this.p.phase === 'waiting' && !this.firing) this.release();
      return;
    }
    if (status) await this.evaluateAuto(status);
  }

  /**
   * Chega uma leitura do git (a busca de 6 h, ou a de quando o dono liga a opção): com a opção ligada, o vigia e versão nova publicada, arma a espera automática. Não arma de novo a versão em que
   * já falhou (ou que o dono cancelou): só uma mais nova. Nunca lança.
   */
  async evaluateAuto(status: UpdateStatus): Promise<void> {
    try {
      if (!this.deps.daemon) return;
      if (!(await this.deps.autoEnabled())) {
        if (this.p?.mode === 'auto' && this.p.phase === 'waiting' && !this.firing) this.release();
        return;
      }
      if (this.p || this.deps.leaving()) return;
      if (!status.supported || !status.latest || status.behind === 0) return;
      if (this.notices.autoBlockedTarget === status.latest) return;
      if (status.diverged) {
        // Não vai dar sozinho: avisa o dono uma vez, em vez de ficar calado.
        await this.recordFailure('auto', 'update', status.latest, 'diverged', preflight(status, false)!.message, false);
        return;
      }
      this.p = { mode: 'auto', action: 'update', phase: 'waiting', target: status.latest, since: this.now(), deadline: null, freeSince: null };
      this.ended = null;
      this.log(`${status.latest} publicada: atualizo sozinho no primeiro momento em que todos estiverem livres`);
      this.schedule();
    } catch (err) {
      this.log(`atualização automática: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- a espera ----

  private schedule(): void {
    if (this.timer || !this.p || this.p.phase !== 'waiting') return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, this.deps.pollMs ?? WHEN_FREE_POLL_MS);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Solta tudo: sem espera, sem trava, sem relógio. */
  private release(): void {
    this.clearTimer();
    this.p = null;
    this.deps.gate.set(false);
  }

  private end(kind: WhenFreeEnded['kind']): void {
    const p = this.p!;
    this.ended = { kind, mode: p.mode, action: p.action, at: this.iso(this.now()) };
    this.log(kind === 'timeout' ? 'o prazo de esperar acabou: nada foi aplicado' : 'espera cancelada');
    // O dono cancelou a automática desta versão: não a arma de novo até sair uma mais nova.
    if (kind === 'cancelled' && p.mode === 'auto' && p.target) {
      this.notices = { ...this.notices, autoBlockedTarget: p.target };
      void this.persist();
    }
    this.release();
  }

  private async tick(): Promise<void> {
    const p = this.p;
    if (!p || p.phase !== 'waiting' || this.firing) return;
    if (this.deps.leaving()) return this.release();
    const now = this.now();
    if (p.deadline !== null && now >= p.deadline) return this.end('timeout');
    const m = this.measure();
    if (!m.free) p.freeSince = null;
    else p.freeSince ??= now;
    if (m.free && now - p.freeSince! >= (this.deps.settleMs ?? WHEN_FREE_SETTLE_MS)) await this.fire(false);
    if (this.p === p) this.schedule();
  }

  /**
   * Livre por tempo suficiente (ou `force`, o "aplicar agora"): busca a versão (rede, com o servidor ainda aberto), fecha para trabalho novo e confere de novo na mesma rodada síncrona; só então
   * aplica e reinicia. Algo entrou no último instante: abre outra vez e volta a esperar. Qualquer `await` depois do `close` fica sob o servidor fechado.
   */
  private async fire(force: boolean): Promise<void> {
    const p = this.p;
    if (!p || this.firing) return;
    this.firing = true;
    let closed = false;
    try {
      let before: UpdateStatus | null = null;
      if (p.action === 'update') {
        before = force ? await this.deps.localStatus() : await this.deps.fetchStatus();
        if (this.p !== p) return;
        const bad = preflight(before, !force);
        if (bad) {
          // Automático e já na versão mais nova (alguém atualizou pelo terminal): não há o que avisar.
          if (bad.kind === 'uptodate' && p.mode === 'auto') return this.release();
          return await this.fail(p, bad.kind, bad.message, false, before.latest);
        }
        p.target = before.latest;
        if (p.mode === 'auto' && !(await this.deps.autoEnabled().catch(() => false))) {
          if (this.p === p) this.release();
          return;
        }
        if (this.p !== p) return;
      }

      // ---- a rodada síncrona: nenhum `await` entre fechar e conferir ----
      if (this.deps.leaving()) return this.release();
      this.deps.close();
      closed = true;
      // Fechado: o "continue", o despertador e a retomada que vencerem durante o git e o npm esperam (o `send` deles levaria `ChatClosingError`), e a fila de tarefas também. O manual já segura desde o pedido.
      this.deps.gate.set(true);
      if (!force && !this.measure().free) {
        this.reopen();
        closed = false;
        p.freeSince = null;
        return;
      }
      // ---- daqui o servidor está fechado para trabalho novo ----
      p.phase = 'applying';
      this.clearTimer();
      let result: { from: string; to: string; installed: boolean } | null = null;
      if (p.action === 'update') {
        try {
          result = await this.deps.apply();
        } catch (err) {
          return await this.failApply(p, err, before!);
        }
      }
      // O aviso grava ANTES da última conferência: depois dela não há `await` até o `restart` (nada entra no meio).
      if (result) await this.recordDone(p, result, before);
      // Depois do npm (minutos): alguém respondeu uma permissão e a conversa voltou a trabalhar? Abre de novo e espera, agora só para reiniciar (o código já é o novo).
      if (!force && !this.measure().free) {
        this.reopen();
        closed = false;
        p.phase = 'waiting';
        p.action = 'restart';
        p.freeSince = null;
        // O código novo já está no disco: um prazo vencido não pode mais "não aplicar nada". Sem prazo; o dono ainda cancela, ou manda reiniciar já.
        if (result) p.deadline = null;
        this.log('algo voltou a trabalhar durante a atualização: reinicio quando ficar livre');
        return;
      }
      p.phase = 'restarting';
      this.log(result ? `atualizado ${result.from} → ${result.to}${result.installed ? ' (com npm install)' : ''}: reiniciando` : 'reiniciando');
      await this.deps.restart(result ? 'atualização quando todos ficaram livres' : 'reinício quando todos ficaram livres');
    } catch (err) {
      if (this.p === p) await this.fail(p, 'unexpected', err instanceof Error ? err.message : String(err), false, p.target, closed);
    } finally {
      this.firing = false;
      // Também para um pedido NOVO que chegou enquanto o aviso da falha ainda gravava: o relógio dele bateu em `firing` e saiu sem se rearmar.
      if (this.p && this.p.phase === 'waiting') this.schedule();
    }
  }

  /** Grava "atualização feita" (de, para, novidades) e apaga uma falha antiga: fica até o dono ver. */
  private async recordDone(p: Pending, r: { from: string; to: string; installed: boolean }, before: UpdateStatus | null): Promise<void> {
    this.notices = {
      ...this.notices,
      failure: null,
      done: { from: r.from, to: r.to, at: this.iso(this.now()), mode: p.mode, installed: r.installed, notes: before?.notes ?? null, commits: before?.commits ?? [] },
    };
    await this.persist();
  }

  private async failApply(p: Pending, err: unknown, before: UpdateStatus): Promise<void> {
    // O merge pode ter dado certo e o npm falhado: o disco já está na versão nova e o Club no ar, na velha.
    let changedCode = false;
    try {
      const after = await this.deps.localStatus();
      changedCode = after.current !== before.current || after.behind !== before.behind;
    } catch {
      /* sem a leitura, fica como "não mudou": a mensagem do erro já diz o que aconteceu */
    }
    // `UpdateBlockedError` (mudança própria do dono, que o `apply` daqui nunca descarta) vem antes de `UpdateError`: é subclasse dele e tem aviso próprio.
    const kind: UpdateFailureKind = changedCode ? 'install' : err instanceof UpdateBlockedError ? 'local-changes' : err instanceof UpdateError ? 'apply' : 'unexpected';
    await this.fail(p, kind, err instanceof Error ? err.message : String(err), changedCode, before.latest, true);
  }

  /** Abre o servidor de novo, a menos que um Reiniciar ou Parar de verdade já esteja saindo (esse não se desfaz). */
  private reopen(): void {
    if (this.deps.leaving()) return;
    this.deps.reopen();
    // Aberto de novo: o automático volta a não segurar nada; o manual segue segurando até a espera sair (`release`).
    this.deps.gate.set(this.p?.mode === 'manual');
  }

  /** A atualização não deu: abre o servidor de novo (`closed`: ele estava fechado por esta espera), solta a espera e a trava, grava o aviso e NÃO reinicia. */
  private async fail(p: Pending, kind: UpdateFailureKind, error: string, changedCode: boolean, target: string | null, closed = false): Promise<void> {
    if (closed) this.reopen();
    if (this.p === p) this.release();
    await this.recordFailure(p.mode, p.action, target, kind, error, changedCode);
  }

  private async recordFailure(mode: WhenFreeMode, action: WhenFreeAction, target: string | null, kind: UpdateFailureKind, error: string, changedCode: boolean): Promise<void> {
    this.log(`falhou (${kind}): ${error}`);
    const failure: UpdateFailureNotice = { at: this.iso(this.now()), mode, action, target, kind, error: clip(error), changedCode, hint: hintFor(kind, mode) };
    // O automático não tenta de novo a mesma versão (sem laço). Falha de rede é passageira: a próxima busca (6 h) tenta de novo.
    const block = mode === 'auto' && target && kind !== 'fetch' ? target : this.notices.autoBlockedTarget;
    this.notices = { ...this.notices, failure, autoBlockedTarget: block };
    await this.persist();
  }
}
