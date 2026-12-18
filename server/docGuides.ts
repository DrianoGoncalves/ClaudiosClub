import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { BUILTIN_ROLES } from '../shared/roles';
import type { StaffProfile } from '../shared/model';
import { isInside } from './adapters/claude/paths';
import { writeAtomic } from './atomicWrite';
import { MYCO_HOME } from './config';

// Guias do projeto além do SPEC.md (ADR, Arquitetura, Design system): docs que a ficha manda consultar só quando a tarefa pede.
// Cada um é opcional e independente. Ligado/desligado e caminho ficam por projeto em ~/.myco/project-guides.json (fora do projeto,
// como flow-policies.json: o funcionário não grava nele, ver secretDenyRules). Sem entrada = ligado, no caminho padrão.

export const GUIDE_IDS = ['adr', 'arquitetura', 'design'] as const;
export type GuideId = (typeof GUIDE_IDS)[number];

/** Cargos de front-end, design system e web designer: só eles recebem o guia de Design system. */
export const DESIGN_ROLE_IDS: readonly string[] = ['frontend', 'design-system', 'web-designer'];

export interface GuideDef {
  id: GuideId;
  label: string;
  /** Caminho padrão, relativo à raiz do projeto (arquivo ou pasta). */
  path: string;
  /** Cargos que recebem o guia. Ausente = todos. */
  roles?: readonly string[];
}

export const GUIDE_DEFS: readonly GuideDef[] = [
  { id: 'adr', label: 'ADR', path: 'docs/adr' },
  { id: 'arquitetura', label: 'Arquitetura', path: 'docs/arquitetura.md' },
  { id: 'design', label: 'Design system', path: 'docs/design-system.md', roles: DESIGN_ROLE_IDS },
];

export const GUIDES_FILE = path.join(MYCO_HOME, 'project-guides.json');
export const GUIDE_PATH_MAX = 160;

export interface GuideSetting {
  on: boolean;
  path: string;
}

export type GuideSettings = Record<GuideId, GuideSetting>;

/** Um guia que entra na ficha: ligado, com o caminho existindo dentro do projeto. `readme`: a pasta tem README.md (índice). */
export interface GuideRef {
  id: GuideId;
  path: string;
  readme: boolean;
}

/**
 * Erro (em português) do caminho de um guia, ou null se vale. Só relativo à raiz do projeto, sem `..`, sem absoluto, sem `:` (drive
 * e fluxo do NTFS), sem `\`, sem controle, crase, aspas, `<>`, `|`, `?` e `*`: o caminho vai para o prompt da ficha.
 */
export function guidePathError(raw: string): string | null {
  if (raw.length < 1 || raw.length > GUIDE_PATH_MAX) return `caminho entre 1 e ${GUIDE_PATH_MAX} caracteres`;
  if (/[\u0000-\u001f\u007f`"'<>|?*:\\]/.test(raw)) return 'caminho com caractere não permitido';
  if (raw.startsWith('/')) return 'caminho absoluto: use o caminho relativo à pasta do projeto';
  if (raw.split('/').some((p) => p === '' || p === '.' || p === '..')) return 'caminho com pasta vazia, "." ou "..": fica só dentro do projeto';
  return null;
}

/** Dentro da raiz do projeto, depois de resolver links: link que sai da raiz conta como ausente. */
async function insideRoot(root: string, rel: string): Promise<boolean> {
  const [base, real] = await Promise.all([fs.realpath(root).catch(() => null), fs.realpath(path.join(root, rel)).catch(() => null)]);
  if (!base || !real) return false;
  return isInside(real, base);
}

/** Estado de cada guia para a tela: a config, o padrão, se o caminho existe e os cargos (null = todos). */
export interface GuideStatusRow {
  id: GuideId;
  label: string;
  on: boolean;
  path: string;
  defaultPath: string;
  exists: boolean;
  roles: string[] | null;
}

export function guidesStatus(settings: GuideSettings, root: string): Promise<GuideStatusRow[]> {
  return Promise.all(
    GUIDE_DEFS.map(async (def) => ({
      id: def.id,
      label: def.label,
      on: settings[def.id].on,
      path: settings[def.id].path,
      defaultPath: def.path,
      exists: await insideRoot(root, settings[def.id].path),
      roles: def.roles ? [...def.roles] : null,
    })),
  );
}

/** Os guias que a ficha pode citar: ligados, do cargo, e com o caminho existindo. Cada um decide sozinho (um ausente não tira o outro). */
export async function guidesFor(settings: GuideSettings, root: string, roleId: string | undefined): Promise<GuideRef[]> {
  const out: GuideRef[] = [];
  for (const def of GUIDE_DEFS) {
    const s = settings[def.id];
    if (!s.on) continue;
    if (def.roles && !(roleId && def.roles.includes(roleId))) continue;
    if (!(await insideRoot(root, s.path))) continue;
    const readme = def.id === 'adr' && (await insideRoot(root, path.join(s.path, 'README.md')));
    out.push({ id: def.id, path: s.path, readme });
  }
  return out;
}

/**
 * O cargo do guia de uma ficha: o `roleId` gravado; sem ele (ficha antiga), o texto exato do cargo casa com o rótulo ou o cargo de um pronto.
 * Sem casamento: undefined (sem guia de cargo).
 */
export function guideRoleOf(p: Pick<StaffProfile, 'roleId' | 'role'>): string | undefined {
  if (p.roleId) return p.roleId;
  return BUILTIN_ROLES.find((r) => r.role === p.role || r.label === p.role)?.id;
}

const PathSchema = z.string().transform((s) => s.replace(/\/+$/, '')).superRefine((s, ctx) => {
  const err = guidePathError(s);
  if (err) ctx.addIssue({ code: 'custom', message: err });
});
const SettingSchema = z.object({ on: z.boolean().optional(), path: PathSchema.nullable().optional() }).strict();
/** O corpo de `POST /api/projects/:id/guides`: cada guia é opcional; `path: null` volta ao padrão. */
export const GuidesPatchSchema = z
  .object({ adr: SettingSchema.optional(), arquitetura: SettingSchema.optional(), design: SettingSchema.optional() })
  .strict();
export type GuidesPatch = z.infer<typeof GuidesPatchSchema>;

type Stored = Partial<Record<GuideId, { on?: unknown; path?: unknown }>>;

/** Config do projeto a partir do arquivo. Valor inválido no arquivo cai no padrão do guia (não derruba a ficha). */
export function settingsOf(projects: Record<string, Stored>, projectId: string): GuideSettings {
  const stored = Object.hasOwn(projects, projectId) ? projects[projectId] : undefined;
  const out = {} as GuideSettings;
  for (const def of GUIDE_DEFS) {
    const s = stored?.[def.id];
    const p = typeof s?.path === 'string' && !guidePathError(s.path) ? s.path : def.path;
    out[def.id] = { on: typeof s?.on === 'boolean' ? s.on : true, path: p };
  }
  return out;
}

async function readProjects(file: string): Promise<Record<string, Stored>> {
  const raw = await fs.readFile(file, 'utf8').catch(() => null);
  if (raw === null) return {};
  try {
    const data = JSON.parse(raw) as { projects?: unknown };
    return data.projects && typeof data.projects === 'object' ? (data.projects as Record<string, Stored>) : {};
  } catch {
    return {};
  }
}

/** Config dos guias de cada projeto. Gravação em fila (uma por vez), como FlowPolicies. */
export class ProjectGuides {
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string = GUIDES_FILE) {}

  async settings(projectId: string): Promise<GuideSettings> {
    return settingsOf(await readProjects(this.file), projectId);
  }

  /** Aplica o pedido (só o que veio) e devolve a config do projeto já gravada. */
  update(projectId: string, patch: GuidesPatch): Promise<GuideSettings> {
    const run = this.saving.then(async () => {
      const projects = await readProjects(this.file);
      const cur = settingsOf(projects, projectId);
      const next: GuideSettings = { ...cur };
      for (const def of GUIDE_DEFS) {
        const p = patch[def.id];
        if (!p) continue;
        next[def.id] = {
          on: p.on ?? cur[def.id].on,
          path: p.path === undefined ? cur[def.id].path : (p.path ?? def.path),
        };
      }
      await writeAtomic(this.file, JSON.stringify({ version: 1, projects: { ...projects, [projectId]: next } }, null, 2) + '\n');
      return next;
    });
    this.saving = run.catch(() => undefined);
    return run;
  }
}

/** A instância do Club (o arquivo em MYCO_HOME). Os testes passam outro arquivo ao construtor. */
export const projectGuides = new ProjectGuides();
