import { useRef, useState } from 'react';
import {
  PROJECT_MAX_BYTES,
  type ProjectImportAction,
  type ProjectImportItem,
  type ProjectImportKind,
  type ProjectImportPreview,
  type ProjectImportResult,
} from '../../../shared/projectConfig';
import { api, ApiError, isPairingError } from '../api';
import { t, type MsgKey } from '../i18n';
import { CheckIcon, DownloadIcon, UploadIcon, XIcon } from '../icons';
import { download, teamFileName } from '../staff/TeamFile';

// Projeto em arquivo, na aba Projeto: exporta a configuração (sem tarefas) num JSON e importa outro com prévia. A prévia vem do servidor
// (nada é gravado) e a importação só acontece no "Confirmar", com o `planHash` da prévia: se o projeto mudou no meio, o servidor recusa (409).

const KIND_KEY: Record<ProjectImportKind, MsgKey> = {
  ficha: 'detail.projFileKindFicha',
  skill: 'detail.projFileKindSkill',
  agente: 'detail.projFileKindAgente',
  guia: 'detail.projFileKindGuia',
  vitrine: 'detail.projFileKindVitrine',
  quadro: 'detail.projFileKindQuadro',
  conexao: 'detail.projFileKindConexao',
  'memoria-pessoal': 'detail.projFileKindMemoriaPessoal',
};

const ACTION_KEY: Record<ProjectImportAction, MsgKey> = {
  entra: 'detail.projFileActEntra',
  sobrescreve: 'detail.projFileActSobrescreve',
  recusado: 'detail.projFileActRecusado',
};

/** Recusado primeiro (é o que trava), depois o que sobrescreve; o que entra por último. */
const ACTION_ORDER: Record<ProjectImportAction, number> = { recusado: 0, sobrescreve: 1, entra: 2 };

/** `projeto-meu-projeto-2026-12-18.json`: o mesmo nome limpo do arquivo de equipe, com outro prefixo. */
export function projectFileName(projectName: string, now: Date): string {
  return teamFileName(projectName, now).replace(/^equipe-/, 'projeto-');
}

/** Itens na ordem da tela: recusados, sobrescritos, novos (a ordem do servidor vale dentro de cada grupo). */
export function sortedItems(items: ProjectImportItem[]): ProjectImportItem[] {
  return [...items].sort((a, b) => ACTION_ORDER[a.action] - ACTION_ORDER[b.action]);
}

/** A prévia da importação: contagem, cada item (entra, sobrescreve, recusado com o motivo) e os avisos que o dono precisa ler antes de confirmar. */
export function ImportPreview({
  preview,
  fileName,
  busy = false,
  onConfirm,
  onCancel,
}: {
  preview: ProjectImportPreview;
  fileName: string;
  busy?: boolean;
  onConfirm?: () => void;
  onCancel?: () => void;
}) {
  const hasGlobal = preview.items.some((i) => i.action !== 'recusado' && (i.global || i.kind === 'memoria-pessoal'));
  return (
    <div className="proj-preview" role="region" aria-label={t('detail.projFilePreview')}>
      <p className="proj-preview-head">
        <strong>{t('detail.projFilePreview')}</strong>
        <span className="muted small proj-preview-file">{t('detail.projFileFrom', { name: fileName })}</span>
      </p>
      <p className="small">
        {t('detail.projFileCounts', { entra: preview.counts.entra, sobrescreve: preview.counts.sobrescreve, recusado: preview.counts.recusado })}
      </p>
      {preview.blocked && (
        <p className="error small" role="alert">
          {t('detail.projFileBlocked')}
        </p>
      )}
      {hasGlobal && (
        <p className="person-note small proj-global" role="note">
          {t('detail.projFileGlobalWarn')}
        </p>
      )}
      {preview.recadastrar.length > 0 && (
        <p className="person-note small" role="note">
          {t('detail.projFileRecadastrar', { list: preview.recadastrar.join(', ') })}
        </p>
      )}
      {preview.items.length === 0 ? (
        <p className="muted small">{t('detail.projFileNothing')}</p>
      ) : (
        <ul className="proj-items" aria-label={t('detail.projFileList')}>
          {sortedItems(preview.items).map((i) => (
            <li key={`${i.kind}:${i.key}`} className={`proj-item is-${i.action}`}>
              <span className={`badge${i.action === 'entra' ? '' : ' warn'}`}>{t(ACTION_KEY[i.action])}</span>
              <span className="muted small">{t(KIND_KEY[i.kind])}</span>
              <code className="proj-key small">{i.key}</code>
              {(i.global || i.kind === 'memoria-pessoal') && <span className="badge dim">{t('detail.projFileGlobal')}</span>}
              {i.motivo && <span className="error small proj-why">{i.motivo}</span>}
              {i.flags.length > 0 && <span className="muted small proj-why">{i.flags.join(' · ')}</span>}
            </li>
          ))}
        </ul>
      )}
      {preview.warnings.length > 0 && (
        <div className="person-note small">
          <b>{t('detail.projFileWarnings', { n: preview.warnings.length })}</b>
          <ul>
            {preview.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      <p className="muted small">{t('detail.projFileNoWrite')}</p>
      {(onConfirm || onCancel) && (
        <p className="actions">
          <button
            type="button"
            className="btn-primary btn-with-icon"
            disabled={busy || preview.blocked || preview.items.length === 0}
            title={t('detail.projFileConfirmTitle')}
            onClick={onConfirm}
          >
            <CheckIcon size={14} />
            {busy ? t('detail.projFileWorking') : t('detail.projFileConfirm')}
          </button>
          <button
            type="button"
            className="btn-secondary btn-icon proj-icon-btn"
            disabled={busy}
            title={t('detail.projFileCancel')}
            aria-label={t('detail.projFileCancel')}
            onClick={onCancel}
          >
            <XIcon size={14} />
          </button>
        </p>
      )}
    </div>
  );
}

/** O que a importação fez: quantos entraram e foram sobrescritos, onde ficou a cópia anterior e o que recadastrar. */
export function ImportDone({ result }: { result: ProjectImportResult }) {
  return (
    <div role="status" className="proj-done">
      <p>{t('detail.projFileDone', { created: result.created.length, overwritten: result.overwritten.length })}</p>
      <p className="muted small">{t('detail.projFileBackup', { path: result.backup })}</p>
      {result.recadastrar.length > 0 && (
        <p className="person-note small">{t('detail.projFileRecadastrarDone', { list: result.recadastrar.join(', ') })}</p>
      )}
    </div>
  );
}

export function ProjectFile({
  projectId,
  projectName,
  onImported,
}: {
  projectId: string;
  projectName: string;
  /** A importação gravou: o quadro e o detalhe do projeto relêem. */
  onImported: () => void;
}) {
  const [busy, setBusy] = useState<'export' | 'preview' | 'import' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // O arquivo lido fica aqui até confirmar ou cancelar: é ele que vai no POST da importação.
  const [pending, setPending] = useState<{ file: unknown; name: string; preview: ProjectImportPreview } | null>(null);
  const [done, setDone] = useState<ProjectImportResult | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const fail = (e: unknown) => {
    if (!isPairingError(e)) setError((e as Error).message);
  };

  const exportProject = async () => {
    setBusy('export');
    setError(null);
    setDone(null);
    try {
      download(projectFileName(projectName, new Date()), await api.exportProject(projectId));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setDone(null);
    setPending(null);
    if (file.size > PROJECT_MAX_BYTES) return setError(t('detail.projFileTooBig'));
    setBusy('preview');
    try {
      let body: unknown;
      try {
        body = JSON.parse(await file.text());
      } catch {
        throw new Error(t('detail.projFileNotJson'));
      }
      const preview = await api.previewProjectImport(projectId, body);
      if (!preview) throw new Error(t('detail.projFileNoProject'));
      setPending({ file: body, name: file.name, preview });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
      // Escolher o mesmo arquivo de novo (depois de consertar algo) tem de disparar o change outra vez.
      if (input.current) input.current.value = '';
    }
  };

  const confirm = async () => {
    if (!pending || pending.preview.blocked) return;
    setBusy('import');
    setError(null);
    try {
      const out = await api.importProject(projectId, pending.file, pending.preview.planHash);
      if (!out) throw new Error(t('detail.projFileNoProject'));
      setDone(out);
      setPending(null);
      onImported();
    } catch (e) {
      // 409 `config-changed`: o projeto mudou depois da prévia. A prévia velha não vale mais, e nada foi gravado.
      if (e instanceof ApiError && e.code === 'config-changed') setPending(null);
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="section proj-file">
      <h3>{t('detail.projFileTitle')}</h3>
      <p className="muted small">{t('detail.projFileIntro')}</p>
      <p className="small">{t('detail.projFileNot')}</p>
      <p className="actions">
        <button
          type="button"
          className="btn-secondary btn-icon proj-icon-btn"
          disabled={busy !== null}
          title={t('detail.projFileExportTitle')}
          aria-label={t('detail.projFileExport')}
          onClick={() => void exportProject()}
        >
          <DownloadIcon size={16} />
        </button>
        <button
          type="button"
          className="btn-secondary btn-icon proj-icon-btn"
          disabled={busy !== null}
          title={t('detail.projFileImportTitle')}
          aria-label={t('detail.projFileImport')}
          onClick={() => input.current?.click()}
        >
          <UploadIcon size={16} />
        </button>
        {busy && <span className="muted small">{t('detail.projFileWorking')}</span>}
        <input
          ref={input}
          type="file"
          accept="application/json,.json"
          hidden
          aria-label={t('detail.projFileImport')}
          onChange={(e) => void pick(e.target.files?.[0])}
        />
      </p>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      {pending && (
        <ImportPreview
          preview={pending.preview}
          fileName={pending.name}
          busy={busy === 'import'}
          onConfirm={() => void confirm()}
          onCancel={() => setPending(null)}
        />
      )}
      {done && <ImportDone result={done} />}
    </section>
  );
}
