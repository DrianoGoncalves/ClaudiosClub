import type { Autonomy, DiscardDecision, DiscardFile, DiscardVerdict } from '../../shared/model';
import type { FileFacts } from './inspect';
import type { Proof } from './ledger';

// A regra do descarte de funcionário, pura (sem disco nem git): fatos do arquivo + quem pede + a configuração do projeto → veredito. As quatro saídas:
//   auto      sai sozinho: "já está no destino" (qualquer autonomia que age), ou arquivos só desta conversa, PROVADOS pelo servidor, em "sem travas" com a automação total ligada;
//   approval  card para o dono: autoria desconhecida ou de outra conversa, índice que o disco não tem, arquivo novo sem prova, lote grande, disjuntor aberto, autonomia que pede;
//   wait      outra conversa está trabalhando no arquivo: tente de novo daqui a pouco;
//   block     nunca por esta rota: caminho, link, segredo, ignorado pelo git, fora do repositório, git em merge/rebase, nada a descartar.
// Consentimento escrito no chat nunca entra aqui: nenhuma das entradas vem do texto do agente.

/** Lote que ainda pode sair sozinho: acima disso, aprovação do dono. */
export const AUTO_MAX_FILES = 20;
export const AUTO_MAX_LINES = 1000;
/** Quanto uma conversa pode descartar sozinha por hora antes de o disjuntor abrir (pedidos e arquivos); aberto, tudo vai para o dono por 1 h. */
export const BREAKER_REQUESTS = 5;
export const BREAKER_FILES = 40;
export const BREAKER_PROJECT_REQUESTS = 20;
/** Quanto tempo um card pendente vale. */
export const APPROVAL_TTL_MS = 60 * 60_000;
/** Quanto uma edição registrada de outra conversa, com ela trabalhando, segura o pedido ("espera"). */
export const WAIT_WINDOW_MS = 30 * 60_000;
export const WAIT_RETRY_SEC = 120;

export interface DecideCtx {
  /** A autonomia da conversa que pede, como o SERVIDOR a registrou (nunca a ficha relida, nunca o corpo do pedido). Desconhecida: tratada como `manual`. */
  autonomy: Autonomy | undefined;
  /** A configuração "automação total" do projeto. */
  fullAuto: boolean;
  /** O disjuntor desta conversa (ou do projeto) está aberto. */
  breakerOpen: boolean;
  /** Por arquivo: nomes das outras conversas que o editaram agora (trabalhando) e as que estão na cadeia de autoria. */
  busy: Map<string, string[]>;
  proofs: Map<string, Proof>;
  /** Id de conversa → nome, para a frase. */
  names: (sessionId: string) => string;
}

const SEVERITY: Record<DiscardVerdict, number> = { auto: 0, approval: 1, wait: 2, block: 3 };

/** O veredito de cada arquivo (antes dos limites do lote). */
export function decideFile(f: FileFacts, ctx: DecideCtx): DiscardFile {
  const proof = ctx.proofs.get(f.path) ?? { authorship: 'unknown' as const, others: [] };
  const base = { path: f.path, state: f.state, authorship: proof.authorship, also: proof.others.map(ctx.names), added: f.added, removed: f.removed };
  const done = (verdict: DiscardVerdict, reason: string, basis?: 'destination' | 'authorship'): DiscardFile => ({ ...base, verdict, reason, ...(basis && { basis }) });

  if (f.problem) return done('block', f.problem);
  if (!f.changed) return done('block', 'não há mudança neste arquivo: nada a descartar');
  const waiting = ctx.busy.get(f.path);
  if (waiting?.length) return done('wait', `${waiting.join(', ')} está editando este arquivo agora: tente de novo em ${WAIT_RETRY_SEC / 60} min`);
  if (f.stagedDiffers) return done('approval', 'o índice do git guarda um conteúdo que nem o HEAD nem o arquivo daqui têm (mudança preparada para commit): só o dono decide');

  const auto = ctx.autonomy;
  if (!auto || auto === 'manual') return done('approval', 'a autonomia desta conversa pede aprovação do dono para descartar');
  if (f.integrated) return done('auto', f.integratedReason ?? 'a mudança já está no destino', 'destination');
  if (proof.authorship === 'own') {
    if (auto === 'bypassPermissions' && ctx.fullAuto) return done('auto', 'arquivo só desta conversa (autoria provada pelo servidor)', 'authorship');
    return done('approval', auto === 'bypassPermissions' ? 'arquivo só desta conversa, mas a automação total está desligada neste projeto' : 'arquivo só desta conversa, mas descartar sozinho exige "sem travas" com a automação total ligada');
  }
  if (proof.authorship === 'other') return done('approval', `há trabalho de outra conversa neste arquivo (${base.also.join(', ') || 'outra conversa'})`);
  return done('approval', f.state === 'untracked' || f.state === 'staged-new' ? 'arquivo novo sem autoria que o servidor consiga provar' : 'o servidor não consegue provar de quem é esta mudança (edição por shell, ou de antes desta execução)');
}

export interface Decided {
  /** Veredito do pedido todo: o pior entre os arquivos, depois dos limites do lote. */
  verdict: DiscardVerdict;
  decision: DiscardDecision | 'auto';
  files: DiscardFile[];
}

/** O pedido inteiro: cada arquivo, os limites do lote (arquivos, linhas, disjuntor) e o pior veredito. O pedido é atômico: se um arquivo não sai, nenhum sai. */
export function decideRequest(facts: FileFacts[], ctx: DecideCtx): Decided {
  let files = facts.map((f) => decideFile(f, ctx));
  const autoFiles = files.filter((f) => f.verdict === 'auto');
  const lines = autoFiles.reduce((n, f) => n + (f.added ?? 0) + (f.removed ?? 0), 0);
  // Linhas desconhecidas (binário) contam como acima do limite: não dá para medir o tamanho do que sai.
  const unknownLines = autoFiles.some((f) => f.added === null && f.state !== 'deleted');
  const why = ctx.breakerOpen
    ? 'o disjuntor está aberto (muitos descartes automáticos na última hora): o dono decide'
    : files.length > AUTO_MAX_FILES
      ? `lote grande (mais de ${AUTO_MAX_FILES} arquivos): o dono decide`
      : lines > AUTO_MAX_LINES || unknownLines
        ? `lote grande (mais de ${AUTO_MAX_LINES} linhas, ou arquivo que não dá para medir): o dono decide`
        : null;
  if (why) files = files.map((f) => (f.verdict === 'auto' ? { ...f, verdict: 'approval' as const, reason: why } : f));
  const verdict = files.reduce<DiscardVerdict>((worst, f) => (SEVERITY[f.verdict] > SEVERITY[worst] ? f.verdict : worst), 'auto');
  return { verdict, decision: verdict === 'auto' ? 'auto' : verdict === 'approval' ? 'approval' : verdict === 'wait' ? 'wait' : 'blocked', files };
}
