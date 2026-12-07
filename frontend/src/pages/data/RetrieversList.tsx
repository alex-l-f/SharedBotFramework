import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { Badge, EmptyState, ErrorBox, Field, Loading, Modal, PageHeader } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { useLoad } from '../../lib/hooks';
import { invalidate, useDatasets, useKnownRetrieverIds } from '../../lib/refdata';
import { SLUG_RE } from '../../lib/util';
import type { RetrieverDef, RetrieverSummary } from '../../types';
import { DataTabs, IndexBadge, UsageLinks, usesLlm } from './dataUi';

export function RetrieversList() {
  const retrievers = useLoad(api.retrievers.list, []);
  const datasets = useDatasets();
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const navigate = useNavigate();
  const canEdit = useAuth().can('editor');

  const dsName = useMemo(() => new Map((datasets.data ?? []).map((d) => [d.id, d.name || d.id])), [datasets.data]);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (retrievers.data ?? []).filter(
      (r) =>
        !needle ||
        `${r.id} ${r.name} ${r.description} ${r.tags.join(' ')} ${r.sources.map((s) => s.dataset).join(' ')} ${r.method} ${r.presentation}`
          .toLowerCase()
          .includes(needle),
    );
  }, [retrievers.data, q]);

  const remove = async (r: RetrieverSummary) => {
    if (!window.confirm(`Delete retriever "${r.id}"?`)) return;
    setError(null);
    try {
      await api.retrievers.remove(r.id, r.version);
      invalidate('retrievers', 'datasets', 'retriever-ids');
      retrievers.reload();
    } catch (e) {
      setError(e);
    }
  };

  return (
    <div className="page page-wide">
      <PageHeader
        title="Data"
        subtitle={
          <>
            A <strong>retriever</strong> is the search layer between datasets and agents: which datasets (and filters), how items map to what
            is searched and shown, how passages are chosen (hybrid, facets, catalog, all) and how they are presented (passages, JSON,
            template, brief). Agents use it through the <code>rag_search</code> tool or a node&apos;s retrieval context.
          </>
        }
        actions={
          <>
            <input className="search" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
            <Link className="btn" to="/data/compare">
              Compare…
            </Link>
            {canEdit && (
              <button className="btn btn-primary" onClick={() => setCreating(true)}>
                + New retriever
              </button>
            )}
          </>
        }
      />
      <DataTabs />
      {error != null && <ErrorBox error={error} title="Not deleted" />}
      {retrievers.loading && !retrievers.data && <Loading />}
      {retrievers.error != null && (
        <>
          <ErrorBox error={retrievers.error} onRetry={retrievers.reload} title="Could not list retrievers (GET /api/retrievers)" />
          <KnownRetrievers />
        </>
      )}
      {retrievers.data && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Retriever</th>
                <th>Sources</th>
                <th>Unit</th>
                <th>Method</th>
                <th>Presentation</th>
                <th className="num">Budget</th>
                <th>Index</th>
                <th>Used by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="clickable" onClick={() => navigate(`/data/retrievers/${r.id}`)}>
                  <td>
                    <Link to={`/data/retrievers/${r.id}`} onClick={(e) => e.stopPropagation()}>
                      <strong>{r.name || r.id}</strong>
                    </Link>{' '}
                    <code className="muted small">{r.id}</code>
                    {r.description && <div className="muted small clamp-2">{r.description}</div>}
                  </td>
                  <td>
                    <div className="badges">
                      {r.sources.map((s, i) => (
                        <Link
                          key={i}
                          to={`/data/datasets/${s.dataset}`}
                          className={`badge ${dsName.has(s.dataset) || !datasets.data ? 'badge-neutral' : 'badge-danger'}`}
                          title={Object.keys(s.where).length ? `filters: ${Object.entries(s.where).map(([k, v]) => `${k} ∈ ${v.join('|')}`).join('; ')}` : s.dataset}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {dsName.get(s.dataset) ?? s.dataset}
                          {Object.keys(s.where).length > 0 && ' ⧩'}
                        </Link>
                      ))}
                      {r.sources.length === 0 && <span className="muted small">none</span>}
                    </div>
                  </td>
                  <td className="small">{r.unit}</td>
                  <td className="small">
                    {r.method}
                    {r.method === 'hybrid' && <span className="muted"> k={r.k}</span>}
                    {r.method === 'hybrid' && r.query_rewrite && <span className="muted"> +rewrite</span>}
                  </td>
                  <td className="small">
                    {r.presentation} {usesLlm(r) && <Badge tone="warn" title="Makes LLM calls when it runs">LLM</Badge>}
                  </td>
                  <td className="num small">{r.budget.toLocaleString()}</td>
                  <td>
                    <IndexBadge index={r.index} />
                  </td>
                  <td>
                    <UsageLinks usage={r.used_by} />
                  </td>
                  <td className="num">
                    {canEdit && (
                      <button
                        className="btn btn-ghost btn-icon danger"
                        title="Delete retriever"
                        onClick={(e) => {
                          e.stopPropagation();
                          void remove(r);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && (
            <EmptyState>{retrievers.data.length ? 'No retrievers match the filter.' : 'No retrievers yet. Create one over a dataset.'}</EmptyState>
          )}
        </div>
      )}
      {creating && (
        <CreateRetrieverModal
          existing={(retrievers.data ?? []).map((r) => r.id)}
          onClose={() => setCreating(false)}
          onCreated={(r) => {
            invalidate('retrievers', 'datasets', 'retriever-ids');
            navigate(`/data/retrievers/${r.id}`);
          }}
        />
      )}
    </div>
  );
}

/** Fallback when the list endpoint fails: retriever ids known from dataset usage. */
function KnownRetrievers() {
  const known = useKnownRetrieverIds(true);
  if (known.loading) return <Loading />;
  if (!known.data?.length) return null;
  return (
    <div className="notice notice-info">
      <strong>Retrievers known from dataset usage</strong>
      <div className="small muted">Only ids are available while the list endpoint fails; running them (Compare) still works.</div>
      <div className="badges" style={{ marginTop: 6 }}>
        {known.data.map((id) => (
          <Link key={id} to={`/data/retrievers/${id}`} className="badge badge-accent">
            {id}
          </Link>
        ))}
      </div>
    </div>
  );
}

export function CreateRetrieverModal({
  existing,
  base,
  onClose,
  onCreated,
}: {
  existing: string[];
  /** Duplicate from this retriever. */
  base?: RetrieverDef;
  onClose: () => void;
  onCreated: (r: RetrieverDef) => void;
}) {
  const datasets = useDatasets();
  const [id, setId] = useState(base ? `${base.id}-copy` : '');
  const [name, setName] = useState(base ? `${base.name || base.id} (copy)` : '');
  const [dataset, setDataset] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const idProblem = !id
    ? 'Required'
    : !SLUG_RE.test(id)
      ? 'Lowercase letters, digits, - and _ (must start with a letter or digit)'
      : existing.includes(id)
        ? 'A retriever with this id exists'
        : null;

  const submit = async () => {
    if (idProblem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body = base
        ? { ...base, id, name, updated_at: undefined }
        : { id, name, sources: dataset ? [{ dataset, where: {}, mapping: {} }] : [] };
      onCreated(await api.retrievers.create(body));
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={base ? `Duplicate ${base.id}` : 'New retriever'}
      onClose={onClose}
      size="sm"
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={!!idProblem || busy} onClick={submit}>
            {busy ? 'Creating…' : 'Create'}
          </button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Id" hint={idProblem && id ? <span className="text-danger">{idProblem}</span> : 'Referenced by tools and node contexts; cannot be changed later.'}>
          <input className="mono" autoFocus value={id} onChange={(e) => setId(e.target.value.trim())} placeholder="e.g. coping_hybrid" />
        </Field>
        <Field label="Name">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Display name" />
        </Field>
        {!base && (
          <Field label="Dataset" hint="More sources can be added in the editor.">
            {datasets.error != null ? (
              <ErrorBox error={datasets.error} />
            ) : (
              <select value={dataset} onChange={(e) => setDataset(e.target.value)}>
                <option value="">(none yet)</option>
                {(datasets.data ?? []).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name || d.id} ({d.stats.items} items)
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {error != null && <ErrorBox error={error} />}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
