import type { DiscardFile, DiscardRequest, DiscardStatus } from '../../../shared/model';
import { t } from '../i18n';

// Frases da tela do descarte. Os fatos (caminhos, linhas, autoria, o porquê do veredito) vêm do servidor; só o `reason` é texto do funcionário e passa por `employeeText`.

/** Quanto do texto do funcionário a tela mostra (o servidor já corta em 300). */
export const REASON_SHOWN = 200;

/** O texto que o funcionário escreveu, pronto para mostrar: espaços e quebras viram um espaço, corta em `REASON_SHOWN` (com reticências). Escapar é do React (nunca `dangerouslySetInnerHTML`). */
export function employeeText(reason: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = reason.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > REASON_SHOWN ? `${chars.slice(0, REASON_SHOWN).join('')}…` : flat;
}

export const fileLines = (f: DiscardFile): string => (f.added === null || f.removed === null ? t('discard.linesUnknown') : t('discard.lines', { added: f.added, removed: f.removed }));

export function fileAuthor(f: DiscardFile): string {
  if (f.authorship === 'own') return t('discard.author.own');
  if (f.authorship === 'other') return f.also.length ? t('discard.author.other', { names: f.also.join(', ') }) : t('discard.author.otherUnnamed');
  return t('discard.author.unknown');
}

export const fileMeta = (f: DiscardFile): string => t('discard.fileMeta', { state: t(`discard.state.${f.state}`), lines: fileLines(f), author: fileAuthor(f) });

/** Por que o pedido precisa do dono: as razões do servidor dos arquivos que não saem sozinhos, sem repetir. */
export function whyNeedsOwner(r: Pick<DiscardRequest, 'files'>): string[] {
  const out: string[] = [];
  for (const f of r.files) if (f.verdict !== 'auto' && f.reason && !out.includes(f.reason)) out.push(f.reason);
  return out;
}

/** Onde fica (ou ficará) a cópia de segurança: a pasta que o servidor informou; antes de aprovar, a que ele vai usar. */
export const backupWhere = (r: Pick<DiscardRequest, 'id' | 'backup'>): string => r.backup ?? `~/.myco/backups/discard/${r.id}`;

export const statusLabel = (s: DiscardStatus): string => t(`discard.status.${s}`);

/** O que o resultado do Desfazer pede para avisar: arquivo que o servidor recusou (mudou depois) ou que gravou ao lado. */
export function undoNotices(r: Pick<DiscardRequest, 'undo'>): { kind: 'refused' | 'beside'; text: string }[] {
  const out: { kind: 'refused' | 'beside'; text: string }[] = [];
  for (const u of r.undo ?? []) {
    if (u.result === 'refused') out.push({ kind: 'refused', text: t('discard.undoWarn', { path: u.path, note: u.note ?? t('discard.undoWarnNoNote') }) });
    else if (u.result === 'saved-beside') out.push({ kind: 'beside', text: t('discard.undoBeside', { path: u.path, saved: u.savedAs ?? `${u.path}.descartado` }) });
  }
  return out;
}
