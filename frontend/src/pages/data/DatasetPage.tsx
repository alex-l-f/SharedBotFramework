import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../api';
import { useConflicts } from '../../components/Conflict';
import { HistoryButton } from '../../components/History';
import { PresenceChips, ReadOnlyNote, SavedBy } from '../../components/team';
import { Badge, DirtyDot, ErrorBox, Loading } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { useSaveShortcut, useUnsavedGuard } from '../../lib/hooks';
import { usePresence } from '../../lib/presence';
import { invalidate, useSettings } from '../../lib/refdata';
import { datasetPayload, fmtCost, isEqual, pluralize } from '../../lib/util';
import type { DatasetDef, DatasetDetail } from '../../types';
import { isBusyStatus, StatusSummary } from './dataUi';
import { DatasetDefinitionEditor } from './DatasetDefinition';
import { DatasetFiles } from './DatasetFiles';
import { DatasetItems } from './DatasetItems';

type Tab = 'files' | 'extraction' | 'items';
const TABS: Tab[] = ['files', 'extraction', 'items'];

const POLL_MS = 2000;

/** The definition's fields plus the stored version's stamps (polling never changes these). */
const withStamps = (d: DatasetDef): DatasetDef => ({ ...datasetPayload(d), updated_at: d.updated_at, updated_by: d.updated_by, version: d.version });
const toPayload = (d: Record<string, unknown>) => datasetPayload(d as unknown as DatasetDef);

export function DatasetPage() {
  const { datasetId = '' } = useParams();
  const navigate = useNavigate();
  const settings = useSettings();

  const [detail, setDetail] = useState<DatasetDetail | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [pollError, setPollError] = useState<unknown>(null);
  const [errorTick, setErrorTick] = useState(0);
  const [saved, setSaved] = useState<DatasetDef | null>(null);
  const [draft, setDraft] = useState<DatasetDef | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [itemsFile, setItemsFile] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>(() => {
    const h = window.location.hash.slice(1);
    return (TABS as string[]).includes(h) ? (h as Tab) : 'files';
  });
  const current = useRef(datasetId);
  current.current = datasetId;

  /** Re-reads the dataset (files, stats); the definition draft is left alone. */
  const refresh = useCallback(async () => {
    const id = datasetId;
    try {
      const d = await api.datasets.get(id);
      if (current.current !== id) return null;
      setDetail(d);
      setPollError(null);
      return d;
    } catch (e) {
      if (current.current !== id) return null;
      setPollError(e);
      setErrorTick((t) => t + 1);
      return null;
    }
  }, [datasetId]);

  // Initial load (and on navigation to another dataset).
  useEffect(() => {
    let alive = true;
    setDetail(null);
    setSaved(null);
    setDraft(null);
    setLoadError(null);
    setSaveError(null);
    setItemsFile(null);
    api.datasets
      .get(datasetId)
      .then((d) => {
        if (!alive) return;
        setDetail(d);
        setSaved(withStamps(d));
        setDraft(withStamps(d));
      })
      .catch((e: unknown) => alive && setLoadError(e));
    return () => {
      alive = false;
    };
  }, [datasetId]);

  // Poll while files are queued/processing.
  const processing = !!detail && (detail.processing || detail.files.some((f) => isBusyStatus(f.status)));
  useEffect(() => {
    if (!processing) return;
    const t = setTimeout(() => void refresh(), pollError ? POLL_MS * 3 : POLL_MS);
    return () => clearTimeout(t);
  }, [processing, detail, errorTick, pollError, refresh]);

  const canSave = useAuth().can('editor');
  const dirty = useMemo(() => !!draft && !!saved && !isEqual(datasetPayload(draft), datasetPayload(saved)), [draft, saved]);
  const { allowNext } = useUnsavedGuard(dirty && canSave);
  const others = usePresence(`datasets/${datasetId}`, dirty && canSave);

  /** Makes a stored definition the saved state (and re-reads files and stats). */
  const adopt = (result: DatasetDef) => {
    setSaved(withStamps(result));
    setDraft(withStamps(result));
    setSaveError(null);
    invalidate('datasets');
    setFlash('Saved');
    setTimeout(() => setFlash(null), 2000);
    void refresh();
  };
  /** Saves the definition based on `version` (the one the draft was loaded from, not a polled one). */
  const persist = async (body: DatasetDef, version: string | null) => adopt(await api.datasets.update(datasetId, body, version));
  const conflicts = useConflicts<DatasetDef>({
    what: `dataset “${datasetId}”`,
    toPayload,
    persist,
    reload: () => {
      void api.datasets.get(datasetId).then((d) => {
        setDetail(d);
        setSaved(withStamps(d));
        setDraft(withStamps(d));
      }, setLoadError);
    },
    // PUT of a deleted dataset is a 404: create it again (files and items are gone).
    recreate: async (body) => adopt(await api.datasets.create(body)),
    discard: () => {
      allowNext();
      navigate('/data/datasets');
    },
  });

  const save = async () => {
    if (!draft || !saved || busy || !canSave) return;
    setBusy(true);
    setSaveError(null);
    const mine = datasetPayload(draft);
    try {
      await persist(mine, saved.version ?? null);
    } catch (e) {
      if (!conflicts.catchConflict(e, datasetPayload(saved), mine)) setSaveError(e);
    } finally {
      setBusy(false);
    }
  };
  useSaveShortcut(() => void save(), dirty && canSave);

  const remove = async () => {
    if (!detail) return;
    if (!window.confirm(`Delete dataset "${detail.id}" with its ${detail.stats.files} file(s) and ${detail.stats.items} item(s)? This cannot be undone.`))
      return;
    setSaveError(null);
    try {
      await api.datasets.remove(detail.id, saved?.version);
      invalidate('datasets');
      allowNext();
      navigate('/data/datasets');
    } catch (e) {
      setSaveError(e);
    }
  };

  const switchTab = (t: Tab) => {
    setTab(t);
    window.history.replaceState(window.history.state, '', `#${t}`);
  };

  if (loadError != null)
    return (
      <div className="page">
        <ErrorBox error={loadError} title={`Could not load dataset "${datasetId}"`} />
        <Link to="/data/datasets">← Datasets</Link>
      </div>
    );
  if (!detail || !draft || !saved)
    return (
      <div className="page">
        <Loading />
      </div>
    );

  const presets = Object.keys(settings.data?.models ?? {});
  const stats = detail.stats;

  return (
    <div className="page page-wide">
      <div className="page-header sticky-header">
        <div>
          <div className="crumbs">
            <Link to="/data/datasets">Data</Link> / <Link to="/data/datasets">Datasets</Link> /
          </div>
          <h1>
            {draft.name || draft.id} <code className="muted small">{draft.id}</code> <DirtyDot dirty={dirty} />
          </h1>
          <div className="page-subtitle row gap-sm wrap">
            <span>
              {stats.files} files · {stats.items} items · {stats.chunks} chunks
            </span>
            <StatusSummary stats={stats} />
            {stats.cost > 0 && <span>· {fmtCost(stats.cost)} spent</span>}
            {(saved.updated_at || saved.updated_by) && (
              <span>
                · <SavedBy at={saved.updated_at} by={saved.updated_by} prefix="saved" />
              </span>
            )}
            <span>
              ·{' '}
              {detail.used_by.length ? (
                <>
                  used by{' '}
                  {detail.used_by.map((r, i) => (
                    <span key={r}>
                      {i > 0 && ', '}
                      <Link to={`/data/retrievers/${r}`}>{r}</Link>
                    </span>
                  ))}
                </>
              ) : (
                <span className="muted">not used by any retriever</span>
              )}
            </span>
          </div>
          <PresenceChips others={others} />
        </div>
        <div className="page-actions">
          {flash && <span className="flash">{flash}</span>}
          <HistoryButton
            kind="datasets"
            id={datasetId}
            label={`dataset ${datasetId}`}
            current={datasetPayload(draft)}
            baseVersion={saved.version}
            toPayload={toPayload}
            onLoad={
              canSave
                ? (p) => {
                    setDraft({ ...draft, ...p });
                    switchTab('extraction');
                  }
                : undefined
            }
          />
          <button className="btn" disabled={!dirty} onClick={() => setDraft(saved)} title="Discard unsaved definition changes">
            Revert
          </button>
          {canSave ? (
            <>
              <button className="btn btn-danger-ghost" onClick={remove}>
                Delete
              </button>
              <button className="btn btn-primary" disabled={!dirty || busy} onClick={save} title="Save the definition (Ctrl+S)">
                {busy ? 'Saving…' : 'Save'}
              </button>
            </>
          ) : (
            <ReadOnlyNote />
          )}
        </div>
      </div>
      {saveError != null && <ErrorBox error={saveError} title="Not saved" />}
      {conflicts.dialog}
      {pollError != null && <ErrorBox error={pollError} title="Could not refresh the dataset" onRetry={() => void refresh()} />}

      <div className="tabs">
        <button type="button" className={`tab${tab === 'files' ? ' active' : ''}`} onClick={() => switchTab('files')}>
          Files <Badge tone="muted">{stats.files}</Badge>
          {processing && <span className="spinner tab-spinner" />}
        </button>
        <button type="button" className={`tab${tab === 'extraction' ? ' active' : ''}`} onClick={() => switchTab('extraction')}>
          Extraction <Badge tone="muted">{pluralize(saved.fields.length, 'field')}</Badge>
          {dirty && <span className="dirty-dot" />}
        </button>
        <button type="button" className={`tab${tab === 'items' ? ' active' : ''}`} onClick={() => switchTab('items')}>
          Items <Badge tone="muted">{stats.items}</Badge>
          {stats.stale > 0 && <Badge tone="warn">{stats.stale} stale</Badge>}
        </button>
      </div>

      {tab === 'files' && (
        <DatasetFiles
          dataset={detail}
          saved={saved}
          onRefresh={refresh}
          onShowItems={(fileId) => {
            setItemsFile(fileId);
            switchTab('items');
          }}
        />
      )}
      {tab === 'extraction' && (
        <DatasetDefinitionEditor dataset={detail} saved={saved} draft={draft} onChange={setDraft} presets={presets} onRefresh={refresh} />
      )}
      {tab === 'items' && <DatasetItems dataset={detail} fieldDefs={saved.fields} fileId={itemsFile} onFileFilter={setItemsFile} />}
    </div>
  );
}
