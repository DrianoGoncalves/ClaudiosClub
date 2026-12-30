import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ChatAttachment, SendPriority } from '../../shared/model';
import { CODEX_CONTEXT_WINDOW } from '../adapters/claude/pricing';
import { resolveCodexCommand, type CodexEnvStatus } from '../codexEnv';
import { pickCodexSubstitute, type CodexModelInfo } from '../codexModels';
import { agentGitEnv, cleanEnv, withoutChromeToken, withoutMycoToken } from '../auth';
import { accountHooksFile, buildCodexArgs, CHROME_TOKEN_ENV, CodexBlockedError, codexModelOrNull, instructionsInArgv, promptWithInstructions, sandboxFor, type CodexAgentRole, type CodexConsultPolicy, type CodexExtraMcp, type CodexHeavyGuard, type CodexMcpServer, type CodexSecrets } from './codexArgs';
import { codexEditedFiles, codexToolCommand, codexToolFile } from './codeEdits';
import { codexDeclinedTool, codexRolloutDenial, sandboxDenied } from './denied';
import { buildExitCause, scrubSecrets, type ExitCause } from './exitCause';
import { contextUsed, isModelUnavailable, isToolCall, itemFromCodex, parseCodexFailure, type CodexItem, type CodexPhase } from './codexEvents';
import { isPasswordPolicyFailure } from '../codexPasswordPolicy';
import { isSandboxFailure } from '../engineCapability';
import { CONTINUE_TEXT } from './autoContinue';
import { hasCheckpoint, RESTART_PREFIX, RESUME_TEXT, RESUME_TEXT_V1, RETRY_TEXT, staffSenderName, stripCheckpoint } from './items';
import { ChatProcess, imageBlock, type ChatProcessOptions } from './process';
import { CodexSubagentWatch, firstLineOf } from './codexSubagents';
import { killTree } from './registry';
import { findRollout } from '../adapters/codex/rollout';
import { tryJson } from '../adapters/claude/fsutil';

// Um funcionário conversando pelo Claudio’s Club no Codex (CLI da OpenAI), com a mesma cara do ChatProcess: o manager,
// a tela e as tarefas falam com os dois do mesmo jeito. A diferença está por baixo: o Codex não tem um processo que fica
// aberto lendo mensagens. Cada mensagem é uma execução (`codex exec --json`, e `codex exec resume <thread_id> --json` nas
// seguintes) com o prompt pelo stdin; o fim do turno é o fim da execução. Interromper é matar a execução. Não há pedido de
// permissão: o exec não pergunta, a sandbox decide (ver codexArgs.ts). Os eventos viram os mesmos itens da conversa
// (codexEvents.ts), e tudo que passa por aqui vai pelo filtro de segredos, como no caminho do Claude.

export interface CodexProcessOptions extends Omit<ChatProcessOptions, 'args'> {
  /** Modo de permissão do Claudio’s Club (plan, default, acceptEdits, auto, bypassPermissions): vira a sandbox a cada execução. */
  permissionMode: string;
  /** Texto da ficha: vai em `developer_instructions`; passando de ~24 KB (ou no Windows), no começo do prompt da primeira mensagem (ver `instructionsInArgv`). */
  instructions?: string | null;
  /** Pastas extras com escrita na sandbox de escrita (a pasta das fichas, quando a conversa roda numa worktree). */
  writableRoots?: string[];
  /** A ficha do próprio funcionário (os arquivos que existem): só leitura na sandbox de escrita. */
  readOnlyPaths?: string[];
  /** MCP de SSH da ficha (conexões SSH; null = sem ele). Ver `codexSshMcpArgs` em codexArgs.ts. */
  sshMcp?: CodexMcpServer | null;
  /** MCP da memória da própria ficha (em `plan` e na revisão; null = sem ele). Ver `codexMemoriaMcpArgs` em codexArgs.ts. */
  memoriaMcp?: CodexMcpServer | null;
  /** MCP de git (commit, push e PR fora da sandbox; null = sem ele). Ver `codexGitMcpArgs` em codexArgs.ts. */
  gitMcp?: CodexMcpServer | null;
  /** Conversa de revisão de tarefa: sandbox só de leitura a cada execução, mesmo que o modo de permissão mude (ver `CodexSpawn.readOnly`). */
  readOnly?: boolean;
  /** Conversa de consulta de outro projeto: só leitura, sem rede nem MCP, com as negações da consulta (ver `CodexConsultPolicy` em codexArgs.ts). */
  consult?: CodexConsultPolicy;
  /** MCP do Chrome do usuário (null = sem ele). Ver `codexChromeMcpArgs` em codexArgs.ts. */
  chromeMcp?: CodexMcpServer | null;
  /** Token da extensão do Chrome (do cofre): vai ao ambiente desta execução só com o MCP que o leva pelo nome (ver `codexShellEnvArgs`). */
  chromeToken?: string | null;
  /** MCP do navegador limpo (null = sem ele). Ver `codexCleanBrowserMcpArgs` em codexArgs.ts. */
  cleanMcp?: CodexMcpServer | null;
  /** MCPs da biblioteca e da ficha (projeto, usuário, local). Ver `codexExtraMcpArgs` em codexArgs.ts. */
  extraMcps?: CodexExtraMcp[];
  /** Agents da ficha como subagents do Codex (TOML já gravado). Ver `codexAgentArgs` em codexArgs.ts. */
  agents?: CodexAgentRole[];
  /** A fila de validação pesada no terminal (hook heavy-guard; null = sem ela). Ver `codexHeavyArgs` em codexArgs.ts. */
  heavyGuard?: CodexHeavyGuard | null;
  /**
   * A fila de validação pesada ficou de fora porque a conta tem `hooks.json` (o caminho dele), ou voltou (null: o arquivo sumiu). Uma chamada por mudança, não por execução:
   * é o que leva o aviso à caixa e à tarefa, onde o aviso do chat (`addNotice`) ninguém lê numa conversa autônoma. Registro: erro de quem recebe não derruba a execução.
   */
  onHeavyGuard?: (off: string | null) => void;
  /** Linha de log do servidor (o manager põe o id da sessão na frente). Hoje: o rollout trouxe uma recusa em formato que não se reconhece. */
  onLog?: (line: string) => void;
  /**
   * Arquivo de lançamento dos MCPs da ficha (`codex-mcp.json`, com os valores expandidos). Ele vale enquanto a conversa está aberta: quando
   * a conversa fecha (stop, ou o servidor desligando), sai do disco. A próxima abertura grava de novo (prepareCodexRun).
   */
  mcpSnapshotFile?: string | null;
  /** O que o bloqueio de segredos precisa saber; `mycoHome` é obrigatório (ver `CodexSecrets` em codexArgs.ts). */
  secrets: CodexSecrets;
  /**
   * Confere o `codex` instalado antes de cada execução (versão mínima e `network_proxy`, ver codexEnv.ts): com erro, a mensagem vira o erro
   * da conversa e nada roda; sem `network_proxy`, roda sem rede e avisa. Sem esta função a rede fica desligada (falha fechada).
   */
  env?: () => Promise<CodexEnvStatus>;
  /**
   * "Permitir acesso à internet" (a busca na web do Codex, ver `codexSafetyArgs`), lida a CADA execução: a mudança nas Configurações vale na
   * próxima mensagem. Sem esta função, ou se ela falhar, a busca fica desligada (falha fechada).
   */
  internetAccess?: () => Promise<boolean>;
  /** Sistema (os testes trocam). */
  platform?: NodeJS.Platform;
  /** thread_id de uma conversa que já existe: a primeira mensagem já retoma. */
  threadId?: string | null;
  /** Endereço do Claudio’s Club para a sandbox (http://127.0.0.2:<porta>, ver server/callers.ts): vai em `MYCO_URL` no ambiente de cada execução. */
  mycoUrl?: string;
  /** Onde guardar o thread_id para continuar depois que o processo fechar (ou o servidor reiniciar). */
  threadFile?: string;
  /** Chamado quando o Codex dá o thread_id desta conversa (ver CodexSpawn.onThread). */
  onThread?: (threadId: string) => void;
  /**
   * A sandbox quebrou (um comando que falhou com ela, ou o turno que deu erro com essa mensagem; ver `isSandboxFailure`). Quem chama
   * decide o que fazer (ver CodexCapability.reportFailure); a conversa não muda por causa disso.
   */
  onSandboxFailure?: (text: string) => void;
  /**
   * A saída de uma ferramenta (comando que falhou, aviso do Codex) ou o erro do turno traz a falha do usuário local do sandbox no Windows (`helper_user_create_or_update_failed`, ver
   * `isPasswordPolicyFailure`): a política de senha do Windows. Quem chama leva o aviso à caixa (ver CodexPasswordPolicy); a conversa não muda por causa disso. Pode vir várias vezes (todo comando falha igual).
   */
  onPasswordPolicyFailure?: () => void;
  /**
   * Catálogo de modelos da conta (GET /api/codex/models), para o plano B: se a conta recusar o modelo da ficha, o turno é refeito uma vez
   * com o mais parecido daqui (ver `pickCodexSubstitute`). Sem ele, o plano B roda sem `-m` (o padrão do Codex).
   */
  models?: () => Promise<ReadonlyArray<Pick<CodexModelInfo, 'slug'>>>;
  /**
   * Conversa no motor/modelo secundário (ver `EngineOverride`): o modelo escolhido vale. Se a conta recusar, o turno falha com o erro
   * do modelo recusado, sem o plano B (que trocaria de modelo).
   */
  noSubstitute?: boolean;
  /** Troca o encerramento da execução nos testes (o padrão encerra o grupo de processos). */
  kill?: (child: ChildProcessWithoutNullStreams) => void;
}

/** Id de conversa do Codex: só o que serve de argumento sem risco (UUID). */
const THREAD_ID = /^[0-9A-Za-z][0-9A-Za-z-]{7,63}$/;

/** O thread_id guardado; null se não há arquivo ou ele não vale. */
export async function readCodexThread(file: string): Promise<string | null> {
  const raw = await fs.readFile(file, 'utf8').catch(() => null);
  const id = raw === null ? null : (tryJson(raw) as { threadId?: unknown } | null)?.threadId;
  return typeof id === 'string' && THREAD_ID.test(id) ? id : null;
}

async function writeCodexThread(file: string, threadId: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ threadId, savedAt: new Date().toISOString() }) + '\n');
}

/** Onde fica o pedido original, ao lado do `codex-thread.json`: só vale enquanto a conversa não tem thread (ver `CodexProcess.withOriginal`). */
const ORIGINAL_FILE = 'codex-pedido.json';
const ORIGINAL_MAX = 32_000;

/** As mensagens que a plataforma manda para retomar uma conversa: não são o pedido, e sozinhas não dizem o que fazer. */
const RESUME_TEXTS = new Set([CONTINUE_TEXT, RESUME_TEXT, RESUME_TEXT_V1, RETRY_TEXT]);
const isResumeText = (text: string): boolean => RESUME_TEXTS.has(text) || text.startsWith(RESTART_PREFIX);

/** O pedido original que o primeiro turno guardou (null: não há arquivo, ou não vale). Síncrono: o arquivo é pequeno e só se lê com a conversa sem thread. */
function readOriginal(file: string): string | null {
  try {
    const prompt = (tryJson(readFileSync(file, 'utf8')) as { prompt?: unknown } | null)?.prompt;
    return typeof prompt === 'string' && prompt ? prompt : null;
  } catch {
    return null;
  }
}

/**
 * Pasta dos anexos de imagem e PDF (`<mycoHome>/codex-anexos/<sessão>`): fora de `<mycoHome>/run`, que a sandbox nega, para o Codex ler o PDF.
 * Cada arquivo só existe durante a execução da mensagem dele (gravado no `exec`, apagado no `closeRun`); a pasta sai com a conversa.
 */
const ATTACH_DIR = 'codex-anexos';

/** Imagem ou PDF de uma mensagem, a gravar em arquivo na execução dela: a imagem vai em `--image`, o PDF o Codex lê pelo terminal. */
export interface CodexAttachment {
  file: string;
  data: Buffer;
  image: boolean;
}

/**
 * Imagens (data URL) e PDFs da mensagem → os arquivos a gravar em `dir` (nomes gerados, nunca o do usuário) e as linhas que vão no prompt.
 * Imagem vai em `--image` e não precisa de linha; só a de caminho com vírgula (que o `--image` partiria) vai pelo caminho, para o `view_image`.
 * Imagem que não é data URL de PNG, JPEG, WebP ou GIF fica de fora (quem chama avisa).
 */
export function codexAttachments(dir: string, key: string, images: string[], files: ChatAttachment[]): { files: CodexAttachment[]; lines: string[] } {
  const out: CodexAttachment[] = [];
  const lines: string[] = [];
  images.forEach((url, i) => {
    const block = imageBlock(url);
    if (!block) return;
    const file = path.join(dir, `${key}-${i + 1}.${block.source.media_type.slice('image/'.length).replace('jpeg', 'jpg')}`);
    out.push({ file, data: Buffer.from(block.source.data, 'base64'), image: true });
    if (file.includes(',')) lines.push(`Imagem anexada (abra com a ferramenta view_image): ${file}`);
  });
  files
    .filter((f) => f.mediaType === 'application/pdf')
    .forEach((f, i) => {
      const file = path.join(dir, `${key}-${i + 1}.pdf`);
      out.push({ file, data: Buffer.from(f.data, 'base64'), image: false });
      lines.push(`PDF anexado: ${f.name}, em ${file}. O arquivo só existe durante este turno: leia agora, pelo terminal.`);
    });
  return { files: out, lines };
}

interface Job {
  prompt: string;
  /** Imagens e PDFs da mensagem (ver `codexAttachments`). */
  attachments?: CodexAttachment[];
  /** O texto da mensagem, sem o aviso da plataforma nem os anexos: é por ele que se sabe se é uma retomada. */
  text: string;
  /** Id do item da mensagem na conversa (perde o `queued` quando a vez dela chega). */
  itemId: string;
  /** O plano B (outro modelo) já foi usado nesta mensagem: uma vez só. */
  retried?: boolean;
  /** Esta mensagem é o pedido original guardado (ver `withOriginal`): o plano B a refaz sem o aviso que a repete. */
  original?: boolean;
}

/** O que se sabe de uma execução enquanto ela roda. */
interface Run {
  /** Torna únicos os ids dos itens (o Codex reinicia `item_0` a cada execução). */
  key: string;
  /** O fim do turno (turn.completed, turn.failed ou o processo ter saído) já foi tratado. */
  ended: boolean;
  /** Ferramentas usadas (ids): base da estimativa de contexto. */
  tools: Set<string>;
  /** Última mensagem de `error` (o texto do erro, se o turno acabar sem turn.failed). */
  lastError: string | null;
  stderr: string;
  /** Quando a execução abriu (ms): a duração do turno na queda. */
  startedAt: number;
  buf: string;
  closed: boolean;
  /** A mensagem desta execução e o modelo que foi em `-m` (null: o padrão do Codex), para o plano B. */
  job: Job | null;
  model: string | null;
  /** Começou sem thread: o `thread.started` dela, se o plano B entrar, é de uma thread vazia. */
  fresh: boolean;
  /** Falhou por modelo que a conta não aceita: quando o processo fechar, o plano B refaz o turno. */
  retry: boolean;
}

/**
 * De onde veio a falha do turno: `turn` (o motor devolveu `turn.failed`), `lost` (a execução fechou sem terminar o turno: queda sem causa) ou
 * `config` (não abriu, ou não deu para preparar: nunca retomada sozinha). Ver `TurnEnd`.
 */
type FailOrigin = 'turn' | 'lost' | 'config';

const newRun = (): Run => ({ key: randomUUID().slice(0, 8), ended: false, tools: new Set(), lastError: null, stderr: '', startedAt: Date.now(), buf: '', closed: false, job: null, model: null, fresh: false, retry: false });

export class CodexProcess extends ChatProcess {
  private current: ChildProcessWithoutNullStreams | null = null;
  private run: Run | null = null;
  private readonly queue: Job[] = [];
  private thread: string | null;
  /** O pedido original da conversa sem thread (ver `withOriginal`); undefined = ainda não lido do disco. */
  private original: string | null | undefined;
  private closing = false;
  /** O plano B está escolhendo o modelo, ou o Codex está sendo conferido: a fila espera (não abre outra execução no meio). */
  private holding = false;
  /** O que foi pedido ao `codex-thread.json` (gravar o thread, apagar o do plano B), uma operação depois da outra: o apagar atrasado não leva o thread novo (ver `onThreadFile`). */
  private threadIo: Promise<void> = Promise.resolve();
  /** O aviso de que a rede local ficou desligada (falta o `network_proxy`) já foi dado: uma vez por conversa. */
  private networkWarned = false;
  /** O aviso de que a fila de validação pesada ficou de fora (hooks.json na conta) já foi dado: zera quando o arquivo some, para avisar de novo se voltar. */
  private guardOffWarned = false;
  /** O formato do rollout que parecia recusa mas não era o conhecido já foi registrado no log: uma vez por conversa. */
  private rolloutFormatLogged = false;
  /** Os subagents ativos (o `--json` não os anuncia; vêm do rollout) aparecem em "segundo plano", como no Claude. As linhas do rollout também alimentam o alerta de `apply_patch` recusado. */
  private readonly subagents = new CodexSubagentWatch({
    find: (id) => findRollout(id),
    readFirstLine: firstLineOf,
    onChange: (tasks) => this.setState({ background: tasks }),
    onLine: (line) => this.rolloutLine(line),
  });

  constructor(private readonly codex: CodexProcessOptions) {
    super({ ...codex, args: [] });
    this.thread = codex.threadId && THREAD_ID.test(codex.threadId) ? codex.threadId : null;
    this.state = { ...this.state, permissionMode: codex.permissionMode };
  }

  override get engine(): 'claude' | 'codex' {
    return 'codex';
  }

  /** Uma operação no arquivo do thread, na fila das anteriores; falhar não derruba nada (o thread só serve para retomar). */
  private onThreadFile(op: (file: string) => Promise<unknown>): void {
    const file = this.codex.threadFile;
    if (file) this.threadIo = this.threadIo.then(() => op(file)).then(() => {}, () => {});
  }

  /** Só os testes: espera o que já foi pedido ao arquivo do thread. */
  threadFileSettled(): Promise<void> {
    return this.threadIo;
  }

  /** Pid da execução em andamento; entre as mensagens não há processo. */
  override get pid(): number | null {
    return this.current?.pid ?? null;
  }

  /** O thread_id do Codex desta conversa, depois da primeira execução (ou o que já veio gravado). */
  get threadId(): string | null {
    return this.thread;
  }

  /** Não abre processo: o Codex só roda quando chega uma mensagem. */
  override start() {
    this.setState({ running: true, error: null });
  }

  // ---- mensagens ----

  override send(text: string, priority: SendPriority = 'next', images: string[] = [], notice?: string, files: ChatAttachment[] = [], fromStaff = false) {
    if (!this.state.running || this.closing) throw new Error('a conversa não está aberta');
    this.lastActivity = Date.now();
    this.checkpointSeen = false;
    const queued = this.state.busy ? priority : undefined;
    // Mesma regra do processo Claude: o que você escreve é "owner"; o que outro funcionário manda não tem origem.
    this.scan(text, fromStaff ? undefined : 'owner');
    // Arquivo de texto vai dentro do prompt; imagem e PDF vão como arquivo (ver `codexAttachments`).
    const id = `u:${randomUUID()}`;
    const inline = files.filter((f) => f.mediaType !== 'application/pdf');
    const attached = codexAttachments(this.attachDir(), id.slice(2, 10), images, files);
    const skipped = images.length - attached.files.filter((f) => f.image).length;
    if (skipped) this.addNotice(`${skipped === 1 ? 'Uma imagem' : `${skipped} imagens`} não ${skipped === 1 ? 'foi' : 'foram'} ao Codex: só PNG, JPEG, WebP ou GIF.`, 'warn');
    const prompt = [notice, ...inline.map((f) => `Arquivo anexado: ${f.name}\n\`\`\`\n${f.data}\n\`\`\``), ...attached.lines, text].filter(Boolean).join('\n\n') || '(mensagem vazia)';
    this.putItem({
      kind: 'user',
      id,
      text,
      at: new Date().toISOString(),
      ...(queued && { queued }),
      ...(images.length && { images: images.length }),
      ...(files.length && { files: files.map((f) => f.name) }),
      ...(fromStaff && { fromStaff }),
      ...(fromStaff && staffSenderName(notice) && { fromStaffName: staffSenderName(notice) }),
    });
    const job: Job = { prompt, text, itemId: id, ...(attached.files.length && { attachments: attached.files }) };
    this.waitingReply = true;
    this.setState({ busy: true, error: null });
    if (queued === 'now' && this.current) {
      // Passa na frente: encerra a execução atual (o turno dela termina como interrompido) e esta é a próxima.
      this.queue.unshift(job);
      this.stopCurrent();
      return;
    }
    this.queue.push(job);
    this.pump();
  }

  /** Interromper = matar a execução em andamento (a conversa fica no que o Codex já gravou). */
  override interrupt() {
    this.stopCurrent();
  }

  override stop() {
    if (!this.state.running || this.closing) return;
    this.closing = true;
    this.queue.length = 0;
    if (this.current) this.stopCurrent();
    else this.finishSession(null);
  }

  override compact() {
    this.addNotice('O Codex não tem /compact aqui. Para uma conversa mais leve, abra uma conversa nova: a ficha e a memória levam o essencial.', 'warn');
  }

  // ---- ajustes: valem na próxima execução (cada mensagem abre a sua) ----

  override setPermissionMode(mode: string, label: string) {
    // Sem espera de turno: cada execução lê o modo de novo (sem pedido ao motor, então não há entrega de subagent a proteger).
    this.opts.onPermissionMode?.(mode);
    this.setState({ permissionMode: mode });
    const bypass = mode === 'bypassPermissions' ? ' No Codex, mesmo assim, a escrita fica na pasta de trabalho e a rede só alcança o Claudio’s Club (127.0.0.2).' : '';
    const later = this.state.busy ? ' Vale a partir da próxima mensagem.' : '';
    this.addNotice(`${label}.${bypass}${later}`.replace(/\.\.$/, '.'));
  }

  override setModel(model: string, label: string) {
    this.setState({ model });
    if (label) this.addNotice(label);
  }

  override setEffort(effort: string, label: string) {
    this.setState({ effort });
    if (label) this.addNotice(label);
  }

  // ---- o que só existe no Claude Code ----

  override request(_request: Record<string, unknown>): Promise<Record<string, unknown>> {
    return Promise.reject(new Error('não existe no Codex'));
  }

  override async rename(_title: string): Promise<void> {
    // O nome da conversa é do Claude Code (transcript); no Codex não há onde gravar.
  }

  override async mcpStatus(): Promise<Array<{ name: string; status: string }>> {
    return [];
  }

  override async mcpToggle(_name: string, _enabled: boolean): Promise<void> {
    throw new Error('os MCPs não valem no Codex (ainda)');
  }

  override async stopTask(_taskId: string): Promise<void> {
    throw new Error('não há agents nem comandos em segundo plano no Codex');
  }

  // ---- execução ----

  /** Próxima mensagem da fila, se nenhuma execução está rodando. */
  private pump() {
    if (this.current || this.closing || this.holding || !this.state.running) return;
    const job = this.queue.shift();
    if (!job) return;
    const item = this.items.get(job.itemId);
    if (item?.kind === 'user' && item.queued) {
      const { queued: _queued, ...rest } = item;
      this.putItem(rest);
    }
    this.launch(job);
  }

  /**
   * Abre a execução de uma mensagem. Com `env`, confere antes o `codex` instalado (a fila espera enquanto isso); sem ele, a rede fica
   * desligada. `override`: o plano B manda o modelo desta mensagem (null = sem `-m`); a ficha e o estado da conversa não mudam.
   */
  private launch(job: Job, override?: { model: string | null }) {
    const check = this.codex.env;
    const internet = this.codex.internetAccess;
    const none: CodexEnvStatus = { error: null, version: null, networkProxy: false, multiAgent: false, notice: null };
    if (!check && !internet) {
      this.exec(job, override, none, false);
      return;
    }
    this.holding = true;
    // A opção de internet é lida nesta execução (não na criação da conversa); erro ao ler = desligada.
    const access = internet ? internet().catch(() => false) : Promise.resolve(false);
    const status = check
      ? check().catch((err): CodexEnvStatus => ({ error: `não consegui conferir o Codex: ${err instanceof Error ? err.message : String(err)}`, version: null, networkProxy: false, multiAgent: false, notice: null }))
      : Promise.resolve(none);
    void Promise.all([status, access]).then(([st, internetAccess]) => {
      this.holding = false;
      if (this.closing || !this.state.running) return;
      this.exec(job, override, st, internetAccess);
    });
  }

  private exec(job: Job, override: { model: string | null } | undefined, status: CodexEnvStatus, internetAccess: boolean) {
    const o = this.codex;
    // Alias ou id do Claude (opus, sonnet…) não vale para o Codex: vai sem `-m` (o padrão dele), e o plano B nem entra (não há modelo pedido).
    const model = override ? override.model : codexModelOrNull(this.state.model);
    const run = newRun();
    run.job = job;
    run.model = model;
    run.fresh = this.thread === null;
    this.run = run;
    // Cada execução é um turno do Codex (o fim do turno é o fim da execução): o teto começa aqui, zerado.
    this.startTurnBudget();
    // Falha fechada: Codex que não serve, segredo que não dá para proteger ou qualquer erro ao montar a linha de comando acaba o turno com
    // a mensagem (a conversa fica livre), em vez de rodar sem proteção ou travar em "trabalhando".
    if (status.error) {
      this.closeRun(run, null, status.error);
      return;
    }
    if (!status.networkProxy && status.notice && !this.networkWarned) {
      this.networkWarned = true;
      this.addNotice(status.notice, 'warn');
    }
    // O mesmo ambiente do Claude (MYCO_SESSION_ID e MYCO_TOKEN para o despertador e as tarefas por curl), sem as variáveis CLAUDE*/ANTHROPIC*, e
    // MYCO_URL: o endereço do Claudio’s Club que a sandbox alcança. O token é o mesmo em todas as execuções da conversa (uma por mensagem).
    // A credencial do GitHub só fica com a chave de publicar E com o git-guard de pé (sem ele, `hooks.json` na conta, o hook não roda: a credencial sai como sem a chave).
    // O terminal do Codex não tem rede (só o loopback do Club), então na prática o push não chega ao GitHub: a paridade é do hook e do ambiente.
    const publish = !!o.heavyGuard?.git?.publish && !accountHooksFile(o.cwd);
    const env = {
      ...agentGitEnv(withoutChromeToken(withoutMycoToken(cleanEnv())), { publish }),
      // O token da extensão só vai com o MCP do Chrome que o leva pelo nome (env_vars); o shell não o recebe (ver codexShellEnvArgs).
      ...(o.chromeToken && o.chromeMcp?.envVars?.includes(CHROME_TOKEN_ENV) && { [CHROME_TOKEN_ENV]: o.chromeToken }),
      MYCO_SESSION_ID: o.sessionId,
      // Quem é a conversa para a fila de validação da máquina (ver process.ts).
      ...(o.projectName && { MYCO_PROJECT: o.projectName }),
      ...(o.staffId && { MYCO_STAFF_ID: o.staffId }),
      ...(o.mycoToken && { MYCO_TOKEN: o.mycoToken }),
      ...(o.cardProofs && { MYCO_CARD_PROOFS: '1' }),
      ...(o.mycoUrl && { MYCO_URL: o.mycoUrl }),
    };
    let args: string[];
    const guardOff: { file?: string } = {};
    const attached = job.attachments ?? [];
    try {
      if (attached.length) mkdirSync(this.attachDir(), { recursive: true });
      for (const a of attached) writeFileSync(a.file, a.data);
      args = buildCodexArgs({
        cwd: o.cwd,
        model,
        effort: this.state.effort,
        sandbox: o.readOnly || o.consult ? 'read-only' : sandboxFor(this.state.permissionMode),
        instructions: o.instructions,
        writableRoots: o.writableRoots,
        readOnlyPaths: o.readOnlyPaths,
        sshMcp: o.sshMcp,
        memoriaMcp: o.memoriaMcp,
        gitMcp: o.gitMcp,
        chromeMcp: o.chromeMcp,
        cleanMcp: o.cleanMcp,
        extraMcps: o.extraMcps,
        agents: o.agents,
        heavyGuard: o.heavyGuard,
        env,
        onHeavyGuardOff: (file) => (guardOff.file = file),
        secrets: o.secrets,
        // Consulta nunca tem rede, nem a API do Club (buildCodexArgs também a ignora: dupla trava).
        network: status.networkProxy && !o.consult ? 'loopback' : 'off',
        internetAccess,
        consult: o.consult,
        threadId: this.thread,
        platform: o.platform,
        images: attached.filter((a) => a.image).map((a) => a.file),
      });
    } catch (err) {
      this.closeRun(run, null, err instanceof CodexBlockedError ? err.message : `não foi possível preparar o codex: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // Conta com hooks.json: a conversa roda sem a fila de validação pesada (ver `codexHeavyArgs`). Avisa uma vez por vez que ele aparece.
    if (guardOff.file && !this.guardOffWarned) {
      this.guardOffWarned = true;
      this.addNotice(
        `A fila de validação pesada e o bloqueio de git destrutivo (reset --hard, checkout --, clean, stash…) ficaram de fora desta conversa: a conta do Codex tem um hooks.json (${guardOff.file}). Para os hooks rodarem, o Codex exigiria uma flag de confiança que também liberaria esse arquivo, sem confirmação e fora da sandbox. Apague ou renomeie o arquivo e os dois voltam na próxima mensagem; até lá, esta conversa roda suíte completa sem esperar a vez e pode descartar trabalho não commitado no checkout principal.`,
        'warn',
      );
      this.heavyGuardChanged(guardOff.file);
    } else if (!guardOff.file && this.guardOffWarned) {
      this.guardOffWarned = false;
      this.heavyGuardChanged(null);
    }
    // Ficha grande demais para a linha de comando: vai no começo do prompt da primeira mensagem (as seguintes continuam a mesma thread).
    const body = this.withOriginal(job);
    const prompt = o.instructions && !instructionsInArgv(o.instructions, o.platform) && this.thread === null ? promptWithInstructions(o.instructions, body) : body;
    // No Unix o processo vira líder do próprio grupo: encerrar o grupo leva também os comandos que ele abriu. No Windows o `codex` é um
    // `.cmd` do npm: `resolveCodexCommand` acha o JS dele, sem shell (ver codexEnv.ts). Só o spawn padrão passa por aí.
    const make =
      o.spawnImpl ??
      ((_cmd, a, so) => {
        const { command, prefix } = resolveCodexCommand();
        return spawn(command, [...prefix, ...a], { ...so, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
      });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = make('codex', args, { cwd: o.cwd, env });
    } catch (err) {
      this.current = null;
      this.closeRun(run, null, `não foi possível iniciar o codex: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.current = child;
    // Retomada: o rollout já existe (começa do fim dele). Conversa nova: o vigia começa no `thread.started`.
    if (this.thread) this.subagents.start(this.thread);
    child.stdin.on('error', () => {}); // o codex pode sair antes de ler o prompt inteiro
    child.stdin.end(prompt);
    child.stdout.on('data', (chunk: Buffer) => this.feed(run, chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => {
      run.stderr = (run.stderr + chunk.toString('utf8')).slice(-2_000);
    });
    child.on('error', (err) => this.closeRun(run, null, `não foi possível iniciar o codex: ${err.message}`));
    child.on('close', (code, signal) => this.closeRun(run, code, undefined, signal));
  }

  /**
   * Conversa SEM thread (o primeiro turno caiu antes do `thread.started`, ou o `codex-thread.json` se perdeu): o Codex abre uma thread vazia, e a retomada
   * ("O turno foi interrompido…", "continue") chegaria sozinha, sem dizer o que fazer. Por isso a primeira mensagem de verdade fica guardada (na memória e
   * em `codex-pedido.json`, que sobrevive ao fechamento da conversa) e vai junto de qualquer mensagem seguinte enquanto a thread não existe. Com thread,
   * nada muda: o histórico dela já tem o pedido. Sem pedido guardado (a conversa abriu já numa retomada), o aviso diz que o histórico não está aqui.
   */
  private withOriginal(job: Job): string {
    if (this.thread !== null) return job.prompt;
    const file = this.codex.threadFile ? path.join(path.dirname(this.codex.threadFile), ORIGINAL_FILE) : null;
    this.original ??= file ? readOriginal(file) : null;
    if (this.original === null) {
      if (isResumeText(job.text)) {
        return `[MyCo] Esta é uma conversa nova do Codex: o histórico anterior desta conversa não está disponível e o pedido original não foi guardado. Não pergunte qual é a tarefa: veja o que está em andamento (git status e git log da pasta de trabalho, a sua memória e o quadro) e retome dali.\n\n${job.prompt}`;
      }
      this.original = job.prompt.slice(0, ORIGINAL_MAX);
      job.original = true;
      if (file) void fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.writeFile(file, JSON.stringify({ prompt: this.original, savedAt: new Date().toISOString() }) + '\n')).catch(() => {});
      return job.prompt;
    }
    if (job.original) return job.prompt;
    return `[MyCo] O turno anterior desta conversa caiu antes de o Codex gravá-la: ela recomeçou sem histórico. O pedido original, que vale, segue abaixo; depois dele, a mensagem de agora.\n\nPedido original:\n${this.original}\n\n---\n\nMensagem de agora:\n${job.prompt}`;
  }

  /** Pasta dos anexos desta conversa (ver `ATTACH_DIR`); o id entra só com letras, números e hífen. */
  private attachDir(): string {
    return path.join(this.codex.secrets.mycoHome, ATTACH_DIR, this.codex.sessionId.replace(/[^\w-]/g, '') || 'sem-id');
  }

  private heavyGuardChanged(off: string | null) {
    try {
      this.codex.onHeavyGuard?.(off);
    } catch {
      // registro: quem recebe não derruba a execução
    }
  }

  private stopCurrent() {
    const child = this.current;
    if (!child) return;
    this.stopping = true;
    this.subagents.stop();
    if (this.codex.kill) this.codex.kill(child);
    else if (child.pid) void killTree(child.pid);
  }

  private feed(run: Run, text: string) {
    this.lastActivity = Date.now();
    run.buf += text;
    let nl: number;
    while ((nl = run.buf.indexOf('\n')) !== -1) {
      const line = run.buf.slice(0, nl).trim();
      run.buf = run.buf.slice(nl + 1);
      if (line) this.handle(tryJson(line) as Record<string, unknown> | null);
    }
  }

  /** A execução terminou (o processo fechou os canais, ou nem abriu). Sem turn.completed/turn.failed no caminho, o turno acaba aqui. */
  private closeRun(run: Run, code: number | null, spawnError?: string, signal: NodeJS.Signals | null = null) {
    if (run.closed) return;
    run.closed = true;
    this.subagents.stop();
    this.endTurnBudget();
    if (run.buf.trim()) this.handle(tryJson(run.buf.trim()) as Record<string, unknown> | null);
    run.buf = '';
    if (this.current && this.run === run) this.current = null;
    const stopped = this.stopping;
    this.stopping = false;
    // Você parou a execução que ia refazer o turno: vale o parar.
    if (run.retry && stopped) {
      run.retry = false;
      run.ended = false;
    }
    if (!run.ended) {
      if (stopped) this.endTurn(run, { kind: 'stopped' });
      else {
        const failed = spawnError ?? (code && code !== 0 ? (run.lastError ?? (scrubSecrets(run.stderr).trim() || `o codex saiu com código ${code}`)) : run.lastError);
        // Execução que fechou sem `turn.completed` nem `turn.failed` (e que abriu): o processo caiu no meio, sem causa conhecida. Um `error` solto não vale
        // como erro do turno. Falha ao abrir ou preparar o codex (`spawnError`) é configuração: nunca é retomada sozinha.
        // Na queda, como a execução saiu (código, sinal, stderr, duração) segue junto: o manager a registra e a retomada a mostra.
        const exit = spawnError ? undefined : buildExitCause({ code, signal, stderr: run.stderr, durationMs: Date.now() - run.startedAt });
        this.failTurn(run, failed ?? 'O Codex terminou sem responder.', spawnError ? 'config' : 'lost', exit);
      }
    }
    if (this.run === run) this.run = null;
    // Os anexos já foram lidos (a imagem entrou na thread): saem do disco. No plano B ficam, porque a nova execução os grava de novo e um `rm` atrasado a apagaria.
    if (!run.retry) for (const a of run.job?.attachments ?? []) void fs.rm(a.file, { force: true }).catch(() => {});
    if (this.closing) this.finishSession(null);
    else if (run.retry) void this.retryWithSubstitute(run);
    else this.pump();
  }

  /** Texto com cara de sandbox quebrada (ver `isSandboxFailure`): avisa quem guarda a capacidade do Codex. */
  private noteSandboxFailure(text: string) {
    if (isSandboxFailure(text)) this.codex.onSandboxFailure?.(text);
    this.notePasswordPolicy(text);
  }

  /** Texto com a falha do usuário local do sandbox (política de senha do Windows): avisa quem leva o aviso à caixa. Registro: quem recebe nunca derruba a leitura do stream. */
  private notePasswordPolicy(text: string) {
    if (!isPasswordPolicyFailure(text)) return;
    try {
      this.codex.onPasswordPolicyFailure?.();
    } catch {
      // o aviso da caixa é registro
    }
  }

  /**
   * O turno falhou. Se foi porque a conta não aceita o modelo (o caso do `gpt-6.1-sol` configurado mas recusado), o turno não termina:
   * o plano B o refaz uma vez com outro modelo (ver `retryWithSubstitute`). Qualquer outra falha, ou a segunda, vira o erro da conversa.
   */
  private failTurn(run: Run, text: string, origin: FailOrigin = 'turn', exit?: ExitCause) {
    if (run.ended) return;
    this.noteSandboxFailure(text);
    if (run.job && !run.job.retried && run.model && isModelUnavailable(text)) {
      // A conta recusou o modelo: avisa quem guarda a ficha (ver ChatProcessOptions.onModelUnavailable), com ou sem plano B.
      this.codex.onModelUnavailable?.(run.model);
      // Modelo que o dono escolheu para o secundário: não há plano B, o erro diz qual modelo a conta recusou.
      if (this.codex.noSubstitute) {
        this.endTurn(run, { kind: 'failed', text: `modelo secundário ${run.model} recusado pelo Codex`, origin: 'config' });
        return;
      }
      run.ended = true;
      run.retry = true;
      return;
    }
    this.endTurn(run, { kind: 'failed', text, origin, ...(exit && { exit }) });
  }

  /**
   * Plano B: a mesma mensagem, uma vez, com o modelo mais parecido do catálogo (mesma família, versão mais nova) ou sem `-m` se não há
   * parecido. Vale só para esta mensagem: a ficha não muda e a próxima volta a pedir o modelo dela. Se foi o `resume` que falhou, a thread
   * é a mesma; se foi a primeira execução, a thread que ela abriu está vazia e é descartada (recomeça limpo).
   */
  private async retryWithSubstitute(run: Run) {
    const job = run.job!;
    const wanted = run.model!;
    this.holding = true;
    let substitute: string | null = null;
    try {
      substitute = pickCodexSubstitute(wanted, (await this.codex.models?.()) ?? []);
    } catch {
      // sem catálogo: roda no padrão do Codex
    }
    this.holding = false;
    if (this.closing || !this.state.running) return;
    if (run.fresh) {
      this.thread = null;
      this.onThreadFile((file) => fs.rm(file, { force: true }));
    }
    this.addNotice(`O modelo ${wanted} não está disponível na sua conta; usei ${substitute ?? 'o padrão do Codex'} nesta mensagem. Troque na ficha se quiser.`, 'warn');
    job.retried = true;
    this.launch(job, { model: substitute });
  }

  private endTurn(run: Run, outcome: { kind: 'ok' } | { kind: 'stopped' } | { kind: 'failed'; text: string; origin?: FailOrigin; exit?: ExitCause }) {
    if (run.ended) return;
    run.ended = true;
    this.subagents.stop();
    this.endTurnBudget();
    const at = new Date().toISOString();
    let limit: { resetsIn?: number } | null = null;
    if (outcome.kind === 'stopped') {
      if (!this.closing) this.putItem({ kind: 'notice', id: `n:${randomUUID()}`, text: 'Turno interrompido', tone: 'info', at });
    } else if (outcome.kind === 'failed') {
      // O limite de uso do ChatGPT aparece como erro da conversa e o gerente agenda o "continue", como no Claude (ver manager.limitHit).
      const failure = parseCodexFailure(outcome.text);
      if (failure.limit) limit = failure;
      this.putItem({ kind: 'notice', id: `n:${randomUUID()}`, text: failure.text, tone: 'error', at });
    }
    // Uma vez por turno, como o ChatProcess: o limite (com a hora que o próprio erro deu, se deu), ou o fim sem limite.
    if (limit) this.codex.onUsageLimit?.({ resetsAt: limit.resetsIn === undefined ? null : Date.now() + limit.resetsIn * 1000, window: null });
    else this.codex.onTurnWithoutLimit?.();
    if (outcome.kind === 'ok') this.codex.onTurnEnd?.({ kind: 'ok' });
    if (this.queue.length && !this.closing) return; // a próxima mensagem já espera: segue ocupado
    this.waitingReply = false;
    this.setState({ busy: false, compacting: false });
    // Erro do turno (`turn.failed`) ou execução que caiu no meio, com o limite de uso fora: o manager decide a retomada antes de a conversa ser dada como
    // parada. Configuração (falha ao abrir ou preparar o codex, modelo do secundário recusado) nunca é retomada sozinha.
    if (outcome.kind === 'failed' && outcome.origin !== 'config' && !limit && !this.closing) {
      this.codex.onTurnEnd?.({ kind: outcome.origin === 'lost' ? 'lost' : 'failed', error: { text: outcome.text.slice(0, 500), ...(outcome.exit && { exit: outcome.exit }) }, ...this.turnContext() });
    }
    this.idleCheck('turn');
  }

  private finishSession(error: string | null) {
    // O arquivo de lançamento dos MCPs da ficha sai com a conversa. Falhar ao apagar não derruba nada (o `force` ignora o que não existe).
    if (this.codex.mcpSnapshotFile) void fs.rm(this.codex.mcpSnapshotFile, { force: true }).catch(() => {});
    void fs.rm(this.attachDir(), { recursive: true, force: true }).catch(() => {});
    if (!this.state.running) return;
    this.subagents.stop();
    this.endTurnBudget();
    this.opts.onExit?.(null, error);
    this.waitingReply = false;
    this.setState({ running: false, busy: false, compacting: false, error, background: [] });
    for (const done of this.exitWaiters.splice(0)) done();
    this.opts.onIdle?.('exit');
  }

  // ---- eventos do `codex exec --json` ----

  /** Exposto para os testes alimentarem eventos sem processo. */
  override handle(ev: Record<string, unknown> | null) {
    if (!ev || typeof ev.type !== 'string') return;
    const run = (this.run ??= newRun());
    // Teto do turno: confere o tempo a cada evento (o fim do turno não entra: quem acaba o turno é ele).
    if (ev.type !== 'turn.completed' && ev.type !== 'turn.failed') this.checkTurnCap();
    switch (ev.type) {
      case 'thread.started': {
        const id = typeof ev.thread_id === 'string' && THREAD_ID.test(ev.thread_id) ? ev.thread_id : null;
        if (id && id !== this.thread) {
          this.thread = id;
          if (this.current) this.subagents.start(id, true); // conversa nova: o rollout acabou de nascer, lê desde o início
          this.onThreadFile((file) => writeCodexThread(file, id));
          this.codex.onThread?.(id);
        }
        return;
      }
      case 'turn.started':
        this.setState({ busy: true });
        return;
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        this.onItem(run, ev.type.slice(5) as CodexPhase, ev.item);
        this.checkTurnCap();
        return;
      case 'turn.completed': {
        const used = contextUsed(ev.usage, run.tools.size);
        if (used) this.setState({ context: { used, window: CODEX_CONTEXT_WINDOW, percent: Math.round((used / CODEX_CONTEXT_WINDOW) * 100) } });
        this.endTurn(run, { kind: 'ok' });
        return;
      }
      case 'turn.failed': {
        const error = (ev.error ?? {}) as { message?: unknown };
        this.failTurn(run, typeof error.message === 'string' && error.message ? error.message : (run.lastError ?? ''));
        return;
      }
      case 'error':
        // O mesmo texto vem de novo no turn.failed (que é quem avisa a conversa); sozinho, vale no fim da execução.
        if (typeof ev.message === 'string') run.lastError = ev.message;
        return;
    }
  }

  /**
   * Linha nova do rollout: o `apply_patch` que o Codex recusou (sandbox ou política de aprovação) só aparece aqui, não no `--json` (ver `codexRolloutDenial`), e vira o mesmo alerta
   * do `declined`. Formato que parece recusa mas não é o conhecido: sem alerta, uma linha no log por conversa (o Codex mudou a mensagem ou o formato).
   */
  private rolloutLine(line: string) {
    if (!this.opts.onDenied) return;
    const d = codexRolloutDenial(line);
    if (!d) return;
    if (d.kind === 'denied') {
      this.noteDenied(sandboxDenied(d.tool, d.readOnly || !!this.codex.readOnly || sandboxFor(this.state.permissionMode) === 'read-only'));
      return;
    }
    if (this.rolloutFormatLogged) return;
    this.rolloutFormatLogged = true;
    this.codex.onLog?.(`rollout do Codex: ${d.why}; sem alerta de ação barrada`);
  }

  /** Comando concluído com falha: se a saída diz que a sandbox quebrou, avisa (ver `onSandboxFailure`). A conversa mostra o comando como sempre. */
  private onItem(run: Run, phase: CodexPhase, raw: unknown) {
    const cmd = (raw ?? {}) as CodexItem;
    if (phase === 'completed' && cmd.type === 'command_execution' && cmd.status === 'failed' && typeof cmd.aggregated_output === 'string') {
      this.noteSandboxFailure(cmd.aggregated_output);
    } else if (phase === 'completed' && cmd.type === 'command_execution' && typeof cmd.exit_code === 'number' && cmd.exit_code !== 0 && typeof cmd.aggregated_output === 'string') {
      // Falhou pelo código de saída, sem `status: failed`: só a política de senha olha (o resto da sandbox segue como era).
      this.notePasswordPolicy(cmd.aggregated_output);
    } else if (phase === 'completed' && cmd.type === 'error' && typeof cmd.message === 'string') {
      this.notePasswordPolicy(cmd.message);
    }
    // Recusa explícita da sandbox (status `declined`). Limite (ver denied.ts): a escrita barrada pela sandbox só de leitura NÃO chega assim; o `apply_patch` recusado vem do rollout (`rolloutLine`).
    const declined = codexDeclinedTool(phase, raw);
    if (declined) this.noteDenied(sandboxDenied(declined, !!this.codex.readOnly || sandboxFor(this.state.permissionMode) === 'read-only'));
    // Sem os ganchos do Claude, o Codex só mostra a alteração no `file_change` concluído (o card automático nasce daqui, como no Claude).
    const edited = this.opts.onEdit ? codexEditedFiles(phase, raw) : [];
    if (edited.length) {
      // Registro, não trava: quem recebe nunca derruba a leitura do stream.
      try {
        this.opts.onEdit?.(edited);
      } catch {
        // o quadro registra o que puder
      }
    }
    const next = itemFromCodex(raw, run.key, new Date().toISOString(), phase);
    if (!next) return;
    const prev = this.items.get(next.id);
    if (isToolCall(raw)) {
      run.tools.add(next.id);
      // Teto do turno: a ferramenta conta uma vez (o id já vem com a chave da execução, e o dedupe é pelo id).
      this.budget.countTool(next.id);
    }
    // Segredos: tudo que o funcionário escreve, roda e lê passa pelo filtro (só o tipo vai para o aviso; ver secrets.ts).
    if (next.kind === 'assistant') {
      this.scan(next.text, 'staff-reply');
      if (hasCheckpoint(next.text)) this.checkpointSeen = true;
      this.putItem({ ...next, text: stripCheckpoint(next.text), at: (prev?.kind === 'assistant' ? prev.at : null) ?? next.at });
    } else if (next.kind === 'tool') {
      // O arquivo só vale para o aviso: leitura simples de um arquivo ou `file_change` de um (ver codexToolFile).
      const file = this.opts.onSecret ? codexToolFile(raw) : null;
      // Sem arquivo único (vários no mesmo comando, `;`, pipe): o comando segue junto, e o manager descobre qual arquivo do projeto tem o segredo da saída.
      const command = this.opts.onSecret && !file ? codexToolCommand(raw) : null;
      this.scan(next.input, 'tool-input', file);
      if (next.result) this.scan(next.result, 'tool-result', file, command);
      this.putItem({ ...next, at: (prev?.kind === 'tool' ? prev.at : null) ?? next.at });
    } else {
      this.putItem(next);
    }
  }
}
