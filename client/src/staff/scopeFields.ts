import type { StaffProfile } from '../../../shared/model';
import { ALLOCATION_FIELDS, PERSON_FIELDS, PERSON_PORTRAIT } from '../../../shared/person';
import { folderName } from '../format';
import type { MsgKey } from '../i18n';
import type { PersonField } from './directory';

// De quem é cada campo da ficha, para a tela marcar. A divisão vem de shared/person.ts (a mesma que o servidor aplica ao salvar):
// nada de lista própria aqui.

export type FieldScope = 'person' | 'project';

/** Campo que a tela marca: os da ficha ou o retrato (que vem como arquivo e é da pessoa). */
export type ScopedField = keyof StaffProfile | typeof PERSON_PORTRAIT;

const PERSON = new Set<string>([...PERSON_FIELDS, PERSON_PORTRAIT]);
const PROJECT = new Set<string>(ALLOCATION_FIELDS);

/** De quem é o campo; `null` para o que não é nem de um lado nem do outro (id, datas…). */
export function fieldScope(field: ScopedField): FieldScope | null {
  return PERSON.has(field) ? 'person' : PROJECT.has(field) ? 'project' : null;
}

export const SCOPE_LABEL: Record<FieldScope, MsgKey> = {
  person: 'hr.scopePerson',
  project: 'hr.scopeProject',
};

export const SCOPE_HINT: Record<FieldScope, MsgKey> = {
  person: 'hr.scopePersonHint',
  project: 'hr.scopeProjectHint',
};

/** Os campos de texto livre da pessoa: onde dado de um projeto pode vazar para os outros (o resto é escolha de uma lista). */
export const PERSON_TEXT_FIELDS = ['role', 'mission', 'doneWhen', 'rules'] as const satisfies readonly PersonField[];
export type PersonTextField = (typeof PERSON_TEXT_FIELDS)[number];

export const isPersonTextField = (f: string): f is PersonTextField => (PERSON_TEXT_FIELDS as readonly string[]).includes(f);

/** Sem acento, em minúsculas e com `/` em vez de `\`: "Gestão" acha "gestao"; `C:\a\b` acha `c:/a/b`. */
const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\\/g, '/');

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Letra ou número dos dois lados quebra a palavra: "app" não bate em "apple" nem "mapa". */
const wordRe = (s: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(s)}(?![\\p{L}\\p{N}])`, 'u');

/** Nome de projeto com menos que isto bate em palavra comum demais ("go", "ui"): fica de fora. */
const MIN_NAME = 3;

export interface ProjectRef {
  id: string;
  name: string;
  path: string;
}

export interface ProjectMention {
  field: PersonTextField;
  projectId: string;
  /** `name`: o nome (ou o da pasta) do projeto; `path`: o caminho da pasta. */
  kind: 'name' | 'path';
  /** O trecho do projeto que o texto cita. */
  term: string;
}

/**
 * Onde os campos de texto da pessoa citam o nome ou a pasta de algum dos projetos dela. O que é da pessoa vai a todas as
 * fichas, então o que aponta para um projeto só serve a ele e chega nos outros. Só avisa (a pessoa pode ter citado de
 * propósito); o texto não é alterado.
 */
export function projectMentions(values: Partial<Record<PersonTextField, string | readonly string[] | null | undefined>>, projects: readonly ProjectRef[]): ProjectMention[] {
  const out: ProjectMention[] = [];
  for (const field of PERSON_TEXT_FIELDS) {
    const raw = values[field];
    const text = fold(Array.isArray(raw) ? raw.join('\n') : ((raw as string | null | undefined) ?? ''));
    if (!text.trim()) continue;
    for (const p of projects) {
      const path = fold(p.path).replace(/\/+$/, '');
      if (path && text.includes(path)) {
        out.push({ field, projectId: p.id, kind: 'path', term: p.path });
        continue;
      }
      // O nome do projeto e o da pasta (quase sempre iguais, mas o nome pode ser outro): o que bater primeiro vale.
      const hit = [p.name, folderName(p.path)].map((s) => s.trim()).find((s) => s.length >= MIN_NAME && wordRe(fold(s)).test(text));
      if (hit) out.push({ field, projectId: p.id, kind: 'name', term: hit });
    }
  }
  return out;
}
