import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../api';
import { useConflicts } from '../../components/Conflict';
import { HistoryButton } from '../../components/History';
import { ModelSpecEditor, modelSummary } from '../../components/ModelSpecEditor';
import { PresenceChips, ReadOnlyNote, SavedBy } from '../../components/team';
import { Badge, Collapsible, DirtyDot, EmptyState, ErrorBox, Field, FieldGroup, Loading, NumberInput, PromptArea, Spinner, TagsInput } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { useLoad, useLocalStorage, useSaveShortcut, useUnsavedGuard } from '../../lib/hooks';
import { usePresence } from '../../lib/presence';
import { invalidate, useDatasets, useRagMeta, useSettings } from '../../lib/refdata';
import { clipText, fmtMs, isEmptyModel, isEqual, retrieverPayload } from '../../lib/util';
import {
  MAPPING_KEYS,
  type DatasetSummary,
  type EntriesResult,
  type IndexStatus,
  type MappingKey,
  type Presentation,
  type RagMeta,
  type RetrieverDef,
  type RetrieverMethod,
  type RetrieverSource,
  type RetrieverUnit,
  type RetrieverUsage,
  type RunResult,
} from '../../types';
import { IndexBadge, METHOD_HELP, PRESENTATION_HELP, UNIT_HELP, UsageLinks, usesLlm } from './dataUi';
import { CreateRetrieverModal } from './RetrieversList';
import { canRun, EMPTY_INPUTS, RunInputs, runBody, RunResultView, type RunInputsValue } from './RunParts';

const MAPPING_HELP: Record<MappingKey, string> = {
  title: 'Title shown with each passage',
  text: 'Item text shown (unit items)',
  index_text: 'What is searched for an item (unit items)',
  chunk_text: 'Chunk text shown (unit chunks)',
  chunk_index_text: 'What is searched for a chunk (unit chunks)',
  url: 'Link to the source',
};

const FALLBACK_METHODS: RetrieverMethod[] = ['hybrid', 'facets', 'catalog', 'all'];
const FALLBACK_PRESENTATIONS: Presentation[] = ['passages', 'json', 'template', 'brief'];
const FALLBACK_UNITS: RetrieverUnit[] = ['chunks', 'items', 'items+chunks'];

/** The editable fields plus the stored version's stamps. */
const withStamps = (r: RetrieverDef): RetrieverDef => ({ ...retrieverPayload(r), updated_at: r.updated_at, updated_by: r.updated_by, version: r.version });
const toPayload = (d: Record<string, unknown>) => retrieverPayload(d as unknown as RetrieverDef);

export function RetrieverEditor() {
  const { retrieverId = '' } = useParams();
  const navigate = useNavigate();
  const loaded = useLoad(() => api.retrievers.get(retrieverId), [retrieverId]);
  const meta = useRagMeta();
  const datasets = useDatasets();
  const settings = useSettings();

  const [saved, setSaved] = useState<RetrieverDef | null>(null);
  const [draft, setDraft] = useState<RetrieverDef | null>(null);
  const [usedBy, setUsedBy] = useState<RetrieverUsage[]>([]);
  const [index, setIndex] = useState<IndexStatus | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const [duplicating, setDuplicating] = useState(false);
  const canSave = useAuth().can('editor');

  useEffect(() => {
    if (!loaded.data) return;
    const { used_by, index: idx, ...def } = loaded.data;
    setSaved(withStamps(def));
    setDraft(withStamps(def));
    setUsedBy(used_by);
    setIndex(idx);
    setSaveError(null);
  }, [loaded.data]);

  const payload = useMemo(() => (draft ? retrieverPayload(draft) : null), [draft]);
  const dirty = useMemo(() => !!payload && !!saved && !isEqual(payload, retrieverPayload(saved)), [payload, saved]);
  const { allowNext } = useUnsavedGuard(dirty && canSave);
  const others = usePresence(`retrievers/${retrieverId}`, dirty && canSave);

  const refreshStatus = async () => {
    try {
      const r = await api.retrievers.get(retrieverId);
      setIndex(r.index);
      setUsedBy(r.used_by);
    } catch {
      /* keep the last status */
    }
  };

  /** Saves `body` based on `version`; the result becomes the saved state. */
  const persist = async (body: RetrieverDef, version: string | null) => {
    const result = await api.retrievers.update(retrieverId, body, version);
    setSaved(withStamps(result));
    setDraft(withStamps(result));
    setSaveError(null);
    invalidate('retrievers', 'datasets', 'retriever-ids');
    setFlash('Saved');
    setTimeout(() => setFlash(null), 2000);
    void refreshStatus();
  };
  const conflicts = useConflicts<RetrieverDef>({
    what: `retriever “${retrieverId}”`,
    toPayload,
    persist,
    reload: loaded.reload,
    discard: () => {
      allowNext();
      navigate('/data/retrievers');
    },
  });

  const save = async () => {
    if (!draft || !saved || busy || !canSave) return;
    setBusy(true);
    setSaveError(null);
    const mine = retrieverPayload(draft);
    try {
      await persist(mine, saved.version ?? null);
    } catch (e) {
      if (!conflicts.catchConflict(e, retrieverPayload(saved), mine)) setSaveError(e);
    } finally {
      setBusy(false);
    }
  };
  useSaveShortcut(() => void save(), dirty && canSave);

  const remove = async () => {
    if (!draft) return;
    if (!window.confirm(`Delete retriever "${draft.id}"?`)) return;
    setSaveError(null);
    try {
      await api.retrievers.remove(draft.id, saved?.version);
      invalidate('retrievers', 'datasets', 'retriever-ids');
      allowNext();
      navigate('/data/retrievers');
    } catch (e) {
      setSaveError(e);
    }
  };

  if (loaded.error != null)
    return (
      <div className="page">
        <ErrorBox error={loaded.error} onRetry={loaded.reload} title={`Could not load retriever "${retrieverId}"`} />
        <p className="muted small">
          The saved definition is only available from GET /api/retrievers/{'{id}'}. You can still run this retriever by id on the{' '}
          <Link to="/data/compare">Compare</Link> page.
        </p>
        <Link to="/data/retrievers">← Retrievers</Link>
      </div>
    );
  if (!draft || !saved || !payload)
    return (
      <div className="page">
        <Loading />
      </div>
    );

  const set = <K extends keyof RetrieverDef>(key: K, value: RetrieverDef[K]) => setDraft({ ...draft, [key]: value });
  const presets = Object.keys(settings.data?.models ?? {});
  const dsList = datasets.data ?? [];
  const sourceDatasets = draft.sources.map((s) => dsList.find((d) => d.id === s.dataset)).filter((d): d is DatasetSummary => !!d);
  const fieldNames = Array.from(new Set(sourceDatasets.flatMap((d) => d.fields.map((f) => f.name))));

  return (
    <div className="page page-wide">
      <div className="page-header sticky-header">
        <div>
          <div className="crumbs">
            <Link to="/data/retrievers">Data</Link> / <Link to="/data/retrievers">Retrievers</Link> /
          </div>
          <h1>
            {draft.name || draft.id} <code className="muted small">{draft.id}</code> <DirtyDot dirty={dirty} />
          </h1>
          <div className="page-subtitle row gap-sm wrap">
            <span>
              {draft.unit} · {draft.method} → {draft.presentation} · {draft.budget.toLocaleString()} chars
            </span>
            {usesLlm(draft) && <Badge tone="warn" title="Runs make LLM calls">LLM</Badge>}
            {(saved.updated_at || saved.updated_by) && (
              <span>
                · <SavedBy at={saved.updated_at} by={saved.updated_by} prefix="saved" />
              </span>
            )}
            <span>· used by</span>
            <UsageLinks usage={usedBy} />
          </div>
          <PresenceChips others={others} />
        </div>
        <div className="page-actions">
          {flash && <span className="flash">{flash}</span>}
          <HistoryButton
            kind="retrievers"
            id={retrieverId}
            label={`retriever ${retrieverId}`}
            current={payload}
            baseVersion={saved.version}
            toPayload={toPayload}
            onLoad={canSave ? (p) => setDraft({ ...draft, ...p }) : undefined}
          />
          <button className="btn" disabled={!dirty} onClick={() => setDraft(saved)}>
            Revert
          </button>
          {canSave ? (
            <>
              <button className="btn" onClick={() => setDuplicating(true)}>
                Duplicate…
              </button>
              <button className="btn btn-danger-ghost" onClick={remove}>
                Delete
              </button>
              <button className="btn btn-primary" disabled={!dirty || busy} onClick={save} title="Ctrl+S">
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
      {meta.error != null && <ErrorBox error={meta.error} title="Could not load retriever options (/api/rag/meta)" onRetry={meta.reload} />}

      <div className="editor-columns">
        <div className="stack">
          <section className="panel">
            <h2 className="panel-title">General</h2>
            <div className="grid-2">
              <Field label="Name">
                <input value={draft.name} placeholder={draft.id} onChange={(e) => set('name', e.target.value)} />
              </Field>
              <Field label="Tags">
                <TagsInput value={draft.tags} onChange={(t) => set('tags', t)} />
              </Field>
            </div>
            <Field label="Description" hint="What it finds; the default description of a rag_search tool that uses it.">
              <textarea rows={2} value={draft.description} onChange={(e) => set('description', e.target.value)} />
            </Field>
            <Field label="Notes" hint="Designer notes; never sent to a model.">
              <textarea rows={2} value={draft.notes} onChange={(e) => set('notes', e.target.value)} />
            </Field>
          </section>

          <SourcesPanel draft={draft} onChange={(sources) => set('sources', sources)} datasets={dsList} datasetsError={datasets.error} meta={meta.data} />

          <MappingPanel draft={draft} payload={payload} dirty={dirty} meta={meta.data} onChange={(mapping) => set('mapping', mapping)} canRun={canSave} />

          <SearchPanel draft={draft} meta={meta.data} presets={presets} onChange={setDraft} />

          <PresentationPanel draft={draft} meta={meta.data} fieldNames={fieldNames} onChange={setDraft} />
        </div>

        <div className="stack">
          <IndexPanel retrieverId={draft.id} payload={payload} dirty={dirty} index={index} onIndex={setIndex} canBuild={canSave} />
          {canSave ? (
            <Playground retrieverId={draft.id} payload={payload} dirty={dirty} sources={sourceDatasets} />
          ) : (
            <section className="panel">
              <h2 className="panel-title">Playground</h2>
              <p className="muted small">Running a retriever (and building its index) needs the editor role.</p>
            </section>
          )}
        </div>
      </div>

      {duplicating && (
        <CreateRetrieverModal
          existing={[draft.id]}
          base={payload}
          onClose={() => setDuplicating(false)}
          onCreated={(r) => {
            setDuplicating(false);
            invalidate('retrievers', 'datasets', 'retriever-ids');
            navigate(`/data/retrievers/${r.id}`);
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------- sources

function SourcesPanel({
  draft,
  onChange,
  datasets,
  datasetsError,
  meta,
}: {
  draft: RetrieverDef;
  onChange: (s: RetrieverSource[]) => void;
  datasets: DatasetSummary[];
  datasetsError: unknown;
  meta: RagMeta | undefined;
}) {
  const [adding, setAdding] = useState('');
  const sources = draft.sources;
  const update = (i: number, patch: Partial<RetrieverSource>) => onChange(sources.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const available = datasets.filter((d) => !sources.some((s) => s.dataset === d.id));

  return (
    <section className="panel">
      <h2 className="panel-title">
        Sources <Badge tone="muted">{sources.length}</Badge>
      </h2>
      <p className="muted small">The datasets searched. Filters keep only matching items; mapping overrides change how one dataset's items are mapped.</p>
      {datasetsError != null && <ErrorBox error={datasetsError} title="Could not list datasets" />}
      {sources.length === 0 && <EmptyState>No sources — add a dataset.</EmptyState>}
      {sources.map((s, i) => {
        const ds = datasets.find((d) => d.id === s.dataset);
        const keySuggestions = ['source_type', 'file', ...(ds?.fields.map((f) => f.name) ?? [])];
        const overrides = Object.values(s.mapping).filter((v) => v.trim()).length;
        return (
          <div key={i} className="source-card">
            <div className="row gap-sm">
              <strong>
                <Link to={`/data/datasets/${s.dataset}`}>{ds ? ds.name || ds.id : s.dataset}</Link>
              </strong>
              <code className="muted small">{s.dataset}</code>
              {ds ? (
                <span className="muted small">
                  {ds.stats.items} items · {ds.stats.chunks} chunks
                </span>
              ) : (
                datasets.length > 0 && <Badge tone="danger">missing dataset</Badge>
              )}
              <span className="grow" />
              <button type="button" className="btn btn-ghost btn-icon danger" title="Remove source" onClick={() => onChange(sources.filter((_, j) => j !== i))}>
                ×
              </button>
            </div>
            <WhereEditor value={s.where} onChange={(where) => update(i, { where })} suggestions={keySuggestions} listId={`where-keys-${i}`} />
            <Collapsible className="compact" title={<span>Mapping overrides {overrides > 0 && <Badge tone="warn">{overrides}</Badge>}</span>} defaultOpen={false}>
              <MappingFields
                value={s.mapping}
                onChange={(mapping) => update(i, { mapping })}
                placeholders={Object.fromEntries(MAPPING_KEYS.map((k) => [k, draft.mapping[k] || meta?.default_mapping[k] || ''])) as Record<MappingKey, string>}
                note="Blank uses the retriever's mapping (shown as placeholder)."
              />
            </Collapsible>
          </div>
        );
      })}
      <div className="row gap-sm">
        <select style={{ maxWidth: 320 }} value={adding} onChange={(e) => setAdding(e.target.value)}>
          <option value="">Add a dataset…</option>
          {available.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name || d.id} ({d.stats.items} items)
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!adding}
          onClick={() => {
            onChange([...sources, { dataset: adding, where: {}, mapping: {} }]);
            setAdding('');
          }}
        >
          + Add source
        </button>
      </div>
    </section>
  );
}

type WhereRow = { key: string; values: string[] };

/** key → allowed values. Rows are kept locally so a half-typed key is not lost. */
function WhereEditor({
  value,
  onChange,
  suggestions,
  listId,
}: {
  value: Record<string, string[]>;
  onChange: (v: Record<string, string[]>) => void;
  suggestions: string[];
  listId: string;
}) {
  const toRows = (v: Record<string, string[]>): WhereRow[] => Object.entries(v).map(([key, values]) => ({ key, values }));
  const [rows, setRows] = useState<WhereRow[]>(() => toRows(value));
  const last = useRef(JSON.stringify(value));
  useEffect(() => {
    const s = JSON.stringify(value);
    if (s !== last.current) {
      last.current = s;
      setRows(toRows(value));
    }
  }, [value]);
  const emit = (next: WhereRow[]) => {
    setRows(next);
    const obj: Record<string, string[]> = {};
    for (const r of next) if (r.key.trim()) obj[r.key.trim()] = r.values;
    last.current = JSON.stringify(obj);
    onChange(obj);
  };
  return (
    <div className="where-editor">
      {rows.map((r, i) => (
        <div key={i} className="where-row">
          <input
            className="mono"
            list={listId}
            value={r.key}
            placeholder="source_type / file / field"
            onChange={(e) => emit(rows.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))}
          />
          <span className="muted small">∈</span>
          <TagsInput value={r.values} onChange={(values) => emit(rows.map((x, j) => (j === i ? { ...x, values } : x)))} placeholder="allowed value…" />
          <button type="button" className="btn btn-ghost btn-icon danger" title="Remove filter" onClick={() => emit(rows.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <datalist id={listId}>
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      <button type="button" className="btn btn-sm btn-ghost" onClick={() => setRows([...rows, { key: '', values: [] }])}>
        + Filter
      </button>
      {rows.some((r) => r.key.trim() && !r.values.length) && <span className="field-hint">A filter without values is ignored.</span>}
    </div>
  );
}

// ------------------------------------------------------------------- mapping

function MappingFields({
  value,
  onChange,
  placeholders,
  note,
}: {
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  placeholders: Record<MappingKey, string>;
  note?: string;
}) {
  const setKey = (k: MappingKey, text: string) => {
    const next = { ...value };
    if (text === '') delete next[k];
    else next[k] = text;
    onChange(next);
  };
  return (
    <div className="mapping-fields">
      {note && <div className="field-hint">{note}</div>}
      {MAPPING_KEYS.map((k) => (
        <div key={k} className={`mapping-row${value[k] ? ' is-set' : ''}`}>
          <div className="mapping-key">
            <code>{k}</code>
            <span className="muted small">{MAPPING_HELP[k]}</span>
          </div>
          <textarea
            className="mono"
            rows={k === 'title' || k === 'url' ? 1 : 2}
            value={value[k] ?? ''}
            placeholder={placeholders[k]}
            spellCheck={false}
            onChange={(e) => setKey(k, e.target.value)}
          />
        </div>
      ))}
    </div>
  );
}

function MappingPanel({
  draft,
  payload,
  dirty,
  meta,
  onChange,
  canRun,
}: {
  draft: RetrieverDef;
  payload: RetrieverDef;
  dirty: boolean;
  meta: RagMeta | undefined;
  onChange: (m: Record<string, string>) => void;
  /** May call the entries endpoint (editors). */
  canRun: boolean;
}) {
  const [preview, setPreview] = useState<EntriesResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(20);
  const [showIndex, setShowIndex] = useState(false);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setPreview(await api.retrievers.entries(draft.id, dirty ? payload : undefined, limit));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const vars = meta?.mapping_variables ?? {};
  const set = Object.values(draft.mapping).filter((v) => v.trim()).length;

  return (
    <section className="panel">
      <h2 className="panel-title">
        Mapping {set > 0 && <Badge tone="warn">{set} custom</Badge>}
      </h2>
      <p className="muted small">
        Jinja templates turning dataset items into what is searched (<code>*index_text</code>) and what is shown (<code>title</code>,{' '}
        <code>text</code>, <code>chunk_text</code>). Blank = default (placeholder). Variables:{' '}
        {Object.entries(vars).map(([obj, keys], i) => (
          <span key={obj}>
            {i > 0 && '; '}
            <code>{obj}</code>.{keys.join(', ')}
          </span>
        ))}
        {Object.keys(vars).length === 0 && <code>item.title, item.summary, item.fields.&lt;name&gt;, chunk.text, chunk.label</code>}.
      </p>
      <MappingFields value={draft.mapping} onChange={onChange} placeholders={(meta?.default_mapping ?? {}) as Record<MappingKey, string>} />
      <div className="row gap-sm" hidden={!canRun}>
        <button className="btn btn-sm" disabled={busy || !draft.sources.length} onClick={run} title="Show the first entries the mapping produces (no LLM)">
          {busy ? 'Mapping…' : 'Preview mapping'}
        </button>
        <label className="field-inline small">
          first
          <NumberInput className="budget-input" integer min={1} max={200} value={limit} onChange={(n) => setLimit(n ?? 20)} />
          entries
        </label>
        {preview && (
          <label className="check small">
            <input type="checkbox" checked={showIndex} onChange={(e) => setShowIndex(e.target.checked)} /> show searched text
          </label>
        )}
        {dirty && <span className="muted small">uses the unsaved draft</span>}
      </div>
      {error != null && <ErrorBox error={error} title="Preview failed" />}
      {preview && (
        <div className="entries-preview">
          <div className="muted small">
            {preview.total.toLocaleString()} entries from {preview.items.toLocaleString()} items; showing {preview.entries.length}.
          </div>
          {preview.warnings.length > 0 && (
            <div className="notice notice-warn">
              <ul>
                {preview.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="table-wrap">
            <table className="table table-compact">
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>Title / label</th>
                  <th>{showIndex ? 'Searched (index_text)' : 'Shown (text)'}</th>
                </tr>
              </thead>
              <tbody>
                {preview.entries.map((e, i) => (
                  <tr key={i}>
                    <td className="small">
                      <Badge tone={e.kind === 'item' ? 'accent' : 'muted'}>{e.kind}</Badge>
                    </td>
                    <td className="small">
                      <strong>{e.title || '(untitled)'}</strong>
                      {e.label && <div className="muted">{e.label}</div>}
                      <div>
                        <code className="muted">{e.item_key}</code>
                      </div>
                    </td>
                    <td className="small pre-wrap entry-text">{clipText(showIndex ? e.index_text : e.text, 600)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

// -------------------------------------------------------------------- search

function SearchPanel({
  draft,
  meta,
  presets,
  onChange,
}: {
  draft: RetrieverDef;
  meta: RagMeta | undefined;
  presets: string[];
  onChange: (r: RetrieverDef) => void;
}) {
  const set = <K extends keyof RetrieverDef>(key: K, value: RetrieverDef[K]) => onChange({ ...draft, [key]: value });
  const methods = meta?.methods ?? FALLBACK_METHODS;
  const units = meta?.units ?? FALLBACK_UNITS;
  const embedders = meta?.embedders ?? [];
  const m = draft.method;
  const llmSteps = [
    m === 'facets' && 'facets',
    m === 'catalog' && 'catalog',
    m === 'hybrid' && draft.query_rewrite && 'query rewrite',
    draft.presentation === 'brief' && 'brief',
  ].filter(Boolean) as string[];

  return (
    <section className="panel">
      <h2 className="panel-title">Search</h2>
      <div className="grid-2">
        <Field label="Unit" hint={UNIT_HELP[draft.unit]}>
          <select value={draft.unit} onChange={(e) => set('unit', e.target.value as RetrieverUnit)}>
            {units.map((u) => (
              <option key={u} value={u}>
                {u}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Embedder" hint="Embedding model (Settings → Embedders) for the dense part of hybrid search.">
          <select value={draft.embedder} onChange={(e) => set('embedder', e.target.value)}>
            <option value="">(default{meta ? `: ${meta.default_embedder}` : ''})</option>
            {embedders.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
            {draft.embedder && !embedders.includes(draft.embedder) && meta && <option value={draft.embedder}>{draft.embedder} (unknown)</option>}
          </select>
        </Field>
      </div>
      <FieldGroup label="Method">
        <div className="choice-list">
          {methods.map((id) => (
            <label key={id} className={`choice${m === id ? ' active' : ''}`}>
              <input type="radio" name="method" checked={m === id} onChange={() => set('method', id)} />
              <span>
                <strong>{id}</strong>
                {(id === 'facets' || id === 'catalog') && (
                  <>
                    {' '}
                    <Badge tone="warn">LLM</Badge>
                  </>
                )}
                <span className="muted small"> — {METHOD_HELP[id] ?? ''}</span>
              </span>
            </label>
          ))}
        </div>
      </FieldGroup>

      {m === 'hybrid' && (
        <>
          <div className="grid-4">
            <Field label="k" hint="Passages selected">
              <NumberInput integer min={1} max={200} value={draft.k} onChange={(n) => set('k', n ?? 10)} />
            </Field>
            <Field label="Max per item" hint="Passages from one item at most">
              <NumberInput integer min={1} value={draft.max_per_item} onChange={(n) => set('max_per_item', n ?? 3)} />
            </Field>
            <Field label="Dense weight" hint="Embedding similarity">
              <NumberInput min={0} step={0.1} value={draft.dense_weight} onChange={(n) => set('dense_weight', n ?? 1)} />
            </Field>
            <Field label="BM25 weight" hint="Keyword match">
              <NumberInput min={0} step={0.1} value={draft.bm25_weight} onChange={(n) => set('bm25_weight', n ?? 1)} />
            </Field>
          </div>
          <label className="check">
            <input type="checkbox" checked={draft.query_rewrite} onChange={(e) => set('query_rewrite', e.target.checked)} />
            Query rewrite — an LLM writes search queries from the conversation first <Badge tone="warn">LLM</Badge>
          </label>
        </>
      )}
      {m === 'facets' && (
        <div className="grid-4">
          <Field label="Max per item" hint="Passages from one item at most">
            <NumberInput integer min={1} value={draft.max_per_item} onChange={(n) => set('max_per_item', n ?? 3)} />
          </Field>
        </div>
      )}
      {m === 'catalog' && (
        <>
          <Field label="Catalog line" hint={<>Jinja over <code>item</code>: the one line per item the selecting LLM reads.</>}>
            <textarea className="mono" rows={2} value={draft.catalog_line} placeholder={meta?.default_catalog_line} spellCheck={false} onChange={(e) => set('catalog_line', e.target.value)} />
          </Field>
          <div className="grid-4">
            <Field label="Catalog max" hint="Items the LLM may pick">
              <NumberInput integer min={1} value={draft.catalog_max} onChange={(n) => set('catalog_max', n ?? 12)} />
            </Field>
            <Field label="Max per item" hint="Passages from one item at most">
              <NumberInput integer min={1} value={draft.max_per_item} onChange={(n) => set('max_per_item', n ?? 3)} />
            </Field>
          </div>
        </>
      )}
      {m === 'all' && <div className="field-hint">Everything in scope is passed on; the presentation budget decides how much is shown (a brief reads it all in batches).</div>}

      <Collapsible
        title="Model for LLM steps"
        defaultOpen={!isEmptyModel(draft.model)}
        right={<span className="muted small">{isEmptyModel(draft.model) ? 'default' : modelSummary(draft.model)}</span>}
      >
        <div className="field-hint" style={{ marginBottom: 6 }}>
          Used by facets, catalog, query rewrite and brief.{' '}
          {llmSteps.length ? <>This configuration uses it for: {llmSteps.join(', ')}.</> : 'This configuration makes no LLM calls.'}
        </div>
        <ModelSpecEditor value={draft.model} onChange={(v) => set('model', v)} presets={presets} inheritNote="Blank fields inherit from the default preset (reasoning off unless set)." />
      </Collapsible>
    </section>
  );
}

// -------------------------------------------------------------- presentation

function PresentationPanel({
  draft,
  meta,
  fieldNames,
  onChange,
}: {
  draft: RetrieverDef;
  meta: RagMeta | undefined;
  fieldNames: string[];
  onChange: (r: RetrieverDef) => void;
}) {
  const set = <K extends keyof RetrieverDef>(key: K, value: RetrieverDef[K]) => onChange({ ...draft, [key]: value });
  const presentations = meta?.presentations ?? FALLBACK_PRESENTATIONS;
  const p = draft.presentation;
  return (
    <section className="panel">
      <h2 className="panel-title">Presentation</h2>
      <div className="grid-2">
        <Field label="Presentation" hint={PRESENTATION_HELP[p]}>
          <select value={p} onChange={(e) => set('presentation', e.target.value as Presentation)}>
            {presentations.map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Budget (chars)" hint="Characters the presentation may use (tools and node contexts can override).">
          <NumberInput integer min={500} value={draft.budget} onChange={(n) => set('budget', n ?? 12000)} />
        </Field>
      </div>
      {p === 'template' && (
        <FieldGroup
          label="Template"
          hint={
            <>
              Jinja. Variables: <code>passages</code> (item_key, title, text, kind, label, source_type, url, score, fields), <code>items</code> (first
              passage per item), <code>request</code> (question, queries), <code>budget</code>. Output is cut to the budget.
            </>
          }
        >
          <PromptArea
            value={draft.template}
            onChange={(t) => set('template', t)}
            rows={8}
            placeholder={'{% for p in passages %}{{ p.title }}\n{{ p.text }}\n\n{% endfor %}'}
          />
        </FieldGroup>
      )}
      {p === 'json' && (
        <Field label="JSON fields" hint={<>Item fields to include (empty = all).{fieldNames.length > 0 && <> Fields of the sources: {fieldNames.join(', ')}.</>}</>}>
          <TagsInput value={draft.json_fields} onChange={(v) => set('json_fields', v)} placeholder="field name…" />
        </Field>
      )}
      {p === 'brief' && (
        <FieldGroup
          label="Brief prompt"
          hint="How to organize the brief; appended to the default prompt. When the material does not fit one call, the brief is written map-reduce: notes per batch, then one brief (more LLM calls)."
        >
          <PromptArea value={draft.brief_prompt} onChange={(t) => set('brief_prompt', t)} rows={5} placeholder="(optional) e.g. Group by technique; include when to use each and the steps." />
          <Field label="Characters per call" hint="Documents one model call reads. Raise it to brief a whole deck of short documents in a single call.">
            <NumberInput integer min={2000} value={draft.brief_batch_chars ?? 60000} onChange={(n) => set('brief_batch_chars', n ?? 60000)} />
          </Field>
        </FieldGroup>
      )}
    </section>
  );
}

// --------------------------------------------------------------------- index

function IndexPanel({
  retrieverId,
  payload,
  dirty,
  index,
  onIndex,
  canBuild,
}: {
  retrieverId: string;
  payload: RetrieverDef;
  dirty: boolean;
  index: IndexStatus | null;
  onIndex: (s: IndexStatus) => void;
  canBuild: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [builtDraft, setBuiltDraft] = useState(false);
  const started = useRef(0);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setElapsed(Date.now() - started.current), 500);
    return () => clearInterval(t);
  }, [busy]);

  const build = async () => {
    setBusy(true);
    setError(null);
    started.current = Date.now();
    setElapsed(0);
    try {
      onIndex(await api.retrievers.index(retrieverId, dirty ? payload : undefined));
      setBuiltDraft(dirty);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      <h2 className="panel-title">
        Index <IndexBadge index={index ?? undefined} />
      </h2>
      <p className="muted small">
        Embeddings + BM25 over the mapped entries. Built on first use and rebuilt when the definition, the embedder or a source dataset changes.
      </p>
      {index?.built && (
        <div className="meta-grid small">
          <span className="muted">entries</span>
          <span>
            {index.entries?.toLocaleString()} from {index.items?.toLocaleString()} items{builtDraft && <span className="muted"> (unsaved draft)</span>}
          </span>
          <span className="muted">embedder</span>
          <span className="mono">{index.embedder}</span>
          <span className="muted">build time</span>
          <span>{fmtMs(index.build_ms)}</span>
          {index.datasets && (
            <>
              <span className="muted">dataset versions</span>
              <span>
                {Object.entries(index.datasets)
                  .map(([d, v]) => `${d} v${v}`)
                  .join(', ')}
              </span>
            </>
          )}
        </div>
      )}
      {index?.error && <div className="notice notice-error small">{index.error}</div>}
      {index?.warnings && index.warnings.length > 0 && (
        <div className="notice notice-warn small">
          <ul>
            {index.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="row gap-sm" hidden={!canBuild}>
        <button className="btn btn-sm" disabled={busy || !payload.sources.length} onClick={build}>
          {busy ? (
            <>
              <Spinner /> Building… {Math.round(elapsed / 1000)}s
            </>
          ) : (
            'Build index'
          )}
        </button>
        {dirty && <span className="muted small">builds for the unsaved draft</span>}
      </div>
      {busy && elapsed > 3000 && <div className="field-hint">The first build loads the embedding model and embeds every entry; this can take 10–30 s or more.</div>}
      {error != null && <ErrorBox error={error} title="Index build failed" />}
    </section>
  );
}

// ---------------------------------------------------------------- playground

function Playground({
  retrieverId,
  payload,
  dirty,
  sources,
}: {
  retrieverId: string;
  payload: RetrieverDef;
  dirty: boolean;
  sources: DatasetSummary[];
}) {
  const [inputs, setInputs] = useLocalStorage<RunInputsValue>(`sbf.playground.${retrieverId}`, EMPTY_INPUTS);
  const [result, setResult] = useState<{ data: RunResult; draft: boolean } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const run = async () => {
    if (!canRun(inputs) || !payload.sources.length) return;
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    setError(null);
    try {
      const body = { ...runBody(inputs), ...(dirty ? { draft: payload } : { retriever: retrieverId }) };
      const data = await api.retrievers.run(body, ctrl.signal);
      if (!ctrl.signal.aborted) setResult({ data, draft: dirty });
    } catch (e) {
      if (!ctrl.signal.aborted) setError(e);
    } finally {
      if (abort.current === ctrl) setBusy(false);
    }
  };

  return (
    <section className="panel playground">
      <h2 className="panel-title">
        Playground {usesLlm(payload) && <Badge tone="warn" title="Each run makes LLM calls (real cost)">runs cost LLM calls</Badge>}
      </h2>
      <p className="muted small">Runs the current {dirty ? 'unsaved draft' : 'definition'} on a test request — try edits before saving.</p>
      <RunInputs
        value={inputs}
        onChange={setInputs}
        onRun={() => void run()}
        datasetOptions={sources.map((d) => ({ id: d.id, label: d.name || d.id }))}
        budgetPlaceholder={`${payload.budget}`}
      />
      <div className="row gap-sm">
        <button className="btn btn-primary" disabled={busy || !canRun(inputs) || !payload.sources.length} onClick={() => void run()}>
          {busy ? (
            <>
              <Spinner /> Running…
            </>
          ) : (
            'Run'
          )}
        </button>
        {busy && (
          <button className="btn btn-sm btn-ghost" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        )}
        {!payload.sources.length && <span className="muted small">Add a source first.</span>}
        {result?.draft && !busy && <span className="muted small">result of an unsaved draft</span>}
      </div>
      {busy && <div className="field-hint">The first run builds the index (embedding can take a while).</div>}
      {error != null && <ErrorBox error={error} title="Run failed" />}
      {result && <RunResultView result={result.data} />}
    </section>
  );
}
