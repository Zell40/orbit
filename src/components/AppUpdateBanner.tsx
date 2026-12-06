import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from './Icon';
import { applyAppUpdate, fetchUpdateNotes, onAppUpdate, type UpdateNote } from '../ui/appUpdate';

const LATEST_NOTES = 5;

function sameNotes(a: UpdateNote[] | null, b: UpdateNote[]): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((n, i) => n.date === b[i].date && n.fr === b[i].fr && n.en === b[i].en);
}

function formatNoteDate(iso: string | undefined, lang: string): string {
  if (!iso) return '';
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(lang.startsWith('en') ? 'en-GB' : 'fr-FR');
}

export function AppUpdateBanner() {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<UpdateNote[] | null>(null);
  // revision is the deploy id currently on offer. closed keeps a dismissed id
  // so the same deploy cannot pop the card back open; a new id shows it again.
  const [revision, setRevision] = useState('');
  const [closed, setClosed] = useState('');
  const show = revision !== '' && revision !== closed;

  useEffect(() => onAppUpdate((id) => setRevision(id || 'waiting')), []);

  // One read when this deploy's panel appears. No timer: the next deploy
  // shows the panel again and reads the notes for that version.
  useEffect(() => {
    if (!show) return;
    let cancelled = false;
    setNotes(null);
    void fetchUpdateNotes().then((list) => {
      if (cancelled) return;
      setNotes((prev) => (sameNotes(prev, list) ? prev : list));
    });
    return () => { cancelled = true; };
  }, [show, revision]);

  if (!show) return null;

  const lang = (i18n.language || 'fr').slice(0, 2).toLowerCase();
  const noteLines = [...(notes || [])]
    .reverse()
    .map((n: UpdateNote) => ({
      text: lang === 'en' ? (n.en || n.fr || '') : (n.fr || n.en || ''),
      iso: n.date || '',
      date: formatNoteDate(n.date, lang),
    }))
    .filter((n) => n.text)
    .slice(0, LATEST_NOTES);

  return (
    <div className={`appupd${open ? ' appupd--open' : ''}`} role="dialog" aria-labelledby="appupd-title">
      <div className="appupd__main">
        <span className="appupd__ic" aria-hidden="true">
          <Icon name="refresh" size={22} />
        </span>
        <div className="appupd__copy">
          <p id="appupd-title" className="appupd__title">{t('banners.appUpdateTitle')}</p>
          <p className="appupd__body">{t('banners.appUpdateBody')}</p>
        </div>
        <button
          type="button"
          className="appupd__x"
          aria-label={t('banners.appUpdateDismiss')}
          onClick={() => setClosed(revision)}
        >
          <Icon name="close" size={16} />
        </button>
      </div>

      {open && (
        <div className="appupd__more">
          <p className="appupd__more-h">
            <Icon name="info" size={15} />
            {t('banners.appUpdateWhatsNew')}
          </p>
          {notes === null && <p className="appupd__more-empty">{t('banners.appUpdateNotesLoading')}</p>}
          {notes !== null && noteLines.length === 0 && (
            <p className="appupd__more-empty">{t('banners.appUpdateNotesEmpty')}</p>
          )}
          {notes !== null && noteLines.length > 0 && (
            <ul className="appupd__list">
              {noteLines.map((line) => (
                <li key={`${line.iso}-${line.text}`}>
                  <span className="appupd__check" aria-hidden="true"><Icon name="check" size={14} /></span>
                  {line.date && <time className="appupd__date" dateTime={line.iso}>{line.date}</time>}
                  <span>{line.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="appupd__acts">
        <button
          type="button"
          className="appupd__morebtn"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name="info" size={15} />
          {open ? t('banners.appUpdateSeeLess') : t('banners.appUpdateSeeMore')}
        </button>
        <button type="button" className="appupd__go" onClick={() => applyAppUpdate()}>
          <Icon name="refresh" size={15} />
          {t('banners.appUpdateReload')}
        </button>
      </div>
    </div>
  );
}
