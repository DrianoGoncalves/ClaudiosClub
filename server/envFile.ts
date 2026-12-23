import { promises as fs } from 'node:fs';
import { writeAtomic } from './atomicWrite';
import { cleanRel, isEnvFileRel, MAX_FILE_BYTES, ProjectFileError, resolveProjectFile } from './projectFiles';

// Cofre do .env (aba de arquivos): o dono vê os NOMES das variáveis; o valor de UMA variável vai ao navegador só quando ele clica Revelar; gravar troca UMA
// variável e o resto do arquivo fica como estava (comentários, ordem, fim de linha, aspas, valor em várias linhas, BOM). Só o navegador pareado (`fromBrowser`).
// Nenhum valor sai em erro, em log ou em resposta que não seja a do revelar. Arquivo fora do escopo (`isEnvFileRel`) não entra: segredo segue bloqueado.
// Leitura e gravação seguem o dotenv do Node (medido com util.parseEnv): em aspa dupla só `\n` vira quebra, a aspa fecha na primeira ocorrência, e o valor que não cabe sem mudar essa leitura dá 422.
// ponytail: o espelho é do Node 22; o pacote `dotenv` do npm lê `\r` e `\"` de outro jeito, se o app usar esse pacote.

export const MAX_VALUE_BYTES = 64 * 1024;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const ASSIGN = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/;

type Quote = '"' | "'" | '`';

/** Uma linha do arquivo, com a sua quebra de linha (`\n` ou `\r\n`; vazia na última, se o arquivo não termina com quebra). */
interface Line {
  body: string;
  eol: string;
}

/** Uma atribuição: as linhas `start..end` (mais de uma se o valor tem aspas que atravessam linhas) e o que vem depois do valor (comentário). */
interface Assign {
  name: string;
  start: number;
  end: number;
  quote: Quote | null;
  value: string;
  head: string;
  tail: string;
}

interface Parsed {
  bom: string;
  lines: Line[];
  vars: Assign[];
}

export interface EnvVarInfo {
  name: string;
  line: number;
  state: 'definida' | 'vazia';
  /** Quantas vezes o nome aparece; o estado e a linha são os da última (é a que vale). */
  ocorrencias: number;
}

export interface EnvRouteOptions {
  log?: (line: string) => void;
  /** Id do projeto, para o registro (a pasta não vai ao log). */
  projeto: string;
}

const forbidden = (message: string) => new ProjectFileError(403, message);

function requireBrowser(fromBrowser: boolean): void {
  if (!fromBrowser) throw forbidden('o cofre do .env só abre pelo Claudio’s Club (a tela)');
}

function splitLines(text: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      out.push({ body: text.slice(start), eol: '' });
      break;
    }
    const crlf = nl > start && text[nl - 1] === '\r';
    out.push({ body: text.slice(start, crlf ? nl - 1 : nl), eol: crlf ? '\r\n' : '\n' });
    start = nl + 1;
  }
  return out;
}

const joinLines = (lines: Line[]): string => lines.map((l) => l.body + l.eol).join('');

/** Posição do fechamento da aspa (`-1` se ainda não fechou). Como no dotenv do Node, não há escape: fecha na primeira ocorrência. */
const closeAt = (s: string, q: Quote): number => s.indexOf(q);

/** Como no dotenv do Node: só `\n` vira quebra; `\\`, `\"` e `\r` ficam como estão. */
const unescapeDouble = (s: string): string => s.replace(/\\n/g, '\n');

function parseEnv(text: string): Parsed {
  const bom = text.startsWith('﻿') ? '﻿' : '';
  const lines = splitLines(text.slice(bom.length));
  const vars: Assign[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = ASSIGN.exec(lines[i]!.body);
    if (!m) continue;
    const head = m[1]!;
    const name = m[2]!;
    const r = m[3]!.replace(/^\s+/, '');
    const q = r[0] === '"' || r[0] === "'" || r[0] === '`' ? (r[0] as Quote) : null;
    if (q) {
      let acc = r.slice(1);
      let end = i;
      let close = closeAt(acc, q);
      while (close < 0) {
        end++;
        // Erro sem o conteúdo: só a linha onde a aspa abriu.
        if (end >= lines.length) throw new ProjectFileError(422, `aspa sem fechar na linha ${i + 1}`);
        acc += `\n${lines[end]!.body}`;
        close = closeAt(acc, q);
      }
      const raw = acc.slice(0, close);
      vars.push({ name, start: i, end, quote: q, value: q === '"' ? unescapeDouble(raw) : raw, head, tail: acc.slice(close + 1) });
      i = end;
    } else {
      // Sem aspas: o valor vai até um comentário (`#` depois de espaço, ou logo no começo).
      const hash = r.search(/(^|\s)#/);
      const value = (hash < 0 ? r : r.slice(0, hash)).trim();
      vars.push({ name, start: i, end: i, quote: null, value, head, tail: hash < 0 ? '' : r.slice(hash) });
    }
  }
  return { bom, lines, vars };
}

/** O que o leitor do cofre devolve para uma linha `NAME=…` (o mesmo `parseEnv` do revelar). */
const readBack = (line: string): string | undefined => parseEnv(line).vars[0]?.value;

/**
 * O valor como vai na linha: tenta o estilo da linha original e depois os outros; fica o primeiro que o leitor devolve igual.
 * Retorno de carro não se guarda (o dotenv do Node o perde); se nenhum formato serve, 422 (o arquivo não muda).
 */
function encodeValue(name: string, value: string, orig: Quote | null): string {
  if (value.includes('\r')) throw new ProjectFileError(422, 'valor com retorno de carro: o dotenv não guarda');
  const dq = `"${value.replace(/\n/g, '\\n')}"`;
  const sq = `'${value}'`;
  const bq = `\`${value}\``;
  const plain = /[\s"'`#\\]/.test(value) ? null : value;
  const order = orig === "'" ? [sq, dq, bq] : orig === '`' ? [bq, dq, sq] : orig === null ? [plain, dq, sq, bq] : [dq, sq, bq];
  for (const enc of order) if (enc !== null && readBack(`${name}=${enc}`) === value) return enc;
  throw new ProjectFileError(422, 'valor não cabe num formato de .env sem mudar o que o app lê (aspa simples, dupla e crase juntas)');
}

function envVars(p: Parsed): EnvVarInfo[] {
  const byName = new Map<string, Assign[]>();
  for (const v of p.vars) byName.set(v.name, [...(byName.get(v.name) ?? []), v]);
  return [...byName.values()]
    .map((hits) => {
      const last = hits.at(-1)!;
      return { name: last.name, line: last.start + 1, state: last.value === '' ? 'vazia' : 'definida', ocorrencias: hits.length } as EnvVarInfo;
    })
    .sort((a, b) => a.line - b.line);
}

/** Troca a última ocorrência (a que vale) ou, sem ela, acrescenta no fim. Demais linhas ficam como estão. */
function setVar(p: Parsed, name: string, value: string): Line[] {
  const lines = p.lines.map((l) => ({ ...l }));
  const last = p.vars.filter((v) => v.name === name).at(-1);
  if (last) {
    const eol = lines[last.end]!.eol;
    lines.splice(last.start, last.end - last.start + 1, { body: last.head + name + '=' + encodeValue(name, value, last.quote) + last.tail, eol });
    return lines;
  }
  const eolDefault = lines.find((l) => l.eol)?.eol ?? '\n';
  const endsNl = lines.length === 0 || lines.at(-1)!.eol !== '';
  if (!endsNl) lines[lines.length - 1] = { ...lines.at(-1)!, eol: eolDefault };
  lines.push({ body: name + '=' + encodeValue(name, value, null), eol: endsNl ? eolDefault : '' });
  return lines;
}

/** Apaga todas as ocorrências do nome. O comentário que estava na mesma linha sobra como linha própria. */
function deleteVar(p: Parsed, name: string): Line[] {
  const lines = p.lines.map((l) => ({ ...l }));
  for (const v of p.vars.filter((x) => x.name === name).reverse()) {
    const endEol = lines[v.end]!.eol;
    const atEnd = v.end === lines.length - 1;
    const keep = v.tail.trim() ? [{ body: v.tail.trimStart(), eol: endEol }] : [];
    lines.splice(v.start, v.end - v.start + 1, ...keep);
    // Apagar a última linha sem quebra deixa a anterior sem quebra também.
    if (!keep.length && atEnd && endEol === '' && v.start > 0) lines[v.start - 1] = { ...lines[v.start - 1]!, eol: '' };
  }
  return lines;
}

/** Lê o `.env` do projeto: caminho do escopo (lexical e real), tamanho, e o texto (BOM mantido). Não lê outro arquivo. */
async function openEnv(root: string, rawPath: string): Promise<{ abs: string; rel: string; text: string; mtimeMs: number; mode: number }> {
  const rel = cleanRel(rawPath);
  if (!isEnvFileRel(rel)) throw forbidden('o cofre só abre arquivo .env do projeto');
  const { abs, realRel, size } = await resolveProjectFile(root, rel);
  if (!isEnvFileRel(realRel)) throw forbidden('o link aponta para um arquivo que não é .env');
  if (size > MAX_FILE_BYTES) throw new ProjectFileError(413, 'arquivo grande demais (máx. 1 MB)');
  const st = await fs.stat(abs);
  const bytes = await fs.readFile(abs);
  if (bytes.length > MAX_FILE_BYTES) throw new ProjectFileError(413, 'arquivo grande demais (máx. 1 MB)');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ProjectFileError(415, 'arquivo não é texto UTF-8');
  }
  return { abs, rel, text, mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
}

const badName = () => new ProjectFileError(400, 'nome de variável inválido: letras, números, _ e ponto, começando por letra ou _');

function parseNameBody(body: unknown): { path: string; name: string } {
  if (!body || typeof body !== 'object') throw new ProjectFileError(400, 'corpo inválido');
  const b = body as Record<string, unknown>;
  if (typeof b.path !== 'string') throw new ProjectFileError(400, 'path precisa ser texto');
  if (typeof b.name !== 'string' || !NAME_RE.test(b.name)) throw badName();
  return { path: b.path, name: b.name };
}

export interface EnvWriteInput {
  path: string;
  name: string;
  op: 'set' | 'delete';
  value: string;
  baseMtimeMs: number;
}

/** Valida o corpo do POST de gravação antes de tocar no arquivo. Nome e valor nunca voltam na mensagem de erro. */
export function parseEnvWriteBody(body: unknown): EnvWriteInput {
  if (!body || typeof body !== 'object') throw new ProjectFileError(400, 'corpo inválido');
  const b = body as Record<string, unknown>;
  if (typeof b.path !== 'string') throw new ProjectFileError(400, 'path precisa ser texto');
  if (typeof b.name !== 'string' || !NAME_RE.test(b.name)) throw badName();
  if (b.op !== 'set' && b.op !== 'delete') throw new ProjectFileError(400, 'op precisa ser "set" ou "delete"');
  if (typeof b.baseMtimeMs !== 'number' || !Number.isFinite(b.baseMtimeMs)) throw new ProjectFileError(400, 'baseMtimeMs precisa ser número');
  if (b.op === 'delete') {
    if (b.value !== undefined) throw new ProjectFileError(400, 'delete não leva value');
    return { path: b.path, name: b.name, op: 'delete', value: '', baseMtimeMs: b.baseMtimeMs };
  }
  if (typeof b.value !== 'string') throw new ProjectFileError(400, 'value precisa ser texto');
  if (Buffer.byteLength(b.value, 'utf8') > MAX_VALUE_BYTES) throw new ProjectFileError(413, 'valor grande demais (máx. 64 KB)');
  if (b.value.includes('\0')) throw new ProjectFileError(400, 'valor com caractere inválido');
  return { path: b.path, name: b.name, op: 'set', value: b.value, baseMtimeMs: b.baseMtimeMs };
}

/** GET: os nomes, linha e estado. Nenhum valor. */
export async function listEnvRoute(req: { fromBrowser: boolean; path: string; projectDir: string | null }): Promise<{ path: string; mtimeMs: number; vars: EnvVarInfo[] } | null> {
  requireBrowser(req.fromBrowser);
  if (!req.projectDir) return null;
  if (!req.path) throw new ProjectFileError(400, 'informe o arquivo');
  const f = await openEnv(req.projectDir, req.path);
  return { path: f.rel, mtimeMs: f.mtimeMs, vars: envVars(parseEnv(f.text)) };
}

/** Linha do registro: data e hora ISO, projeto, ação, nome e arquivo. Nunca o valor. */
const auditLine = (o: EnvRouteOptions, acao: string, name: string, rel: string): string =>
  `${new Date().toISOString()} [env] ${acao} ${name} em ${rel} (projeto ${o.projeto})`;

const conflict = (mtimeMs: number) => new ProjectFileError(409, 'o arquivo mudou no disco desde que foi aberto', { mtimeMs });

/** POST reveal: o valor de UMA variável (a última ocorrência). Log só com o nome. */
export async function revealEnvRoute(req: { fromBrowser: boolean; body: unknown; projectDir: string | null }, o: EnvRouteOptions): Promise<{ name: string; value: string } | null> {
  requireBrowser(req.fromBrowser);
  const input = parseNameBody(req.body);
  if (!req.projectDir) return null;
  const f = await openEnv(req.projectDir, input.path);
  const hit = parseEnv(f.text).vars.filter((v) => v.name === input.name).at(-1);
  if (!hit) throw new ProjectFileError(404, `"${input.name}" não existe em ${f.rel}`);
  o.log?.(auditLine(o, 'revelou', input.name, f.rel));
  return { name: input.name, value: hit.value };
}

/** POST write: define, cria ou apaga UMA variável. Conflito de mtime dá 409; o resto do arquivo não muda. */
export async function writeEnvRoute(req: { fromBrowser: boolean; body: unknown; projectDir: string | null }, o: EnvRouteOptions): Promise<{ path: string; name: string; op: 'set' | 'delete'; mtimeMs: number } | null> {
  requireBrowser(req.fromBrowser);
  const input = parseEnvWriteBody(req.body);
  if (!req.projectDir) return null;
  const f = await openEnv(req.projectDir, input.path);
  if (f.mtimeMs !== input.baseMtimeMs) throw conflict(f.mtimeMs);
  const parsed = parseEnv(f.text);
  if (input.op === 'delete' && !parsed.vars.some((v) => v.name === input.name)) throw new ProjectFileError(404, `"${input.name}" não existe em ${f.rel}`);
  const lines = input.op === 'set' ? setVar(parsed, input.name, input.value) : deleteVar(parsed, input.name);
  // Entre a leitura acima e a troca, outra escrita (editor, outro processo) pode ter mudado o arquivo: confere de novo na fila, antes do rename.
  const stillSame = async () => {
    const now = (await fs.stat(f.abs)).mtimeMs;
    if (now !== f.mtimeMs) throw conflict(now);
  };
  await writeAtomic(f.abs, parsed.bom + joinLines(lines), { mode: f.mode, beforeRename: stillSame });
  const mtimeMs = (await fs.stat(f.abs)).mtimeMs;
  o.log?.(auditLine(o, input.op === 'set' ? 'gravou' : 'apagou', input.name, f.rel));
  return { path: f.rel, name: input.name, op: input.op, mtimeMs };
}
