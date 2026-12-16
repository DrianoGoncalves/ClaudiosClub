import { useEffect, useState } from 'react';
import { api, isPairingError, type DocGuide, type DocGuideId, type DocGuidesPatch } from '../api';
import { t } from '../i18n';
import { CheckIcon, PowerIcon, UndoIcon } from '../icons';

const LABEL_KEY = {
  adr: 'detail.docGuideAdr',
  arquitetura: 'detail.docGuideArquitetura',
  design: 'detail.docGuideDesign',
} as const;

/** Nome do guia, estado (achado ou não) e caminho: a mesma cabeça para o SPEC e para os guias novos. */
export function GuideHead({ label, path, exists, children }: { label: string; path: string; exists: boolean; children?: React.ReactNode }) {
  return (
    <div className="guide-head">
      <strong className="guide-name">{label}</strong>
      <span className={`badge${exists ? '' : ' warn'}`}>{t(exists ? 'detail.docGuideFound' : 'detail.docGuideMissing')}</span>
      {children}
      <code className="guide-path small">{path}</code>
    </div>
  );
}

/**
 * Guias além do SPEC (ADR, Arquitetura, Design system): cada um com caminho editável e interruptor, independentes entre si.
 * Guia ausente só avisa; um caminho recusado pelo servidor mostra o motivo na linha dele e não mexe nas outras.
 */
export function DocGuides({ projectId }: { projectId: string }) {
  const [guides, setGuides] = useState<DocGuide[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Caminho em edição por guia (some ao gravar ou ao voltar ao valor gravado) e erro e ocupado por guia.
  const [drafts, setDrafts] = useState<Partial<Record<DocGuideId, string>>>({});
  const [errors, setErrors] = useState<Partial<Record<DocGuideId, string>>>({});
  const [busy, setBusy] = useState<DocGuideId | null>(null);

  useEffect(() => {
    setGuides(null);
    setLoadError(null);
    setDrafts({});
    setErrors({});
    api.docGuides(projectId).then((r) => setGuides(r.guides), (e: Error) => setLoadError(e.message));
  }, [projectId]);

  const clear = <T,>(from: Partial<Record<DocGuideId, T>>, id: DocGuideId) => {
    const { [id]: _gone, ...rest } = from;
    return rest;
  };

  const save = async (id: DocGuideId, patch: NonNullable<DocGuidesPatch[DocGuideId]>) => {
    setBusy(id);
    setErrors((e) => clear(e, id));
    try {
      const r = await api.saveDocGuides(projectId, { [id]: patch });
      setGuides(r.guides);
      setDrafts((d) => clear(d, id));
    } catch (e) {
      if (isPairingError(e)) return;
      setErrors((cur) => ({ ...cur, [id]: (e as Error).message }));
    } finally {
      setBusy(null);
    }
  };

  if (!guides) return loadError ? <p className="error small">{loadError}</p> : <p className="muted small">{t('detail.loading')}</p>;

  return (
    <ul className="guide-docs">
      {guides.map((g) => {
        const name = t(LABEL_KEY[g.id]);
        const draft = drafts[g.id];
        const editing = draft !== undefined && draft.trim() !== g.path;
        const error = errors[g.id];
        const hint = `guide-doc-hint-${g.id}`;
        return (
          <li key={g.id} className={`guide-doc${g.on ? '' : ' is-off'}`} data-guide={g.id}>
            <GuideHead label={name} path={g.path} exists={g.exists}>
              <button
                type="button"
                className="btn-secondary btn-toggle btn-with-icon guide-switch"
                aria-pressed={g.on}
                disabled={busy !== null}
                title={t(g.on ? 'detail.docGuideOnTitle' : 'detail.docGuideOffTitle', { name })}
                onClick={() => void save(g.id, { on: !g.on })}
              >
                <PowerIcon size={14} />
                {t(g.on ? 'detail.docGuideOn' : 'detail.docGuideOff')}
              </button>
            </GuideHead>
            <form
              className="guide-path-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (editing) void save(g.id, { path: draft!.trim() });
              }}
            >
              <input
                type="text"
                className="guide-path-input"
                value={draft ?? g.path}
                maxLength={160}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-label={t('detail.docGuidePathLabel', { name })}
                aria-invalid={error ? true : undefined}
                aria-describedby={hint}
                disabled={busy === g.id}
                onChange={(e) => {
                  setDrafts((d) => ({ ...d, [g.id]: e.target.value }));
                  setErrors((cur) => clear(cur, g.id));
                }}
              />
              {editing && (
                <button
                  type="submit"
                  className="btn-secondary btn-icon guide-icon-btn"
                  disabled={busy !== null}
                  title={t('detail.docGuideSave')}
                  aria-label={t('detail.docGuideSave')}
                >
                  <CheckIcon size={14} />
                </button>
              )}
              {!editing && g.path !== g.defaultPath && (
                <button
                  type="button"
                  className="btn-secondary btn-icon guide-icon-btn"
                  disabled={busy !== null}
                  title={t('detail.docGuideReset', { path: g.defaultPath })}
                  aria-label={t('detail.docGuideReset', { path: g.defaultPath })}
                  onClick={() => void save(g.id, { path: null })}
                >
                  <UndoIcon size={14} />
                </button>
              )}
            </form>
            {error ? (
              <p className="error small guide-doc-error" id={hint} role="alert">
                {error}
              </p>
            ) : (
              <p className="muted small" id={hint}>
                {!g.exists && `${t('detail.docGuideMissingHint', { path: g.path })} `}
                {g.roles && t('detail.docGuideRolesHint')}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
