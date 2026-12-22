// Cofre do .env: lista só os NOMES (com definida/vazia). O valor de UMA variável vem ao clicar no olho e some ao revelar outra, ao sair do campo, ao perder o foco da
// janela, ao fechar o arquivo ou após 30 s. O valor revelado e o que se digita moram só no estado deste componente: nada de store global, localStorage, cache ou URL.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { FileApiError, envApi, type EnvVarInfo } from '../api';
import type { FixNote } from '../chat/fixSecret';
import { t, type MsgKey } from '../i18n';
import { EyeIcon, EyeOffIcon, PencilIcon, PlusIcon, TrashIcon } from '../icons';
import { REVEAL_MS, valueRows, varNameProblem, type VarNameProblem } from './envRules';

type List = 'loading' | { error: string } | { vars: EnvVarInfo[] };

const NAME_PROBLEM: Record<VarNameProblem, MsgKey> = { empty: 'files.env.nameEmpty', invalid: 'files.env.nameInvalid', exists: 'files.env.nameExists' };

/** Recusa do servidor em palavras (o texto dele vem só em português, e nunca traz valor). */
function envProblem(err: unknown): string {
  if (err instanceof FileApiError) {
    if (err.status === 403) return t('files.forbidden');
    if (err.status === 404) return t('files.notFound');
    if (err.status === 413) return t('files.tooBig');
    if (err.status === 415) return t('files.binary');
    if (err.status === 422) return t('files.env.malformed');
  }
  return (err as Error).message;
}

const isStatus = (err: unknown, status: number) => err instanceof FileApiError && err.status === status;

/** `outside`: o "abrir fora" (o arquivo inteiro no editor de texto do computador, sem passar pela tela). */
export function EnvVault({
  projectId,
  path,
  outside,
}: {
  projectId: string;
  path: string;
  outside: { busy: boolean; note?: FixNote; onOpen: () => void };
}) {
  const [list, setList] = useState<List>('loading');
  const [revealed, setRevealed] = useState<{ name: string; value: string } | null>(null);
  const [revealing, setRevealing] = useState<string | null>(null);
  /** Formulário aberto: o nome da variável que se edita, ou `null` para uma nova. */
  const [form, setForm] = useState<{ name: string | null } | null>(null);
  /** Variável com a pergunta "Apagar?" aberta. */
  const [asking, setAsking] = useState<string | null>(null);
  const [erasing, setErasing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  /** mtimeMs do disco na última leitura da lista: a base de toda gravação (se mudou, o servidor responde 409). */
  const mtime = useRef(0);
  /** Cada revelar/esconder/fechar sobe o número: a resposta atrasada de um revelar antigo é descartada. */
  const seq = useRef(0);

  const load = useCallback(async () => {
    try {
      const r = await envApi.list(projectId, path);
      mtime.current = r.mtimeMs;
      setList({ vars: r.vars });
    } catch (e) {
      setList({ error: envProblem(e) });
    }
  }, [projectId, path]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );

  const hide = useCallback(() => {
    seq.current++;
    setRevealed(null);
    setRevealing(null);
  }, []);

  // Enquanto há valor na tela: some em 30 s, e some se a janela perde o foco ou a aba fica escondida.
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(hide, REVEAL_MS);
    const onHidden = () => document.hidden && hide();
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', onHidden);
    };
  }, [revealed, hide]);

  const reveal = async (name: string) => {
    if (revealed?.name === name) return hide();
    const mine = ++seq.current;
    setRevealed(null);
    setRevealing(name);
    setNotice(null);
    try {
      const r = await envApi.reveal(projectId, path, name);
      if (seq.current !== mine) return;
      setRevealing(null);
      setRevealed({ name, value: r.value });
    } catch (e) {
      if (seq.current !== mine) return;
      setRevealing(null);
      if (isStatus(e, 404)) {
        setNotice(t('files.env.gone'));
        void load();
      } else setNotice(envProblem(e));
    }
  };

  const startForm = (name: string | null) => {
    hide();
    setAsking(null);
    setNotice(null);
    setForm((f) => (f && f.name === name && name === null ? null : { name }));
  };

  const startAsk = (name: string) => {
    hide();
    setForm(null);
    setNotice(null);
    setAsking(name);
  };

  /** Grava UMA variável. Devolve a mensagem de erro (para o formulário ficar aberto), ou null se gravou. */
  const save = async (name: string, value: string): Promise<string | null> => {
    try {
      await envApi.set(projectId, path, name, value, mtime.current);
    } catch (e) {
      if (isStatus(e, 409)) {
        await load();
        return t('files.env.conflict');
      }
      return envProblem(e);
    }
    setForm(null);
    await load();
    return null;
  };

  const erase = async (name: string) => {
    setErasing(true);
    setNotice(null);
    let reload = true;
    try {
      await envApi.remove(projectId, path, name, mtime.current);
    } catch (e) {
      setNotice(isStatus(e, 409) ? t('files.env.conflict') : isStatus(e, 404) ? t('files.env.gone') : envProblem(e));
      // 409 e 404: o arquivo não é mais o que a lista mostrava, e relê. Outro erro deixa a lista como está.
      reload = isStatus(e, 409) || isStatus(e, 404);
    }
    if (reload) await load();
    setErasing(false);
    setAsking(null);
  };

  const vars = typeof list === 'object' && 'vars' in list ? list.vars : null;

  return (
    <div className="env-vault" role="group" aria-label={t('files.env.label', { path })}>
      <div className="env-tools">
        <button
          type="button"
          className="btn-secondary env-add"
          title={t('files.env.addTitle')}
          aria-pressed={form?.name === null}
          disabled={!vars}
          onClick={() => startForm(null)}
        >
          <PlusIcon size={12} />
          {t('files.env.add')}
        </button>
        <button type="button" className="btn-secondary env-outside" title={t('files.env.outsideTitle')} disabled={outside.busy} onClick={outside.onOpen}>
          {t('files.env.outside')}
        </button>
      </div>
      <p className="env-notice" role="note">
        {t('files.env.notice')}
      </p>
      {outside.note && (
        <p className={`small${outside.note.ok ? '' : ' error'}`} role={outside.note.ok ? 'status' : 'alert'}>
          {outside.note.text}
        </p>
      )}
      {notice && (
        <p className="error small env-problem" role="alert">
          {notice}
        </p>
      )}
      {form?.name === null && <EnvForm key="new" fixedName={null} existing={vars?.map((v) => v.name) ?? []} onCancel={() => setForm(null)} onSave={save} />}
      {list === 'loading' && <p className="muted small">{t('files.env.loading')}</p>}
      {typeof list === 'object' && 'error' in list && <p className="files-blocked">{list.error}</p>}
      {vars && vars.length === 0 && <p className="muted small">{t('files.env.empty')}</p>}
      {vars && vars.length > 0 && (
        <ul className="env-list">
          {vars.map((v) => {
            const shown = revealed?.name === v.name ? revealed : null;
            return (
              <li
                key={v.name}
                className="env-row"
                onBlur={(e) => {
                  // Saiu do cofre (clicou fora): esconde. Foco que vai para outro controle do cofre não conta: esconder no mousedown faria a lista subir e o clique
                  // errar o botão; revelar outro, editar, apagar e criar já escondem sozinhos.
                  if (shown && !e.currentTarget.closest('.env-vault')?.contains(e.relatedTarget as Node | null)) hide();
                }}
              >
                <div className="env-row-main">
                  <span className="env-name mono" title={v.name}>
                    {v.name}
                  </span>
                  {v.ocorrencias > 1 && (
                    <span className="env-dups" title={t('files.env.dups', { n: v.ocorrencias })}>
                      ×{v.ocorrencias}
                    </span>
                  )}
                  <span className={`env-state ${v.state === 'definida' ? 'is-set' : 'is-empty'}`}>{t(v.state === 'definida' ? 'files.env.stateSet' : 'files.env.stateEmpty')}</span>
                  <span className="env-acts">
                    <button
                      type="button"
                      className="btn-secondary btn-icon env-act"
                      aria-label={t(shown ? 'files.env.hide' : 'files.env.reveal', { name: v.name })}
                      title={t(shown ? 'files.env.hide' : 'files.env.reveal', { name: v.name })}
                      aria-pressed={shown !== null}
                      aria-busy={revealing === v.name}
                      onClick={() => void reveal(v.name)}
                    >
                      {shown ? <EyeOffIcon /> : <EyeIcon />}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-icon env-act"
                      aria-label={t('files.env.edit', { name: v.name })}
                      title={t('files.env.edit', { name: v.name })}
                      aria-pressed={form?.name === v.name}
                      onClick={() => startForm(v.name)}
                    >
                      <PencilIcon size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-icon env-act is-danger"
                      aria-label={t('files.env.delete', { name: v.name })}
                      title={t('files.env.delete', { name: v.name })}
                      onClick={() => startAsk(v.name)}
                    >
                      <TrashIcon />
                    </button>
                  </span>
                </div>
                {shown && (
                  <textarea
                    className="env-value mono"
                    readOnly
                    autoFocus
                    spellCheck={false}
                    rows={valueRows(shown.value)}
                    value={shown.value}
                    aria-label={t('files.env.revealed', { name: v.name })}
                  />
                )}
                {form?.name === v.name && <EnvForm key={v.name} fixedName={v.name} existing={[]} onCancel={() => setForm(null)} onSave={save} />}
                {asking === v.name && (
                  <div className="env-confirm" role="alert">
                    <span>{t('files.env.deleteAsk', { name: v.name })}</span>
                    <span className="env-confirm-actions">
                      <button type="button" className="btn-secondary" onClick={() => setAsking(null)} disabled={erasing}>
                        {t('files.env.cancel')}
                      </button>
                      <button type="button" className="btn-secondary is-danger" onClick={() => void erase(v.name)} disabled={erasing} aria-busy={erasing}>
                        {t('files.env.deleteYes')}
                      </button>
                    </span>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Nome (só na variável nova) e valor em campo de senha, com o olho para ver o que se digitou. Esc cancela, Enter salva. */
function EnvForm({
  fixedName,
  existing,
  onCancel,
  onSave,
}: {
  fixedName: string | null;
  existing: string[];
  onCancel: () => void;
  onSave: (name: string, value: string) => Promise<string | null>;
}) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nameId = useId();
  const valueId = useId();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (fixedName === null) {
      const problem = varNameProblem(name, existing);
      if (problem) return setError(t(NAME_PROBLEM[problem]));
    }
    setBusy(true);
    setError(null);
    const err = await onSave(fixedName ?? name.trim(), value);
    // Deu certo: o formulário some (o pai o desmonta); só volta ao normal se ficou aberto.
    setBusy(false);
    setError(err);
  };

  return (
    <form
      className="env-form"
      autoComplete="off"
      noValidate
      onSubmit={(e) => void submit(e)}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        onCancel();
      }}
    >
      {fixedName === null && (
        <div className="env-field">
          <label htmlFor={nameId}>{t('files.env.nameLabel')}</label>
          <input id={nameId} type="text" className="mono" value={name} maxLength={200} autoFocus autoComplete="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />
        </div>
      )}
      <div className="env-field">
        <label htmlFor={valueId}>{t('files.env.valueLabel')}</label>
        <span className="env-pass">
          <input
            id={valueId}
            type={show ? 'text' : 'password'}
            className="mono"
            value={value}
            placeholder={fixedName === null ? '' : t('files.env.valueEditHint')}
            autoFocus={fixedName !== null}
            autoComplete="new-password"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            onChange={(e) => setValue(e.target.value)}
          />
          <button
            type="button"
            className="btn-secondary btn-icon env-act"
            aria-pressed={show}
            aria-label={t(show ? 'files.env.hideTyped' : 'files.env.showTyped')}
            title={t(show ? 'files.env.hideTyped' : 'files.env.showTyped')}
            onClick={() => setShow((s) => !s)}
          >
            {show ? <EyeOffIcon /> : <EyeIcon />}
          </button>
        </span>
      </div>
      {error && (
        <p className="error small env-problem" role="alert">
          {error}
        </p>
      )}
      <p className="env-form-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>
          {t('files.env.cancel')}
        </button>
        <button type="submit" className="btn-primary" disabled={busy} aria-busy={busy}>
          {busy ? t('files.env.saving') : t('files.env.save')}
        </button>
      </p>
    </form>
  );
}
