import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { MEMORIA_MCP_NAME } from '../../shared/model';
import { memoryJudge, memoryLimitText, memoryMeasure, memoryRefusal } from '../../scripts/hooks/memory-cap.mjs';
import { ROOT } from '../root';
import { PERSON_MEMORY_MAX_BYTES, PERSON_MEMORY_MAX_LINES } from './personalMemory';
import { memoryDir, memoryFile, writeAtomic } from './store';

// MCP do Claudio’s Club para a memória da própria ficha: um servidor stdio (JSON-RPC por linha) que a conversa em autonomia `plan` sobe para o
// funcionário manter `.myco/staff/<id>.memory.md` e `.myco/staff/<id>.memory/*.md`. Em plan o Claude pede aprovação a cada edição e a sandbox do
// Codex é de só leitura, sem exceção por caminho; este MCP roda fora dela, como o de SSH, e é a única porta de escrita. A ficha dona (`--staff`)
// vem da linha de comando montada pelo Claudio’s Club, nunca do modelo: ele só escolhe o arquivo, e o que não é a memória dessa ficha é recusado.
//
// Sem o SDK oficial de propósito (ver ftpMcp.ts): o protocolo usado é pequeno: initialize, ping, tools/list e tools/call.

export { MEMORIA_MCP_NAME };
export const MEMORIA_TOOLS = ['memoria_gravar', 'memoria_apagar'] as const;
/** A memória pessoal da pessoa da ficha (lida por todas as fichas dela; ver personalMemory.ts). Só o servidor do Club decide de quem é. */
export const PESSOAL_TOOLS = ['memoria_pessoal_ler', 'memoria_pessoal_incluir', 'memoria_pessoal_substituir'] as const;
const PESSOAL_WRITE_TOOLS: readonly string[] = ['memoria_pessoal_incluir', 'memoria_pessoal_substituir'];
type ToolName = (typeof MEMORIA_TOOLS)[number] | (typeof PESSOAL_TOOLS)[number];

const VERSION = '1.0.0';
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
// O teto de cada arquivo (índice: 60 linhas e 8 KB; detalhe: 16 KB) e a regra para memória que já passa dele estão em scripts/hooks/memory-cap.mjs,
// a mesma do aviso da ficha e do hook que cobre o Write/Edit do Claude.
/** Arquivos de detalhe na pasta `<id>.memory`. */
export const MEMORIA_MAX_FILES = 100;

const SAFE_ID = /^[a-z0-9-]{1,40}$/;
/** Nome do arquivo de detalhe: minúsculas e hífens, como a ficha manda (`<assunto>.md`). */
const TOPIC = /^[a-z0-9][a-z0-9-]{0,59}\.md$/;
/** Nomes que o Windows trata como dispositivo, com ou sem extensão. */
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/;
/** Caracteres de controle (tab e quebra de linha passam). */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export class MemoriaError extends Error {}

const sameFile = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

export interface MemoriaTarget {
  /** Caminho absoluto, já no formato canônico (o de `memoryFile`/`memoryDir`). */
  file: string;
  /** `true` = o índice (`<id>.memory.md`); `false` = um detalhe de `<id>.memory/`. */
  index: boolean;
}

/**
 * O arquivo que a chamada pede, SE for da memória da ficha `staffId`: o índice ou `<assunto>.md` direto na pasta `<id>.memory`. Qualquer outro
 * caminho (memória ou ficha de outra pessoa, `<id>.md`/`<id>.json`, subpasta, fora de `.myco/staff`, absoluto de fora, `..`) lança. Não olha o disco:
 * os links são conferidos em `assertPlain`.
 */
export function memoriaTarget(projectPath: string, staffId: string, arquivo: unknown): MemoriaTarget {
  if (!SAFE_ID.test(staffId)) throw new MemoriaError('ficha inválida');
  if (typeof arquivo !== 'string' || !arquivo.trim() || arquivo.length > 400 || CONTROL.test(arquivo)) throw new MemoriaError('informe o caminho do arquivo da sua memória');
  const index = path.resolve(memoryFile(projectPath, staffId));
  const dir = path.resolve(memoryDir(projectPath, staffId));
  const mine = `o seu índice (\`${path.relative(projectPath, index).replace(/\\/g, '/')}\`) ou \`${path.relative(projectPath, dir).replace(/\\/g, '/')}/<assunto>.md\` (minúsculas e hífens)`;
  // O `..` nem entra: um caminho que "volta" para a própria memória também é recusado, para a regra ser uma só e fácil de conferir.
  if (arquivo.split(/[\\/]/).includes('..')) throw new MemoriaError(`caminho com ".." não vale: só ${mine}`);
  // A barra invertida só separa pasta no Windows; no Linux `path.resolve` a trataria como parte do nome. O modelo escreve com as barras que quiser.
  const want = path.resolve(projectPath, arquivo.replace(/\\/g, '/'));
  if (sameFile(want, index)) return { file: index, index: true };
  const name = path.basename(want);
  if (sameFile(path.dirname(want), dir) && TOPIC.test(name) && !DEVICE.test(name)) return { file: path.join(dir, name), index: false };
  throw new MemoriaError(`só a memória da sua ficha pode ser gravada: ${mine}`);
}

/** Existe? O caminho, se existe, é arquivo comum (ou pasta comum): link e junção são recusados (não saem da pasta da memória). */
async function assertPlain(p: string, kind: 'file' | 'dir'): Promise<boolean> {
  const st = await fs.lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!st) return false;
  if (st.isSymbolicLink() || (kind === 'file' ? !st.isFile() : !st.isDirectory())) {
    throw new MemoriaError(`"${path.basename(p)}" não é ${kind === 'file' ? 'um arquivo' : 'uma pasta'} comum (link ou outro tipo): recuso`);
  }
  return true;
}

/** Como fica gravado: quebras LF, sem espaço no fim da linha nem no fim do texto, uma quebra final. */
function normalize(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\s+$/, '') + '\n';
}

export interface MemoriaMcpOptions {
  /** Pasta do projeto principal (onde ficam as fichas, também numa worktree). */
  projectPath: string;
  /** A ficha dona desta conversa. */
  staffId: string;
  /** A memória pessoal pela API do Club (ver `PessoalOptions`); sem ela, o MCP só cuida da memória da ficha. */
  pessoal?: PessoalOptions;
}

/** A memória pessoal: o endereço do Club (loopback), o projeto da conversa, se ela só lê e o token (`MYCO_TOKEN`, lido a cada chamada). */
export interface PessoalOptions {
  api: string;
  projectId: string;
  readOnly: boolean;
  token?: () => string | undefined;
  /** `fetch`; os testes trocam. */
  fetchImpl?: typeof fetch;
}

/** O que a rota da memória pessoal devolve (ver index.ts, `personal-memory`). */
interface PessoalReply {
  text: string;
  status: string;
  revision: string;
}

const PESSOAL_TIMEOUT_MS = 15_000;

function pessoalBase(api: string): string {
  let u: URL;
  try {
    u = new URL(api);
  } catch {
    throw new MemoriaError('endereço do Claudio’s Club inválido');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'http:' || !loopback || u.username || u.password) throw new MemoriaError('o endereço do Claudio’s Club tem de ser http em loopback (127.0.0.1)');
  return `${u.protocol}//${u.host}`;
}

/** Uma chamada à rota da memória pessoal (GET para ler, POST para incluir ou substituir). O erro dela volta com o status, nada muda do lado do Club. */
async function pessoalCall(p: PessoalOptions, method: 'GET' | 'POST', body?: unknown): Promise<PessoalReply> {
  // O token vem do ambiente da conversa (MYCO_TOKEN); quem injeta um (os testes) manda só o dele.
  const token = p.token ? p.token() : process.env.MYCO_TOKEN;
  if (!token) throw new MemoriaError('esta conversa não tem MYCO_TOKEN no ambiente do MCP: a memória pessoal não está disponível aqui');
  const url = `${pessoalBase(p.api)}/api/projects/${p.projectId}/personal-memory`;
  let res: Response;
  try {
    res = await (p.fetchImpl ?? fetch)(url, {
      method,
      headers: { 'x-myco': '1', 'x-myco-token': token, ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(PESSOAL_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    throw new MemoriaError('não consegui falar com o Claudio’s Club (ele está no ar?): nada foi gravado; tente de novo em instantes');
  }
  const raw = await res.text().catch(() => '');
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    // resposta que não é JSON: só o status vale
  }
  if (!res.ok) {
    const said = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string' ? (parsed as { error: string }).error : '';
    throw new MemoriaError(`${res.status}: ${(said || res.statusText || 'recusado pelo Claudio’s Club').slice(0, 600)}`);
  }
  return parsed as PessoalReply;
}

const pessoalTexto = (t: string) => (t.trim() ? t.trimEnd() : '(ainda vazia)');

export function createMemoriaMcp(opts: MemoriaMcpOptions) {
  const rel = (file: string) => path.relative(opts.projectPath, file).replace(/\\/g, '/');

  /** Lê a memória pessoal: a versão atual e a `revision` (a que a substituição manda de volta). */
  async function pessoalLer(): Promise<string> {
    const r = await pessoalCall(requirePessoal(), 'GET');
    return `revision: ${r.revision}\nstatus: ${r.status}\n\n${pessoalTexto(r.text)}`;
  }

  /** Soma o texto ao fim da memória pessoal (sem revisão: duas inclusões se somam). */
  async function pessoalIncluir(args: { texto?: unknown }): Promise<string> {
    const p = requirePessoal(true);
    if (typeof args.texto !== 'string' || !args.texto.trim()) throw new MemoriaError('informe o texto a incluir (`texto`, não vazio)');
    const r = await pessoalCall(p, 'POST', { op: 'append', text: args.texto });
    return `incluído na sua memória pessoal (status ${r.status}, revision ${r.revision})`;
  }

  /** Troca o texto inteiro da memória pessoal, desde que a `revisao` lida ainda seja a atual (senão, 409: leia de novo). */
  async function pessoalSubstituir(args: { conteudo?: unknown; revisao?: unknown }): Promise<string> {
    const p = requirePessoal(true);
    if (typeof args.conteudo !== 'string' || !args.conteudo.trim()) throw new MemoriaError('informe o texto inteiro (`conteudo`, não vazio)');
    if (typeof args.revisao !== 'string' || !args.revisao) throw new MemoriaError('informe a revisão que você leu (`revisao`, de memoria_pessoal_ler)');
    const r = await pessoalCall(p, 'POST', { op: 'replace', text: args.conteudo, revision: args.revisao });
    return `substituída a sua memória pessoal (status ${r.status}, revision ${r.revision})`;
  }

  /** A memória pessoal desta conversa; para gravar, a conversa de leitura (revisão) leva recusa. */
  function requirePessoal(write = false): PessoalOptions {
    if (!opts.pessoal) throw new MemoriaError('a memória pessoal não está ligada nesta conversa');
    if (write && opts.pessoal.readOnly) throw new MemoriaError('nesta conversa a memória pessoal é só para leitura');
    return opts.pessoal;
  }

  /** As ferramentas que esta conversa vê: as da memória da ficha, e as da pessoal se ela está ligada (sem as de gravar, se só lê). */
  const listed = () => [...TOOLS, ...(opts.pessoal ? PESSOAL_TOOL_DEFS.filter((t) => !opts.pessoal?.readOnly || !PESSOAL_WRITE_TOOLS.includes(t.name)) : [])];
  const toolNames = () => listed().map((t) => t.name);

  async function gravar(args: { arquivo?: unknown; conteudo?: unknown }): Promise<string> {
    const target = memoriaTarget(opts.projectPath, opts.staffId, args.arquivo);
    if (typeof args.conteudo !== 'string' || !args.conteudo.trim()) throw new MemoriaError('informe o conteúdo (texto, não vazio)');
    if (CONTROL.test(args.conteudo)) throw new MemoriaError('a memória aceita só texto (sem caracteres de controle)');
    const text = normalize(args.conteudo);
    const dir = path.dirname(target.file);
    // O índice mora em `.myco/staff`; o detalhe, na pasta da memória (que pode ainda não existir). Link num dos dois: recusado.
    const dirExists = target.index || (await assertPlain(dir, 'dir'));
    const exists = dirExists && (await assertPlain(target.file, 'file'));
    if (!target.index && dirExists && !exists && (await fs.readdir(dir)).length >= MEMORIA_MAX_FILES) {
      throw new MemoriaError(`a pasta da memória já tem ${MEMORIA_MAX_FILES} arquivos: apague os que ficaram velhos`);
    }
    // Teto: acima dele a gravação é recusada (o arquivo vai e volta por inteiro, então cada gravação gorda custa saída e pode apagar o que não foi lido).
    // Memória que já passa do teto aceita uma versão menor que a atual, para o funcionário reduzir em vez de ficar preso.
    const kind = target.index ? 'index' : 'detail';
    const size = memoryMeasure(text);
    const verdict = memoryJudge(kind, size, exists ? memoryMeasure(await fs.readFile(target.file, 'utf8')) : null);
    if (!verdict.ok) throw new MemoriaError(memoryRefusal(kind, size, { currentOver: verdict.currentOver, detailDir: rel(memoryDir(opts.projectPath, opts.staffId)) }));
    await writeAtomic(target.file, text);
    const still = verdict.over ? `; ainda passa do teto (${memoryLimitText(kind)}): resuma mais na próxima gravação` : '';
    return `gravado: ${rel(target.file)} (${size.lines} linhas, ${size.bytes} bytes${still})`;
  }

  async function apagar(args: { arquivo?: unknown }): Promise<string> {
    const target = memoriaTarget(opts.projectPath, opts.staffId, args.arquivo);
    if (target.index) throw new MemoriaError('o índice da memória não se apaga: reescreva-o com memoria_gravar');
    await assertPlain(path.dirname(target.file), 'dir');
    if (!(await assertPlain(target.file, 'file'))) throw new MemoriaError(`${rel(target.file)} não existe`);
    await fs.rm(target.file);
    return `apagado: ${rel(target.file)}`;
  }

  const handlers: Record<ToolName, (a: Record<string, unknown>) => Promise<string>> = {
    memoria_gravar: gravar,
    memoria_apagar: apagar,
    memoria_pessoal_ler: async () => pessoalLer(),
    memoria_pessoal_incluir: pessoalIncluir,
    memoria_pessoal_substituir: pessoalSubstituir,
  };

  async function callTool(name: ToolName, args: unknown): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: true }> {
    const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError && { isError: true as const }) });
    if (!args || typeof args !== 'object' || Array.isArray(args)) return text('argumentos inválidos: esperava um objeto', true);
    try {
      return text(await handlers[name](args as Record<string, unknown>));
    } catch (err) {
      // Erro nosso já vem em palavras; o resto, sem detalhe (pode ter caminho interno).
      return text(err instanceof MemoriaError ? err.message : 'falha inesperada ao gravar a memória', true);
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
          serverInfo: { name: MEMORIA_MCP_NAME, version: VERSION },
          instructions: 'Grava só a memória da sua própria ficha (o índice e os arquivos de detalhe). Nada de segredos nela. Qualquer outro arquivo é recusado.',
        });
      }
      case 'ping':
        return reply(m.id, {});
      case 'tools/list':
        return reply(m.id, { tools: listed() });
      case 'tools/call': {
        const name = m.params?.name;
        if (typeof name !== 'string' || !(toolNames() as readonly string[]).includes(name)) return fail(m.id, -32602, `ferramenta desconhecida: ${String(name).slice(0, 60)}`);
        return reply(m.id, await callTool(name as ToolName, m.params?.arguments));
      }
      default:
        return fail(m.id, -32601, `método não suportado: ${m.method.slice(0, 60)}`);
    }
  }

  return { handle, callTool };
}

/** As ferramentas da memória pessoal (só com `pessoal` ligado; ver `listed` em createMemoriaMcp). */
const PESSOAL_TOOL_DEFS = [
  {
    name: 'memoria_pessoal_ler',
    description:
      'Lê a sua memória pessoal: o que vale para você em todos os projetos (preferências do dono, aprendizado reaproveitável, o seu jeito de trabalhar). Devolve a versão (`revision`), que a substituição pede de volta. Não traz credencial, e nada do que é só deste projeto.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memoria_pessoal_incluir',
    description: `Soma um texto ao fim da sua memória pessoal (sem revisão: duas inclusões seguidas ou concorrentes se somam). Até ${PERSON_MEMORY_MAX_LINES} linhas e ${PERSON_MEMORY_MAX_BYTES / 1024} KB no total: acima disso é recusado (resuma com memoria_pessoal_substituir). Sem credencial (senha, chave, token): é recusado sem mostrar o valor.`,
    inputSchema: {
      type: 'object',
      properties: { texto: { type: 'string', description: 'O texto a somar ao fim (Markdown, curto).' } },
      required: ['texto'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'memoria_pessoal_substituir',
    description:
      'Troca o texto inteiro da sua memória pessoal (para resumir ou tirar o que não vale mais). Mande a `revision` que leu com memoria_pessoal_ler: se a memória mudou desde então, é recusado e você lê de novo. Mesmas regras de limite e de credencial de memoria_pessoal_incluir.',
    inputSchema: {
      type: 'object',
      properties: {
        conteudo: { type: 'string', description: 'O texto inteiro da memória pessoal (Markdown).' },
        revisao: { type: 'string', description: 'A `revision` que você leu (de memoria_pessoal_ler).' },
      },
      required: ['conteudo', 'revisao'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

export const TOOLS = [
  {
    name: 'memoria_gravar',
    description:
      `Grava (cria ou substitui por inteiro) um arquivo da SUA memória: o índice \`.myco/staff/<id>.memory.md\` ou um detalhe \`.myco/staff/<id>.memory/<assunto>.md\` (minúsculas e hífens), com os caminhos que a seção Memória da sua ficha mostra. É a única escrita permitida em plan; qualquer outro arquivo é recusado. Mande o arquivo inteiro (leia antes, para não perder o que vale). Curto, sem segredos. Teto: índice de ${memoryLimitText('index')}, detalhe de ${memoryLimitText('detail')}; acima disso a gravação é recusada (resuma), exceto uma versão menor que a atual quando ela já passa do teto.`,
    inputSchema: {
      type: 'object',
      properties: {
        arquivo: { type: 'string', description: 'Caminho do arquivo da sua memória (relativo à pasta do projeto, ou absoluto), sem "..".' },
        conteudo: { type: 'string', description: 'O texto inteiro do arquivo (Markdown).' },
      },
      required: ['arquivo', 'conteudo'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'memoria_apagar',
    description: 'Apaga um arquivo de detalhe da SUA memória (`.myco/staff/<id>.memory/<assunto>.md`) que ficou velho. O índice não se apaga (reescreva-o com memoria_gravar).',
    inputSchema: {
      type: 'object',
      properties: { arquivo: { type: 'string', description: 'Caminho do detalhe a apagar (relativo à pasta do projeto, ou absoluto), sem "..".' } },
      required: ['arquivo'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

/** Lê `--chave valor` dos argumentos. */
function argOf(argv: string[], key: string): string | undefined {
  const i = argv.indexOf(key);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Sobe o MCP no stdin/stdout (uma mensagem JSON por linha). Log só no stderr. */
export async function runMemoriaMcpStdio(argv: string[], input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const projectPath = argOf(argv, '--project');
  const staffId = argOf(argv, '--staff');
  if (!projectPath || !path.isAbsolute(projectPath) || !staffId || !SAFE_ID.test(staffId)) throw new Error('uso: --project <pasta absoluta> --staff <id>');
  // A memória pessoal entra só com o endereço do Club e o id do projeto (o token vem do ambiente: MYCO_TOKEN).
  const api = argOf(argv, '--api');
  const projectId = argOf(argv, '--projeto');
  const pessoal = api && projectId ? { api, projectId, readOnly: argv.includes('--somente-leitura') } : undefined;
  const server = createMemoriaMcp({ projectPath, staffId, pessoal });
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
    // Uma de cada vez: duas gravações do mesmo arquivo não se atropelam, e a resposta sai na ordem dos pedidos.
    try {
      write(await server.handle(msg));
    } catch (err) {
      process.stderr.write(`[myco-memoria] ${err instanceof Error ? err.name : 'erro'}\n`);
      const id = (msg as { id?: unknown })?.id;
      if (id !== undefined) write({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } });
    }
  }
}

// ---- como o funcionário sobe este MCP ----

/** Pacote gerado pelo build (scripts/bundle.ts); sem ele (dev), o .ts pelo tsx. */
export const MEMORIA_MCP_BUNDLE = path.join(ROOT, 'dist', 'memoria-mcp.mjs');
export const MEMORIA_MCP_ENTRY = path.join(ROOT, 'server', 'memoria-mcp.ts');

/** node + o que rodar: o pacote quando o servidor roda empacotado e ele existe; senão o .ts com o tsx. */
export function memoriaMcpCommand(bundled = !import.meta.url.endsWith('.ts')): { command: string; args: string[] } {
  if (bundled && existsSync(MEMORIA_MCP_BUNDLE)) return { command: process.execPath, args: [MEMORIA_MCP_BUNDLE] };
  const tsx = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
  return { command: process.execPath, args: ['--import', tsx, MEMORIA_MCP_ENTRY] };
}

/**
 * O servidor que a conversa sobe: o projeto e a ficha dona, e (com `pessoal`) o endereço do Club, o id do projeto e se só lê. Nenhum segredo:
 * o token da conversa não entra nos argumentos (vai no ambiente, MYCO_TOKEN).
 */
export function memoriaMcpServer(o: { projectPath: string; staffId: string; pessoal?: { api: string; projectId: string; readOnly: boolean } }, bundled?: boolean): { command: string; args: string[] } {
  const { command, args } = memoriaMcpCommand(bundled);
  const pessoal = o.pessoal ? ['--api', o.pessoal.api, '--projeto', o.pessoal.projectId, ...(o.pessoal.readOnly ? ['--somente-leitura'] : [])] : [];
  // A pessoal vai antes: o projeto e a ficha ficam por último, como sempre.
  return { command, args: [...args, ...pessoal, '--project', o.projectPath, '--staff', o.staffId] };
}
