import type { Rejection, ReviewBase, ReviewBlocker, Task, TaskContestItem } from '../shared/model';
import { hasPremiseLine } from './deliveryRules';

// A reprovação da revisão com itens (t-33b84c): o revisor fecha o REPROVADO com um bloco `[BLOQUEADORES]`, uma linha por 🔴 (id estável Rn, arquivo:linha, problema,
// como provar, base). Aqui ficam só as funções puras (ler o bloco, a base de cada 🔴, cortar o texto sem perder 🔴, o que o revisor lê); quem grava e manda é `TaskService.reject` / `requestReview`.

/** Marcas do bloco. */
export const BLOCK_OPEN = '[BLOQUEADORES]';
export const BLOCK_CLOSE = '[/BLOQUEADORES]';
/** Linhas do bloco: acima disso o bloco vale como malformado (um revisor com 30 bloqueadores não está dando itens, está devolvendo a tarefa). */
export const BLOCKERS_MAX = 30;
/** O texto do revisor que vai ao executor: acima disso só a parte sem 🔴 é cortada (ver `fitReviewText`). */
export const FORWARD_MAX = 4000;
/** A resposta do executor que o card guarda, para o pedido da rodada seguinte. */
export const REPLY_MAX = 6000;
/** Reprovações guardadas por card (as mais antigas saem). */
export const REJECTIONS_MAX = 10;
/** Tamanho de cada campo de uma linha do bloco, guardado no card (o texto completo do revisor segue ao executor de qualquer jeito). */
const FIELD_MAX = { where: 200, problem: 600, proof: 600 } as const;

const LINES = /\r\n|[\r\n\v\f\u0085\p{Zl}\p{Zp}]/u;
/** A linha só com a marca, tolerando markdown em volta (`**[BLOQUEADORES]**`, `> `, crase). */
const markOf = (line: string): string => line.replace(/[\s*_`>#-]/g, '').toUpperCase();
const FENCE = /^\s*(`{3,}|~{3,})/;
const ID = /^R([1-9]\d{0,2})$/i;
const CUT_MARK = '[… trecho sem 🔴 cortado …]';

export interface ParsedBlock {
  status: Rejection['block'];
  blockers: ReviewBlocker[];
  /** Por que veio malformado, ou o que não bateu com as rodadas anteriores (id reaproveitado): vai ao executor e fica no card. */
  warnings: string[];
  /** O texto do revisor sem o bloco (com bloco `ok`, as linhas dele já estão na lista; senão, o texto inteiro). */
  rest: string;
}

/** O que a rodada anterior deixou: os ids abertos (que um bloco novo pode repetir) e o maior número já usado (os novos têm de passar dele). */
export interface PriorBlockers {
  open: string[];
  maxId: number;
}

/** A rodada anterior, para a regra dos ids: os abertos são os da última reprovação; o maior é o de todas as guardadas. */
export function priorBlockers(rejections: Rejection[] | undefined): PriorBlockers {
  const all = rejections ?? [];
  const nums = all.flatMap((r) => r.blockers.map((b) => Number(b.id.slice(1))));
  return { open: (all.at(-1)?.blockers ?? []).map((b) => b.id), maxId: nums.length ? Math.max(...nums) : 0 };
}

const squash = (s: string, max: number): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
};

/** O 5º campo da linha: `item N` (ou `critério N`), `bug`, `regressão`, `segurança` ou `conferência do dono`, sem caixa, acento nem markdown. Outro texto não é base (null). */
export function parseBase(cell: string): { base: ReviewBase; item?: number } | null {
  const s = cell.normalize('NFD').replace(/\p{M}/gu, '').replace(/[*_`]/g, '').trim().toLowerCase();
  const item = /^(?:item|criterio(?: de pronto)?)\s+(\d{1,3})(?:\s+do\s+criterio(?: de pronto)?)?$/.exec(s);
  if (item) return { base: 'criterio', item: Number(item[1]) };
  if (s === 'bug') return { base: 'bug' };
  if (s === 'regressao') return { base: 'regressao' };
  if (s === 'seguranca') return { base: 'seguranca' };
  if (s === 'conferencia do dono' || s === 'dono') return { base: 'dono' };
  return null;
}

/**
 * Os números dos itens do critério de pronto (o que um `item N` pode citar): as linhas que abrem com `N.` ou `N)` mais os `N.` no meio do texto em sequência a partir do 1; sem numeração, as linhas
 * de lista (1 a k); texto corrido sem nada disso é o item 1. Sem critério: vazio (só bug, regressão, segurança e conferência do dono valem). ponytail: critério numerado de outro jeito (letras, "I.") não casa, melhorar se aparecer.
 */
export function criterionItems(acceptance: string | null | undefined): Set<number> {
  const text = acceptance?.trim() ?? '';
  if (!text) return new Set();
  const lines = text.split(LINES);
  const numbered = lines.flatMap((l) => {
    const m = /^[\s>*_`-]*(\d{1,3})[.)]\s/.exec(l);
    return m ? [Number(m[1])] : [];
  });
  // Os `N.` no meio do texto só contam em sequência a partir do 1 ("1. a; 2. b"): "v1.5" ou "3.5 segundos" não são itens.
  const inline = new Set([...text.matchAll(/(?<![\w/.])(\d{1,3})[.)]\s+\S/g)].map((m) => Number(m[1])));
  let run = 0;
  while (inline.has(run + 1)) run++;
  const found = new Set([...numbered, ...Array.from({ length: run }, (_, i) => i + 1)]);
  if (found.size) return found;
  const bullets = lines.filter((l) => /^\s*(?:[-*+•]|\[[ xX]\])\s+\S/.test(l)).length;
  return new Set(Array.from({ length: bullets || 1 }, (_, i) => i + 1));
}

/** Os 🔴 do bloco separados pelo que valem: `reprovam` (base válida), `dono` (conferência do dono: não reprova) e `rebaixados` a 🟡 (sem base, base que o critério da tarefa não sustenta, ou id novo na trava da rodada), cada um com o porquê. `followUp`: o rebaixado pela trava, que vira follow-up. */
export interface SplitBlockers {
  reprovam: ReviewBlocker[];
  dono: ReviewBlocker[];
  rebaixados: { blocker: ReviewBlocker; why: string; followUp?: true }[];
}

/** Da revisão seguinte a esta quantidade de reprovações do card, só reprova o que já estava aberto (ver `BlockerLock`). */
export const LOCK_AFTER_REJECTIONS = 2;

/**
 * A trava de id novo (t-81c9c6): da 3ª revisão do card em diante, o 🔴 com id que a reprovação anterior não tinha (`open`) não reprova: vira 🟡 e follow-up. Seguem reprovando o id aberto, o item do
 * critério de pronto, a segurança e o 🔴 da premissa quando a resposta ao ajuste não traz a linha `PREMISSA:` (`premiseMissing`, fato que o Club confere; a rubrica manda reprovar essa falta).
 * `round`: o número desta revisão. ponytail: o revisor que reaproveita um id aberto para um problema novo escapa da trava, melhorar se aparecer.
 */
export interface BlockerLock {
  open: string[];
  round: number;
  premiseMissing: boolean;
}

/**
 * A trava de `t`, ou nada: vale a partir da 3ª revisão (já houve `LOCK_AFTER_REJECTIONS` reprovações, a do dono conta, e `reworkRounds` não zera no limite nem na delegação) e só se a última
 * reprovação tem ids para comparar (a do dono sem itens e a sem bloco não têm). Com revisão em paralelo, `open` é o da última reprovação gravada, mesmo de outro revisor.
 */
export function lockOf(t: Pick<Task, 'rejections' | 'reworkRounds'>): BlockerLock | undefined {
  const rounds = t.reworkRounds ?? 0;
  const last = t.rejections?.at(-1);
  const open = priorBlockers(t.rejections).open;
  if (rounds < LOCK_AFTER_REJECTIONS || !last || !open.length) return undefined;
  return { open, round: rounds + 1, premiseMissing: !hasPremiseLine(last.reply?.text ?? '') };
}

/** O que o revisor lê da trava, no pedido de revisão da 3ª rodada em diante (ver `previousRound`). */
export const lockNotice = (lock: BlockerLock): string =>
  `Esta é a ${lock.round}ª revisão deste card: daqui em diante só reprova o item que já estava aberto na reprovação anterior (mesmo id), o item do critério de pronto e a falha de segurança. Qualquer outro 🔴 com id novo o Claudio’s Club rebaixa a 🟡: ele não reprova e vira follow-up para quem pediu o card decidir. Escreva-o no bloco mesmo assim, com o id novo, para o Club registrá-lo.`;

export function splitBlockers(blockers: ReviewBlocker[], acceptance: string | null | undefined, lock?: BlockerLock): SplitBlockers {
  const items = criterionItems(acceptance);
  const out: SplitBlockers = { reprovam: [], dono: [], rebaixados: [] };
  const locked = (b: ReviewBlocker): boolean => !!lock && !lock.open.includes(b.id) && b.base !== 'seguranca' && !(lock.premiseMissing && /premissa/i.test(b.problem));
  for (const b of blockers) {
    if (!b.base) out.rebaixados.push({ blocker: b, why: 'sem base válida' });
    else if (b.base === 'dono') out.dono.push(b);
    else if (b.base !== 'criterio') {
      if (locked(b)) out.rebaixados.push({ blocker: b, why: `id novo na ${lock!.round}ª revisão (só o item aberto reprova): vira follow-up`, followUp: true });
      else out.reprovam.push(b);
    } else if (b.item !== undefined && items.has(b.item)) out.reprovam.push(b);
    else out.rebaixados.push({ blocker: b, why: items.size ? `o critério de pronto não tem o item ${b.item}` : 'a tarefa não tem critério de pronto' });
  }
  return out;
}

/** As linhas de conferência do dono do bloco do texto do revisor (vale também no APROVADO); sem bloco válido, nenhuma. */
export const ownerItemsOf = (text: string | null | undefined): ReviewBlocker[] => {
  const p = parseBlockers(text ?? '');
  return p.status === 'ok' ? p.blockers.filter((b) => b.base === 'dono') : [];
};

/** Os rebaixados em uma linha por item, para a mensagem ao executor e a nota do card. */
export const demotedLine = (d: SplitBlockers['rebaixados']): string => d.map((x) => `${x.blocker.id} (${squash(x.blocker.problem, 120)}): ${x.why}`).join('; ');

/**
 * Lê o bloco de bloqueadores do texto do revisor. `absent`: sem marca nenhuma. `malformed`: marca solta ou repetida, fora de ordem, bloco vazio ou grande demais, linha sem os 4
 * campos (`Rn | arquivo:linha | problema | como provar`), id que não é `R<n>` (n de 1 a 999, sem zero à esquerda) ou repetido. Id que já foi usado e não estava aberto na rodada anterior
 * NÃO invalida o bloco (o atrito não compensa): vira aviso em `warnings`, e o executor lê o que valeu. O excedente de campos (um " | " dentro do texto) é colado no último.
 */
export function parseBlockers(text: string, prior: PriorBlockers = { open: [], maxId: 0 }): ParsedBlock {
  const lines = text.split(LINES);
  const opens = lines.flatMap((l, i) => (markOf(l) === BLOCK_OPEN.toUpperCase() ? [i] : []));
  const closes = lines.flatMap((l, i) => (markOf(l) === BLOCK_CLOSE.toUpperCase() ? [i] : []));
  const bad = (why: string): ParsedBlock => ({ status: 'malformed', blockers: [], warnings: [why], rest: text });
  if (!opens.length && !closes.length) return { status: 'absent', blockers: [], warnings: [], rest: text };
  if (opens.length !== 1 || closes.length !== 1) return bad(opens.length > 1 || closes.length > 1 ? 'mais de um bloco de bloqueadores' : 'bloco de bloqueadores sem abertura ou sem fechamento');
  const [from, to] = [opens[0]!, closes[0]!];
  if (to < from) return bad('o fechamento do bloco vem antes da abertura');

  const blockers: ReviewBlocker[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  for (const [n, raw] of lines.slice(from + 1, to).entries()) {
    if (!raw.trim() || FENCE.test(raw)) continue;
    const cells = raw
      .replace(/^[\s>*+•-]*(?:🔴\s*)?/u, '')
      .replace(/^\|\s*|\s*\|\s*$/g, '')
      .split(/\s*\|\s*/);
    const where = `linha ${n + 1} do bloco`;
    if (cells.length < 4) return bad(`${where}: faltam campos (o formato é "Rn | arquivo:linha | problema | como provar")`);
    const id = ID.exec(cells[0]!.replace(/[*_`]/g, '').trim());
    if (!id) return bad(`${where}: o id "${squash(cells[0]!, 20)}" não é R1, R2…`);
    const [, file, problem, ...rest] = cells.map((c) => c.trim());
    // O 5º campo é a base quando o último campo é uma base reconhecível; senão o excedente é parte do "como provar" (a linha de 4 campos, de antes do campo existir, fica sem base).
    const base = rest.length > 1 ? parseBase(rest.at(-1)!) : null;
    const proof = base ? rest.slice(0, -1) : rest;
    if (!file || !problem || !proof.join(' | ')) return bad(`${where}: campo vazio`);
    const key = `R${id[1]}`;
    if (seen.has(key)) return bad(`${key} aparece duas vezes`);
    seen.add(key);
    if (!prior.open.includes(key) && Number(id[1]) <= prior.maxId) warnings.push(`${key} já foi usado numa rodada anterior e não estava aberto: confira se é o mesmo item reaberto ou um novo com número repetido`);
    blockers.push({ id: key, where: squash(file, FIELD_MAX.where), problem: squash(problem, FIELD_MAX.problem), proof: squash(proof.join(' | '), FIELD_MAX.proof), ...(base && { base: base.base, ...(base.item !== undefined && { item: base.item }) }) });
  }
  if (!blockers.length) return bad('o bloco está vazio');
  if (blockers.length > BLOCKERS_MAX) return bad(`bloqueadores demais (${blockers.length}; o máximo é ${BLOCKERS_MAX})`);
  const rest = [...lines.slice(0, from), ...lines.slice(to + 1)].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { status: 'ok', blockers, warnings, rest };
}

/**
 * O texto do revisor para o executor, cabendo em `max` sem perder 🔴: separado em parágrafos (linha em branco), todo parágrafo com 🔴 fica inteiro (mesmo que passe do limite);
 * os outros entram na ordem enquanto couberem no que sobra, e cada trecho cortado vira um marcador. `cut`: os caracteres que saíram (0 = nada), para a mensagem avisar.
 */
export function fitReviewText(text: string, max = FORWARD_MAX): { text: string; cut: number } {
  const paras = text.trim().split(/\n[^\S\n]*\n\s*/).filter((p) => p.trim());
  const whole = paras.join('\n\n');
  if (whole.length <= max) return { text: whole, cut: 0 };
  let budget = max - paras.filter((p) => p.includes('🔴')).reduce((sum, p) => sum + p.length + 2, 0);
  const out: string[] = [];
  let cut = 0;
  let gap = false;
  for (const p of paras) {
    if (p.includes('🔴')) {
      out.push(p);
      gap = false;
    } else if (p.length + 2 <= budget) {
      budget -= p.length + 2;
      out.push(p);
      gap = false;
    } else {
      cut += p.length;
      if (!gap) out.push(CUT_MARK);
      gap = true;
    }
  }
  return { text: out.join('\n\n'), cut };
}

/** Os ids `Rn` que o texto cita (maiúsculos, sem repetir), lidos do texto inteiro. */
export function citedIds(text: string): string[] {
  return [...new Set((text.match(/\bR[1-9]\d{0,2}\b/gi) ?? []).map((id) => id.toUpperCase()))];
}

/**
 * A dúvida escrita (`DÚVIDA: …`) é sobre um 🔴 da reprovação `rej`? Sim se começa pelo id de um item aberto (`DÚVIDA: R2 — …`, ou `R1, R3`) e, sem bloco válido (não há ids), se
 * começa pelo 🔴. Só o começo vale: citar `R2` no meio do texto não manda a dúvida ao revisor.
 */
export function doubtIsAboutRejection(doubt: string, rej: Rejection): boolean {
  const body = doubt.replace(/^[^\S\n]*\**D[ÚU]VIDA:\s*\**\s*/i, '');
  if (rej.block !== 'ok') return body.startsWith('🔴');
  const lead = /^((?:R[1-9]\d{0,2}\b[\s,;/&e]*)+)/i.exec(body);
  return !!lead && citedIds(lead[1]!).some((id) => rej.blockers.some((b) => b.id === id));
}

const ITEM_LEAD = '^[\\s>*+•-]*(?:\\[[ xX]\\]\\s*)?[*_`]*';
const NEXT_ITEM = new RegExp(`${ITEM_LEAD}(?:R[1-9]\\d{0,2}|GERAL)[*_\`]*\\s*[:·—–-]`, 'i');

/** O que o executor escreveu sobre o item `id` (a linha `R1: …` e as seguintes até a próxima linha de item ou em branco), em uma linha de até 600 caracteres; vazio se não há linha própria. */
export function replyLineFor(reply: string, id: string): string {
  const lines = reply.split(LINES);
  const own = new RegExp(`${ITEM_LEAD}${id}[*_\`]*\\s*[:·—–-]`, 'i');
  const from = lines.findIndex((l) => own.test(l));
  if (from < 0) return '';
  const out = [lines[from]!];
  for (const l of lines.slice(from + 1)) {
    if (!l.trim() || NEXT_ITEM.test(l)) break;
    out.push(l);
  }
  return squash(out.join(' '), 600);
}

/** A linha do executor sobre o item `id` diz `R1: prova inviável — …`: a prova que o revisor pede nenhum agente consegue dar (login do dono, deploy, produção, aparelho). */
export function declaresUnprovable(line: string, id: string): boolean {
  return new RegExp(`${ITEM_LEAD}${id}[*_\`]*\\s*[:·—–-]\\s*[*_\`]*prova\\s+invi[áa]vel`, 'i').test(line);
}

/**
 * Os itens da contestação de `rej` (a reprovação) com a resposta `reply` do executor: um por 🔴 do bloco, cada um com a linha dele. Sem bloco válido não há ids: um item só, `GERAL`, com o texto
 * do revisor e a resposta inteira.
 */
export function contestItems(rej: Rejection, reply: string): TaskContestItem[] {
  if (rej.block === 'ok') {
    return rej.blockers.map((b) => {
      const answer = replyLineFor(reply, b.id);
      return { id: b.id, where: b.where, problem: b.problem, answer, ...(declaresUnprovable(answer, b.id) && { inviable: true as const }) };
    });
  }
  return [{ id: 'GERAL', where: '(texto do revisor)', problem: squash(rej.raw ?? '', 600), answer: squash(reply, 600) }];
}

/**
 * A resposta do revisor à contestação: uma linha por item, `R1: MANTIDO — por quê` ou `R1: RETIRADO — por quê` (ou `GERAL: …`). `decisions` só tem os ids pedidos (`ids`) com UMA decisão; `missing` os que
 * ficaram sem linha ou com duas linhas que se contradizem (nada se decide por omissão: o item que o revisor não disse não é retirado).
 */
export function parseContestAnswer(text: string, ids: string[]): { decisions: Map<string, { keep: boolean; reason: string }>; missing: string[] } {
  const line = new RegExp(`${ITEM_LEAD}(R[1-9]\\d{0,2}|GERAL)[*_\`]*\\s*[:·—–-]*\\s*[*_\`]*(MANTIDO|RETIRADO)[*_\`]*(?![\\p{L}\\d])\\s*[:·—–-]*\\s*(.*)$`, 'iu');
  const seen = new Map<string, { keep: boolean; reason: string }>();
  const clash = new Set<string>();
  for (const l of text.split(LINES)) {
    const m = line.exec(l);
    if (!m) continue;
    const id = m[1]!.toUpperCase();
    if (!ids.includes(id)) continue;
    const keep = m[2]!.toUpperCase() === 'MANTIDO';
    const prev = seen.get(id);
    if (prev && prev.keep !== keep) clash.add(id);
    if (!prev) seen.set(id, { keep, reason: squash(m[3]!.replace(/^[*_`]+|[*_`]+$/g, ''), 400) });
  }
  const decisions = new Map([...seen].filter(([id]) => !clash.has(id)));
  return { decisions, missing: ids.filter((id) => !decisions.has(id)) };
}

/** Os ids que o revisor já MANTEVE numa contestação das reprovações dadas (`holdContest` passa só a atual: o id Rn é estável entre rodadas, e o mantido numa reprovação antiga não vale na nova): contestar de novo, sem editar, um item desses é o segundo impasse. */
export function keptContestIds(rejections: Rejection[] | undefined): Set<string> {
  return new Set((rejections ?? []).flatMap((r) => (r.contested?.items ?? []).filter((i) => i.decision === 'keep').map((i) => i.id)));
}

/** O que o revisor lê sobre como responder à contestação (o pedido curto: só os itens, sem refazer a revisão). */
export const CONTEST_FORMAT =
  'Responda UMA linha por item, na ordem e sem pular nenhum: `R1: MANTIDO — por que o 🔴 continua valendo e o que ele deve fazer` ou `R1: RETIRADO — por que não vale mais` (com `GERAL` no lugar de R1 quando o item for GERAL). Sem linha de APROVADO/REPROVADO, sem bloco de bloqueadores e sem 🔴 novos: o que for novo vira observação depois das linhas. Não mude o código.';

/** O próximo id livre, para o revisor numerar os 🔴 novos. */
export const nextBlockerId = (prior: PriorBlockers): string => `R${prior.maxId + 1}`;

/** O formato que o pedido de revisão exige do REPROVADO. */
export const BLOCKERS_FORMAT = [
  'Se for REPROVADO, feche a resposta com o bloco de bloqueadores, exatamente neste formato: um bloco só, sem cerca de código, sem linha em branco dentro, uma linha por 🔴, os 5 campos separados por " | " (nunca " | " dentro de um campo):',
  BLOCK_OPEN,
  'R1 | arquivo:linha | o problema, em uma frase | como provar que foi corrigido (comando, teste ou o que ver no código) | base',
  BLOCK_CLOSE,
  'A base é o 5º campo e diz em que o 🔴 se apoia, uma destas: `item N` (o número de um item do critério de pronto da tarefa), `bug`, `regressão`, `segurança` ou `conferência do dono`. 🔴 com base inválida (item N que não existe no critério; tarefa sem critério de pronto só aceita bug, regressão, segurança e conferência do dono) é rebaixado pelo Claudio’s Club a 🟡: vira observação e não reprova. Se NENHUM 🔴 do bloco tiver o campo de base, a resposta é descartada e a revisão é pedida de novo uma vez; na segunda vez sem base, os 🔴 são rebaixados.',
  'Conferência do dono: use quando a prova depende de algo que nenhum agente tem (login do dono, deploy, produção, aparelho físico). Ela não reprova: sem outro 🔴 a entrega é aprovada e o item fica gravado na tarefa para o dono conferir (em "como provar", escreva o que conferir). Não reprove por prova que só o dono consegue dar.',
  'Todo 🔴 e toda conferência do dono dos seus achados tem a sua linha no bloco, e só eles; os ids são R1, R2… na ordem. Em APROVADO não há bloco, a não ser as linhas de conferência do dono.',
].join('\n');
