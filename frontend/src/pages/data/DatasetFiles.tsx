import { useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { Badge, EmptyState, ErrorBox, Notice } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { fmtBytes, fmtCost, fmtDateTime, pluralize } from '../../lib/util';
import type { DatasetDef, DatasetDetail, DatasetFile, ProcessMode, UploadResult } from '../../types';
import { FileStatusBadge, isBusyStatus } from './dataUi';

/** "N items are stale" with a re-extract button (shown on the Files and Extraction tabs). */
export function StaleBanner({ dataset, onRefresh }: { dataset: DatasetDetail; onRefresh: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [queued, setQueued] = useState<number | null>(null);
  const canEdit = useAuth().can('editor');
  const n = dataset.stats.stale;
  if (!n) return null;
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.datasets.process(dataset.id, { mode: 'fields', only_stale: true });
      setQueued(r.queued);
      await onRefresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="notice notice-warn">
      <div className="row space-between wrap">
        <span>
          <strong>{pluralize(n, 'item')} stale.</strong> They were extracted with an older version of the fields or instructions.
          Re-extracting runs the extraction LLM once per stale item (from the stored text; files are not re-read).
          {queued != null && <span className="muted"> Queued {pluralize(queued, 'file')}.</span>}
        </span>
        {canEdit && (
          <button className="btn btn-sm" disabled={busy} onClick={run}>
            {busy ? 'Queuing…' : 'Re-extract stale items'}
          </button>
        )}
      </div>
      {error != null && <ErrorBox error={error} />}
    </div>
  );
}

export function DatasetFiles({
  dataset,
  saved,
  onRefresh,
  onShowItems,
}: {
  dataset: DatasetDetail;
  saved: DatasetDef;
  onRefresh: () => Promise<unknown>;
  onShowItems: (fileId: number) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState<UploadResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const canEdit = useAuth().can('editor');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const accepted = dataset.accepted;
  const hasFields = saved.fields.length > 0 && saved.extraction.enabled;

  const upload = async (files: File[]) => {
    if (!files.length) return;
    const unknown = files.filter((f) => {
      const dot = f.name.lastIndexOf('.');
      return dot < 0 || !accepted.includes(f.name.slice(dot).toLowerCase());
    });
    if (unknown.length && !window.confirm(`${unknown.map((f) => f.name).join(', ')}: not a recognised type; such files are stored but marked unsupported. Upload anyway?`))
      return;
    setUploading(true);
    setError(null);
    setInfo(null);
    setUploadResult(null);
    try {
      setUploadResult(await api.datasets.upload(dataset.id, files));
      await onRefresh();
    } catch (e) {
      setError(e);
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  const process = async (key: string, mode: ProcessMode, opts: { file_ids?: number[]; only_stale?: boolean } = {}, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setPending(key);
    setError(null);
    setInfo(null);
    try {
      const r = await api.datasets.process(dataset.id, { mode, ...opts });
      setInfo(r.queued ? `Queued ${pluralize(r.queued, 'file')}.` : 'Nothing to process.');
      await onRefresh();
    } catch (e) {
      setError(e);
    } finally {
      setPending(null);
    }
  };

  const removeFile = async (f: DatasetFile) => {
    if (!window.confirm(`Delete "${f.name}" and its ${pluralize(f.items, 'item')}?`)) return;
    setPending(`del-${f.id}`);
    setError(null);
    try {
      await api.datasets.removeFile(dataset.id, f.id);
      await onRefresh();
    } catch (e) {
      setError(e);
    } finally {
      setPending(null);
    }
  };

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return dataset.files.filter(
      (f) =>
        (!needle || `${f.name} ${f.kind ?? ''}`.toLowerCase().includes(needle)) &&
        (!status || f.status === status || (status === 'problems' && (f.status === 'error' || f.warnings.length > 0))),
    );
  }, [dataset.files, q, status]);

  const itemCount = dataset.stats.items;

  return (
    <div className="stack">
      <StaleBanner dataset={dataset} onRefresh={onRefresh} />

      {!canEdit && <div className="muted small">Uploading and processing files needs the editor role.</div>}
      <div
        hidden={!canEdit}
        className={`dropzone${dragOver ? ' over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          void upload(Array.from(e.dataTransfer.files));
        }}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          accept={accepted.join(',')}
          onChange={(e) => void upload(Array.from(e.target.files ?? []))}
        />
        <div>
          <strong>{uploading ? 'Uploading…' : 'Drop files here'}</strong> or{' '}
          <button type="button" className="btn btn-sm" disabled={uploading} onClick={() => inputRef.current?.click()}>
            Choose files…
          </button>
        </div>
        <div className="muted small">
          Accepted: {accepted.join(' ')}. Files with the same content as an existing file are skipped. Processing runs in the background.
        </div>
      </div>

      {uploadResult && (
        <Notice tone={uploadResult.skipped.length ? 'warn' : 'ok'}>
          Uploaded {pluralize(uploadResult.added.length, 'file')}.
          {uploadResult.skipped.length > 0 && (
            <ul>
              {uploadResult.skipped.map((s, i) => (
                <li key={i}>
                  Skipped <strong className="inline">{s.name}</strong>: {s.reason}
                </li>
              ))}
            </ul>
          )}
        </Notice>
      )}
      {info && <Notice tone="ok">{info}</Notice>}
      {error != null && <ErrorBox error={error} />}

      <div className="row wrap gap-sm">
        <input className="search" style={{ maxWidth: 240 }} placeholder="Filter files…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select style={{ width: 'auto' }} value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          <option value="ready">ready</option>
          <option value="processing">processing</option>
          <option value="queued">queued</option>
          <option value="error">error</option>
          <option value="unsupported">unsupported</option>
          <option value="problems">errors or warnings</option>
        </select>
        <span className="grow" />
        <span className="row gap-sm" hidden={!canEdit}>
          <button
            className="btn btn-sm"
            disabled={!itemCount || !hasFields || pending != null}
            title={hasFields ? 'Re-run LLM field extraction on every item from the stored text (LLM cost)' : 'Define fields (and enable extraction) first'}
            onClick={() =>
              void process(
                'fields',
                'fields',
                {},
                `Re-run field extraction on all ${pluralize(itemCount, 'item')}? This makes one LLM call per item (real cost).`,
              )
            }
          >
            {pending === 'fields' ? 'Queuing…' : 'Re-extract all fields'}
          </button>
          <button
            className="btn btn-sm"
            disabled={!itemCount || pending != null}
            title="Re-split the stored text into chunks with the current chunking settings (no LLM)"
            onClick={() => void process('chunks', 'chunks')}
          >
            {pending === 'chunks' ? 'Queuing…' : 'Re-chunk all'}
          </button>
          <button
            className="btn btn-sm"
            disabled={!dataset.files.length || pending != null}
            title="Re-read every file from scratch: convert, vision, extraction, chunking (LLM cost when vision or extraction are on)"
            onClick={() =>
              void process(
                'full',
                'full',
                {},
                `Reprocess all ${pluralize(dataset.files.length, 'file')} from scratch? Vision and field extraction (if enabled) run again (real cost).`,
              )
            }
          >
            {pending === 'full' ? 'Queuing…' : 'Reprocess all files'}
          </button>
        </span>
      </div>

      {dataset.files.length === 0 ? (
        <EmptyState>{canEdit ? 'No files yet. Upload documents, slide decks, subtitles or table files above.' : 'No files yet.'}</EmptyState>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>File</th>
                <th>Kind</th>
                <th className="num">Size</th>
                <th>Status</th>
                <th className="num">Items</th>
                <th className="num">Cost</th>
                <th>Uploaded</th>
                <th>Processed</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((f) => (
                <FileRow
                  key={f.id}
                  file={f}
                  rawUrl={api.datasets.rawUrl(dataset.id, f.id)}
                  pending={pending}
                  hasFields={hasFields}
                  canEdit={canEdit}
                  onShowItems={() => onShowItems(f.id)}
                  onReprocess={(mode) =>
                    void process(
                      `${mode}-${f.id}`,
                      mode,
                      { file_ids: [f.id] },
                      mode === 'chunks' ? undefined : `${mode === 'full' ? 'Reprocess' : 'Re-extract fields of'} "${f.name}"? This may make LLM calls (real cost).`,
                    )
                  }
                  onDelete={() => void removeFile(f)}
                />
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <EmptyState>No files match the filter.</EmptyState>}
        </div>
      )}
    </div>
  );
}

function FileRow({
  file: f,
  rawUrl,
  pending,
  hasFields,
  canEdit,
  onShowItems,
  onReprocess,
  onDelete,
}: {
  file: DatasetFile;
  rawUrl: string;
  pending: string | null;
  hasFields: boolean;
  canEdit: boolean;
  onShowItems: () => void;
  onReprocess: (mode: ProcessMode) => void;
  onDelete: () => void;
}) {
  const busy = isBusyStatus(f.status);
  return (
    <tr>
      <td className="file-cell">
        <a href={rawUrl} target="_blank" rel="noreferrer" title="Open the file">
          {f.name}
        </a>
        {f.linked && (
          <Badge tone="muted" title={f.path}>
            linked
          </Badge>
        )}
        {f.error && (
          <details className="file-details">
            <summary className="text-danger small">error</summary>
            <pre className="code-block small">{f.error}</pre>
          </details>
        )}
        {f.warnings.length > 0 && (
          <details className="file-details">
            <summary className="text-warn small">{pluralize(f.warnings.length, 'warning')}</summary>
            <ul className="small">
              {f.warnings.map((w, i) => (
                <li key={i} className="pre-line">
                  {w}
                </li>
              ))}
            </ul>
          </details>
        )}
      </td>
      <td className="small">{f.kind ?? <span className="muted">?</span>}</td>
      <td className="num small nowrap">{fmtBytes(f.size)}</td>
      <td>
        <FileStatusBadge status={f.status} stage={f.stage} />
      </td>
      <td className="num">
        {f.items ? (
          <button type="button" className="link-btn" title="Show this file's items" onClick={onShowItems}>
            {f.items}
          </button>
        ) : (
          <span className="muted">0</span>
        )}
      </td>
      <td className="num small">{fmtCost(f.cost, '—')}</td>
      <td className="small muted nowrap">{fmtDateTime(f.uploaded_at)}</td>
      <td className="small muted nowrap">{fmtDateTime(f.processed_at)}</td>
      <td className="nowrap num">
        {canEdit && (
          <>
            <button
              className="btn btn-ghost btn-icon"
              title="Reprocess this file from scratch"
              disabled={busy || pending != null}
              onClick={() => onReprocess('full')}
            >
              ↻
            </button>
            <button
              className="btn btn-ghost btn-icon"
              title={hasFields ? "Re-extract this file's fields (LLM)" : 'No fields defined'}
              disabled={busy || pending != null || !hasFields || !f.items}
              onClick={() => onReprocess('fields')}
            >
              ƒ
            </button>
            <button className="btn btn-ghost btn-icon danger" title="Delete file" disabled={busy || pending != null} onClick={onDelete}>
              ×
            </button>
          </>
        )}
      </td>
    </tr>
  );
}
