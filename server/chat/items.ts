// Conversão de blocos do Claude Code (transcript ou stream-json, que têm o mesmo formato de
// mensagem) em itens da conversa do Claudio’s Club.

const MAX_INPUT = 2_000;
/** A pergunta com opções (AskUserQuestion) tem JSON longo e a tela o lê campo a campo: cortado no meio, não daria para ler. */
const MAX_INPUT_ASK = 20_000;
const MAX_RESULT = 4_000;

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} caracteres a mais)` : text;
}

/** O texto saiu de `clip` com um pedaço a menos? */
export const isClipped = (text: string): boolean => /\n… \(\d+ caracteres a mais\)$/.test(text);

/** AskUserQuestion não tem argumento simples: o resumo é o texto da primeira pergunta. */
function firstQuestion(i: Record<string, unknown>): string {
  const q = Array.isArray(i.questions) ? (i.questions[0] as { question?: unknown } | undefined)?.question : undefined;
  return typeof q === 'string' ? q.trim() : '';
}

/** Resumo de uma chamada de ferramenta: o argumento que identifica o que ela faz. */
export function toolSummary(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof i[k] === 'string' && i[k]) return String(i[k]);
    return '';
  };
  const first = pick('file_path', 'path', 'notebook_path', 'command', 'pattern', 'url', 'query', 'description', 'prompt', 'skill') || firstQuestion(i);
  return first.split('\n')[0]!.slice(0, 160) || name;
}

export function inputText(input: unknown, tool?: string): string {
  try {
    return clip(typeof input === 'string' ? input : JSON.stringify(input, null, 2), tool === 'AskUserQuestion' ? MAX_INPUT_ASK : MAX_INPUT);
  } catch {
    return '';
  }
}

/** Conteúdo de um tool_result: texto direto ou lista de blocos. */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return clip(content, MAX_RESULT);
  if (Array.isArray(content)) {
    const parts = content.map((b) => {
      const block = b as { type?: string; text?: string };
      return block.type === 'text' && typeof block.text === 'string' ? block.text : block.type ? `[${block.type}]` : '';
    });
    return clip(parts.filter(Boolean).join('\n'), MAX_RESULT);
  }
  return '';
}

/**
 * Ponto de corte: a última linha que o funcionário escreve quando terminou um assunto e já
 * atualizou a memória (ver a ficha). O Claudio’s Club lê e esconde; a próxima mensagem pode seguir numa
 * conversa nova, mais barata, sem perder o essencial.
 */
export const CHECKPOINT = '[MyCo:ponto-de-corte]';

export function hasCheckpoint(text: string): boolean {
  const last = text.trimEnd().split(/\r?\n/).at(-1)?.trim();
  return last === CHECKPOINT;
}

export function stripCheckpoint(text: string): string {
  return text.includes(CHECKPOINT) ? text.split(/\r?\n/).filter((l) => l.trim() !== CHECKPOINT).join('\n').trimEnd() : text;
}

/** Começo do aviso de contexto que o Claudio’s Club põe junto da sua mensagem (a conversa não mostra). */
export const CONTEXT_NOTICE = '[MyCo] Contexto desta conversa:';

/** Começo do aviso de folga de cota para o funcionário (ver server/quotaBoost.ts); a conversa não mostra. */
export const BOOST_NOTICE = '[MyCo] Folga de cota';

/** Marca que vai junto da mensagem de outro funcionário (delegação): a conversa não mostra, mas o histórico lê. */
export const STAFF_NOTICE = '[MyCo] Mensagem de outro funcionário.';

/** Mensagem que o Claudio’s Club manda quando a conversa de tarefa parou no meio (o servidor reiniciou). Não é do dono. */
export const RESUME_TEXT =
  'A conversa parou no meio (o Claudio’s Club reiniciou). Antes de seguir, confira se a última ação terminou (o arquivo, o comando, o resultado) e não repita o que já aconteceu. ' +
  'Continue de onde parou e, ao terminar, responda com um resumo curto do que foi feito e do que falta.';

/** O texto de antes da 1.2.0: as conversas antigas ainda o têm (o handoff o reconhece como do Club). */
export const RESUME_TEXT_V1 =
  'A conversa parou no meio (o Claudio’s Club reiniciou). Continue de onde parou e, ao terminar, responda com um resumo curto do que foi feito e do que falta.';

/** Começo das mensagens que o Claudio’s Club manda na conversa retomada depois do reinício (ver server/chat/resume.ts). Não é do dono. */
export const RESTART_PREFIX = '[MyCo] O Claudio’s Club reiniciou no meio do seu turno';
/** Retomada sem pedido pendente. */
export const RESTART_TEXT = `${RESTART_PREFIX}. Confira se a última ação terminou e não repita o que já aconteceu; depois, continue de onde parou.`;
/** Retomada com um pedido de permissão ou pergunta sem resposta: refaz o pedido. */
export const RESTART_PENDING_TEXT = `${RESTART_PREFIX}, quando havia um pedido de permissão ou uma pergunta pendente. Refaça o pedido e espere a resposta antes de seguir.`;

/** A mensagem da retomada automática de um turno que caiu por falha passageira (ver server/chat/turnRetry.ts). Não é do dono. */
export const RETRY_TEXT =
  'O turno foi interrompido. Confira arquivos e resultados já produzidos antes de continuar. Se uma ação externa puder ter ocorrido e não houver confirmação, pare e peça orientação.';

/** Cabeçalho dos pedidos que o quadro (tarefas.ts) manda ao funcionário: tarefa, revisão, deploy, dúvida. */
export const TASK_HEAD = /^\s*\[(?:Tarefa|Revisão da tarefa|Deploy da tarefa|Dúvida da tarefa|Dúvida sobre a sua reprovação da tarefa) "/;

/** A marca de mensagem da plataforma, no começo do texto (a tela lê). */
export const PLATFORM_MARK = '[MyCo] ';

/**
 * Pedido do quadro ganha o prefixo `[MyCo] `, a marca de mensagem da plataforma que a tela lê. Só o servidor chama isto (tarefas e
 * guia); o texto que o usuário digita no navegador não passa por aqui, então o mesmo cabeçalho digitado por ele segue como dele.
 */
export function platformTaskText(text: string): string {
  return TASK_HEAD.test(text) ? `${PLATFORM_MARK}${text.trimStart()}` : text;
}

/** O pedido do quadro sem o prefixo `[MyCo] ` (o de antes do prefixo já vem sem); qualquer outro texto volta igual. */
export function unmarkTaskText(text: string): string {
  if (!text.startsWith(PLATFORM_MARK)) return text;
  const rest = text.slice(PLATFORM_MARK.length);
  return TASK_HEAD.test(rest) ? rest : text;
}

/** A mensagem veio com a marca de outro funcionário (blocos do transcript)? */
export function hasStaffNotice(blocks: Array<Record<string, unknown>>): boolean {
  return blocks.some((b) => b.type === 'text' && typeof b.text === 'string' && b.text.trimStart().startsWith(STAFF_NOTICE));
}

/** O nome de quem mandou, lido do carimbo (`Quem mandou: Nome (cargo, id x), …`); undefined na marca genérica. */
export function staffSenderName(notice: string | undefined): string | undefined {
  const name = notice?.match(/Quem mandou: (.{1,200}?) \(.{0,300}?, id [^)\s]+\), (?:da tarefa|na conversa) /)?.[1]?.trim();
  return name || undefined;
}

/** O carimbo de outro funcionário entre os blocos do transcript (para ler o nome de quem mandou). */
export function staffNoticeText(blocks: Array<Record<string, unknown>>): string | undefined {
  const b = blocks.find((x) => x.type === 'text' && typeof x.text === 'string' && x.text.trimStart().startsWith(STAFF_NOTICE));
  return b ? (b.text as string) : undefined;
}

/**
 * Texto que o Claude Code injeta como se fosse do usuário (lembretes do sistema, saída de
 * comandos locais, avisos). Não é o que a pessoa digitou: fica fora da conversa.
 */
export function isInjectedUserText(text: string): boolean {
  const t = text.trimStart();
  return (
    t.startsWith('<system-reminder>') ||
    t.startsWith('<local-command') ||
    t.startsWith('<command-') ||
    t.startsWith('Caveat:') ||
    t.startsWith('[Request interrupted') ||
    // Aviso do próprio Claude Code de que uma tarefa em segundo plano terminou (não é você falando).
    t.startsWith('<task-notification>') ||
    // Avisos do Claudio’s Club que vão junto com a sua mensagem: a ficha mudou, o contexto está grande.
    t.startsWith('[MyCo] Sua ficha foi atualizada') ||
    t.startsWith(CONTEXT_NOTICE) ||
    t.startsWith(BOOST_NOTICE) ||
    t.startsWith(STAFF_NOTICE) ||
    // Retomada depois do reinício: o Claudio’s Club manda, não é o dono.
    t.startsWith(RESTART_PREFIX)
  );
}
