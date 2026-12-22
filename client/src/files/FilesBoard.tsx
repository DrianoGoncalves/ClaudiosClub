// Arquivos do projeto: árvore à esquerda (cada pasta é lida ao abrir), editor à direita que salva só pelo botão "Salvar" (ou Ctrl+S).
// No celular, uma coisa por vez: a árvore, e ao abrir um arquivo o editor ocupa a tela (volta pelo "‹ Arquivos").
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { FileApiError, filesApi, type FileEntry } from '../api';
import { fixNoteOf, runFix, type FixNote } from '../chat/fixSecret';
import { t, type MsgKey } from '../i18n';
import { isLocalPage } from '../office/folderPick';
import { FileIcon, FolderIcon, LockIcon, PlusIcon, TrashIcon } from '../icons';
import { foldersToShow, isWithin, joinPath, nameProblem, parentOf, type NameProblem } from './newEntry';
import { previewKind } from './previewKind';
import { isEnvPath } from './envRules';
import { EnvVault } from './EnvVault';
import { MarkdownPreview } from './MarkdownPreview';
import { JsonPreview } from './JsonPreview';
import { askConfirm } from '../lib/dialogStore';

const CodeEditor = lazy(() => import('./CodeEditor'));

type Dir = { entries: FileEntry[] } | { error: string } | 'loading';
/** Arquivo aberto: `content` é o que está no editor, `saved` o que está no disco (na versão `mtimeMs`). */
interface Doc {
  path: string;
  content: string;
  saved: string;
  mtimeMs: number;
}
type Opened =
  | { path: string; state: 'loading' }
  | { path: string; state: 'image'; src: string }
  | { path: string; state: 'blocked'; reason: string }
  /** Segredo: o Club nunca mostra o texto; o "clique aqui" abre o arquivo no editor do computador. `busy` = abrindo; `note` = o que o último clique deu. */
  | { path: string; state: 'locked'; busy?: true; note?: FixNote }
  /** `.env`: o cofre (só nomes; valor revelado um por vez). `busy`/`note` = o "abrir fora" dele, como no `locked`. */
  | { path: string; state: 'env'; busy?: true; note?: FixNote }
  /** `line` = a linha onde o editor abre (o "Corrigir" do aviso de segredo). */
  | { path: string; state: 'ok'; doc: Doc; rev: number; line?: number };
type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

const byKind = (a: FileEntry, b: FileEntry) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1);

function blockedReason(err: unknown): string {
  if (err instanceof FileApiError) {
    if (err.status === 403) return t('files.forbidden');
    if (err.status === 404) return t('files.notFound');
    if (err.status === 413) return t('files.tooBig');
    if (err.status === 415) return t('files.binary');
  }
  return (err as Error).message;
}

/** Recusa do servidor ao apagar, em palavras (o texto dele vem só em português). */
function deleteProblem(err: unknown, isDir: boolean): string {
  if (err instanceof FileApiError && err.code !== 'needs-pairing') {
    if (err.status === 403) return t('files.deleteForbidden');
    if (err.status === 404) return t('files.deleteGone');
    if (err.status === 409) return t(isDir ? 'files.deleteBusy' : 'files.deleteBusyFile');
    if (err.status === 413) return t('files.deleteTooBig');
  }
  return (err as Error).message;
}

/** `openPath`: arquivo que já abre no editor (ex.: o guia SPEC.md, pelo painel do projeto); `openLine`: a linha dele onde o editor já abre (o "Corrigir" do aviso de segredo). */
export function FilesBoard({
  projectId,
  projectName,
  openPath,
  openLine,
  onClose,
}: {
  projectId: string;
  projectName: string;
  openPath?: string | null;
  openLine?: number | null;
  onClose: () => void;
}) {
  const [dirs, setDirs] = useState<Record<string, Dir>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']));
  const [opened, setOpened] = useState<Opened | null>(null);
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  /** mtimeMs do disco no 409; enquanto houver, o salvar fica desligado. */
  const [conflict, setConflict] = useState<number | null>(null);
  /** No celular: true = mostra o editor no lugar da árvore. */
  const [editing, setEditing] = useState(false);
  /** Há mudança que ainda não foi para o disco (`content !== saved`). */
  const [dirty, setDirty] = useState(false);
  /** Pasta onde "+ Arquivo"/"+ Pasta" criam: a última pasta clicada, ou a do arquivo aberto ("" = raiz). */
  const [targetDir, setTargetDir] = useState('');
  const [creating, setCreating] = useState<'file' | 'dir' | null>(null);
  /** O último item clicado na árvore: é o que o "Apagar" apaga. */
  const [selected, setSelected] = useState<FileEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** Como mostrar um arquivo com visualização (.md/.markdown, .json): o texto (editor) ou formatado. Vale para os próximos também; os outros arquivos ignoram. */
  const [view, setView] = useState<'code' | 'preview'>('code');

  const doc = useRef<Doc | null>(null);
  const conflictRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);
  const inflight = useRef<Promise<void> | null>(null);
  const rev = useRef(0);

  const loadDir = useCallback(
    (path: string) => {
      setDirs((d) => ({ ...d, [path]: 'loading' }));
      filesApi.tree(projectId, path).then(
        (r) => setDirs((d) => ({ ...d, [path]: { entries: [...r.entries].sort(byKind) } })),
        (e: Error) => setDirs((d) => ({ ...d, [path]: { error: e.message } })),
      );
    },
    [projectId],
  );

  useEffect(() => loadDir(''), [loadDir]);

  const markConflict = (m: number | null) => {
    conflictRef.current = m;
    setConflict(m);
  };

  /** Só chama o setState quando o valor muda, para não renderizar a cada tecla. */
  const markDirty = (v: boolean) => {
    if (dirtyRef.current === v) return;
    dirtyRef.current = v;
    setDirty(v);
  };

  /** Grava o que mudou (se mudou), só por ação da pessoa. Uma escrita por vez; o que for digitado durante ela fica como não salvo. */
  const flush = useCallback(async (): Promise<void> => {
    if (inflight.current) await inflight.current;
    const d = doc.current;
    if (!d || d.content === d.saved || conflictRef.current !== null) return;
    const content = d.content;
    setStatus('saving');
    setSaveError(null);
    inflight.current = filesApi
      .write(projectId, d.path, content, d.mtimeMs)
      .then(
        (r) => {
          d.saved = content;
          d.mtimeMs = r.mtimeMs;
          if (doc.current !== d) return;
          markDirty(d.content !== d.saved);
          setStatus(d.content === content ? 'saved' : 'idle');
        },
        (e: unknown) => {
          if (doc.current !== d) return;
          if (e instanceof FileApiError && e.status === 409) {
            markConflict(e.mtimeMs ?? 0);
            setStatus('conflict');
          } else {
            setSaveError((e as Error).message);
            setStatus('error');
          }
        },
      )
      .finally(() => {
        inflight.current = null;
      });
    await inflight.current;
  }, [projectId]);

  const edit = (text: string) => {
    const d = doc.current;
    if (!d) return;
    d.content = text;
    markDirty(text !== d.saved);
    if (conflictRef.current !== null) return;
    if (text === d.saved) setStatus('saved');
  };

  /** Pode sair do arquivo atual? Não salva sozinho: com conflito ou mudança pendente, só se a pessoa aceitar perdê-la. */
  const leave = async (): Promise<boolean> => {
    if (inflight.current) await inflight.current;
    if (conflictRef.current !== null) return (await askConfirm(t('files.discardConflict')));
    const d = doc.current;
    if (d && d.content !== d.saved) return (await askConfirm(t('files.unsavedLeave')));
    return true;
  };

  const load = async (path: string, line?: number) => {
    doc.current = null;
    markConflict(null);
    markDirty(false);
    setStatus('idle');
    setSaveError(null);
    setOpened({ path, state: 'loading' });
    if (filesApi.isImage(path)) {
      // Imagem: só visualização. O arquivo segue sem edição (binário), e o navegador pede os bytes ao servidor.
      setOpened({ path, state: 'image', src: filesApi.imageUrl(projectId, path, ++rev.current) });
      return;
    }
    try {
      const r = await filesApi.read(projectId, path);
      const d: Doc = { path, content: r.content, saved: r.content, mtimeMs: r.mtimeMs };
      doc.current = d;
      setOpened({ path, state: 'ok', doc: d, rev: ++rev.current, ...(line && { line }) });
    } catch (e) {
      setOpened({ path, state: 'blocked', reason: blockedReason(e) });
    }
  };

  const select = (entry: FileEntry) => {
    setSelected(entry);
    setDeleteError(null);
  };

  const openFile = async (entry: FileEntry, line?: number) => {
    select(entry);
    setTargetDir(parentOf(entry.path));
    setEditing(true);
    if (opened?.path === entry.path) return;
    if (!(await leave())) return;
    if (entry.locked) {
      doc.current = null;
      markConflict(null);
      markDirty(false);
      setStatus('idle');
      setOpened({ path: entry.path, state: isEnvPath(entry.path) ? 'env' : 'locked' });
      return;
    }
    await load(entry.path, line);
  };

  /**
   * "Clique aqui" do segredo: o servidor abre o arquivo no editor de texto do computador; o conteúdo não vem para a tela (esta função nunca lê o arquivo).
   * A resposta só vale se o arquivo ainda é o aberto: quem trocou de arquivo no meio do pedido não vê a frase do anterior.
   */
  const openOutside = async (path: string) => {
    const same = (o: Opened | null): o is Extract<Opened, { state: 'locked' | 'env' }> => o?.path === path && (o.state === 'locked' || o.state === 'env');
    setOpened((o) => (same(o) ? { path, state: o.state, busy: true } : o));
    const outcome = await runFix({ how: 'editor', path }, { projectId, local: isLocalPage(window.location.hostname), openEditor: filesApi.openEditor });
    const note = fixNoteOf(outcome);
    setOpened((o) => (same(o) ? { path, state: o.state, ...(note && { note }) } : o));
  };

  // Só na abertura: o arquivo pedido de fora já entra no editor (na linha pedida, se veio).
  useEffect(() => {
    if (!openPath) return;
    void openFile({ name: openPath.split('/').at(-1)!, path: openPath, type: 'file' }, openLine ?? undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleDir = (entry: FileEntry) => {
    const path = entry.path;
    select(entry);
    setTargetDir(path);
    setExpanded((s) => {
      const next = new Set(s);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    const dir = dirs[path];
    // Lê na primeira vez e tenta de novo se deu erro; enquanto carrega, não pede outra vez.
    if (!dir || (dir !== 'loading' && 'error' in dir)) loadDir(path);
  };

  /** Cria e mostra na árvore; arquivo novo já abre no editor. Devolve a mensagem de erro (a do servidor, se veio dele). */
  const create = async (kind: 'file' | 'dir', name: string): Promise<string | null> => {
    const path = joinPath(targetDir, name);
    if (kind === 'file' && !(await leave())) return null;
    try {
      await filesApi.create(projectId, path, kind);
    } catch (e) {
      return (e as Error).message;
    }
    setCreating(null);
    select({ name: path.split('/').at(-1)!, path, type: kind });
    const folders = foldersToShow(targetDir, path);
    setExpanded((s) => new Set([...s, ...folders, ...(kind === 'dir' ? [path] : [])]));
    folders.forEach(loadDir);
    if (kind === 'dir') {
      loadDir(path);
      setTargetDir(path);
    } else {
      setTargetDir(parentOf(path));
      setEditing(true);
      setView('code');
      await load(path);
    }
    return null;
  };

  /** Apaga de vez o item selecionado, depois de confirmar. Se o arquivo aberto sai junto, o editor fecha. */
  const remove = async () => {
    const entry = selected;
    if (!entry || deleting) return;
    const p = entry.path;
    const losesEdits = doc.current !== null && isWithin(doc.current.path, p) && (dirtyRef.current || conflictRef.current !== null);
    const ask = t(entry.type === 'dir' ? 'files.deleteDirConfirm' : 'files.deleteFileConfirm', { path: p });
    if (!(await askConfirm(losesEdits ? `${ask}\n\n${t('files.deleteUnsaved')}` : ask))) return;
    setDeleting(true);
    setDeleteError(null);
    // Uma gravação em andamento poderia recriar o arquivo depois de apagado.
    if (inflight.current) await inflight.current;
    let outcome: 'ok' | 'gone' | 'partial' | 'refused' = 'ok';
    try {
      await filesApi.remove(projectId, p);
    } catch (e) {
      setDeleteError(deleteProblem(e, entry.type === 'dir'));
      const s = e instanceof FileApiError ? e.status : 0;
      outcome = s === 404 ? 'gone' : s === 409 ? 'partial' : 'refused';
    }
    setDeleting(false);
    if (outcome === 'refused') return;
    if (outcome !== 'partial') {
      if (doc.current && isWithin(doc.current.path, p)) {
        doc.current = null;
        markConflict(null);
        markDirty(false);
        setStatus('idle');
        setSaveError(null);
      }
      setOpened((o) => (o && isWithin(o.path, p) ? null : o));
      setSelected(null);
      setTargetDir((d) => (isWithin(d, p) ? parentOf(p) : d));
    }
    // O que estava dentro é esquecido (relido se abrir de novo); a pasta de cima é relida.
    setExpanded((s) => new Set([...s].filter((x) => !isWithin(x, p))));
    setDirs((d) => Object.fromEntries(Object.entries(d).filter(([x]) => !isWithin(x, p))));
    loadDir(parentOf(p));
  };

  const close = useCallback(async () => {
    if (await leave()) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, flush]);

  const keepMine = () => {
    const d = doc.current;
    if (!d || conflict === null) return;
    d.mtimeMs = conflict;
    markConflict(null);
    void flush();
  };

  /** Link de um .md aberto no próprio editor: abre o arquivo apontado (pede antes se há mudança não salva). */
  const openLink = (path: string) => void openFile({ name: path.split('/').at(-1)!, path, type: 'file' });

  useEffect(() => {
    // Esc que o editor já usou (fechar a busca) não fecha a tela.
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !e.defaultPrevented && void close();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);

  // Fechar a aba com mudança pendente: o navegador pergunta. Nada é salvo sem a pessoa pedir.
  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      const d = doc.current;
      if (d && d.content !== d.saved) e.preventDefault();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
    };
  }, []);

  const kind = opened?.state === 'ok' ? previewKind(opened.path) : null;
  const previewing = kind !== null && view === 'preview';

  return (
    <div className="modal-backdrop is-screen" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div className="modal files-modal" role="dialog" aria-label={t('files.dialogLabel', { name: projectName })}>
        <header className="tasks-head">
          <h2>{t('files.title', { name: projectName })}</h2>
          <button className="drawer-close in-head" onClick={() => void close()} aria-label={t('files.close')}>
            ×
          </button>
        </header>
        <div className={`files-body ${editing && opened ? 'is-editing' : ''}`}>
          <nav className="files-tree" aria-label={t('files.treeLabel')}>
            <div className="files-tools">
              {(['file', 'dir'] as const).map((kind) => (
                <button
                  key={kind}
                  className="btn-secondary files-new"
                  aria-pressed={creating === kind}
                  title={t(kind === 'file' ? 'files.newFileTitle' : 'files.newDirTitle', { dir: targetDir ? `${targetDir}/` : t('files.root') })}
                  onClick={() => setCreating((c) => (c === kind ? null : kind))}
                >
                  <PlusIcon size={12} />
                  {kind === 'file' ? <FileIcon size={13} /> : <FolderIcon size={13} />}
                  {t(kind === 'file' ? 'files.newFile' : 'files.newDir')}
                </button>
              ))}
              {selected && !selected.locked && (
                <button
                  className="btn-secondary btn-icon files-delete"
                  aria-label={t('files.deleteLabel', { path: selected.path })}
                  title={t('files.deleteLabel', { path: selected.path })}
                  aria-busy={deleting}
                  disabled={deleting}
                  onClick={() => void remove()}
                >
                  <TrashIcon />
                </button>
              )}
            </div>
            {deleteError && (
              <p className="error small files-delete-error" role="alert">
                {deleteError}
              </p>
            )}
            {creating && <NewEntryForm key={creating} kind={creating} dir={targetDir} onCancel={() => setCreating(null)} onCreate={(name) => create(creating, name)} />}
            <TreeLevel
              path=""
              depth={0}
              dirs={dirs}
              expanded={expanded}
              current={opened?.path ?? null}
              selected={selected?.path ?? null}
              target={targetDir}
              onDir={toggleDir}
              onFile={(f) => void openFile(f)}
            />
          </nav>
          <section className="files-editor">
            {!opened ? (
              <p className="muted files-pick">{t('files.pick')}</p>
            ) : (
              <>
                <div className="files-bar">
                  <button className="btn-secondary files-back" onClick={() => setEditing(false)}>
                    ‹ {t('files.back')}
                  </button>
                  <span className="files-path mono" title={opened.path}>
                    {opened.path}
                  </span>
                  {opened.state === 'ok' && (
                    <>
                      <SaveState status={status} dirty={dirty} error={saveError} onRetry={() => void flush()} />
                      <button
                        className={`files-save ${dirty ? 'btn-primary' : 'btn-secondary'}`}
                        title={t('files.saveHint')}
                        disabled={!dirty || status === 'saving' || conflict !== null}
                        onClick={() => void flush()}
                      >
                        {t('files.save')}
                      </button>
                    </>
                  )}
                </div>
                {kind && (
                  <div className="segmented files-view" role="group" aria-label={t('files.viewLabel')}>
                    {(['code', 'preview'] as const).map((mode) => (
                      <button key={mode} type="button" className="btn-secondary btn-toggle" aria-pressed={view === mode} onClick={() => setView(mode)}>
                        {t(mode === 'code' ? 'files.viewCode' : 'files.viewPreview')}
                      </button>
                    ))}
                  </div>
                )}
                {conflict !== null && (
                  <div className="files-conflict" role="alert">
                    <p>{t('files.conflict')}</p>
                    <p className="actions">
                      <button className="btn-primary" onClick={() => void load(opened.path)}>
                        {t('files.reload')}
                      </button>
                      <button className="btn-secondary" onClick={keepMine}>
                        {t('files.keepMine')}
                      </button>
                    </p>
                  </div>
                )}
                {opened.state === 'loading' && <p className="muted files-pick">{t('files.loading')}</p>}
                {opened.state === 'image' && (
                  <div className="files-image">
                    <div className="files-image-view">
                      <img src={opened.src} alt={opened.path} onError={() => setOpened({ path: opened.path, state: 'blocked', reason: t('files.imageError') })} />
                    </div>
                    <p className="files-blocked">{t('files.binary')}</p>
                  </div>
                )}
                {opened.state === 'blocked' && <p className="files-blocked">{opened.reason}</p>}
                {opened.state === 'locked' && (
                  <div className="files-blocked files-locked">
                    <p>
                      {t('files.locked')}{' '}
                      <button type="button" className="link" disabled={opened.busy} onClick={() => void openOutside(opened.path)}>
                        {t('files.lockedOpen')}
                      </button>
                      .
                    </p>
                    {opened.note && (
                      <p className={`small${opened.note.ok ? '' : ' error'}`} role={opened.note.ok ? 'status' : 'alert'}>
                        {opened.note.text}
                      </p>
                    )}
                  </div>
                )}
                {opened.state === 'env' && (
                  <EnvVault key={opened.path} projectId={projectId} path={opened.path} outside={{ busy: !!opened.busy, note: opened.note, onOpen: () => void openOutside(opened.path) }} />
                )}
                {opened.state === 'ok' && (
                  <Suspense fallback={<p className="muted files-pick">{t('files.loadingEditor')}</p>}>
                    <CodeEditor
                      key={`${opened.path}:${opened.rev}`}
                      path={opened.path}
                      initial={opened.doc.content}
                      label={opened.path}
                      onChange={edit}
                      onSave={() => void flush()}
                      hidden={previewing}
                      line={opened.line}
                    />
                  </Suspense>
                )}
                {/* `opened.doc` é o mesmo objeto que o editor atualiza a cada tecla: a visualização mostra o que ainda não foi salvo. */}
                {/* A key refaz a visualização do zero (árvore recolhida) se o arquivo for relido do disco. */}
                {opened.state === 'ok' && previewing && kind === 'markdown' && (
                  <MarkdownPreview key={`${opened.path}:${opened.rev}`} path={opened.path} text={opened.doc.content} onOpen={openLink} onSave={() => void flush()} />
                )}
                {opened.state === 'ok' && previewing && kind === 'json' && (
                  <JsonPreview key={`${opened.path}:${opened.rev}`} path={opened.path} text={opened.doc.content} onSave={() => void flush()} />
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function SaveState({ status, dirty, error, onRetry }: { status: SaveStatus; dirty: boolean; error: string | null; onRetry: () => void }) {
  if (status === 'error')
    return (
      <button className="files-status is-error" role="status" title={error ?? undefined} onClick={onRetry}>
        {t('files.saveError')} · {t('files.retry')}
      </button>
    );
  const text = status === 'saving' ? t('files.saving') : dirty ? t('files.unsaved') : status === 'saved' ? t('files.saved') : '';
  return (
    <span className={`files-status is-${dirty && status === 'saved' ? 'idle' : status}`} role="status">
      {text}
    </span>
  );
}

const NAME_PROBLEM: Record<NameProblem, MsgKey> = { empty: 'files.nameEmpty', absolute: 'files.nameAbsolute', dots: 'files.nameDots' };

/** Campo do nome novo, logo abaixo dos botões. Enter cria, Esc cancela (sem fechar a tela). */
function NewEntryForm({
  kind,
  dir,
  onCancel,
  onCreate,
}: {
  kind: 'file' | 'dir';
  dir: string;
  onCancel: () => void;
  onCreate: (name: string) => Promise<string | null>;
}) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const problem = nameProblem(name);
    if (problem) return setError(t(NAME_PROBLEM[problem]));
    setBusy(true);
    setError(null);
    const err = await onCreate(name);
    // Deu certo: o formulário some (o pai desmonta); só volta ao normal se ficou aberto.
    setBusy(false);
    setError(err);
  };

  return (
    <form className="files-create" onSubmit={(e) => void submit(e)} noValidate>
      <label className="files-create-field">
        <span className="files-create-dir mono" title={dir ? `${dir}/` : t('files.root')}>
          {dir ? t('files.in', { dir: `${dir}/` }) : t('files.inRoot')}
        </span>
        <input
          className="mono"
          autoFocus
          value={name}
          maxLength={255}
          spellCheck={false}
          autoComplete="off"
          aria-label={t(kind === 'file' ? 'files.newFileLabel' : 'files.newDirLabel')}
          aria-invalid={error ? true : undefined}
          placeholder={t(kind === 'file' ? 'files.newFilePh' : 'files.newDirPh')}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            onCancel();
          }}
        />
      </label>
      {error && (
        <p className="error small files-create-error" role="alert">
          {error}
        </p>
      )}
      <p className="files-create-actions">
        <button type="button" className="btn-secondary" onClick={onCancel}>
          {t('files.cancelCreate')}
        </button>
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? t('files.creating') : t('files.create')}
        </button>
      </p>
    </form>
  );
}

function TreeLevel({
  path,
  depth,
  dirs,
  expanded,
  current,
  selected,
  target,
  onDir,
  onFile,
}: {
  path: string;
  depth: number;
  dirs: Record<string, Dir>;
  expanded: Set<string>;
  current: string | null;
  selected: string | null;
  target: string;
  onDir: (entry: FileEntry) => void;
  onFile: (entry: FileEntry) => void;
}) {
  const dir = dirs[path];
  const pad = { '--depth': depth } as React.CSSProperties;
  if (!dir || dir === 'loading')
    return (
      <p className="muted small files-note" style={pad}>
        {t('files.loading')}
      </p>
    );
  if ('error' in dir)
    return (
      <p className="error small files-note" style={pad}>
        {dir.error}
      </p>
    );
  if (dir.entries.length === 0)
    return (
      <p className="muted small files-note" style={pad}>
        {t('files.empty')}
      </p>
    );
  return (
    <ul className="files-list" role={depth === 0 ? 'tree' : 'group'}>
      {dir.entries.map((e) => {
        const open = e.type === 'dir' && expanded.has(e.path);
        return (
          <li key={e.path} role="treeitem" aria-expanded={e.type === 'dir' ? open : undefined} aria-selected={selected === e.path}>
            <button
              className={`files-item ${current === e.path ? 'is-current' : ''} ${selected === e.path ? 'is-selected' : ''} ${e.type === 'dir' && target === e.path ? 'is-target' : ''} ${e.locked ? 'is-locked' : ''}`}
              style={pad}
              onClick={() => (e.type === 'dir' ? onDir(e) : onFile(e))}
              title={e.path}
            >
              <span className="files-caret" aria-hidden="true">
                {e.type === 'dir' ? (open ? '▾' : '▸') : ''}
              </span>
              {e.type === 'dir' ? <FolderIcon /> : e.locked ? <LockIcon /> : <FileIcon />}
              <span className="files-name">{e.name}</span>
            </button>
            {open && (
              <TreeLevel path={e.path} depth={depth + 1} dirs={dirs} expanded={expanded} current={current} selected={selected} target={target} onDir={onDir} onFile={onFile} />
            )}
          </li>
        );
      })}
    </ul>
  );
}
