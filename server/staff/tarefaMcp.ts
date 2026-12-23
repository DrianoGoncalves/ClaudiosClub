import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { TAREFA_MCP_NAME } from '../../shared/model';
import { ROOT } from '../root';

// MCP de tarefa do Claudio’s Club: um servidor stdio (JSON-RPC por linha) que a conversa do Claude sobe para cancelar uma tarefa sem passar pelo terminal. O curl
// para `.../tasks/<id>/cancel` é negado como "destrutivo" pelo classificador do modo auto (e vira pedido de permissão nos outros modos), e o card que todos
// concordam em cancelar ficava preso. Este MCP é só OUTRO CAMINHO para as MESMAS rotas HTTP (`cancel`, `cancel-request`, `cancel-request/refuse` e `review-limit`,
// a decisão de quem pediu quando a tarefa bate o limite de revisões automáticas, que também pode cancelar; `impasse`, a decisão de quem pediu sobre o card em Aguardar por impasse de revisão;
// `reviewer-forward`, o encaminhamento de quem pediu quando o revisor não responde: devolver, pedir a outro ou passar ao usuário; `move`, quem pediu o card o leva entre Aguardar e A fazer; e `close-no-code`,
// concluir sem código o card marcado "sem código"), com o
// `MYCO_TOKEN` da própria conversa: quem decide é o servidor (token, quem pediu, responsável atual, pedido pending, coluna), e o erro dele (403, 409…) volta
// como está. O MCP não escolhe quem é: o token sai do ambiente que o Club deu à conversa, nunca do modelo nem da linha de comando.
//
// Sem o SDK oficial de propósito (ver ftpMcp.ts): o protocolo usado é pequeno: initialize, ping, tools/list e tools/call.

export { TAREFA_MCP_NAME };
export const TAREFA_TOOLS = ['tarefa_cancelar', 'tarefa_pedir_cancelamento', 'tarefa_recusar_cancelamento', 'tarefa_decidir_limite', 'tarefa_decidir_impasse', 'tarefa_encaminhar_revisor', 'tarefa_mover', 'tarefa_concluir_sem_codigo'] as const;
export type TarefaTool = (typeof TAREFA_TOOLS)[number];

const VERSION = '1.0.0';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

/** Id de projeto e de tarefa como as rotas os leem (`ID` em server/index.ts): nada de barra, ponto ou `..` que mude o caminho. */
const SAFE_ID = /^[A-Za-z0-9-]{1,200}$/;
/** Caracteres de controle (tab e quebra de linha passam: o servidor limpa o motivo para uma linha). */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
/** O motivo, como `reasonRequest` o aceita (até 2000 caracteres). */
const REASON_MAX = 2000;
/** O motivo de concluir sem código: a rota (`close-no-code`) aceita até 500 caracteres. */
const CLOSE_REASON_MAX = 500;
/** A rota espera a vez do funcionário até 8 s (LOCK_DEADLINE_MS) e o pedido de cancelamento ainda tenta entregar: 20 s cobrem os dois. */
export const TAREFA_TIMEOUT_MS = 20_000;
/** 503 = a vez de quem faz a tarefa estava ocupada e NADA foi gravado (o servidor diz que repetir é seguro): até 2 repetições. */
const BUSY_RETRIES = 2;
const BUSY_WAIT_MS = 2_000;

export class TarefaError extends Error {}

/** Cada ferramenta e a rota que ela chama (o sufixo depois de `/tasks/<id>`). Nenhuma outra rota é alcançável por aqui. */
const ROUTE: Record<TarefaTool, { path: string; what: string }> = {
  tarefa_cancelar: { path: 'cancel', what: 'do cancelamento' },
  tarefa_pedir_cancelamento: { path: 'cancel-request', what: 'do pedido de cancelamento' },
  tarefa_recusar_cancelamento: { path: 'cancel-request/refuse', what: 'da recusa' },
  tarefa_decidir_limite: { path: 'review-limit', what: 'da decisão' },
  tarefa_decidir_impasse: { path: 'impasse', what: 'da decisão' },
  tarefa_encaminhar_revisor: { path: 'reviewer-forward', what: 'do encaminhamento' },
  tarefa_concluir_sem_codigo: { path: 'close-no-code', what: 'da conclusão sem código' },
  tarefa_mover: { path: 'move', what: 'da mudança de coluna' },
};

/** As colunas de `tarefa_mover` (`para`) e o valor que a rota espera (`to`). Só estas duas: as outras são do usuário. */
const MOVE_TARGETS = { aguardar: 'waiting', 'a-fazer': 'todo' } as const;
type MoveTarget = keyof typeof MOVE_TARGETS;
const isMoveTarget = (v: unknown): v is MoveTarget => typeof v === 'string' && Object.hasOwn(MOVE_TARGETS, v);

/** As decisões do impasse de revisão (`decisao`) e o valor que a rota espera; o motivo (`texto`) é o mesmo nas duas. */
const IMPASSE_DECISIONS = { aceitar: 'accept', devolver: 'return' } as const;
type ImpasseDecision = keyof typeof IMPASSE_DECISIONS;
const isImpasseDecision = (v: unknown): v is ImpasseDecision => typeof v === 'string' && Object.hasOwn(IMPASSE_DECISIONS, v);

/** As decisões do limite de revisões (`decisao`), o valor que a rota espera e o campo do texto que ela exige em cada uma. */
const LIMIT_DECISIONS = {
  aceitar: { decision: 'accept', field: 'justification', what: 'a justificativa de aceitar o que sobrou' },
  reabrir: { decision: 'reopen', field: 'instruction', what: 'a instrução nova para o responsável' },
  cancelar: { decision: 'cancel', field: 'reason', what: 'o motivo do cancelamento' },
} as const;
type LimitDecision = keyof typeof LIMIT_DECISIONS;
const isLimitDecision = (v: unknown): v is LimitDecision => typeof v === 'string' && Object.hasOwn(LIMIT_DECISIONS, v);

/** As ações do encaminhamento do revisor sem resposta (`acao`) e o `action` que a rota espera: devolver ao mesmo revisor, pedir a `outro` (com `revisor`) ou `escalar` ao usuário (`motivo` opcional). */
const FORWARD_ACTIONS = { devolver: 'again', outro: 'other', escalar: 'escalate' } as const;
type ForwardAction = keyof typeof FORWARD_ACTIONS;
const isForwardAction = (v: unknown): v is ForwardAction => typeof v === 'string' && Object.hasOwn(FORWARD_ACTIONS, v);

export interface TarefaMcpOptions {
  /** Endereço do Claudio’s Club (http://127.0.0.1:<porta>): vem da linha de comando montada pelo Club. Só loopback: o token nunca sai da máquina. */
  api: string;
  /** O projeto da conversa (o do token: a rota de outro projeto é recusada pelo gate). */
  projectId: string;
  /** O token da conversa; padrão `MYCO_TOKEN` do ambiente (lido a cada chamada). Os testes trocam. */
  token?: () => string | undefined;
  /** `fetch`; os testes trocam. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Espera antes de repetir um 503; os testes zeram. */
  busyWaitMs?: number;
}

/** O endereço do Club como base de URL, ou lança se não é http em loopback. */
function apiBase(api: string): string {
  let u: URL;
  try {
    u = new URL(api);
  } catch {
    throw new TarefaError('endereço do Claudio’s Club inválido');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'http:' || !loopback || u.username || u.password) throw new TarefaError('o endereço do Claudio’s Club tem de ser http em loopback (127.0.0.1)');
  return `${u.protocol}//${u.host}`;
}

/** O que a resposta de sucesso diz da tarefa, numa linha (nunca a tarefa inteira). */
function summaryOf(tool: TarefaTool, id: string, body: unknown, decision?: LimitDecision | ImpasseDecision | MoveTarget, forward?: ForwardAction): string {
  const raw = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const t = (raw.task && typeof raw.task === 'object' ? raw.task : raw) as { status?: unknown; cancelRequest?: { status?: unknown } };
  const status = typeof t.status === 'string' ? t.status : '?';
  const cr = typeof t.cancelRequest?.status === 'string' ? t.cancelRequest.status : null;
  const limit = { aceitar: 'limite de revisões: aceita com trade-off', reabrir: 'limite de revisões: reaberta com a sua instrução', cancelar: 'limite de revisões: cancelada', devolver: '', aguardar: '', 'a-fazer': '' }[decision ?? 'cancelar'];
  const impasse = decision === 'devolver' ? 'impasse de revisão: itens devolvidos ao responsável' : 'impasse de revisão: o responsável tem razão, aprovação em curso';
  const forwarded = { devolver: 'revisor sem resposta: devolvido ao mesmo revisor', outro: 'revisor sem resposta: passado a outro revisor', escalar: 'revisor sem resposta: passado ao usuário' }[forward ?? 'escalar'];
  const head = {
    tarefa_cancelar: 'cancelada',
    tarefa_pedir_cancelamento: 'pedido de cancelamento enviado',
    tarefa_recusar_cancelamento: 'recusa gravada',
    tarefa_decidir_limite: limit,
    tarefa_decidir_impasse: impasse,
    tarefa_encaminhar_revisor: forwarded,
    tarefa_mover: decision === 'aguardar' ? 'movida para Aguardar' : 'movida para A fazer',
    tarefa_concluir_sem_codigo: 'concluída sem código',
  }[tool];
  return `${head}: ${id} (status ${status}${cr ? `; pedido de cancelamento ${cr}` : ''})`;
}

/** Um texto livre da chamada (motivo, justificativa, instrução): não vazio, até `REASON_MAX` e sem caractere de controle. `field` é o nome do argumento, para a mensagem. */
function textOf(value: unknown, field: string, what: string, max = REASON_MAX): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new TarefaError(`informe ${what} (\`${field}\`${field === 'motivo' ? ', em uma frase' : ''})`);
  if (text.length > max || CONTROL.test(text)) throw new TarefaError(`${what} passa de ${max} caracteres ou tem caractere de controle`);
  return text;
}

export function createTarefaMcp(opts: TarefaMcpOptions) {
  const base = apiBase(opts.api);
  if (!SAFE_ID.test(opts.projectId)) throw new TarefaError('projeto inválido');
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? TAREFA_TIMEOUT_MS;
  const busyWait = opts.busyWaitMs ?? BUSY_WAIT_MS;
  const tokenOf = opts.token ?? (() => process.env.MYCO_TOKEN);

  async function run(tool: TarefaTool, args: Record<string, unknown>): Promise<string> {
    const id = typeof args.tarefa === 'string' ? args.tarefa.trim() : '';
    if (!SAFE_ID.test(id) || id.length > 40) throw new TarefaError('informe o id da tarefa (`tarefa`, o id que o aviso mostra, como t-1a2b3c)');
    // O limite de revisões leva a decisão e o texto que ela pede (`LIMIT_DECISIONS`); as outras três levam só o motivo.
    let decision: LimitDecision | ImpasseDecision | MoveTarget | undefined;
    let forward: ForwardAction | undefined;
    let payload: Record<string, string>;
    if (tool === 'tarefa_mover') {
      if (!isMoveTarget(args.para)) throw new TarefaError('informe a coluna (`para`: aguardar ou a-fazer); as outras colunas são do usuário');
      decision = args.para;
      payload = { to: MOVE_TARGETS[decision] };
    } else if (tool === 'tarefa_encaminhar_revisor') {
      if (!isForwardAction(args.acao)) throw new TarefaError('informe a ação (`acao`: devolver, outro ou escalar)');
      forward = args.acao;
      payload = { action: FORWARD_ACTIONS[forward] };
      if (forward === 'outro') payload.reviewerId = textOf(args.revisor, 'revisor', 'o id do outro revisor');
      else if (forward === 'escalar' && args.motivo !== undefined && args.motivo !== '') payload.reason = textOf(args.motivo, 'motivo', 'o motivo');
    } else if (tool === 'tarefa_decidir_limite') {
      if (!isLimitDecision(args.decisao)) throw new TarefaError('informe a decisão (`decisao`: aceitar, reabrir ou cancelar)');
      decision = args.decisao;
      const d = LIMIT_DECISIONS[decision];
      payload = { decision: d.decision, [d.field]: textOf(args.texto, 'texto', d.what) };
    } else if (tool === 'tarefa_decidir_impasse') {
      if (!isImpasseDecision(args.decisao)) throw new TarefaError('informe a decisão (`decisao`: aceitar, se o responsável tem razão, ou devolver, se o revisor tem razão)');
      decision = args.decisao;
      payload = { decision: IMPASSE_DECISIONS[decision], reason: textOf(args.texto, 'texto', 'o motivo da decisão') };
    } else payload = { reason: textOf(args.motivo, 'motivo', `o motivo ${ROUTE[tool].what}`, tool === 'tarefa_concluir_sem_codigo' ? CLOSE_REASON_MAX : REASON_MAX) };
    const token = tokenOf();
    if (!token) throw new TarefaError('esta conversa não tem MYCO_TOKEN no ambiente do MCP: use o curl da ficha, com $MYCO_TOKEN');
    const url = `${base}/api/projects/${opts.projectId}/tasks/${id}/${ROUTE[tool].path}`;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { 'x-myco': '1', 'x-myco-token': token, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: 'error',
        });
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        // Sem resposta: a rota pode ter gravado. Não repete (cancelar de novo daria 409 e esconderia o que houve); manda conferir.
        throw new TarefaError(
          timedOut
            ? 'o Claudio’s Club não respondeu a tempo: o pedido pode ter sido gravado, confira o estado da tarefa antes de repetir'
            : 'não consegui falar com o Claudio’s Club (ele está no ar?): nada foi enviado; tente de novo em instantes ou use o curl da ficha',
        );
      }
      const text = await res.text().catch(() => '');
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // resposta que não é JSON: só o status vale
      }
      if (res.ok) return summaryOf(tool, id, body, decision, forward);
      if (res.status === 503 && attempt < BUSY_RETRIES) {
        await new Promise((r) => setTimeout(r, busyWait));
        continue;
      }
      const said = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : '';
      // O mesmo erro da rota (403, 409, 404…), com o status na frente: nada foi mudado.
      throw new TarefaError(`${res.status}: ${(said || res.statusText || 'recusado pelo Claudio’s Club').slice(0, 600)}`);
    }
  }

  async function callTool(name: TarefaTool, args: unknown): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: true }> {
    const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError && { isError: true as const }) });
    if (!args || typeof args !== 'object' || Array.isArray(args)) return text('argumentos inválidos: esperava um objeto', true);
    try {
      return text(await run(name, args as Record<string, unknown>));
    } catch (err) {
      // Erro nosso e da rota já vêm em palavras; o resto, sem detalhe (pode ter caminho interno).
      return text(err instanceof TarefaError ? err.message : 'falha inesperada no MCP de tarefa', true);
    }
  }

  type Msg = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: Record<string, unknown> };
  const reply = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
  const fail = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  /** Uma mensagem JSON-RPC; devolve a resposta, ou null (notificação, ou resposta do cliente). */
  async function handle(raw: unknown): Promise<object | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(null, -32600, 'Invalid Request');
    const m = raw as Msg;
    if (!('method' in m) && ('result' in m || 'error' in m)) return null; // resposta do cliente: este servidor não pergunta nada
    const isRequest = 'id' in m && m.id !== null && (typeof m.id === 'string' || typeof m.id === 'number');
    if (typeof m.method !== 'string') return isRequest ? fail(m.id, -32600, 'Invalid Request') : null;
    if (!isRequest) return null; // notifications/initialized, cancelled…
    switch (m.method) {
      case 'initialize': {
        const asked = m.params?.protocolVersion;
        return reply(m.id, {
          protocolVersion: typeof asked === 'string' && PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: TAREFA_MCP_NAME, version: VERSION },
          instructions: 'Cancela a tarefa que é sua (ou que você pediu e nunca começou), pede o cancelamento de uma que você pediu e já começou, recusa um pedido de cancelamento, decide a tarefa que você pediu e bateu o limite de revisões automáticas, decide a que você pediu e parou em Aguardar por impasse de revisão, encaminha o revisor que não respondeu à dúvida ou à revisão (devolve a ele, pede a outro ou passa ao usuário), move entre Aguardar e A fazer a que você pediu e parou, ou conclui sem código o card que terminou sem editar código quando a resposta já resolve o pedido. O Claudio’s Club confere quem você é; o erro dele volta como está.',
        });
      }
      case 'ping':
        return reply(m.id, {});
      case 'tools/list':
        return reply(m.id, { tools: TOOLS });
      case 'tools/call': {
        const name = m.params?.name;
        if (typeof name !== 'string' || !(TAREFA_TOOLS as readonly string[]).includes(name)) return fail(m.id, -32602, `ferramenta desconhecida: ${String(name).slice(0, 60)}`);
        return reply(m.id, await callTool(name as TarefaTool, m.params?.arguments));
      }
      default:
        return fail(m.id, -32601, `método não suportado: ${m.method.slice(0, 60)}`);
    }
  }

  return { handle, callTool };
}

const ARGS = {
  type: 'object',
  properties: {
    tarefa: { type: 'string', description: 'O id da tarefa (como t-1a2b3c), o que o aviso ou a ficha mostra.' },
    motivo: { type: 'string', description: 'O motivo, em uma frase.' },
  },
  required: ['tarefa', 'motivo'],
};

export const TOOLS = [
  {
    name: 'tarefa_cancelar',
    description:
      'Cancela uma tarefa: a SUA (você é o responsável atual, pela conversa dela: o usuário pediu, ou você aceita um pedido de cancelamento, e o pedido fica aceito) ou uma que VOCÊ PEDIU e que nunca começou (ou terminou sem editar código). Tarefa que você pediu e já começou dá 409: use tarefa_pedir_cancelamento. É a mesma rota que o curl `POST .../tasks/<id>/cancel`; o Claudio’s Club confere quem você é e devolve o mesmo erro (403, 409). Cancelar não desfaz o que já foi feito (branch e worktree ficam). Cancele só quando o usuário pedir sem dúvida, ou ao aceitar um pedido de cancelamento; na dúvida, pergunte antes.',
    inputSchema: ARGS,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_pedir_cancelamento',
    description:
      'Pede ao responsável o cancelamento de uma tarefa que VOCÊ PEDIU e que já começou. O pedido chega na conversa dele, que aceita (cancelando) ou recusa dizendo por quê; só há um pedido aberto por vez, e recusado só se pede de novo depois de 10 min. Tarefa que nunca começou dá 409: use tarefa_cancelar. É a mesma rota que o curl `POST .../tasks/<id>/cancel-request`.',
    inputSchema: ARGS,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_recusar_cancelamento',
    description:
      'Recusa o pedido de cancelamento de uma tarefa que você faz (responsável atual, pela conversa dela), dizendo por quê; quem pediu é avisado e a tarefa segue. Só vale com um pedido esperando decisão (409 sem ele). É a mesma rota que o curl `POST .../tasks/<id>/cancel-request/refuse`.',
    inputSchema: ARGS,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_decidir_limite',
    description:
      'Decide uma tarefa que VOCÊ PEDIU e que bateu o limite de revisões automáticas (o aviso "limite de 3 revisões" a trouxe). `decisao`: "aceitar" = aceita o que sobrou como trade-off (o card grava os 🔴 abertos, a sua justificativa em `texto` e o commit da entrega; depois segue o caminho da aprovação: testes, mescla e política de conclusão do projeto, sem atalho); "reabrir" = volta ao responsável com a instrução nova em `texto` e UMA rodada de revisão a mais; "cancelar" = cancela, com o motivo em `texto`. Só vale com o aviso do limite esperando decisão (409 sem ele) e só para quem pediu a tarefa (403 nos outros). É a mesma rota que o curl `POST .../tasks/<id>/review-limit`. Cancelar não desfaz o que já foi feito; na dúvida entre aceitar e reabrir, reabra.',
    inputSchema: {
      type: 'object',
      properties: {
        tarefa: { type: 'string', description: 'O id da tarefa (como t-1a2b3c), o que o aviso do limite mostra.' },
        decisao: { type: 'string', enum: Object.keys(LIMIT_DECISIONS), description: 'aceitar (com trade-off), reabrir (com instrução nova) ou cancelar.' },
        texto: { type: 'string', description: 'Com aceitar: a justificativa. Com reabrir: a instrução para o responsável. Com cancelar: o motivo. Em poucas frases.' },
      },
      required: ['tarefa', 'decisao', 'texto'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_decidir_impasse',
    description:
      'Decide uma tarefa que VOCÊ PEDIU e que parou em Aguardar por impasse de revisão (o aviso "segundo impasse" ou "contestação sem decisão" a trouxe, com os dois lados). `decisao`: "aceitar" = o responsável tem razão e o 🔴 não vale: o card volta a Revisão marcado como aprovado e segue o caminho de uma aprovação (testes, mescla e política de conclusão do projeto); "devolver" = o revisor tem razão: os itens em disputa vão ao responsável como ajuste, numa rodada nova. `texto` é o motivo (fica no histórico do card; ao devolver, vai ao responsável). Só vale com o card em impasse (409 sem ele) e só para quem pediu a tarefa (403 nos outros). É a mesma rota que o curl `POST .../tasks/<id>/impasse`; o dono também decide pelo quadro. Na dúvida, confira o código antes de aceitar.',
    inputSchema: {
      type: 'object',
      properties: {
        tarefa: { type: 'string', description: 'O id da tarefa (como t-1a2b3c), o que o aviso do impasse mostra.' },
        decisao: { type: 'string', enum: Object.keys(IMPASSE_DECISIONS), description: 'aceitar (o responsável tem razão) ou devolver (o revisor tem razão).' },
        texto: { type: 'string', description: 'O motivo da decisão, em poucas frases (com devolver, o responsável o lê).' },
      },
      required: ['tarefa', 'decisao', 'texto'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_encaminhar_revisor',
    description:
      'Encaminha o revisor que NÃO RESPONDEU (o aviso "revisor sem resposta" da tarefa que VOCÊ PEDIU a trouxe): a dúvida do funcionário sobre um 🔴, ou a revisão sem veredito. Você só encaminha: NÃO responde a dúvida, não aprova nem tira o 🔴 no lugar do revisor (a reprovação vale até um veredito válido). `acao`: "devolver" = o mesmo revisor recebe de novo numa conversa nova (o prazo recomeça); "outro" = pede a outro revisor, com o id dele em `revisor` (não pode ser o responsável nem você); "escalar" = passa ao usuário (`motivo` opcional). Só vale com o aviso esperando encaminhamento (409 sem ele) e só para quem pediu a tarefa (403 nos outros). É a mesma rota que o curl `POST .../tasks/<id>/reviewer-forward`.',
    inputSchema: {
      type: 'object',
      properties: {
        tarefa: { type: 'string', description: 'O id da tarefa (como t-1a2b3c), o que o aviso mostra.' },
        acao: { type: 'string', enum: Object.keys(FORWARD_ACTIONS), description: 'devolver (ao mesmo revisor), outro (a outro revisor, com `revisor`) ou escalar (ao usuário).' },
        revisor: { type: 'string', description: 'Só em outro: o id do outro revisor.' },
        motivo: { type: 'string', description: 'Só em escalar, opcional: o motivo, em uma frase.' },
      },
      required: ['tarefa', 'acao'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_mover',
    description:
      'Move uma tarefa que VOCÊ PEDIU entre Aguardar e A fazer (`para`: "aguardar" ou "a-fazer"), sem pedir ao usuário. Só vale para a tarefa que nunca começou (sem conversa) e, ao ir para A fazer, só se foi VOCÊ quem a deixou em Aguardar (criada com start false, ou movida por você): o que foi parado pelo sistema (impasse, ação cortada, consumo, plano recusado, conversa caída) ou pelo usuário só ele move (409 com o motivo). Ir para A fazer entra na fila de quem faz (respeita blockedBy, dúvida aberta e o limite de consumo); ir para Aguardar tira da fila. As outras colunas (Planejando, Fazendo, Revisão, Finalizado, Cancelada) não se movem por aqui. Tarefa que você não pediu dá 403. É a mesma rota que o curl `POST .../tasks/<id>/move` com {"to": "waiting" | "todo"}.',
    inputSchema: {
      type: 'object',
      properties: {
        tarefa: { type: 'string', description: 'O id da tarefa (como t-1a2b3c) que você pediu.' },
        para: { type: 'string', enum: Object.keys(MOVE_TARGETS), description: 'aguardar (tira da fila) ou a-fazer (entra na fila de quem faz).' },
      },
      required: ['tarefa', 'para'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'tarefa_concluir_sem_codigo',
    description:
      `Conclui sem código uma tarefa que VOCÊ PEDIU e que o responsável terminou sem editar código (o aviso "sem código" a trouxe), quando a resposta dele JÁ RESOLVE o pedido: a resposta era a entrega, o pedido já estava atendido ou a premissa era falsa. O card vai para Finalizado como concluído (não como falha), grava o motivo (até ${CLOSE_REASON_MAX} caracteres) como resolução, e libera quem depende dele; sem revisão, mescla nem commit. Só vale com o card marcado "sem código" em Fazendo (409 sem a marca) e só para quem pediu a tarefa (403 nos outros, e em projeto que reserva o "pronto" ao dono). Se a resposta NÃO resolve o pedido, use tarefa_cancelar. É a mesma rota que o curl \`POST .../tasks/<id>/close-no-code\`.`,
    inputSchema: {
      type: 'object',
      properties: {
        tarefa: { type: 'string', description: 'O id da tarefa (como t-1a2b3c), o que o aviso "sem código" mostra.' },
        motivo: { type: 'string', description: `Por que a resposta já resolve o pedido, em uma frase (até ${CLOSE_REASON_MAX} caracteres).` },
      },
      required: ['tarefa', 'motivo'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

/** Lê `--chave valor` dos argumentos. */
function argOf(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(key);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Sobe o MCP no stdin/stdout (uma mensagem JSON por linha). Log só no stderr. */
export async function runTarefaMcpStdio(argv: string[], input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const api = argOf(argv, '--api');
  const projectId = argOf(argv, '--project');
  if (!api || !projectId) throw new Error('uso: --api <http://127.0.0.1:porta> --project <id do projeto>');
  const server = createTarefaMcp({ api, projectId });
  const write = (obj: object | null) => {
    if (obj) output.write(JSON.stringify(obj) + '\n');
  };
  for await (const raw of createInterface({ input, crlfDelay: Infinity })) {
    const line = raw.replace(/^﻿/, ''); // BOM (pipe do PowerShell 5.1)
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    // Uma de cada vez: a resposta sai na ordem dos pedidos.
    try {
      write(await server.handle(msg));
    } catch (err) {
      process.stderr.write(`[myco-tarefa] ${err instanceof Error ? err.name : 'erro'}\n`);
      const id = (msg as { id?: unknown })?.id;
      if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
    }
  }
}

// ---- como o funcionário sobe este MCP ----

/** Pacote gerado pelo build (scripts/bundle.ts); sem ele (dev), o .ts pelo tsx. */
export const TAREFA_MCP_BUNDLE = path.join(ROOT, 'dist', 'tarefa-mcp.mjs');
export const TAREFA_MCP_ENTRY = path.join(ROOT, 'server', 'tarefa-mcp.ts');

/** node + o que rodar: o pacote quando o servidor roda empacotado e ele existe; senão o .ts com o tsx. */
export function tarefaMcpCommand(bundled = !import.meta.url.endsWith('.ts')): { command: string; args: string[] } {
  if (bundled && existsSync(TAREFA_MCP_BUNDLE)) return { command: process.execPath, args: [TAREFA_MCP_BUNDLE] };
  const tsx = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  return { command: process.execPath, args: ['--import', tsx, TAREFA_MCP_ENTRY] };
}

/** O servidor que a conversa sobe: só o endereço do Club e o projeto (o token vem do ambiente da conversa, nunca daqui). */
export function tarefaMcpServer(o: { api: string; projectId: string }, bundled?: boolean): { command: string; args: string[] } {
  const { command, args } = tarefaMcpCommand(bundled);
  return { command, args: [...args, '--api', o.api, '--project', o.projectId] };
}
