import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { DiscardDecision, DiscardFile, DiscardPolicy, DiscardRequest } from '../../shared/model';
import type { Caller } from '../callers';
import { APPROVAL_TTL_MS, BREAKER_FILES, BREAKER_PROJECT_REQUESTS, BREAKER_REQUESTS, decideRequest, WAIT_RETRY_SEC, WAIT_WINDOW_MS } from './decide';
import { backupDirOf, newDiscardId, runDiscard, runUndo } from './exec';
import { blankFacts, destinationOf, inspectFiles, normalizePaths, openRepo, type FileFacts, type Repo } from './inspect';
import { EditLedger, type LedgerEdit, type Proof } from './ledger';
import { DiscardPolicies } from './policy';
import { DiscardError } from './safe';
import { DiscardStore, type SeenFile, type StoredRequest } from './store';

// O descarte de mudança não commitada da pasta principal, a pedido de um funcionário (a regra está em decide.ts, a execução em exec.ts, o que vale como prova de autoria em ledger.ts).
// Este arquivo junta as peças: quem pede (só o token), o lock do repositório, o disjuntor, o card de aprovação do dono e o Desfazer.

export interface DiscardDeps {
  /** `<MYCO_HOME>`. */
  home: string;
  projectPath: (projectId: string) => Promise<string | null>;
  staffName: (projectId: string, staffId: string) => Promise<string>;
  /** O nome de uma conversa (a ficha dela), para dizer "também editado por Fulano". */
  conversationName: (projectId: string, sessionId: string) => Promise<string>;
  /** A conversa está num turno agora (editando)? */
  isBusy: (sessionId: string) => boolean;
  /** Avisa a conversa de quem pediu do que o dono decidiu (acorda a conversa). */
  notify?: (projectId: string, sessionId: string, staffId: string, text: string) => Promise<unknown>;
  now?: () => number;
  log?: (line: string) => void;
}

const Body = z.object({
  paths: z.array(z.string().min(1).max(1000)).min(1, 'informe ao menos um caminho').max(200, 'no máximo 200 caminhos por pedido'),
  reason: z.string().min(1, 'informe o motivo').max(500, 'motivo: no máximo 500 caracteres'),
});

const HOUR = 3_600_000;
/** Pedidos pendentes de uma mesma conversa: o resto é recusado (um agente enganado não inunda o dono de cards). */
const MAX_PENDING_PER_SESSION = 3;

/** O texto do agente como o dono o vê: sem caracteres de controle e cortado. A tela ainda o escapa e o marca como texto do funcionário. */
export const cleanReason = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);

export function publicOf(r: StoredRequest): DiscardRequest {
  const { head: _h, seen: _s, moved: _m, ...rest } = r;
  return rest;
}

/** O que o pedido do agente recebe. `approval` e `discarded` vão como resposta; `wait` e `blocked`, como 409 com o mesmo corpo (ver index.ts). */
export interface DiscardOutcome {
  decision: DiscardDecision;
  id: string | null;
  files: DiscardFile[];
  message: string;
  retryAfterSec?: number;
  expiresAt?: string;
  backup?: string;
}

export class DiscardService {
  readonly ledger: EditLedger;
  readonly policies: DiscardPolicies;
  private readonly store: DiscardStore;
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Descartes automáticos por conversa e por projeto na última hora (em memória: o disjuntor recomeça com o servidor). */
  private readonly autoBySession = new Map<string, { at: number; files: number }[]>();
  private readonly autoByProject = new Map<string, number[]>();
  private readonly openUntil = new Map<string, number>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: DiscardDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((l) => console.warn(`[descarte] ${l}`));
    this.ledger = new EditLedger(deps.home, this.now, this.log);
    this.policies = new DiscardPolicies(deps.home, this.log);
    this.store = new DiscardStore(deps.home, this.log);
  }

  // ----- registro de autoria -----

  /** As edições de uma conversa de funcionário (do fluxo da CLI): vão para o registro de autoria do projeto. */
  async recordEdits(projectId: string, sessionId: string, cwd: string, edits: LedgerEdit[]): Promise<void> {
    const root = await this.deps.projectPath(projectId).catch(() => null);
    if (root) await this.ledger.record(projectId, root, sessionId, cwd, edits);
  }

  // ----- lock por repositório: decisão → cópia → descarte sem ninguém no meio (as nossas operações) -----

  private async locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.locks.set(key, tail);
    void tail.then(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return run;
  }

  // ----- disjuntor -----

  private breakerOpen(sessionId: string, projectId: string): boolean {
    const now = this.now();
    if ((this.openUntil.get(sessionId) ?? 0) > now || (this.openUntil.get(`project:${projectId}`) ?? 0) > now) return true;
    const mine = (this.autoBySession.get(sessionId) ?? []).filter((e) => now - e.at < HOUR);
    this.autoBySession.set(sessionId, mine);
    const proj = (this.autoByProject.get(projectId) ?? []).filter((t) => now - t < HOUR);
    this.autoByProject.set(projectId, proj);
    if (mine.length >= BREAKER_REQUESTS || mine.reduce((n, e) => n + e.files, 0) >= BREAKER_FILES) {
      this.openUntil.set(sessionId, now + HOUR);
      this.log(`disjuntor aberto para a conversa ${sessionId}: descartes automáticos demais na última hora`);
      return true;
    }
    if (proj.length >= BREAKER_PROJECT_REQUESTS) {
      this.openUntil.set(`project:${projectId}`, now + HOUR);
      this.log(`disjuntor aberto para o projeto ${projectId}: descartes automáticos demais na última hora`);
      return true;
    }
    return false;
  }

  private noteAuto(sessionId: string, projectId: string, files: number): void {
    const now = this.now();
    this.autoBySession.set(sessionId, [...(this.autoBySession.get(sessionId) ?? []), { at: now, files }]);
    this.autoByProject.set(projectId, [...(this.autoByProject.get(projectId) ?? []), now]);
  }

  // ----- pedido do funcionário -----

  private async facts(repo: Repo, raws: string[]): Promise<FileFacts[]> {
    const { rels, bad } = normalizePaths(repo.rootReal, raws);
    const dest = await destinationOf(repo);
    const real = rels.length ? await inspectFiles(repo, rels, dest) : [];
    const badFacts: FileFacts[] = bad.map((b) => blankFacts(b.path, b.problem));
    return [...real, ...badFacts];
  }

  async request(caller: Caller | null, projectId: string, rawBody: unknown): Promise<DiscardOutcome> {
    if (!caller?.staffId) throw new DiscardError(403, 'só um funcionário (com ficha) pede descarte, pelo token da conversa dele', 'forbidden');
    if (caller.projectId !== projectId) throw new DiscardError(403, 'o token desta conversa é de outro projeto', 'forbidden');
    if (caller.autonomy === 'plan') throw new DiscardError(403, 'esta conversa só planeja (autonomia "só planeja"): não descarta nada', 'forbidden');
    const parsed = Body.safeParse(rawBody);
    if (!parsed.success) throw new DiscardError(400, parsed.error.issues.map((i) => i.message).join('; ') || 'pedido inválido', 'bad-request');
    const root = await this.deps.projectPath(projectId);
    if (!root) throw new DiscardError(404, 'projeto não encontrado', 'no-project');
    const reason = cleanReason(parsed.data.reason);
    if (!reason) throw new DiscardError(400, 'informe o motivo', 'bad-request');

    const pending = (await this.store.all()).filter((r) => r.status === 'pending' && r.sessionId === caller.sessionId && Date.parse(r.expiresAt ?? '') > this.now());
    if (pending.length >= MAX_PENDING_PER_SESSION) {
      throw new DiscardError(429, `você já tem ${pending.length} pedidos esperando o dono (${pending.map((p) => p.id).join(', ')}): espere a decisão antes de pedir outro`, 'too-many-pending');
    }

    return this.locked(root, async () => {
      let repo: Repo;
      try {
        repo = await openRepo(root);
      } catch (err) {
        if (err instanceof DiscardError) return { decision: 'blocked' as const, id: null, files: [], message: err.message };
        throw err;
      }
      const facts = await this.facts(repo, parsed.data.paths);
      const proofs = new Map<string, Proof>();
      const busy = new Map<string, string[]>();
      const involved = new Set<string>();
      const since = this.now() - WAIT_WINDOW_MS;
      for (const f of facts) {
        if (f.problem) continue;
        const proof = await this.ledger.proof(projectId, f.path, caller.sessionId, f.work, f.headBlob);
        proofs.set(f.path, proof);
        proof.others.forEach((s) => involved.add(s));
        const live = this.ledger.touchedBy(projectId, f.path, caller.sessionId, since).filter((s) => this.deps.isBusy(s));
        if (live.length) busy.set(f.path, live);
        live.forEach((s) => involved.add(s));
      }
      const names = new Map<string, string>();
      for (const s of involved) names.set(s, await this.deps.conversationName(projectId, s).catch(() => s.slice(0, 8)));
      for (const [p, ids] of busy) busy.set(p, ids.map((s) => names.get(s) ?? s));
      const policy = await this.policies.get(projectId);
      const decided = decideRequest(facts, {
        autonomy: caller.autonomy,
        fullAuto: policy.fullAuto,
        breakerOpen: this.breakerOpen(caller.sessionId, projectId),
        busy,
        proofs,
        names: (s) => names.get(s) ?? s.slice(0, 8),
      });

      if (decided.decision === 'blocked' || decided.decision === 'wait') {
        const why = decided.files.filter((f) => f.verdict === decided.verdict).map((f) => `${f.path}: ${f.reason}`);
        this.log(`pedido de ${caller.staffId} (${caller.sessionId}) ${decided.decision === 'wait' ? 'em espera' : 'bloqueado'}: ${why.join(' | ').slice(0, 400)}`);
        return decided.decision === 'wait'
          ? { decision: 'wait' as const, id: null, files: decided.files, message: `Espere: ${why.join('; ')}`, retryAfterSec: WAIT_RETRY_SEC }
          : { decision: 'blocked' as const, id: null, files: decided.files, message: `Não descartei nada: ${why.join('; ')}` };
      }

      const id = newDiscardId(this.now());
      const base: StoredRequest = {
        id,
        projectId,
        sessionId: caller.sessionId,
        staffId: caller.staffId!,
        staffName: await this.deps.staffName(projectId, caller.staffId!).catch(() => caller.staffId!),
        requestedAt: new Date(this.now()).toISOString(),
        reason,
        files: decided.files,
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        expiresAt: new Date(this.now() + APPROVAL_TTL_MS).toISOString(),
        backup: null,
        undoneAt: null,
        undo: null,
        note: null,
        head: repo.head,
        seen: facts.map(seenOf),
        moved: null,
      };

      if (decided.decision === 'approval') {
        await this.store.put(base);
        return { decision: 'approval' as const, id, files: decided.files, expiresAt: base.expiresAt!, message: 'Pedido registrado: o dono precisa aprovar. Consulte GET .../discard/' + id + ' mais tarde (ou combine um despertador).' };
      }

      // Automático: executa já, no mesmo lock (decisão → cópia → descarte).
      const done = await this.execute(repo, facts, base, 'automatic');
      this.noteAuto(caller.sessionId, projectId, facts.length);
      return { decision: 'discarded' as const, id, files: done.files, backup: done.backup ?? undefined, message: `Descartado (${decided.files.map((f) => f.basis === 'destination' ? 'já estava no destino' : 'só desta conversa').filter((v, i, a) => a.indexOf(v) === i).join('; ')}). Cópia de segurança guardada; o dono pode desfazer.` };
    });
  }

  /** Roda o descarte e grava o registro (executado). Quem chama tem o lock. */
  private async execute(repo: Repo, facts: FileFacts[], rec: StoredRequest, by: 'automatic' | 'approved'): Promise<StoredRequest> {
    const expect = new Map(rec.seen.map((s) => [s.path, s.work]));
    let ran;
    try {
      ran = await runDiscard(repo, facts, expect, this.deps.home, rec.id, rec.head);
    } catch (err) {
      if (rec.status === 'pending') await this.store.put({ ...rec, status: 'failed', decidedBy: by === 'approved' ? 'approved' : 'automatic', decidedAt: new Date(this.now()).toISOString(), expiresAt: null, note: err instanceof Error ? err.message : String(err) }).catch(() => {});
      throw err;
    }
    const next: StoredRequest = { ...rec, status: 'executed', decidedBy: by, decidedAt: new Date(this.now()).toISOString(), expiresAt: null, backup: ran.backupDir, moved: ran.moved, note: null };
    await this.store.put(next);
    this.ledger.forget(rec.projectId, facts.map((f) => f.path));
    return next;
  }

  /** O agente confere o que aconteceu com um pedido dele (só os da própria conversa). */
  async status(caller: Caller | null, projectId: string, id: string): Promise<DiscardRequest> {
    if (!caller?.staffId || caller.projectId !== projectId) throw new DiscardError(403, 'só quem pediu, pelo token da conversa', 'forbidden');
    const rec = await this.store.get(id);
    if (!rec || rec.projectId !== projectId || rec.sessionId !== caller.sessionId) throw new DiscardError(404, 'pedido não encontrado', 'not-found');
    return publicOf(await this.expireIfDue(rec));
  }

  private async expireIfDue(rec: StoredRequest): Promise<StoredRequest> {
    if (rec.status === 'pending' && Date.parse(rec.expiresAt ?? '') <= this.now()) {
      const next: StoredRequest = { ...rec, status: 'expired', expiresAt: null, note: 'o dono não decidiu a tempo: peça de novo' };
      await this.store.put(next).catch(() => {});
      return next;
    }
    return rec;
  }

  // ----- a tela do dono (só `fromBrowser`; quem chama confere, e aqui confere de novo) -----

  private owner(fromBrowser: boolean): void {
    if (!fromBrowser) throw new DiscardError(403, 'só pela tela do Claudio’s Club (o dono)', 'forbidden');
  }

  async list(projectId: string, fromBrowser: boolean): Promise<DiscardRequest[]> {
    this.owner(fromBrowser);
    const rows = (await this.store.all()).filter((r) => r.projectId === projectId);
    const fresh = await Promise.all(rows.map((r) => this.expireIfDue(r)));
    return fresh.map(publicOf).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  /** Pedidos esperando o dono, de vários projetos (a caixa "precisa de mim"). Só leitura da memória. */
  async pending(projectIds: string[]): Promise<DiscardRequest[]> {
    const now = this.now();
    return (await this.store.all()).filter((r) => r.status === 'pending' && projectIds.includes(r.projectId) && Date.parse(r.expiresAt ?? '') > now).map(publicOf);
  }

  async approve(projectId: string, id: string, fromBrowser: boolean): Promise<DiscardRequest> {
    this.owner(fromBrowser);
    const root = await this.deps.projectPath(projectId);
    if (!root) throw new DiscardError(404, 'projeto não encontrado', 'no-project');
    return this.locked(root, async () => {
      // Lido DENTRO do lock: duas aprovações ao mesmo tempo executam uma só vez (a segunda já encontra "executado").
      const rec0 = await this.store.get(id);
      if (!rec0 || rec0.projectId !== projectId) throw new DiscardError(404, 'pedido não encontrado', 'not-found');
      const rec = await this.expireIfDue(rec0);
      if (rec.status !== 'pending') throw new DiscardError(409, rec.status === 'expired' ? 'o pedido venceu: o funcionário precisa pedir de novo' : `este pedido já foi decidido (${rec.status})`, rec.status === 'expired' ? 'expired' : 'decided', { request: publicOf(rec) });
      const repo = await openRepo(root);
      const facts = await this.facts(repo, rec.seen.map((s) => s.path));
      const changed = this.changedSince(repo, rec, facts);
      if (changed) {
        const next: StoredRequest = { ...rec, status: 'invalidated', decidedAt: new Date(this.now()).toISOString(), expiresAt: null, note: changed };
        await this.store.put(next);
        void this.tell(next, `O dono aprovou, mas o pedido ${id} foi invalidado: ${changed} Peça de novo se ainda quiser descartar.`);
        throw new DiscardError(409, `a aprovação não vale mais: ${changed}`, 'invalidated', { request: publicOf(next) });
      }
      const done = await this.execute(repo, facts, rec, 'approved');
      void this.tell(done, `O dono aprovou e o descarte ${id} foi feito (${done.files.length} arquivo(s)). A cópia de segurança está guardada; o dono pode desfazer.`);
      return publicOf(done);
    });
  }

  /** O que mudou desde o pedido (HEAD, conteúdo, índice, estado) ou virou bloqueio duro; null se tudo segue igual. */
  private changedSince(repo: Repo, rec: StoredRequest, facts: FileFacts[]): string | null {
    if (repo.head !== rec.head) return 'o HEAD do projeto mudou (houve outro commit) depois do pedido.';
    for (const s of rec.seen) {
      const f = facts.find((x) => x.path === s.path);
      if (!f) return `${s.path} não foi mais encontrado.`;
      if (f.problem) return `${s.path}: ${f.problem}.`;
      if (!f.changed) return `${s.path} já não tem mudança.`;
      if (f.work !== s.work || f.state !== s.state || f.headBlob !== s.headBlob || f.indexBlob !== s.indexBlob || f.stagedDiffers !== s.stagedDiffers) return `${s.path} mudou depois do pedido.`;
    }
    return null;
  }

  async deny(projectId: string, id: string, fromBrowser: boolean): Promise<DiscardRequest> {
    this.owner(fromBrowser);
    const root = await this.deps.projectPath(projectId);
    if (!root) throw new DiscardError(404, 'projeto não encontrado', 'no-project');
    return this.locked(root, async () => {
      const rec0 = await this.store.get(id);
      if (!rec0 || rec0.projectId !== projectId) throw new DiscardError(404, 'pedido não encontrado', 'not-found');
      const rec = await this.expireIfDue(rec0);
      if (rec.status !== 'pending') throw new DiscardError(409, `este pedido já foi decidido (${rec.status})`, 'decided', { request: publicOf(rec) });
      const next: StoredRequest = { ...rec, status: 'denied', decidedBy: 'denied', decidedAt: new Date(this.now()).toISOString(), expiresAt: null };
      await this.store.put(next);
      void this.tell(next, `O dono recusou o descarte ${id}. Não descarte esses arquivos; siga sem eles ou pergunte ao dono o que prefere.`);
      return publicOf(next);
    });
  }

  /** Desfaz um descarte (só a tela do dono). Caminho, hash e modo vêm do registro assinado; só restaura o que está como o descarte deixou. */
  async undo(projectId: string, id: string, fromBrowser: boolean): Promise<DiscardRequest> {
    this.owner(fromBrowser);
    const root = await this.deps.projectPath(projectId);
    if (!root) throw new DiscardError(404, 'projeto não encontrado', 'no-project');
    return this.locked(root, async () => {
      const rec = await this.store.get(id);
      if (!rec || rec.projectId !== projectId) throw new DiscardError(404, 'pedido não encontrado', 'not-found');
      if (rec.status !== 'executed' || !rec.moved) throw new DiscardError(409, rec.status === 'undone' ? 'este descarte já foi desfeito' : 'só um descarte feito se desfaz', 'not-undoable', { request: publicOf(rec) });
      const repo = await openRepo(root);
      const results = await runUndo(repo, rec.moved, backupDirOf(this.deps.home, id));
      const next: StoredRequest = { ...rec, status: 'undone', undoneAt: new Date(this.now()).toISOString(), undo: results.map((r) => ({ path: r.path, result: r.result, ...(r.savedAs && { savedAs: r.savedAs }), ...(r.note && { note: r.note }) })) };
      await this.store.put(next);
      void this.tell(next, `O dono desfez o descarte ${id}: ${results.filter((r) => r.result === 'restored').length} arquivo(s) de volta ao lugar.`);
      return publicOf(next);
    });
  }

  async policy(projectId: string): Promise<DiscardPolicy> {
    return this.policies.get(projectId);
  }

  async setPolicy(projectId: string, body: unknown, fromBrowser: boolean): Promise<DiscardPolicy> {
    this.owner(fromBrowser);
    const parsed = z.object({ fullAuto: z.boolean({ message: 'fullAuto: use true ou false' }) }).strict().safeParse(body);
    if (!parsed.success) throw new DiscardError(400, parsed.error.issues.map((i) => i.message).join('; '), 'bad-request');
    return this.policies.set(projectId, parsed.data.fullAuto, new Date(this.now()));
  }

  /** Tira do disco as cópias de segurança com mais de `days` dias (a varredura diária) e devolve quantas. O histórico não depende delas: sem a cópia, o Desfazer recusa. */
  async sweepBackups(days = 30): Promise<number> {
    const dir = path.join(this.deps.home, 'backups', 'discard');
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    let n = 0;
    for (const e of entries) {
      if (!e.isDirectory() || !/^d-[0-9a-z]{6,}-[0-9a-f]{8}$/.test(e.name)) continue;
      const st = await fs.stat(path.join(dir, e.name)).catch(() => null);
      if (st && this.now() - st.mtimeMs > days * 86_400_000) {
        await fs.rm(path.join(dir, e.name), { recursive: true, force: true }).catch(() => {});
        n++;
      }
    }
    return n;
  }

  private tell(rec: StoredRequest, text: string): Promise<unknown> {
    return (this.deps.notify?.(rec.projectId, rec.sessionId, rec.staffId, `[MyCo] ${text}`) ?? Promise.resolve()).catch(() => {});
  }
}

const seenOf = (f: FileFacts): SeenFile => ({ path: f.path, state: f.state, work: f.work, headBlob: f.headBlob, indexBlob: f.indexBlob, stagedDiffers: f.stagedDiffers });
