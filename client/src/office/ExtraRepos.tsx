import { useEffect, useId, useState, type FormEvent } from 'react';
import { api, isPairingError } from '../api';
import { t } from '../i18n';
import { FolderIcon, GitHubIcon, PlusIcon, TrashIcon } from '../icons';
import { askConfirm } from '../lib/dialogStore';
import { REPO_DESC_MAX, REPO_PATH_MAX, repoDraftError, withRepo, withoutRepo, type ProjectRepo } from './extraRepoRules';

// No detalhe do projeto, aba Projeto: os repositórios git extras (clones dentro da pasta do projeto, ex.: `_refactor_app/ai-webapp`) em que um card pode trabalhar.
// O servidor é quem vale: ele confere cada clone (existe, github.com, sem link simbólico) e a tela mostra o motivo que ele devolver. Declarar só vale pela tela.

export interface ExtraReposViewProps {
  repos: ProjectRepo[];
  path: string;
  description: string;
  busy: boolean;
  /** O erro da rota ou da conferência local, já em texto. */
  error: string | null;
  onPath: (v: string) => void;
  onDescription: (v: string) => void;
  onAdd: () => void;
  onRemove: (r: ProjectRepo) => void;
}

export function ExtraReposView(p: ExtraReposViewProps) {
  const id = useId();
  const errId = `${id}-err`;
  return (
    <section className="section extra-repos">
      <h3>{t('office.reposTitle')}</h3>
      <p className="muted small">{t('office.reposIntro')}</p>
      {p.repos.length === 0 && <p className="muted small">{t('office.reposNone')}</p>}
      {p.repos.length > 0 && (
        <ul className="extra-repo-list" aria-label={t('office.reposTitle')}>
          {p.repos.map((r) => (
            <li key={r.id}>
              <div className="extra-repo-main">
                <span className="extra-repo-path">
                  <FolderIcon size={14} />
                  <code>{r.path}</code>
                </span>
                {r.description && <span className="extra-repo-desc">{r.description}</span>}
                <span className="muted small extra-repo-origin" title={t('office.reposOriginHint')}>
                  <GitHubIcon size={12} />
                  <code>{r.origin}</code>
                </span>
              </div>
              <button
                type="button"
                className="btn-secondary btn-icon extra-repo-icon-btn"
                disabled={p.busy}
                title={t('office.reposRemove', { path: r.path })}
                aria-label={t('office.reposRemove', { path: r.path })}
                onClick={() => p.onRemove(r)}
              >
                <TrashIcon size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="extra-repo-form"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          p.onAdd();
        }}
      >
        <input
          type="text"
          className="guide-path-input"
          value={p.path}
          maxLength={REPO_PATH_MAX}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          placeholder={t('office.reposPathPlaceholder')}
          aria-label={t('office.reposPath')}
          aria-invalid={p.error ? true : undefined}
          aria-describedby={p.error ? errId : undefined}
          disabled={p.busy}
          onChange={(e) => p.onPath(e.target.value)}
        />
        <input
          type="text"
          className="guide-path-input"
          value={p.description}
          maxLength={REPO_DESC_MAX}
          autoComplete="off"
          placeholder={t('office.reposDescPlaceholder')}
          aria-label={t('office.reposDesc')}
          disabled={p.busy}
          onChange={(e) => p.onDescription(e.target.value)}
        />
        <button
          type="submit"
          className="btn-primary btn-icon extra-repo-icon-btn"
          disabled={p.busy || !p.path.trim()}
          title={t('office.reposAdd')}
          aria-label={t('office.reposAdd')}
        >
          <PlusIcon size={14} />
        </button>
      </form>
      {p.error && (
        <p className="error small" id={errId} role="alert">
          {p.error}
        </p>
      )}
    </section>
  );
}

/** A seção "Repositórios extras" do detalhe do projeto: lê e grava a lista pelas rotas do servidor. */
export function ExtraRepos({ projectId }: { projectId: string }) {
  const [repos, setRepos] = useState<ProjectRepo[] | null>(null);
  const [path, setPath] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setRepos(null);
    setPath('');
    setDescription('');
    setError(null);
    setLoadError(null);
    api.projectRepos(projectId).then(
      (r) => live && setRepos(r.repos),
      (e: Error) => live && !isPairingError(e) && setLoadError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId]);

  /** Grava a lista inteira; o erro do servidor (ex.: "a pasta não existe") vira o texto da seção. */
  const save = async (next: ReturnType<typeof withRepo>) => {
    setBusy(true);
    setError(null);
    try {
      setRepos((await api.saveProjectRepos(projectId, next)).repos);
      return true;
    } catch (e) {
      if (!isPairingError(e)) setError(t('office.reposApiError', { error: (e as Error).message }));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!repos) return loadError ? <p className="error small">{t('office.reposLoadError', { error: loadError })}</p> : null;

  return (
    <ExtraReposView
      repos={repos}
      path={path}
      description={description}
      busy={busy}
      error={error}
      onPath={(v) => {
        setPath(v);
        setError(null);
      }}
      onDescription={setDescription}
      onAdd={() => {
        const bad = repoDraftError(repos, path);
        if (bad) return setError(t(bad));
        void save(withRepo(repos, path, description)).then((ok) => {
          if (!ok) return;
          setPath('');
          setDescription('');
        });
      }}
      onRemove={(r) => {
        void askConfirm(t('office.reposRemoveConfirm', { path: r.path }), t('office.reposRemoveDo')).then((yes) => {
          if (yes) void save(withoutRepo(repos, r.id));
        });
      }}
    />
  );
}
