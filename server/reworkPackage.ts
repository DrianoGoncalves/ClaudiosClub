import type { Rejection, Task } from '../shared/model';
import type { CodePlace } from './taskCode';

// Pacote da rodada de ajuste em conversa nova (ver `TaskService.freshRound`): o que a conversa que entregou sabia e a nova não tem, lido do CARD (reprovações, resposta do executor, relatório
// da entrega, resposta do gestor a uma dúvida, branch/pasta/commit), nunca da conversa antiga: é o que o card guarda de forma estruturada. Funções puras; o texto sai dentro de blocos
// delimitados (`fenced` em `buildHandoff`), que tratam texto de funcionário como dado.

/** Teto do bloco das reprovações anteriores: ficam as mais novas, e as velhas viram a conta de omitidas. */
export const ROUND_HISTORY_MAX = 6_000;
/** Cada 🔴 (problema, prova pedida) e a resposta do executor a uma reprovação, em uma linha. */
const ITEM_MAX = 500;
const REPLY_MAX = 600;
const RAW_MAX = 1_200;
const NOTE_MAX = 200;
const NOTES_COUNT = 30;

/** O cabeçalho das mensagens que o próprio Club monta (`[Tarefa "…"]`, `[Revisão da tarefa "…"]`, `[Deploy da tarefa "…"]`); a mesma regex que `subject.ts` lê. */
const CLUB_HEADER = /^\[(?:Tarefa|Revisão da tarefa|Deploy da tarefa) "/;

/**
 * As mensagens que a conversa antiga recebeu depois do pedido (`oldConversationExtract`: já sem os avisos `[MyCo]` do Club), menos as que o Club montou com os dados do card: a reprovação (`[Revisão da
 * tarefa "…"]`) já vem de `rejectionHistory`, e repeti-la dobraria o pacote. Ficam as de quem pediu e do dono. Lacuna conhecida: o que o Club manda com `[MyCo]` no começo (aviso, resposta do gestor) não está
 * na conversa lida; a resposta a uma dúvida volta pelo card (`roundCardOf`), o resto não.
 */
export function roundMessages(messages: readonly string[]): string[] {
  return messages.filter((m) => !CLUB_HEADER.test(m.trimStart()));
}

/** Uma linha só, cortada no teto (o texto é de funcionário: sem quebra que imite um bloco do pacote). */
function line(text: string | null | undefined, max: number): string {
  const one = (text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Uma reprovação: quem, os 🔴 (ou o texto cru do revisor), o que o executor respondeu e a decisão do revisor sobre o que ele contestou. */
function roundText(r: Rejection): string {
  const items = r.blockers.length
    ? r.blockers.map((b) => `- ${b.id} ${line(b.where, 200)}: ${line(b.problem, ITEM_MAX)} (prova pedida: ${line(b.proof, ITEM_MAX)})`)
    : [`- ${line(r.raw, RAW_MAX) || '(sem itens lidos)'}`];
  const reply = r.reply && `Resposta do executor${r.reply.cited.length ? ` (cita ${r.reply.cited.join(', ')})` : ''}: ${line(r.reply.text, REPLY_MAX)}`;
  const decision = (d: 'keep' | 'withdraw' | undefined) => (d === 'withdraw' ? 'retirado' : d === 'keep' ? 'mantido' : 'sem decisão');
  const contested = r.contested && `Contestação, decidida pelo revisor (${r.contested.at}): ${r.contested.items.map((i) => `${i.id} ${decision(i.decision)}${i.reason ? ` (${line(i.reason, NOTE_MAX)})` : ''}`).join('; ')}`;
  return [`Reprovação ${r.round} (${r.at}) por ${line(r.reviewer.name, 80)}:`, ...items, reply, contested].filter(Boolean).join('\n');
}

/**
 * Todas as reprovações do card, da mais antiga para a mais nova, no teto `max`: o que não cabe é a das pontas antigas (o `id` Rn dos 🔴 abertos se repete nas rodadas seguintes, então as novas
 * valem mais), com a conta das omitidas. Vazio sem reprovação anterior.
 */
export function rejectionHistory(rejections: readonly Rejection[] | undefined, max = ROUND_HISTORY_MAX): string {
  const parts = (rejections ?? []).map(roundText);
  const kept: string[] = [];
  let size = 0;
  for (let k = parts.length - 1; k >= 0; k--) {
    // A mais nova entra sempre (cortada, se for maior que o teto); as outras só se couberem inteiras.
    if (kept.length && size + parts[k]!.length + 2 > max) break;
    kept.unshift(parts[k]!);
    size += parts[k]!.length + 2;
  }
  const omitted = parts.length - kept.length;
  return [omitted ? `(${omitted} reprovação(ões) mais antiga(s) omitida(s))` : '', ...kept].filter(Boolean).join('\n\n');
}

/**
 * Os blocos do card para a rodada de ajuste (`HandoffInput.card`): onde está o código, as reprovações anteriores com a resposta do executor, o relatório da entrega reprovada, a resposta a uma
 * dúvida e o plano aprovado. `task` é o card ANTES de gravar a reprovação desta rodada (que vai inteira no fim do pacote, como mensagem). O pedido (título, descrição, meta, critério) é do
 * `buildHandoff`. Bloco vazio nem vem. `merge`: a rodada é a devolução da mescla (a entrega não foi reprovada), só o título do relatório muda.
 */
export function roundCardOf(task: Task, place: CodePlace | null, merge = false): Array<{ title: string; text: string; max?: number }> {
  const sha = task.checkpoint?.sha ?? task.checkpoints?.at(-1);
  const where = [
    task.branch && `Branch: ${task.branch}`,
    place && `Pasta do código: ${place.path}${place.card ? ' (worktree própria do card: o código da entrega anterior está nela)' : ''}`,
    sha && `Commit da entrega: ${sha}`,
  ].filter(Boolean);
  const files = Object.entries(task.delivery?.notes ?? {})
    .slice(0, NOTES_COUNT)
    .map(([file, why]) => `- ${line(file, NOTE_MAX)}: ${line(why, NOTE_MAX)}`);
  const report = task.delivery ? [`Entregue em ${task.delivery.at}:`, task.delivery.summary, files.length ? `Arquivos:\n${files.join('\n')}` : ''].filter(Boolean).join('\n') : '';
  const q = task.question;
  const doubt = q?.status === 'answered' && q.answer ? `Dúvida respondida por ${q.answeredBy === 'user' ? 'você (o dono)' : 'quem pediu a tarefa'} (${q.answeredAt ?? 'sem hora'}): ${line(q.answer, ITEM_MAX)}` : '';
  const history = rejectionHistory(task.rejections);
  return [
    { title: 'Onde o card está', text: where.join('\n') },
    { title: 'Reprovações anteriores deste card (o que foi pedido e o que o executor respondeu)', text: history, max: ROUND_HISTORY_MAX + 400 },
    { title: merge ? 'Relatório da entrega que a mescla devolveu' : 'Relatório da entrega reprovada agora', text: report },
    { title: 'Resposta a uma dúvida', text: doubt },
    { title: 'Plano aprovado', text: task.plan ?? '' },
  ];
}
