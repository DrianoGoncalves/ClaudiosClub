// Repos extras do projeto (ver server/projectRepos.ts): o que a tela confere antes de mandar e como monta a lista INTEIRA que `POST /repos` espera.
// O servidor é quem vale (existe o clone? é github.com? sem link simbólico?): aqui só o que ajuda quem digita.

/** `GET /api/projects/:id/repos`: um repo extra declarado. `origin` é o `owner/repo` lido do clone na declaração. */
export interface ProjectRepo {
  id: string;
  path: string;
  description: string;
  origin: string;
  at: string;
}

/** O que o `POST` aceita por repo (a lista inteira vai junto; `[]` tira todos). */
export interface RepoDecl {
  path: string;
  description: string;
}

export const REPO_PATH_MAX = 200;
export const REPO_DESC_MAX = 200;
export const MAX_REPOS = 8;

export type RepoDraftError = 'office.reposErrPath' | 'office.reposErrAbsolute' | 'office.reposErrDup' | 'office.reposErrMax';

/** Caminho como o servidor quer: relativo, com "/" (quem cola do Explorer traz "\"), sem "./" nem "/" no fim. */
export const cleanRepoPath = (raw: string): string => raw.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');

const lower = (s: string): string => s.toLowerCase();

export function repoDraftError(existing: ProjectRepo[], path: string): RepoDraftError | null {
  const p = cleanRepoPath(path);
  if (!p) return 'office.reposErrPath';
  if (/^([a-z]:|\/)/i.test(p)) return 'office.reposErrAbsolute';
  if (existing.length >= MAX_REPOS) return 'office.reposErrMax';
  if (existing.some((r) => lower(r.path) === lower(p))) return 'office.reposErrDup';
  return null;
}

const decls = (repos: ProjectRepo[]): RepoDecl[] => repos.map((r) => ({ path: r.path, description: r.description }));

export const withRepo = (existing: ProjectRepo[], path: string, description: string): RepoDecl[] => [...decls(existing), { path: cleanRepoPath(path), description: description.trim() }];

export const withoutRepo = (existing: ProjectRepo[], id: string): RepoDecl[] => decls(existing.filter((r) => r.id !== id));

/** O texto do seletor "Repositório" do criar card: o id, com a descrição (ou o `owner/repo`, se não tem). */
export const repoOptionLabel = (r: Pick<ProjectRepo, 'id' | 'description' | 'origin'>): string => `${r.id} — ${r.description || r.origin}`;
