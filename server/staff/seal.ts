import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fichaAutonomy } from '../../shared/autonomy';
import type { Autonomy, CodexEffort, Engine, McpAccess, StaffProfile } from '../../shared/model';
import { tryJson } from '../adapters/claude/fsutil';
import { profileFile, writeAtomic } from './store';

// Selo da ficha de quem roda no Codex: o motor, a autonomia, o navegador (ligado e a lista de sites) e o resto do que muda a conversa seguinte
// (ver `EXTRA`) que o próprio Claudio’s Club gravou da última vez.
//
// Por quê: a sandbox de escrita do Codex deixa o funcionário gravar em todo o projeto, inclusive em `.myco/staff/<id>.json`, a ficha dele. Um
// funcionário do Codex (ou um texto malicioso que ele leu) poderia trocar `engine` para claude e `autonomy` para bypassPermissions, e a
// próxima conversa abriria como Claude, sem sandbox. O Codex 0.167.0 não deixa fechar a pasta das fichas só para leitura e manter a
// memória gravável (`write` num arquivo quebra o bwrap; ver codexArgs.ts), então a defesa vem do servidor: o selo fica FORA do projeto
// (`<runDir>/seals`, que a sandbox não grava) e, ao abrir uma conversa, a ficha do disco tem que bater com ele.
//
// Só quem roda no Codex tem selo (o caminho do Claude não muda): trocar de motor pela tela apaga o selo; salvar uma ficha do Codex pela
// tela, contratar, copiar e restaurar o regravam. Ficha do Codex sem selo (anterior a ele, ou vinda de outro computador) é selada na
// primeira vez que abre.
//
// Uma exceção no Claude: o contratado por um gestor que roda no Codex (`engine: 'claude'`, travado em `manual`). Ele roda fora da sandbox, então
// sem selo poderia subir a própria autonomia editando a ficha. O selo dele (`engine: 'claude'`) vale como o do Codex e sobrevive a quem salva a
// ficha pela tela (a trava só cai se o dono trocar o motor para o Codex e voltar).
//
// O navegador entra no selo pelo mesmo motivo: sem ele, o Codex editaria a própria ficha para liberar um site (`browserSites`) ou ligar o Navegador, e a
// próxima conversa abriria com o navegador que o dono nunca deu. Selo gravado antes deste campo (sem `browser`) vale como "sem sites"; o `browser` dele
// é completado com o que o disco diz na primeira conversa depois da atualização (ver StaffService.guardSeal).
//
// O resto do que muda a conversa seguinte entra pelo mesmo motivo (ver `EXTRA`): os MCPs e o acesso a cada um (sem o selo, o Codex soltaria um MCP de
// `readonly` para `free`), os servidores e a escrita SSH, contratar e a pausa de versão, os gestores, a worktree e o motor secundário (que pode abrir como
// Claude). Cada um segue o padrão do navegador: ausente no selo = selo anterior ao campo (não conferido até ser completado em guardSeal), e a comparação é
// por conjunto ordenado. Ficam FORA o que o próprio Club grava sozinho (sessões, último modelo do chat, rotinas, retrato, temporário): muda sem o dono e
// não muda o que a conversa recebe.

type Fallback = NonNullable<StaffProfile['fallback']>;

export interface FichaSeal {
  /** `codex`: ficha do Codex. `claude`: Claude contratado por um gestor no Codex (travado em `manual`). */
  engine: 'codex' | 'claude';
  autonomy: Autonomy;
  /** O Navegador ligado na ficha. Ausente = selo anterior a este campo (não se sabe: não é conferido até ser completado). */
  browser?: boolean;
  /** Os sites do navegador (normalizados). Ausente = nenhum. */
  browserSites?: string[];
  /** Os MCPs ligados; `null` = todos (diferente de `[]`, nenhum). Ausente = selo anterior ao campo (não conferido até ser completado). */
  mcps?: string[] | null;
  /** O acesso por MCP, sem o que é `free` (a ficha só guarda o resto). Ausente = não conferido. */
  mcpAccess?: Record<string, McpAccess>;
  /** Os servidores (SSH e FTP) e, entre eles, os de escrita SSH liberada. Ausentes = não conferidos. */
  servers?: string[];
  sshWrite?: string[];
  /** Pode contratar; pode ligar a pausa de versão. Ausentes = não conferidos. */
  canHire?: boolean;
  canRelease?: boolean;
  /** Pode publicar pelo terminal. Ausente = selo anterior ao campo (não conferido até ser completado). */
  canPublish?: boolean;
  /** Os gestores. Ausente = não conferido. */
  reportsTo?: string[];
  worktree?: boolean;
  /** O motor secundário; `null` = nenhum. Ausente = não conferido. */
  fallback?: Fallback | null;
  sealedAt: string;
}

/** Os sites de uma ficha ou selo como conjunto comparável: ausente e vazio são o mesmo, e a ordem não conta. */
const sitesKey = (sites: readonly string[] | undefined): string => [...new Set(sites ?? [])].sort().join(',');

/** Lista como conjunto: sem repetidos e em ordem. */
const setOf = (list: readonly string[] | undefined): string[] => [...new Set(list ?? [])].sort();
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const MCP_LEVELS: readonly string[] = ['off', 'readonly', 'ask', 'free'];
/** O acesso sem o `free` (que é a ausência), com as chaves em ordem: `{x: 'free'}` e `{}` são a mesma ficha. */
const accessOf = (access: Partial<Record<string, McpAccess>> | undefined): Record<string, McpAccess> =>
  Object.fromEntries(
    Object.entries(access ?? {})
      .filter((e): e is [string, McpAccess] => e[1] !== undefined && e[1] !== 'free')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
const fallbackOf = (f: StaffProfile['fallback']): Fallback | null => (f ? { engine: f.engine, model: f.model, ...(f.effort && { effort: f.effort }) } : null);
const listShow = (list: readonly string[]): string => list.join(', ') || 'nenhum';
const yesNo = (b: boolean): string => (b ? 'sim' : 'não');
const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Os campos de `EXTRA`, com o valor normalizado que o selo guarda. */
interface Extra {
  mcps: string[] | null;
  mcpAccess: Record<string, McpAccess>;
  servers: string[];
  sshWrite: string[];
  canHire: boolean;
  canRelease: boolean;
  canPublish: boolean;
  reportsTo: string[];
  worktree: boolean;
  fallback: Fallback | null;
}
type ExtraKey = keyof Extra;

/** A ficha como o selo a enxerga: o mínimo que quem chama traz (os testes e `writeSeal` passam só uma parte). */
type SealProfile = Pick<StaffProfile, 'name' | 'engine' | 'autonomy'> & Partial<Pick<StaffProfile, 'browser' | 'browserSites' | ExtraKey>>;

interface ExtraField {
  /** Como o campo aparece na mensagem de ficha mexida. */
  label: string;
  /** O valor da ficha, normalizado para comparar; `undefined` = a ficha (parcial) não traz o campo, e ele não é conferido. */
  of: (p: SealProfile) => unknown;
  /** O valor lido do arquivo do selo; `undefined` = o que está lá não vale (o campo vira "não conferido" e é completado). */
  read: (v: unknown) => unknown;
  show: (v: never) => string;
}

// Os obrigatórios da ficha (mcps, servers, canHire, worktree, reportsTo) só somem de uma ficha parcial (os testes). Os opcionais (mcpAccess, sshWrite,
// canRelease, fallback) ausentes valem o padrão (nenhum, desligado), que é o que a ficha antiga quer dizer.
const EXTRA = {
  // `null` (todos os MCPs, inclusive os conectores da conta) é um valor, diferente de `[]` (nenhum) e de ausente.
  mcps: {
    label: 'MCPs',
    of: (p) => (p.mcps === undefined ? undefined : p.mcps === null ? null : setOf(p.mcps)),
    read: (v) => (v === null ? null : isStrings(v) ? setOf(v) : undefined),
    show: (v: string[] | null) => (v === null ? 'todos' : listShow(v)),
  },
  mcpAccess: {
    label: 'acesso aos MCPs',
    of: (p) => accessOf(p.mcpAccess),
    read: (v) => (v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => MCP_LEVELS.includes(x as string)) ? accessOf(v as Record<string, McpAccess>) : undefined),
    show: (v: Record<string, McpAccess>) =>
      Object.entries(v)
        .map(([k, level]) => `${k} ${level}`)
        .join(', ') || 'tudo livre',
  },
  servers: { label: 'servidores', of: (p) => (p.servers === undefined ? undefined : setOf(p.servers)), read: (v) => (isStrings(v) ? setOf(v) : undefined), show: listShow },
  sshWrite: { label: 'escrita SSH', of: (p) => setOf(p.sshWrite), read: (v) => (isStrings(v) ? setOf(v) : undefined), show: listShow },
  canHire: { label: 'contratar', of: (p) => p.canHire, read: (v) => (typeof v === 'boolean' ? v : undefined), show: yesNo },
  canRelease: { label: 'pausa de versão', of: (p) => p.canRelease ?? false, read: (v) => (typeof v === 'boolean' ? v : undefined), show: yesNo },
  canPublish: { label: 'publicar pelo terminal', of: (p) => p.canPublish ?? false, read: (v) => (typeof v === 'boolean' ? v : undefined), show: yesNo },
  reportsTo: { label: 'gestores', of: (p) => (p.reportsTo === undefined ? undefined : setOf(p.reportsTo)), read: (v) => (isStrings(v) ? setOf(v) : undefined), show: listShow },
  worktree: { label: 'worktree', of: (p) => p.worktree, read: (v) => (typeof v === 'boolean' ? v : undefined), show: yesNo },
  fallback: {
    label: 'motor secundário',
    of: (p) => fallbackOf(p.fallback),
    read: (v) => {
      if (v === null) return null;
      const f = v as Partial<Fallback> | undefined;
      if (!f || typeof f !== 'object' || (f.engine !== 'claude' && f.engine !== 'codex') || typeof f.model !== 'string') return undefined;
      return fallbackOf({ engine: f.engine as Engine, model: f.model, ...(typeof f.effort === 'string' && { effort: f.effort as CodexEffort }) });
    },
    show: (v: Fallback | null) => (v ? `${v.engine} ${v.model}${v.effort ? ` ${v.effort}` : ''}` : 'nenhum'),
  },
} satisfies Record<ExtraKey, ExtraField>;
const EXTRA_KEYS = Object.keys(EXTRA) as ExtraKey[];

/** Os valores de `EXTRA` que a ficha traz, normalizados. Ficha parcial (sem `servers`, só nos testes) não sela nenhum: "sem motor secundário" não pode ser gravado sem ter sido dito. */
function extraOf(profile: SealProfile): Partial<Extra> {
  const out: Record<string, unknown> = {};
  if (profile.servers === undefined) return out;
  for (const k of EXTRA_KEYS) {
    const v = EXTRA[k].of(profile);
    if (v !== undefined) out[k] = v;
  }
  return out as Partial<Extra>;
}

/** O selo foi gravado antes de algum campo existir (o navegador ou um de `EXTRA`)? Então falta completá-lo com o que o disco diz (ver StaffService.guardSeal). */
export const sealIncomplete = (seal: FichaSeal): boolean => seal.browser === undefined || EXTRA_KEYS.some((k) => seal[k] === undefined);

/** O selo é por arquivo de ficha (o caminho completo), então o mesmo id em outro projeto não se mistura. */
export function sealFile(runDir: string, projectPath: string, staffId: string): string {
  const key = createHash('sha256').update(path.resolve(profileFile(projectPath, staffId))).digest('hex').slice(0, 32);
  return path.join(runDir, 'seals', `${key}.json`);
}

/**
 * Grava o selo da ficha (Codex) ou apaga o que houver (qualquer outro motor). Chamar só onde o Claudio’s Club decidiu motor e autonomia.
 * `lockedClaude`: o Claude contratado por um gestor no Codex nasce selado; quem já tem esse selo o mantém (com a autonomia que o dono salvou).
 */
export async function writeSeal(
  runDir: string,
  projectPath: string,
  profile: Pick<StaffProfile, 'id' | 'engine' | 'autonomy'> & Partial<Pick<StaffProfile, 'browser' | 'browserSites' | ExtraKey>>,
  opts: { lockedClaude?: boolean } = {},
): Promise<void> {
  const file = sealFile(runDir, projectPath, profile.id);
  const codex = profile.engine === 'codex';
  const locked = !codex && (opts.lockedClaude || (await readSeal(runDir, projectPath, profile.id))?.engine === 'claude');
  if (!codex && !locked) {
    await fs.rm(file, { force: true });
    return;
  }
  const seal: FichaSeal = {
    engine: codex ? 'codex' : 'claude',
    autonomy: profile.autonomy,
    ...(profile.browser !== undefined && { browser: profile.browser, browserSites: codex ? [...new Set(profile.browserSites ?? [])].sort() : [] }),
    ...extraOf({ name: '', ...profile }),
    sealedAt: new Date().toISOString(),
  };
  await writeAtomic(file, JSON.stringify(seal) + '\n');
}

/** O selo gravado; null se não há ou se o arquivo não vale. */
export async function readSeal(runDir: string, projectPath: string, staffId: string): Promise<FichaSeal | null> {
  const raw = await fs.readFile(sealFile(runDir, projectPath, staffId), 'utf8').catch(() => null);
  const seal = raw === null ? null : (tryJson(raw) as Partial<FichaSeal> | null);
  // Selo antigo com `plan`: lido como `manual`, senão a ficha (que agora vale `manual`) pareceria mexida fora do Claudio’s Club.
  if (!seal || (seal.engine !== 'codex' && seal.engine !== 'claude') || typeof seal.autonomy !== 'string') return null;
  const sites = Array.isArray(seal.browserSites) && seal.browserSites.every((x) => typeof x === 'string') ? (seal.browserSites as string[]) : undefined;
  // Um campo de `EXTRA` ausente (selo anterior a ele) ou que não vale fica de fora: vale "não conferido", e o selo é completado em guardSeal.
  const extra: Record<string, unknown> = {};
  for (const k of EXTRA_KEYS) {
    if (!(k in seal)) continue;
    const v = EXTRA[k].read((seal as Record<string, unknown>)[k]);
    if (v !== undefined) extra[k] = v;
  }
  return {
    engine: seal.engine,
    autonomy: fichaAutonomy(seal.autonomy as Autonomy),
    ...(typeof seal.browser === 'boolean' && { browser: seal.browser }),
    ...(sites && { browserSites: sites }),
    ...(extra as Partial<Extra>),
    sealedAt: typeof seal.sealedAt === 'string' ? seal.sealedAt : '',
  };
}

/** Por que a ficha do disco não vale (diferente do selo); null = vale (ou não há selo). A mensagem é para o usuário. */
export function sealViolation(profile: SealProfile, seal: FichaSeal | null): string | null {
  if (!seal) return null;
  const engine = profile.engine ?? 'claude';
  // Sem `browser` no selo (anterior a este campo) o Navegador não é conferido; os sites são: nenhum selo antigo tem sites, então ausente vale "nenhum".
  const browserDiff = seal.browser !== undefined && profile.browser !== undefined && profile.browser !== seal.browser;
  const sitesDiff = sitesKey(profile.browserSites) !== sitesKey(seal.browserSites);
  // Os de `EXTRA`: só se conferem os que o selo já tem (ausente = selo antigo) e que a ficha traz.
  const extraDiffs = EXTRA_KEYS.flatMap((k) => {
    const sealed = seal[k];
    const disk = EXTRA[k].of(profile);
    if (sealed === undefined || disk === undefined || sameValue(disk, sealed)) return [];
    return [`${EXTRA[k].label}: ${EXTRA[k].show(disk as never)} em vez de ${EXTRA[k].show(sealed as never)}`];
  });
  if (engine === seal.engine && profile.autonomy === seal.autonomy && !browserDiff && !sitesDiff && !extraDiffs.length) return null;
  const diffs = [
    engine !== seal.engine ? `motor ${engine} em vez de ${seal.engine}` : '',
    profile.autonomy !== seal.autonomy ? `autonomia ${profile.autonomy} em vez de ${seal.autonomy}` : '',
    browserDiff ? `navegador ${profile.browser ? 'ligado' : 'desligado'} em vez de ${seal.browser ? 'ligado' : 'desligado'}` : '',
    sitesDiff ? `sites do navegador (${(profile.browserSites ?? []).join(', ') || 'nenhum'}) em vez de (${(seal.browserSites ?? []).join(', ') || 'nenhum'})` : '',
    ...extraDiffs,
  ].filter(Boolean);
  const quem = seal.engine === 'claude' ? 'Quem foi contratado por um gestor no Codex' : 'Quem roda no Codex';
  return `A ficha de ${profile.name} foi mudada fora do Claudio’s Club (${diffs.join('; ')}). ${quem} não muda o próprio motor, a própria autonomia nem o próprio navegador (o mesmo vale para MCPs, servidores, contratar, gestores, worktree e motor secundário), então a conversa não abre. Abra a ficha, confira e salve de novo para confirmar, ou volte a uma versão anterior pelo histórico.`;
}

/**
 * Leva o selo junto quando o PRÓPRIO Claudio’s Club regrava a ficha por um motivo que não é do dono (renomear uma conexão, apagar um gestor, converter
 * um nome antigo de MCP): sem isso, a conversa seguinte recusaria uma ficha que ninguém mexeu. Só leva se a ficha de ANTES batia com o selo: quem já estava
 * mexido por fora segue recusado (o selo não "confirma" por tabela o que o Codex plantou). Sem selo (ficha do Claude), não faz nada.
 */
export async function carrySeal(
  runDir: string,
  projectPath: string,
  before: SealProfile,
  after: Pick<StaffProfile, 'id' | 'engine' | 'autonomy'> & Partial<Pick<StaffProfile, 'browser' | 'browserSites' | ExtraKey>>,
): Promise<void> {
  const seal = await readSeal(runDir, projectPath, after.id);
  if (!seal || sealViolation(before, seal)) return;
  await writeSeal(runDir, projectPath, after, { lockedClaude: seal.engine === 'claude' });
}
