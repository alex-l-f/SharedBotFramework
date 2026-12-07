import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../../api';
import { Badge, Collapsible, EmptyState, ErrorBox, Field, Loading, Modal, PageHeader } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { useLoad } from '../../lib/hooks';
import { invalidate } from '../../lib/refdata';
import { fmtCost, SLUG_RE } from '../../lib/util';
import type { DatasetSummary } from '../../types';
import { DataTabs, StatusSummary } from './dataUi';

export function DatasetsList() {
  const datasets = useLoad(api.datasets.list, []);
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const navigate = useNavigate();
  const canEdit = useAuth().can('editor');

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (datasets.data ?? []).filter(
      (d) => !needle || `${d.id} ${d.name} ${d.description} ${d.tags.join(' ')}`.toLowerCase().includes(needle),
    );
  }, [datasets.data, q]);

  const remove = async (d: DatasetSummary) => {
    if (!window.confirm(`Delete dataset "${d.id}" with its ${d.stats.files} file(s) and ${d.stats.items} item(s)? This cannot be undone.`)) return;
    setError(null);
    try {
      await api.datasets.remove(d.id, d.version);
      invalidate('datasets');
      datasets.reload();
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
            A <strong>dataset</strong> is a resource repository: uploaded files are converted to text (images and scanned pages via a
            vision model when enabled; table files become one item per row), an LLM fills in the fields you define, and the text is
            chunked for search. <strong>Retrievers</strong> search datasets for agents.
          </>
        }
        actions={
          <>
            <input className="search" placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
            {canEdit && (
              <button className="btn btn-primary" onClick={() => setCreating(true)}>
                + New dataset
              </button>
            )}
          </>
        }
      />
      <DataTabs />
      {error != null && <ErrorBox error={error} title="Not deleted" />}
      {datasets.loading && !datasets.data && <Loading />}
      {datasets.error != null && <ErrorBox error={datasets.error} onRetry={datasets.reload} />}
      {datasets.data && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Dataset</th>
                <th>Tags</th>
                <th className="num">Files</th>
                <th className="num">Items</th>
                <th className="num">Chunks</th>
                <th>Status</th>
                <th className="num">Stale</th>
                <th className="num">Cost</th>
                <th>Used by</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((d) => (
                <tr key={d.id} className="clickable" onClick={() => navigate(`/data/datasets/${d.id}`)}>
                  <td>
                    <Link to={`/data/datasets/${d.id}`} onClick={(e) => e.stopPropagation()}>
                      <strong>{d.name || d.id}</strong>
                    </Link>{' '}
                    <code className="muted small">{d.id}</code>
                    {d.description && <div className="muted small clamp-2">{d.description}</div>}
                  </td>
                  <td>
                    <div className="badges">
                      {d.tags.map((t) => (
                        <Badge key={t}>{t}</Badge>
                      ))}
                    </div>
                  </td>
                  <td className="num">{d.stats.files}</td>
                  <td className="num">{d.stats.items}</td>
                  <td className="num">{d.stats.chunks}</td>
                  <td>
                    <StatusSummary stats={d.stats} />
                    {d.processing && <div className="small muted">processing…</div>}
                    {d.stats.extraction_errors > 0 && <div className="small text-danger">{d.stats.extraction_errors} extraction error(s)</div>}
                  </td>
                  <td className="num">{d.stats.stale ? <Badge tone="warn">{d.stats.stale}</Badge> : <span className="muted">0</span>}</td>
                  <td className="num small">{fmtCost(d.stats.cost, '—')}</td>
                  <td>
                    {d.used_by.length ? (
                      <div className="badges">
                        {d.used_by.map((r) => (
                          <Link key={r} to={`/data/retrievers/${r}`} className="badge badge-accent" onClick={(e) => e.stopPropagation()}>
                            {r}
                          </Link>
                        ))}
                      </div>
                    ) : (
                      <span className="muted small">no retriever</span>
                    )}
                  </td>
                  <td className="num">
                    {canEdit && (
                      <button
                        className="btn btn-ghost btn-icon danger"
                        title="Delete dataset"
                        onClick={(e) => {
                          e.stopPropagation();
                          void remove(d);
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
            <EmptyState>{datasets.data.length ? 'No datasets match the filter.' : 'No datasets yet. Create one and upload files.'}</EmptyState>
          )}
        </div>
      )}

      <EmbeddingServiceLibraries />

      {creating && (
        <CreateDatasetModal
          existing={(datasets.data ?? []).map((d) => d.id)}
          onClose={() => setCreating(false)}
          onCreated={(d) => {
            invalidate('datasets');
            navigate(`/data/datasets/${d.id}`);
          }}
        />
      )}
    </div>
  );
}

/** The BotBase embedding-service libraries (still used by the R2MR systems). */
function EmbeddingServiceLibraries() {
  const libs = useLoad(() => api.libraries('embedding_service'), []);
  return (
    <div className="section-title">
      <Collapsible
        title={
          <span>
            BotBase embedding service <span className="muted small">— libraries for knowledge tools whose backend is embedding_service</span>
          </span>
        }
        right={libs.data ? <Badge tone="muted">{libs.data.length}</Badge> : null}
      >
        <p className="muted small">
          Read-only: these libraries live in BotBase&apos;s embedding service (configured under Settings → Knowledge backend). The
          knowledge tools (search_resources, examine_resource, provide_file, …) use them when their backend is{' '}
          <code>embedding_service</code>.
        </p>
        {libs.loading && <Loading />}
        {libs.error != null && <ErrorBox error={libs.error} onRetry={libs.reload} title="Embedding service unavailable" />}
        {libs.data && libs.data.length === 0 && <EmptyState>No libraries found.</EmptyState>}
        {libs.data && libs.data.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Library</th>
                  <th>Description</th>
                  <th className="num">Resources</th>
                </tr>
              </thead>
              <tbody>
                {libs.data.map((l) => (
                  <tr key={l.id}>
                    <td className="nowrap">
                      <strong>{l.label || l.id}</strong>
                      <div>
                        <code className="muted small">{l.id}</code> {l.configured === false && <Badge tone="muted">not in settings</Badge>}
                      </div>
                    </td>
                    <td className="small">{l.description || <span className="muted">—</span>}</td>
                    <td className="num">{l.resources}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Collapsible>
    </div>
  );
}

function CreateDatasetModal({
  existing,
  onClose,
  onCreated,
}: {
  existing: string[];
  onClose: () => void;
  onCreated: (d: DatasetSummary) => void;
}) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const idProblem = !id
    ? 'Required'
    : !SLUG_RE.test(id)
      ? 'Lowercase letters, digits, - and _ (must start with a letter or digit)'
      : existing.includes(id)
        ? 'A dataset with this id exists'
        : null;

  const submit = async () => {
    if (idProblem || busy) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.datasets.create({ id, name, description }));
    } catch (e) {
      setError(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      title="New dataset"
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
        <Field
          label="Id"
          hint={idProblem && id ? <span className="text-danger">{idProblem}</span> : 'Folder name and the dataset part of item keys; cannot be changed later.'}
        >
          <input className="mono" autoFocus value={id} onChange={(e) => setId(e.target.value.trim())} placeholder="e.g. coping_stress" />
        </Field>
        <Field label="Name">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Display name" />
        </Field>
        <Field label="Description" hint="What the dataset holds; shown to agents when they pick a library.">
          <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        {error != null && <ErrorBox error={error} />}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
