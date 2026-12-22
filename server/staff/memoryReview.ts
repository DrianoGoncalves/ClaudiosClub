import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Task } from '../../shared/model';
import { isClosed } from '../../shared/model';
import { MEMORY_DETAIL_MAX_BYTES, MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES, memoryLimitText, memoryMeasure } from '../../scripts/hooks/memory-cap.mjs';
import { findSecrets } from '../chat/secrets';
import { PERSON_MEMORY_MAX_BYTES, PERSON_MEMORY_MAX_LINES, readPersonMemory } from './personalMemory';
import { memoryDir, memoryFile } from './store';

// Avaliador da memória (fase 1, sem IA): aponta o que vale revisar na memória da ficha (o índice e os detalhes) e na pessoal. Só sugere: não grava,
// não apaga e não mostra o valor de um segredo. A leitura é sob demanda (a rota `memory-review`); não entra em polling nem em rotina.
// A função de checagem (`reviewMemory`) é pura: recebe os textos e o contexto (ids e arquivos que existem) e devolve as sugestões.

/** Dias fechada (tarefa ou follow-up) até a citação virar referência velha. */
export const REVIEW_CLOSED_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A partir de quanto do teto o aviso já é "perto". */
const NEAR_LIMIT = 0.8;
const RANK = { alta: 0, media: 1, baixa: 2 } as const;

export type ReviewTipo = 'limite' | 'segredo' | 'referencia' | 'orfao' | 'git';
export type ReviewGravidade = 'alta' | 'media' | 'baixa';

export interface MemorySuggestion {
  /** Como a memória aparece: `.myco/staff/<id>.memory.md`, `.myco/staff/<id>.memory/<assunto>.md` ou `memória pessoal`. */
  arquivo: string;
  /** Linha do achado; null quando é o arquivo inteiro (limite, detalhe órfão). */
  linha: number | null;
  tipo: ReviewTipo;
  gravidade: ReviewGravidade;
  /** Uma frase em linguagem leiga: o porquê. Nunca traz o valor de um segredo. */
  motivo: string;
}

/** Um texto a conferir. `teto` é só para a mensagem; `nome` vale para o detalhe (`assunto.md`). */
export interface ReviewSource {
  origem: 'indice' | 'detalhe' | 'pessoal';
  arquivo: string;
  texto: string;
  maxLinhas: number;
  maxBytes: number;
  teto: string;
  nome?: string;
}

/**
 * O que existe no projeto: `refs` tem os ids de tarefa (`t-`) e de follow-up (`f-`) que existem, com o dia em que fecharam (ISO) ou null se
 * estão abertos (id fora do mapa = não existe); `arquivos` tem os caminhos citados que existem (com barra, relativos à raiz). `staffId` é a
 * ficha dona: um `<ficha>.memory/<assunto>.md` de outra ficha não é conferido aqui.
 */
export interface ReviewContext {
  agora: Date;
  refs: ReadonlyMap<string, string | null>;
  arquivos: ReadonlySet<string>;
  staffId: string;
}

// Ids que o Club gera: `t-` e `f-` mais 6 hex.
const REF_ID = /(?<![\w-])[tf]-[0-9a-f]{6}(?![\w-])/g;
// Detalhe citado pelo nome: `<ficha>.memory/<assunto>.md`, com ou sem `.myco/staff/` na frente.
const DETAIL_REF = /(?<![\w./\\-])(?:\.myco[\/\\]staff[\/\\])?([a-z0-9][a-z0-9-]*)\.memory[\/\\]([a-z0-9][a-z0-9-]*\.md)(?![\w-])/g;
// Caminho com barra e extensão de código ou texto, relativo à raiz do projeto.
const PATH_REF = /(?<![\w.\/\\:-])((?:\.{0,2}[\w-]+[\/\\])+[\w-]*(?:\.[\w-]+)*\.(?:tsx?|mjs|cjs|jsx?|json|md|css|html|ps1|ya?ml|sh|txt|sql))(?![\w\/\\-])/g;
// Hash de commit: 7 a 40 hex com algum dígito e alguma letra a-f (palavra só de letras ou número só não entra).
const HASH = /(?<![\w-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w-])/g;
const DETAIL_NAME = /^[a-z0-9][a-z0-9-]*\.md$/;

const normalizePath = (raw: string): string => {
  const p = raw.replace(/\\/g, '/');
  return p.split('/').includes('..') ? '' : p;
};

/** Os caminhos de arquivo que um texto cita (sem `..`, sem URL). É isto que a rota confere no disco. */
export function citedPaths(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    for (const m of line.matchAll(PATH_REF)) {
      const p = normalizePath(m[1] ?? '');
      if (p) out.add(p);
    }
  }
  return [...out];
}

/** Dia em que uma tarefa fechou (pronta ou cancelada), ou null se está aberta. */
export function closedAtOf(t: Pick<Task, 'status' | 'updatedAt' | 'cancelledAt' | 'history'>): string | null {
  if (!isClosed(t)) return null;
  if (t.status === 'cancelled' && t.cancelledAt) return t.cancelledAt;
  const last = [...t.history].reverse().find((h) => h.status === t.status);
  return last?.at ?? t.updatedAt;
}

/** Os ids que o contexto conhece: cada tarefa e cada follow-up do quadro, com o dia em que fecharam (ver `closedAtOf`). */
export function refsOf(tasks: readonly Pick<Task, 'id' | 'status' | 'updatedAt' | 'cancelledAt' | 'history' | 'followUps'>[]): Map<string, string | null> {
  const refs = new Map<string, string | null>();
  for (const t of tasks) {
    refs.set(t.id, closedAtOf(t));
    for (const f of t.followUps ?? []) refs.set(f.id, f.status === 'resolved' ? (f.resolvedAt ?? f.at) : null);
  }
  return refs;
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;

function limiteOf(s: ReviewSource): MemorySuggestion[] {
  const m = memoryMeasure(s.texto);
  const acima = m.lines > s.maxLinhas || m.bytes > s.maxBytes;
  const perto = m.lines >= s.maxLinhas * NEAR_LIMIT || m.bytes >= s.maxBytes * NEAR_LIMIT;
  if (!acima && !perto) return [];
  const tam = `${m.lines} linhas, ${(m.bytes / 1024).toFixed(1)} KB`;
  const motivo = acima
    ? `Passa do teto (${tam}; o teto é ${s.teto}): a próxima gravação maior é recusada. Resuma o que já não vale.`
    : `Perto do teto (${tam}; o teto é ${s.teto}): logo não cabe mais gravar. Resuma antes.`;
  return [{ arquivo: s.arquivo, linha: null, tipo: 'limite', gravidade: acima ? 'media' : 'baixa', motivo }];
}

type Achado = ReturnType<typeof findSecrets>[number];

/** Cada linha com o número dela e o índice em que começa no texto (para casar com os trechos de `findSecrets`). */
function eachLine(texto: string, fn: (line: string, linha: number, offset: number) => void): void {
  let offset = 0;
  texto.split('\n').forEach((line, i) => {
    fn(line, i + 1, offset);
    offset += line.length + 1;
  });
}

/**
 * O casamento cai dentro de um trecho que `findSecrets` já marcou como segredo? Então não sai na resposta: nem o valor, nem um pedaço dele
 * (o aviso de segredo já aponta a linha). Vale para hash em hex (senha gerada com `openssl rand -hex`) e para id ou caminho.
 */
const dentroDeSegredo = (achados: readonly Achado[], start: number, end: number): boolean => achados.some((f) => start < f.index + f.length && end > f.index);

function segredosOf(s: ReviewSource, achados: readonly Achado[]): MemorySuggestion[] {
  return achados.map((f) => ({
    arquivo: s.arquivo,
    linha: lineOf(s.texto, f.index),
    tipo: 'segredo',
    gravidade: 'alta',
    motivo: `Parece uma credencial (${f.label}) escrita na memória. Credencial não fica aqui (a memória vai ao prompt e pode ir ao git): tire e guarde no cofre do Club. Este aviso não mostra o valor.`,
  }));
}

/** Hash de commit solto. O motivo não repete o hash: um hash que é senha não pode sair na resposta. */
function hashesOf(s: ReviewSource, achados: readonly Achado[]): MemorySuggestion[] {
  const out: MemorySuggestion[] = [];
  eachLine(s.texto, (line, linha, offset) => {
    for (const m of line.matchAll(HASH)) {
      const start = offset + (m.index ?? 0);
      if (dentroDeSegredo(achados, start, start + m[0].length)) continue;
      out.push({
        arquivo: s.arquivo,
        linha,
        tipo: 'git',
        gravidade: 'baixa',
        motivo: 'Tem um hash de commit nesta linha: o git já guarda isso. Escreva o assunto ou a tarefa e tire o hash.',
      });
    }
  });
  return out;
}

/** Referências mortas numa linha: id de tarefa ou follow-up, detalhe e arquivo do projeto. A memória pessoal não entra (vale em vários projetos). */
function referenciasOf(s: ReviewSource, ctx: ReviewContext, details: ReadonlySet<string>, achados: readonly Achado[]): MemorySuggestion[] {
  const out: MemorySuggestion[] = [];
  const ref = (linha: number, motivo: string): MemorySuggestion => ({ arquivo: s.arquivo, linha, tipo: 'referencia', gravidade: 'media', motivo });
  eachLine(s.texto, (line, linha, offset) => {
    const vistos = new Set<string>();
    for (const m of line.matchAll(REF_ID)) {
      const id = m[0];
      const start = offset + (m.index ?? 0);
      if (dentroDeSegredo(achados, start, start + id.length)) continue;
      if (vistos.has(id)) continue;
      vistos.add(id);
      const tarefa = id.startsWith('t-');
      const quem = tarefa ? 'a tarefa' : 'o follow-up';
      if (!ctx.refs.has(id)) {
        out.push(ref(linha, `Cita ${quem} ${id}, que não existe no quadro deste projeto: a citação está velha ou é de outro projeto. Tire, ou troque pelo assunto.`));
        continue;
      }
      const closed = ctx.refs.get(id);
      const dias = closed ? (ctx.agora.getTime() - Date.parse(closed)) / DAY_MS : 0;
      if (closed && dias > REVIEW_CLOSED_DAYS) {
        out.push(ref(linha, `Cita ${quem} ${id}, ${tarefa ? 'fechada' : 'fechado'} há ${Math.floor(dias)} dias: o que ela tinha a dizer já deve estar no código ou ficou velho.`));
      }
    }
    for (const m of line.matchAll(DETAIL_REF)) {
      const start = offset + (m.index ?? 0);
      if (dentroDeSegredo(achados, start, start + m[0].length)) continue;
      if (m[1] !== ctx.staffId) continue;
      const nome = m[2] ?? '';
      if (!details.has(nome)) out.push(ref(linha, `Cita o detalhe ${nome}, que não existe na pasta da memória: a referência está velha.`));
    }
    for (const m of line.matchAll(PATH_REF)) {
      const start = offset + (m.index ?? 0);
      if (dentroDeSegredo(achados, start, start + m[0].length)) continue;
      const p = normalizePath(m[1] ?? '');
      if (p && !ctx.arquivos.has(p)) out.push(ref(linha, `Cita o arquivo ${p}, que não existe no projeto: a referência está velha.`));
    }
  });
  return out;
}

const citesName = (indice: string, nome: string): boolean => new RegExp(`(?<![\\w-])${nome.replace(/\./g, '\\.')}(?![\\w-])`).test(indice);

/**
 * As sugestões dos quatro sinais, sobre os textos e o contexto. Pura: nada de disco nem de rede. Ordenadas por gravidade (segredo primeiro).
 * Memória pessoal: teto, segredo e hash; sem checagem de referência (ela vale em outros projetos, e o id pode ser de outro).
 */
export function reviewMemory(sources: readonly ReviewSource[], ctx: ReviewContext): MemorySuggestion[] {
  const out: MemorySuggestion[] = [];
  const details = new Set(sources.filter((s) => s.origem === 'detalhe').map((s) => s.nome ?? s.arquivo));
  const indice = sources.find((s) => s.origem === 'indice')?.texto ?? '';
  for (const s of sources) {
    const achados = findSecrets(s.texto);
    out.push(...limiteOf(s), ...segredosOf(s, achados), ...hashesOf(s, achados));
    if (s.origem !== 'pessoal') out.push(...referenciasOf(s, ctx, details, achados));
  }
  for (const s of sources) {
    if (s.origem === 'detalhe' && s.nome && !citesName(indice, s.nome)) {
      out.push({
        arquivo: s.arquivo,
        linha: null,
        tipo: 'orfao',
        gravidade: 'baixa',
        motivo: `O detalhe ${s.nome} não é citado no índice: ninguém o acha ao ler só o índice. Cite-o numa linha, ou apague-o se não vale mais.`,
      });
    }
  }
  return out.sort((a, b) => RANK[a.gravidade] - RANK[b.gravidade]);
}

export interface MemoryReviewInput {
  /** A pasta principal do projeto (onde ficam `.myco/staff` e os arquivos citados). */
  projectPath: string;
  staffId: string;
  /** Todas as tarefas do quadro (`readTasks`): as fechadas também contam, para a referência velha. */
  tasks: readonly Task[];
  /** A pessoa da ficha (a memória pessoal entra se ela existe); null = ficha sem pessoa. */
  personId: string | null;
  agora?: Date;
}

const readOptional = (file: string): Promise<string> => fs.readFile(file, 'utf8').catch(() => '');

/** O índice e os detalhes da ficha. Link ou pasta na pasta da memória é deixado de fora (não é memória comum). */
async function projectSources(projectPath: string, staffId: string): Promise<ReviewSource[]> {
  const rel = (file: string) => path.relative(projectPath, file).replace(/\\/g, '/');
  const indice = memoryFile(projectPath, staffId);
  const sources: ReviewSource[] = [
    { origem: 'indice', arquivo: rel(indice), texto: await readOptional(indice), maxLinhas: MEMORY_INDEX_MAX_LINES, maxBytes: MEMORY_INDEX_MAX_BYTES, teto: memoryLimitText('index') },
  ];
  const dir = memoryDir(projectPath, staffId);
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => DETAIL_NAME.test(n)).sort();
  for (const nome of names) {
    const file = path.join(dir, nome);
    const st = await fs.lstat(file).catch(() => null);
    if (!st?.isFile()) continue;
    sources.push({ origem: 'detalhe', arquivo: rel(file), nome, texto: await readOptional(file), maxLinhas: Infinity, maxBytes: MEMORY_DETAIL_MAX_BYTES, teto: memoryLimitText('detail') });
  }
  return sources;
}

/** Os caminhos citados que existem na pasta do projeto (um `access` por caminho). */
async function existingPaths(projectPath: string, sources: readonly ReviewSource[]): Promise<Set<string>> {
  const out = new Set<string>();
  const cited = new Set(sources.filter((s) => s.origem !== 'pessoal').flatMap((s) => citedPaths(s.texto)));
  for (const p of cited) {
    if (await fs.access(path.join(projectPath, p)).then(() => true, () => false)) out.add(p);
  }
  return out;
}

/**
 * As sugestões da memória de uma ficha (índice, detalhes e a pessoal da pessoa dela). Só lê: nenhum arquivo é gravado, apagado nem mudado.
 * A ficha vem do chamador; o motor (Claude ou Codex) não muda o que se lê aqui, porque a memória fica no mesmo lugar para os dois.
 */
export async function memoryReviewOf(o: MemoryReviewInput): Promise<MemorySuggestion[]> {
  const sources = await projectSources(o.projectPath, o.staffId);
  if (o.personId) {
    const pessoal = await readPersonMemory(o.personId);
    sources.push({
      origem: 'pessoal',
      arquivo: 'memória pessoal',
      texto: pessoal.text,
      maxLinhas: PERSON_MEMORY_MAX_LINES,
      maxBytes: PERSON_MEMORY_MAX_BYTES,
      teto: `${PERSON_MEMORY_MAX_LINES} linhas e ${PERSON_MEMORY_MAX_BYTES / 1024} KB`,
    });
  }
  const arquivos = await existingPaths(o.projectPath, sources);
  return reviewMemory(sources, { agora: o.agora ?? new Date(), refs: refsOf(o.tasks), arquivos, staffId: o.staffId });
}

/**
 * Quem lê as sugestões: a própria ficha (o token da conversa dela, no projeto dela) e o Claudio’s Club (a tela, `fromBrowser`). Nada mais.
 * Devolve o motivo da recusa, ou null.
 */
export function memoryReviewAccessError(caller: { staffId?: string | null; projectId: string } | null, fromBrowser: boolean, projectId: string, staffId: string): string | null {
  if (fromBrowser) return null;
  if (!caller || caller.staffId !== staffId || caller.projectId !== projectId) return 'as sugestões de memória são só da própria ficha (o token da conversa dela) ou do Claudio’s Club';
  return null;
}
