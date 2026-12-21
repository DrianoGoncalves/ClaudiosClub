import { useEffect, useId, useState, type FormEvent } from 'react';
import { api, isPairingError, type LocalExecView } from '../api';
import { t } from '../i18n';
import { CheckIcon, PlusIcon, PowerIcon, TrashIcon, UndoIcon, XIcon } from '../icons';
import { askConfirm } from '../lib/dialogStore';
import { commandAddError, commandRemoveError, draftOf, EMPTY_STAGING, stagingBody, stagingErrors, type StagingDraft, type StagingErrors, type StagingField, type StagingView } from './remoteRules';

// No detalhe do projeto, perto de Servidores (SSH e FTP): a política de comandos locais proibidos (`/local-exec`) e o staging remoto (`/staging`).
// O servidor é quem vale: a tela só confere o formato para ajudar quem digita e mostra o erro que ele devolver. O script e a checagem de saúde
// rodam no VPS, por isso o staging só se lê e se grava por esta tela.

export interface RemoteExecViewProps {
  policy: LocalExecView;
  /** Nomes das conexões SSH completas do projeto (as únicas que o servidor aceita no staging). */
  connections: string[];
  /** O projeto já tem staging gravado (liga o botão de apagar). */
  hasStaging: boolean;
  staging: StagingDraft;
  /** Erros de formato dos campos: só se mostram depois da primeira tentativa de gravar (`showErrors`). */
  errors: StagingErrors;
  showErrors: boolean;
  newCommand: string;
  /** Texto pronto (já traduzido ou vindo do servidor) por área. */
  policyError: string | null;
  stagingError: string | null;
  stagingSaved: boolean;
  busy: boolean;
  onToggle: () => void;
  onNewCommand: (v: string) => void;
  onAddCommand: () => void;
  onRemoveCommand: (name: string) => void;
  onResetCommands: () => void;
  onStaging: (patch: Partial<StagingDraft>) => void;
  onSaveStaging: () => void;
  onRemoveStaging: () => void;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export function RemoteExecView(p: RemoteExecViewProps) {
  const id = useId();
  const f = (name: string) => `${id}-${name}`;
  const err = (field: StagingField) => (p.showErrors && p.errors[field] ? t(p.errors[field]!) : null);
  const { policy, staging } = p;
  const field = (name: StagingField, label: string, input: React.ReactNode) => (
    <label htmlFor={f(name)}>
      {label}
      {input}
      {err(name) && (
        <span className="error small" id={f(`${name}-err`)} role="alert">
          {err(name)}
        </span>
      )}
    </label>
  );
  const attrs = (name: StagingField) => ({
    id: f(name),
    'aria-invalid': err(name) ? (true as const) : undefined,
    'aria-describedby': err(name) ? f(`${name}-err`) : undefined,
    disabled: p.busy,
  });
  return (
    <section className="section remote-exec">
      <h3>{t('office.remoteTitle')}</h3>
      <p className="muted small">{t('office.remoteIntro')}</p>

      <div className={`remote-policy${policy.enabled ? '' : ' is-off'}`}>
        <div className="remote-row">
          <strong id={f('policy')}>{t('office.remotePolicy')}</strong>
          <button
            type="button"
            className="btn-secondary btn-toggle btn-with-icon"
            aria-pressed={policy.enabled}
            aria-labelledby={f('policy')}
            disabled={p.busy}
            title={t(policy.enabled ? 'office.remotePolicyOnTitle' : 'office.remotePolicyOffTitle')}
            onClick={p.onToggle}
          >
            <PowerIcon size={14} />
            {t(policy.enabled ? 'office.remoteOn' : 'office.remoteOff')}
          </button>
        </div>
        <p className="muted small">{t('office.remotePolicyHint')}</p>
        {policy.codexWarning && <p className="conn-warn" role="note">{t('office.remoteCodexWarning')}</p>}
        <ul className="remote-cmds" aria-label={t('office.remoteCommands')}>
          {policy.commands.map((c) => (
            <li key={c}>
              <code>{c}</code>
              <button
                type="button"
                className="btn-secondary btn-icon remote-icon-btn"
                disabled={p.busy}
                title={t('office.remoteCommandRemove', { name: c })}
                aria-label={t('office.remoteCommandRemove', { name: c })}
                onClick={() => p.onRemoveCommand(c)}
              >
                <XIcon size={12} />
              </button>
            </li>
          ))}
        </ul>
        <form
          className="remote-cmd-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            p.onAddCommand();
          }}
        >
          <input
            type="text"
            className="guide-path-input"
            value={p.newCommand}
            maxLength={40}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            placeholder={t('office.remoteCommandPlaceholder')}
            aria-label={t('office.remoteCommandNew')}
            aria-invalid={p.policyError ? true : undefined}
            aria-describedby={p.policyError ? f('policy-err') : undefined}
            disabled={p.busy}
            onChange={(e) => p.onNewCommand(e.target.value)}
          />
          <button
            type="submit"
            className="btn-secondary btn-icon remote-icon-btn"
            disabled={p.busy || !p.newCommand.trim()}
            title={t('office.remoteCommandAdd')}
            aria-label={t('office.remoteCommandAdd')}
          >
            <PlusIcon size={14} />
          </button>
          {!sameList(policy.commands, policy.defaults) && (
            <button
              type="button"
              className="btn-secondary btn-icon remote-icon-btn"
              disabled={p.busy}
              title={t('office.remoteCommandsReset', { list: policy.defaults.join(', ') })}
              aria-label={t('office.remoteCommandsReset', { list: policy.defaults.join(', ') })}
              onClick={p.onResetCommands}
            >
              <UndoIcon size={14} />
            </button>
          )}
        </form>
        {p.policyError && (
          <p className="error small" id={f('policy-err')} role="alert">
            {p.policyError}
          </p>
        )}
      </div>

      <h4>{t('office.remoteStaging')}</h4>
      <p className="muted small">{t('office.remoteStagingIntro')}</p>
      {p.connections.length === 0 && <p className="muted small">{t('office.remoteNoConnections')}</p>}
      <form
        className="conn-form remote-staging"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          p.onSaveStaging();
        }}
      >
        {field(
          'connection',
          t('office.remoteConnection'),
          <select className="setting-select" value={staging.connection} onChange={(e) => p.onStaging({ connection: e.target.value })} {...attrs('connection')}>
            <option value="">{t('office.remoteConnectionPick')}</option>
            {/* Conexão gravada que sumiu da lista continua à vista, para a tela não esconder o erro. */}
            {staging.connection && !p.connections.includes(staging.connection) && <option value={staging.connection}>{staging.connection}</option>}
            {p.connections.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>,
        )}
        {field(
          'deployScript',
          t('office.remoteScript'),
          <input
            type="text"
            className="mono"
            value={staging.deployScript}
            maxLength={301}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            placeholder={t('office.remoteScriptPlaceholder')}
            onChange={(e) => p.onStaging({ deployScript: e.target.value })}
            {...attrs('deployScript')}
          />,
        )}
        {field(
          'url',
          t('office.remoteUrl'),
          <input
            type="text"
            inputMode="url"
            className="mono"
            value={staging.url}
            maxLength={290}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            placeholder={t('office.remoteUrlPlaceholder')}
            onChange={(e) => p.onStaging({ url: e.target.value })}
            {...attrs('url')}
          />,
        )}
        <div className="remote-health">
          <div className="segmented" role="group" aria-label={t('office.remoteHealth')}>
            {(['url', 'command'] as const).map((k) => (
              <button
                key={k}
                type="button"
                className="btn-secondary btn-toggle"
                aria-pressed={staging.healthKind === k}
                disabled={p.busy}
                onClick={() => p.onStaging({ healthKind: k, health: '' })}
              >
                {t(k === 'url' ? 'office.remoteHealthUrl' : 'office.remoteHealthCommand')}
              </button>
            ))}
          </div>
          {field(
            'health',
            t(staging.healthKind === 'url' ? 'office.remoteHealthUrlLabel' : 'office.remoteHealthCommandLabel'),
            <input
              type="text"
              className="mono"
              value={staging.health}
              maxLength={staging.healthKind === 'url' ? 290 : 500}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              placeholder={t(staging.healthKind === 'url' ? 'office.remoteHealthUrlPlaceholder' : 'office.remoteHealthCommandPlaceholder')}
              onChange={(e) => p.onStaging({ health: e.target.value })}
              {...attrs('health')}
            />,
          )}
        </div>
        <div className="grid2">
          {field(
            'timeoutSec',
            t('office.remoteTimeout'),
            <input type="text" inputMode="numeric" maxLength={4} value={staging.timeoutSec} onChange={(e) => p.onStaging({ timeoutSec: e.target.value })} {...attrs('timeoutSec')} />,
          )}
          {field(
            'healthRetries',
            t('office.remoteRetries'),
            <input type="text" inputMode="numeric" maxLength={2} value={staging.healthRetries} onChange={(e) => p.onStaging({ healthRetries: e.target.value })} {...attrs('healthRetries')} />,
          )}
        </div>
        <p className="actions">
          <button type="submit" className="btn-primary btn-icon remote-icon-btn" disabled={p.busy} title={t('office.remoteSave')} aria-label={t('office.remoteSave')}>
            <CheckIcon size={14} />
          </button>
          {p.hasStaging && (
            <button
              type="button"
              className="btn-secondary btn-icon remote-icon-btn"
              disabled={p.busy}
              title={t('office.remoteRemove')}
              aria-label={t('office.remoteRemove')}
              onClick={p.onRemoveStaging}
            >
              <TrashIcon size={14} />
            </button>
          )}
          {p.stagingSaved && (
            <span className="ok small" role="status">
              {t('office.remoteSaved')}
            </span>
          )}
        </p>
        {p.stagingError && (
          <p className="error small" role="alert">
            {p.stagingError}
          </p>
        )}
      </form>
    </section>
  );
}

/** A seção "Execução remota" do detalhe do projeto: lê e grava a política e o staging pelas rotas do servidor. */
export function RemoteExec({ projectId }: { projectId: string }) {
  const [policy, setPolicy] = useState<LocalExecView | null>(null);
  const [saved, setSaved] = useState<StagingView | null>(null);
  const [staging, setStaging] = useState<StagingDraft>(EMPTY_STAGING);
  const [connections, setConnections] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [stagingError, setStagingError] = useState<string | null>(null);
  const [stagingSaved, setStagingSaved] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [newCommand, setNewCommand] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setPolicy(null);
    setSaved(null);
    setStaging(EMPTY_STAGING);
    setLoadError(null);
    setPolicyError(null);
    setStagingError(null);
    setStagingSaved(false);
    setShowErrors(false);
    Promise.all([api.localExec(projectId), api.staging(projectId), api.connections(projectId)]).then(
      ([p, s, conns]) => {
        if (!live) return;
        setPolicy(p.localExec);
        setSaved(s.staging);
        setStaging(draftOf(s.staging));
        setConnections(conns.filter((c) => c.protocol === 'ssh' && c.complete).map((c) => c.name));
      },
      (e: Error) => live && !isPairingError(e) && setLoadError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId]);

  /** Roda um pedido de política: o erro do servidor fica na linha da política; pareamento recusado é do aviso do App. */
  const savePolicy = async (patch: { enabled?: boolean; commands?: string[] }) => {
    setBusy(true);
    setPolicyError(null);
    try {
      setPolicy((await api.saveLocalExec(projectId, patch)).localExec);
      return true;
    } catch (e) {
      if (!isPairingError(e)) setPolicyError(t('office.remoteApiError', { error: (e as Error).message }));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!policy) return loadError ? <p className="error small">{t('office.remoteLoadError', { error: loadError })}</p> : null;

  const errors = stagingErrors(staging, connections);
  const props: RemoteExecViewProps = {
    policy,
    connections,
    hasStaging: saved !== null,
    staging,
    errors,
    showErrors,
    newCommand,
    policyError,
    stagingError,
    stagingSaved,
    busy,
    onToggle: () => void savePolicy({ enabled: !policy.enabled }),
    onNewCommand: (v) => {
      setNewCommand(v);
      setPolicyError(null);
    },
    onAddCommand: () => {
      const bad = commandAddError(policy.commands, newCommand);
      if (bad) return setPolicyError(t(bad, { max: 20 }));
      void savePolicy({ commands: [...policy.commands, newCommand.trim().toLowerCase()] }).then((ok) => ok && setNewCommand(''));
    },
    onRemoveCommand: (name) => {
      const bad = commandRemoveError(policy.commands);
      if (bad) return setPolicyError(t(bad));
      void savePolicy({ commands: policy.commands.filter((c) => c !== name) });
    },
    onResetCommands: () => void savePolicy({ commands: policy.defaults }),
    onStaging: (patch) => {
      setStaging((d) => ({ ...d, ...patch }));
      setStagingError(null);
      setStagingSaved(false);
    },
    onSaveStaging: async () => {
      setShowErrors(true);
      setStagingSaved(false);
      if (Object.keys(errors).length > 0) return;
      setBusy(true);
      setStagingError(null);
      try {
        const r = await api.saveStaging(projectId, stagingBody(staging));
        setSaved(r.staging);
        setStaging(draftOf(r.staging));
        setShowErrors(false);
        setStagingSaved(true);
      } catch (e) {
        if (!isPairingError(e)) setStagingError(t('office.remoteApiError', { error: (e as Error).message }));
      } finally {
        setBusy(false);
      }
    },
    onRemoveStaging: async () => {
      if (!(await askConfirm(t('office.remoteRemoveConfirm')))) return;
      setBusy(true);
      setStagingError(null);
      try {
        await api.removeStaging(projectId);
        setSaved(null);
        setStaging(EMPTY_STAGING);
        setShowErrors(false);
        setStagingSaved(false);
      } catch (e) {
        if (!isPairingError(e)) setStagingError(t('office.remoteApiError', { error: (e as Error).message }));
      } finally {
        setBusy(false);
      }
    },
  };
  return <RemoteExecView {...props} />;
}
