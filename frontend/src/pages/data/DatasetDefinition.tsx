import { useEffect, useState } from 'react';
import { api } from '../../api';
import { ModelSpecEditor } from '../../components/ModelSpecEditor';
import { Badge, EmptyState, ErrorBox, Field, Loading, NumberInput, PromptArea, TagsInput } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { datasetPayload, fmtCost, IDENT_RE, isEqual, toDisplay, uniqueId } from '../../lib/util';
import { FIELD_TYPES, type DatasetDef, type DatasetDetail, type DatasetItem, type ExtractPreview, type FieldDef, type FieldType } from '../../types';
import { StaleBanner } from './DatasetFiles';

const TYPE_HELP: Record<FieldType, string> = {
  text: 'a short phrase or sentence',
  long_text: 'a paragraph or more',
  list: 'a list of strings',
  enum: 'one of the options',
  number: 'a number',
  boolean: 'true or false',
};

/** The Extraction tab: the dataset definition (fields, extraction, vision, chunking, records). */
export function DatasetDefinitionEditor({
  dataset,
  saved,
  draft,
  onChange,
  presets,
  onRefresh,
}: {
  dataset: DatasetDetail;
  saved: DatasetDef;
  draft: DatasetDef;
  onChange: (d: DatasetDef) => void;
  presets: string[];
  onRefresh: () => Promise<unknown>;
}) {
  const set = <K extends keyof DatasetDef>(key: K, value: DatasetDef[K]) => onChange({ ...draft, [key]: value });
  const x = draft.extraction;
  const v = draft.vision;
  const c = draft.chunking;
  const r = draft.records;

  // What makes items stale: the fields and the extraction instructions (see extraction_hash).
  const staleOnSave =
    dataset.stats.items > 0 &&
    draft.extraction.enabled &&
    draft.fields.length > 0 &&
    !isEqual({ f: draft.fields, i: draft.extraction.instructions }, { f: saved.fields, i: saved.extraction.instructions });
  const chunkingChanged = dataset.stats.items > 0 && !isEqual(draft.chunking, saved.chunking);
  const visionChanged = dataset.stats.files > 0 && !isEqual(datasetPayload(draft).vision, datasetPayload(saved).vision);

  return (
    <div className="stack">
      <StaleBanner dataset={dataset} onRefresh={onRefresh} />
      {staleOnSave && (
        <div className="notice notice-info">
          Saving changes to the fields or extraction instructions marks the existing document items <strong className="inline">stale</strong>{' '}
          (table rows only when records extraction is on); re-extract them afterwards (one LLM call per item). Try the draft on one item first
          with <em>Test extraction</em> below.
        </div>
      )}
      {chunkingChanged && <div className="notice notice-info">Chunking changes apply after saving and <em>Re-chunk all</em> (Files tab; no LLM).</div>}
      {visionChanged && <div className="notice notice-info">Vision changes apply to files processed after saving (reprocess files to apply them to existing ones).</div>}

      <div className="editor-columns" style={{ marginTop: 0 }}>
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
            <Field label="Description" hint="What the dataset holds; shown to agents choosing a library.">
              <textarea rows={2} value={draft.description} onChange={(e) => set('description', e.target.value)} />
            </Field>
            <Field label="Notes" hint="Designer notes; never sent to a model.">
              <textarea rows={2} value={draft.notes} onChange={(e) => set('notes', e.target.value)} />
            </Field>
          </section>

          <section className="panel">
            <h2 className="panel-title">
              Fields <Badge tone="muted">{draft.fields.length}</Badge>
            </h2>
            <p className="muted small">
              What the extraction LLM fills in for every document. The descriptions are its instructions. Fields are available to retrievers
              as <code>item.fields.&lt;name&gt;</code> and can be used in <code>where</code> filters. Without fields no LLM calls are made.
            </p>
            <FieldsEditor value={draft.fields} onChange={(f) => set('fields', f)} />
          </section>

          <TestExtractionIfAllowed dataset={dataset} draft={draft} />
        </div>

        <div className="stack">
          <section className="panel">
            <h2 className="panel-title">Extraction</h2>
            <label className="check">
              <input type="checkbox" checked={x.enabled} onChange={(e) => set('extraction', { ...x, enabled: e.target.checked })} />
              Run LLM field extraction on each document
            </label>
            <Field label="Instructions" hint="Extra guidance for the extractor, e.g. what the library is for and who reads it.">
              <PromptArea value={x.instructions} onChange={(t) => set('extraction', { ...x, instructions: t })} rows={4} />
            </Field>
            <Field label="Max characters" hint="Document characters sent to the extractor (longer documents are cut).">
              <NumberInput integer min={1000} value={x.max_chars} onChange={(n) => set('extraction', { ...x, max_chars: n ?? 60000 })} />
            </Field>
            <div className="subsection-title">Model</div>
            <ModelSpecEditor value={x.model} onChange={(m) => set('extraction', { ...x, model: m })} presets={presets} inheritNote="Blank fields inherit from the default preset." />
          </section>

          <section className="panel">
            <h2 className="panel-title">Vision</h2>
            <label className="check">
              <input type="checkbox" checked={v.enabled} onChange={(e) => set('vision', { ...v, enabled: e.target.checked })} />
              Read images, scanned pages and image-only slides with a vision model
            </label>
            {v.enabled && (
              <>
                <Field label="Prompt" hint="Instructions for reading one image. Optional.">
                  <PromptArea
                    value={v.prompt}
                    onChange={(t) => set('vision', { ...v, prompt: t })}
                    rows={3}
                    placeholder="(optional) Default: transcribe all text in the image and describe what it shows."
                  />
                </Field>
                <div className="grid-2">
                  <Field label="Min page chars" hint="PDF pages / slides with less extractable text are read as images.">
                    <NumberInput integer min={0} value={v.min_page_chars} onChange={(n) => set('vision', { ...v, min_page_chars: n ?? 40 })} />
                  </Field>
                  <Field label="Max images" hint="Images read per document at most.">
                    <NumberInput integer min={1} value={v.max_images} onChange={(n) => set('vision', { ...v, max_images: n ?? 60 })} />
                  </Field>
                </div>
                <div className="subsection-title">Model</div>
                <ModelSpecEditor
                  value={v.model}
                  onChange={(m) => set('vision', { ...v, model: m })}
                  presets={presets}
                  inheritNote="Must be a vision-capable model. Blank fields inherit from the default preset."
                />
              </>
            )}
          </section>

          <section className="panel">
            <h2 className="panel-title">Chunking</h2>
            <div className="grid-2">
              <Field label="Chunk size (chars)" hint="Target characters per chunk.">
                <NumberInput integer min={200} value={c.chunk_chars} onChange={(n) => set('chunking', { ...c, chunk_chars: n ?? 1500 })} />
              </Field>
              <Field label="Overlap (chars)" hint="Repeated between consecutive chunks.">
                <NumberInput integer min={0} value={c.overlap} onChange={(n) => set('chunking', { ...c, overlap: n ?? 150 })} />
              </Field>
            </div>
            <label className="check">
              <input type="checkbox" checked={c.summary_chunk} onChange={(e) => set('chunking', { ...c, summary_chunk: e.target.checked })} />
              Add a summary chunk (title + extracted fields) to each document
            </label>
          </section>

          <section className="panel">
            <h2 className="panel-title">Table files</h2>
            <p className="muted small">CSV, TSV, XLSX and JSON lists: every row becomes an item.</p>
            <Field label="Title column" hint="Column used as the item title (default: title / name).">
              <input className="mono" value={r.title_field} placeholder="title" onChange={(e) => set('records', { ...r, title_field: e.target.value })} />
            </Field>
            <Field label="Text template" hint={<>Jinja over <code>row</code> for the item text. Default: one &quot;key: value&quot; line per column.</>}>
              <PromptArea value={r.text_template} onChange={(t) => set('records', { ...r, text_template: t })} rows={3} placeholder={'{{ row.question }}\n{{ row.answer }}'} />
            </Field>
            <label className="check">
              <input type="checkbox" checked={r.extract} onChange={(e) => set('records', { ...r, extract: e.target.checked })} />
              Also run field extraction on each row (LLM call per row)
            </label>
          </section>
        </div>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------- fields

function FieldsEditor({ value, onChange }: { value: FieldDef[]; onChange: (v: FieldDef[]) => void }) {
  const update = (i: number, patch: Partial<FieldDef>) => onChange(value.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= value.length) return;
    const next = [...value];
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const names = value.map((f) => f.name);
  return (
    <div className="fields-editor">
      {value.length === 0 && <EmptyState>No fields. Items keep their title and text; nothing is extracted.</EmptyState>}
      {value.map((f, i) => {
        const dup = names.indexOf(f.name) !== i;
        const bad = !IDENT_RE.test(f.name);
        return (
          <div key={i} className="field-card">
            <div className="row gap-sm">
              <input
                className={`mono field-name${dup || bad ? ' invalid' : ''}`}
                value={f.name}
                placeholder="field_name"
                title="Identifier: letters, digits and _"
                onChange={(e) => update(i, { name: e.target.value })}
              />
              <select style={{ width: 'auto' }} value={f.type} onChange={(e) => update(i, { type: e.target.value as FieldType })} title={TYPE_HELP[f.type]}>
                {FIELD_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <label className="check small" title="The extractor must always fill it in">
                <input type="checkbox" checked={f.required} onChange={(e) => update(i, { required: e.target.checked })} /> required
              </label>
              <span className="grow" />
              {dup && <span className="text-danger small">duplicate</span>}
              {!dup && bad && f.name && <span className="text-danger small">invalid name</span>}
              <button type="button" className="btn btn-ghost btn-icon" title="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                ↑
              </button>
              <button type="button" className="btn btn-ghost btn-icon" title="Move down" disabled={i === value.length - 1} onClick={() => move(i, 1)}>
                ↓
              </button>
              <button type="button" className="btn btn-ghost btn-icon danger" title="Remove field" onClick={() => onChange(value.filter((_, j) => j !== i))}>
                ×
              </button>
            </div>
            <textarea
              rows={2}
              value={f.description}
              placeholder={`What to extract (${TYPE_HELP[f.type]})`}
              onChange={(e) => update(i, { description: e.target.value })}
            />
            {f.type === 'enum' && (
              <div>
                <TagsInput value={f.options} onChange={(options) => update(i, { options })} placeholder="Add option…" />
                {f.options.length === 0 && <span className="field-error">An enum needs at least one option</span>}
              </div>
            )}
          </div>
        );
      })}
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => onChange([...value, { name: uniqueId('field', names), type: 'text', description: '', options: [], required: false }])}
      >
        + Add field
      </button>
    </div>
  );
}

// ----------------------------------------------------------- test extraction

/** Extraction previews make LLM calls: editors only. */
function TestExtractionIfAllowed({ dataset, draft }: { dataset: DatasetDetail; draft: DatasetDef }) {
  return useAuth().can('editor') ? <TestExtraction dataset={dataset} draft={draft} /> : null;
}

function TestExtraction({ dataset, draft }: { dataset: DatasetDetail; draft: DatasetDef }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<DatasetItem[] | null>(null);
  const [itemsError, setItemsError] = useState<unknown>(null);
  const [itemId, setItemId] = useState<number | ''>('');
  const [result, setResult] = useState<{ itemId: number; data: ExtractPreview } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      api.datasets
        .items(dataset.id, { q: q.trim() || undefined, limit: 50 })
        .then((p) => {
          if (!alive) return;
          setItems(p.items);
          setItemsError(null);
          setItemId((cur) => (cur === '' && p.items.length ? p.items[0].id : cur));
        })
        .catch((e: unknown) => alive && setItemsError(e));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [dataset.id, q, dataset.stats.version]);

  const fieldsProblem = !draft.fields.length
    ? 'Define at least one field first.'
    : draft.fields.some((f) => !IDENT_RE.test(f.name))
      ? 'Fix the invalid field names first.'
      : draft.fields.some((f) => f.type === 'enum' && !f.options.length)
        ? 'Give every enum field at least one option.'
        : null;

  const run = async () => {
    if (itemId === '' || busy) return;
    setBusy(true);
    setError(null);
    try {
      const data = await api.datasets.extractPreview(dataset.id, itemId, datasetPayload(draft));
      setResult({ itemId, data });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const names = Array.from(new Set([...draft.fields.map((f) => f.name), ...Object.keys(result?.data.fields ?? {}), ...Object.keys(result?.data.current ?? {})]));

  return (
    <section className="panel">
      <h2 className="panel-title">Test extraction on an item</h2>
      <p className="muted small">
        Runs the <em>draft</em> field definitions on one stored item without saving anything, and shows the result next to the item&apos;s
        current fields. Costs one LLM call.
      </p>
      {itemsError != null && <ErrorBox error={itemsError} title="Could not list items" />}
      {items && items.length === 0 && !q ? (
        <EmptyState>No items yet — upload files first.</EmptyState>
      ) : (
        <>
          <div className="row gap-sm">
            <input className="search" style={{ maxWidth: 180 }} placeholder="Search items…" value={q} onChange={(e) => setQ(e.target.value)} />
            <select value={itemId} onChange={(e) => setItemId(e.target.value ? Number(e.target.value) : '')}>
              {items == null && <option value="">Loading…</option>}
              {items?.length === 0 && <option value="">No items match</option>}
              {items?.map((it) => (
                <option key={it.id} value={it.id}>
                  #{it.id} {it.title || '(untitled)'} {it.source_type ? `· ${it.source_type}` : ''}
                </option>
              ))}
            </select>
            <button className="btn btn-primary" disabled={itemId === '' || busy || !!fieldsProblem} onClick={run} title={fieldsProblem ?? 'One LLM call'}>
              {busy ? 'Extracting…' : 'Test (1 LLM call)'}
            </button>
          </div>
          {fieldsProblem && <div className="field-hint">{fieldsProblem}</div>}
        </>
      )}
      {busy && <Loading label="Running the extractor…" />}
      {error != null && <ErrorBox error={error} title="Extraction failed" />}
      {result && (
        <div className="test-result">
          <div className="row gap-sm small muted">
            <span>Item #{result.itemId}</span>
            <span>· {result.data.llm_calls} LLM call(s)</span>
            <span>· {result.data.tokens.toLocaleString()} tokens</span>
            <span>· {fmtCost(result.data.cost, '$0')}</span>
          </div>
          {result.data.problems.length > 0 && (
            <div className="notice notice-warn">
              <strong>Problems</strong>
              <ul>
                {result.data.problems.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="table-wrap">
            <table className="table table-compact">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Draft result</th>
                  <th>Current</th>
                </tr>
              </thead>
              <tbody>
                {names.map((n) => {
                  const a = result.data.fields[n];
                  const b = result.data.current[n];
                  const changed = !isEqual(a ?? null, b ?? null);
                  return (
                    <tr key={n}>
                      <td>
                        <code>{n}</code>
                      </td>
                      <td className={`pre-wrap small${changed ? ' cell-changed' : ''}`}>{a === undefined ? <span className="muted">—</span> : toDisplay(a)}</td>
                      <td className="pre-wrap small muted">{b === undefined ? '—' : toDisplay(b)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
