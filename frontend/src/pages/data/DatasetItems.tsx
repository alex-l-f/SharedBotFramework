import { useEffect, useState } from 'react';
import { api } from '../../api';
import { useConflicts } from '../../components/Conflict';
import { PresenceChips } from '../../components/team';
import { Badge, Collapsible, EmptyState, ErrorBox, Field, JsonField, Loading, NumberInput, StringListEditor, isObject } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { useLoad } from '../../lib/hooks';
import { usePresence } from '../../lib/presence';
import { clipText, fmtDateTime, isEqual, toDisplay, toInline } from '../../lib/util';
import type { DatasetDetail, DatasetItem, FieldDef } from '../../types';
import { withBase } from '../../lib/base';

const PAGE = 50;

/** What an item edit saves (and what its version covers). */
type ItemEdit = { title: string; fields: Record<string, unknown> };

export function DatasetItems({
  dataset,
  fieldDefs,
  fileId,
  onFileFilter,
}: {
  dataset: DatasetDetail;
  fieldDefs: FieldDef[];
  fileId: number | null;
  onFileFilter: (fileId: number | null) => void;
}) {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [openId, setOpenId] = useState<number | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(q.trim());
      setOffset(0);
    }, 300);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => setOffset(0), [fileId]);

  const page = useLoad(
    () => api.datasets.items(dataset.id, { q: query || undefined, file_id: fileId ?? undefined, limit: PAGE, offset }),
    [dataset.id, query, fileId, offset, dataset.stats.version],
  );
  const file = fileId != null ? dataset.files.find((f) => f.id === fileId) : undefined;
  const items = page.data?.items ?? [];
  // With a file filter the API's total is the page length, so page by "full page → maybe more".
  const total = fileId == null ? page.data?.total ?? 0 : null;
  const hasMore = total != null ? offset + PAGE < total : items.length === PAGE;

  return (
    <div className="stack">
      <div className="row gap-sm wrap">
        <input className="search" style={{ maxWidth: 280 }} placeholder="Search titles and field values…" value={q} onChange={(e) => setQ(e.target.value)} />
        {fileId != null && (
          <span className="chip">
            file: {file?.name ?? `#${fileId}`}
            <button type="button" onClick={() => onFileFilter(null)} aria-label="Clear file filter">
              ×
            </button>
          </span>
        )}
        <span className="grow" />
        {page.loading && <span className="spinner" />}
        <span className="muted small">
          {total != null ? (
            <>
              {total ? `${offset + 1}–${Math.min(offset + PAGE, total)} of ${total}` : '0 items'}
            </>
          ) : (
            <>{items.length ? `${offset + 1}–${offset + items.length}` : '0 items'}</>
          )}
        </span>
        <button className="btn btn-sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
          ← Prev
        </button>
        <button className="btn btn-sm" disabled={!hasMore} onClick={() => setOffset(offset + PAGE)}>
          Next →
        </button>
      </div>
      {page.error != null && <ErrorBox error={page.error} onRetry={page.reload} />}
      {!page.data && page.loading && <Loading />}
      {page.data && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th className="num">#</th>
                <th>Title</th>
                <th>Type</th>
                <th>Fields</th>
                <th className="num">Chars</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it) => (
                <tr key={it.id} className="clickable" onClick={() => setOpenId(it.id)}>
                  <td className="num muted small">{it.id}</td>
                  <td>
                    <strong>{it.title || <span className="muted">(untitled)</span>}</strong>
                    <div className="badges">
                      <code className="muted small">{it.key}</code>
                      {it.stale && <Badge tone="warn" title="Extracted with an older field definition">stale</Badge>}
                      {it.extraction_error && (
                        <Badge tone="danger" title={it.extraction_error}>
                          extraction error
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="small">{it.source_type || <span className="muted">—</span>}</td>
                  <td className="small">
                    <FieldsPreview fields={it.fields} defs={fieldDefs} />
                  </td>
                  <td className="num small">{it.chars?.toLocaleString() ?? ''}</td>
                  <td className="small muted nowrap">{fmtDateTime(it.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <EmptyState>{query || fileId != null ? 'No items match.' : 'No items yet. Upload files on the Files tab.'}</EmptyState>}
        </div>
      )}
      {openId != null && (
        <ItemDrawer
          datasetId={dataset.id}
          itemId={openId}
          fieldDefs={fieldDefs}
          currentHash={dataset.extraction_hash}
          onClose={() => setOpenId(null)}
          onSaved={(it) => page.data && page.setData({ ...page.data, items: page.data.items.map((x) => (x.id === it.id ? { ...x, title: it.title, fields: it.fields } : x)) })}
        />
      )}
    </div>
  );
}

function FieldsPreview({ fields, defs }: { fields: Record<string, unknown>; defs: FieldDef[] }) {
  const order = [...defs.map((d) => d.name), ...Object.keys(fields).filter((k) => !defs.some((d) => d.name === k))];
  const shown = order.filter((k) => fields[k] !== undefined && fields[k] !== null && fields[k] !== '').slice(0, 3);
  if (!shown.length) return <span className="muted">—</span>;
  return (
    <div className="fields-preview">
      {shown.map((k) => (
        <div key={k} className="clamp-1">
          <span className="muted">{k}:</span> {clipText(toInline(fields[k]), 140)}
        </div>
      ))}
      {order.length > shown.length && Object.keys(fields).length > shown.length && <div className="muted">+{Object.keys(fields).length - shown.length} more</div>}
    </div>
  );
}

// ------------------------------------------------------------------- drawer

function ItemDrawer({
  datasetId,
  itemId,
  fieldDefs,
  currentHash,
  onClose,
  onSaved,
}: {
  datasetId: string;
  itemId: number;
  fieldDefs: FieldDef[];
  currentHash: string | null;
  onClose: () => void;
  onSaved: (it: DatasetItem) => void;
}) {
  const loaded = useLoad(() => api.datasets.item(datasetId, itemId), [datasetId, itemId]);
  const [title, setTitle] = useState('');
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [raw, setRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const item = loaded.data;

  useEffect(() => {
    if (!item) return;
    setTitle(item.title);
    setFields(item.fields ?? {});
  }, [item]);

  const dirty = !!item && (title !== item.title || !isEqual(fields, item.fields ?? {}));
  const canEdit = useAuth().can('editor');
  const others = usePresence(`items/${datasetId}:${itemId}`, dirty && canEdit);

  /** Saves the edit based on `version` (the item as loaded); the result becomes the loaded item. */
  const persist = async (body: ItemEdit, version: string | null) => {
    const updated = await api.datasets.updateItem(datasetId, itemId, body, version);
    loaded.setData(updated);
    onSaved(updated);
    setTitle(updated.title);
    setFields(updated.fields ?? {});
    setError(null);
    setFlash('Saved');
    setTimeout(() => setFlash(null), 2000);
  };
  const conflicts = useConflicts<ItemEdit>({
    what: `item #${itemId}`,
    toPayload: (c) => ({ title: String(c.title ?? ''), fields: (c.fields as Record<string, unknown>) ?? {} }),
    persist,
    reload: loaded.reload,
  });

  const close = () => {
    if (dirty && !window.confirm('Discard your unsaved changes to this item?')) return;
    onClose();
  };

  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  const save = async () => {
    if (!item || !dirty || !canEdit) return;
    setBusy(true);
    setError(null);
    const mine = { title, fields };
    try {
      await persist(mine, item.version ?? null);
    } catch (e) {
      if (!conflicts.catchConflict(e, { title: item.title, fields: item.fields ?? {} }, mine)) setError(e);
    } finally {
      setBusy(false);
    }
  };

  const extra = Object.keys(fields).filter((k) => !fieldDefs.some((d) => d.name === k));
  const stale = !!item && !!currentHash && !!item.text && (item.extraction_hash ?? '') !== currentHash && item.extraction_hash !== 'n/a';

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <aside className="drawer drawer-wide">
        <div className="drawer-header">
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="muted small">Item #{itemId}</div>
            <h3 className="clamp-1">{item?.title || (item ? '(untitled)' : '…')}</h3>
            <PresenceChips others={others} />
          </div>
          {flash && <span className="flash">{flash}</span>}
          <button className="btn btn-ghost btn-icon" onClick={close} aria-label="Close">
            ×
          </button>
        </div>
        <div className="drawer-body">
          {loaded.error != null && <ErrorBox error={loaded.error} onRetry={loaded.reload} />}
          {!item && loaded.loading && <Loading />}
          {item && renderBody()}
        </div>
      </aside>
      {conflicts.dialog}
    </div>
  );

  function renderBody() {
    if (!item) return null;
    return (
      <>
        <div className="badges">
          <code className="small">{item.key}</code>
          {item.source_type && <Badge>{item.source_type}</Badge>}
          <Badge tone="muted">{item.text.length.toLocaleString()} chars</Badge>
          {stale && <Badge tone="warn" title="Extracted with an older version of the fields or instructions">stale</Badge>}
          {item.file && (
            <a className="badge badge-accent" href={api.datasets.itemFileUrl(datasetId, item.id)} target="_blank" rel="noreferrer" title="Open the source file">
              {item.file.name} ↗
            </a>
          )}
          {item.url && !item.url.startsWith('/api/datasets/') && (
            <a className="badge badge-neutral" href={withBase(item.url)} target="_blank" rel="noreferrer">
              url ↗
            </a>
          )}
        </div>
        {item.extraction_error && (
          <div className="notice notice-error">
            <strong>Extraction error</strong>
            <div className="pre-line small">{item.extraction_error}</div>
          </div>
        )}

        <section className="drawer-section">
          <div className="row space-between">
            <h4>Fields</h4>
            {canEdit ? (
              <span className="row gap-sm">
                <label className="check small">
                  <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} /> Edit as JSON
                </label>
                <button className="btn btn-sm" disabled={!dirty || busy} onClick={() => { setTitle(item.title); setFields(item.fields ?? {}); }}>
                  Reset
                </button>
                <button className="btn btn-sm btn-primary" disabled={!dirty || busy} onClick={save}>
                  {busy ? 'Saving…' : 'Save item'}
                </button>
              </span>
            ) : (
              <span className="muted small">Read-only — your role is viewer</span>
            )}
          </div>
          {error != null && <ErrorBox error={error} title="Not saved" />}
          <fieldset className="plain-fieldset" disabled={!canEdit}>
            <Field label="Title">
              <input value={title} onChange={(e) => setTitle(e.target.value)} />
            </Field>
            {raw ? (
              <JsonField<Record<string, unknown>> value={fields} onChange={setFields} emptyValue={{}} validate={isObject} rows={10} />
            ) : (
              <>
                {fieldDefs.map((d) => (
                  <FieldValueInput key={d.name} def={d} value={fields[d.name]} onChange={(v) => setFields(setKey(fields, d.name, v))} />
                ))}
                {fieldDefs.length === 0 && extra.length === 0 && <div className="muted small">The dataset defines no fields.</div>}
                {extra.length > 0 && (
                  <Field label="Other fields" hint="Keys not in the dataset's field definitions (edit as JSON to change them).">
                    <pre className="code-block small">{toDisplay(Object.fromEntries(extra.map((k) => [k, fields[k]])))}</pre>
                  </Field>
                )}
              </>
            )}
          </fieldset>
        </section>

        <Collapsible title={<span>Text <span className="muted small">{item.text.length.toLocaleString()} chars</span></span>} defaultOpen>
          <pre className="code-block item-text">{item.text || '(empty)'}</pre>
        </Collapsible>

        <Collapsible
          title={
            <span>
              Sections <Badge tone="muted">{item.sections.length}</Badge>{' '}
              {item.sections.some((s) => s.source === 'vision') && <Badge tone="accent">{item.sections.filter((s) => s.source === 'vision').length} vision</Badge>}
            </span>
          }
        >
          {item.sections.length === 0 && <div className="muted small">No sections stored.</div>}
          {item.sections.map((s) => (
            <details key={s.idx} className="section-entry">
              <summary>
                <span className="muted small">{s.idx}</span> <strong>{s.label || '(no label)'}</strong> <Badge tone="muted">{s.kind}</Badge>{' '}
                {s.source === 'vision' ? <Badge tone="accent" title="Read by the vision model">vision</Badge> : <Badge tone="muted">{s.source}</Badge>}{' '}
                <span className="muted small">{s.text.length.toLocaleString()} chars</span>
              </summary>
              <pre className="code-block small">{s.text}</pre>
            </details>
          ))}
        </Collapsible>

        <Collapsible title={<span>Chunks <Badge tone="muted">{item.chunks.length}</Badge></span>}>
          {item.chunks.length === 0 && <div className="muted small">No chunks.</div>}
          {item.chunks.map((c) => (
            <details key={c.idx} className="section-entry">
              <summary>
                <span className="muted small">{c.idx}</span> <strong>{c.label || '(no label)'}</strong>{' '}
                <span className="muted small">{c.text.length.toLocaleString()} chars</span>
              </summary>
              <pre className="code-block small">{c.text}</pre>
            </details>
          ))}
        </Collapsible>

        {Object.keys(item.meta ?? {}).length > 0 && (
          <Collapsible title="Meta">
            <pre className="code-block small">{toDisplay(item.meta)}</pre>
          </Collapsible>
        )}
        <div className="muted small">
          Updated {fmtDateTime(item.updated_at)}
          {item.extraction_hash && <> · extraction <code>{item.extraction_hash.slice(0, 10)}</code></>}
        </div>
      </>
    );
  }
}

function setKey(obj: Record<string, unknown>, key: string, v: unknown): Record<string, unknown> {
  const next = { ...obj };
  if (v === undefined) delete next[key];
  else next[key] = v;
  return next;
}

/** One field value, edited according to its type. */
function FieldValueInput({ def, value, onChange }: { def: FieldDef; value: unknown; onChange: (v: unknown) => void }) {
  const label = (
    <span>
      {def.name} <span className="muted small">{def.type}</span>
      {def.required && <span className="text-danger"> *</span>}
    </span>
  );
  const hint = def.description ? clipText(def.description, 200) : undefined;
  switch (def.type) {
    case 'long_text':
      return (
        <Field label={label} hint={hint}>
          <textarea rows={4} value={value == null ? '' : String(value)} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)} />
        </Field>
      );
    case 'list':
      return (
        <div className="field">
          <span className="field-label">{label}</span>
          <StringListEditor
            value={Array.isArray(value) ? value.map((x) => toInline(x)) : value == null || value === '' ? [] : [toInline(value)]}
            onChange={(v) => onChange(v.length ? v : undefined)}
            addLabel="Add value"
          />
          {hint && <span className="field-hint">{hint}</span>}
        </div>
      );
    case 'enum': {
      const cur = value == null ? '' : toInline(value);
      return (
        <Field label={label} hint={hint}>
          <select value={cur} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}>
            <option value="">(empty)</option>
            {def.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
            {cur && !def.options.includes(cur) && <option value={cur}>{cur} (not an option)</option>}
          </select>
        </Field>
      );
    }
    case 'number':
      return (
        <Field label={label} hint={hint}>
          <NumberInput value={typeof value === 'number' ? value : value == null || value === '' ? null : Number(value)} onChange={(n) => onChange(n ?? undefined)} />
        </Field>
      );
    case 'boolean':
      return (
        <Field label={label} hint={hint}>
          <select value={value === true ? 'true' : value === false ? 'false' : ''} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === 'true')}>
            <option value="">(empty)</option>
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        </Field>
      );
    default:
      return (
        <Field label={label} hint={hint}>
          <input value={value == null ? '' : toInline(value)} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)} />
        </Field>
      );
  }
}

