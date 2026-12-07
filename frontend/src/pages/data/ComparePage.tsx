import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api';
import { Badge, Collapsible, EmptyState, ErrorBox, Loading, PageHeader, Spinner } from '../../components/ui';
import { useAuth } from '../../lib/auth';
import { useLoad, useLocalStorage } from '../../lib/hooks';
import { useKnownRetrieverIds } from '../../lib/refdata';
import { fmtCost, fmtMs } from '../../lib/util';
import type { RetrieverSummary, RunMeta, RunResult } from '../../types';
import { DataTabs, IndexBadge, usesLlm } from './dataUi';
import { canRun, EMPTY_INPUTS, MetaDetails, PassagesTable, RunInputs, runBody, type RunInputsValue } from './RunParts';

const MAX = 4;

type ColumnState = { loading: boolean; result?: RunResult; error?: unknown; ms?: number };
/** A selectable retriever; `def` is missing when only its id is known (list endpoint failed). */
type Choice = { id: string; def?: RetrieverSummary };

/** Run 2–4 saved retrievers on the same request and compare them side by side. */
export function ComparePage() {
  const retrievers = useLoad(api.retrievers.list, []);
  const [selected, setSelected] = useLocalStorage<string[]>('sbf.compare.retrievers', []);
  const [inputs, setInputs] = useLocalStorage<RunInputsValue>('sbf.compare.inputs', EMPTY_INPUTS);
  const [columns, setColumns] = useState<Record<string, ColumnState>>({});
  const [ranIds, setRanIds] = useState<string[]>([]);
  const [view, setView] = useState<'text' | 'passages'>('text');
  const canEdit = useAuth().can('editor');
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  // When GET /api/retrievers fails, fall back to the ids known from dataset usage (runs by id still work).
  const known = useKnownRetrieverIds(retrievers.error != null);
  const all: Choice[] = useMemo(
    () => (retrievers.data ? retrievers.data.map((r) => ({ id: r.id, def: r })) : (known.data ?? []).map((id) => ({ id }))),
    [retrievers.data, known.data],
  );
  const byId = useMemo(() => new Map(all.map((c) => [c.id, c.def])), [all]);
  const listed = !!retrievers.data || !!known.data;
  // Drop selections whose retriever was deleted.
  const chosen = selected.filter((id) => byId.has(id) || !listed);

  const toggle = (id: string) => {
    if (chosen.includes(id)) setSelected(chosen.filter((x) => x !== id));
    else if (chosen.length < MAX) setSelected([...chosen, id]);
  };

  const running = Object.values(columns).some((c) => c.loading);
  const llmCount = chosen.filter((id) => byId.get(id) && usesLlm(byId.get(id) as RetrieverSummary)).length;

  const runAll = () => {
    if (chosen.length < 2 || !canRun(inputs)) return;
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    const ids = [...chosen];
    setRanIds(ids);
    setColumns(Object.fromEntries(ids.map((id) => [id, { loading: true }])));
    const body = runBody(inputs);
    for (const id of ids) {
      const t0 = performance.now();
      api.retrievers
        .run({ ...body, retriever: id }, ctrl.signal)
        .then((result) => {
          if (!ctrl.signal.aborted) setColumns((c) => ({ ...c, [id]: { loading: false, result, ms: Math.round(performance.now() - t0) } }));
        })
        .catch((error: unknown) => {
          if (!ctrl.signal.aborted) setColumns((c) => ({ ...c, [id]: { loading: false, error } }));
        });
    }
  };

  const cancel = () => {
    abort.current?.abort();
    setColumns((c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.loading ? { loading: false, error: new Error('Cancelled') } : v])));
  };

  // item_key → number of columns that picked it (for the "+N" overlap badges).
  const overlapFor = useMemo(() => {
    const counts = new Map<string, number>();
    for (const id of ranIds) {
      const keys = new Set((columns[id]?.result?.passages ?? []).map((p) => p.item_key));
      for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const out = new Map<string, number>();
    for (const [k, n] of counts) out.set(k, n - 1);
    return out;
  }, [columns, ranIds]);

  const results = ranIds.map((id) => ({ id, state: columns[id], def: byId.get(id) }));
  const done = results.filter((r) => r.state?.result);
  const best = (pick: (r: RunResult) => number) => {
    const vals = done.map((r) => pick(r.state.result as RunResult));
    return vals.length ? Math.min(...vals) : NaN;
  };
  const fastest = best((r) => r.meta.ms?.total ?? Infinity);
  const cheapest = best((r) => r.meta.cost ?? 0);

  return (
    <div className="page page-wide">
      <PageHeader
        title="Data"
        subtitle="Compare retrieval methods: run several saved retrievers on the same request and look at what each one would give the model — the rendered text, which items it picked, and what it cost in time and LLM calls."
      />
      <DataTabs />
      {retrievers.loading && !retrievers.data && <Loading />}
      {retrievers.error != null && (
        <ErrorBox
          error={retrievers.error}
          onRetry={retrievers.reload}
          title={`Could not list retrievers (GET /api/retrievers)${known.data?.length ? ' — showing the ids known from dataset usage' : ''}`}
        />
      )}
      {listed && all.length < 2 && (
        <EmptyState>
          Comparing needs at least two retrievers. <Link to="/data/retrievers">Create retrievers</Link> (e.g. the same dataset with hybrid, facets and catalog).
        </EmptyState>
      )}
      {listed && all.length >= 2 && (
        <div className="compare-setup">
          <section className="panel">
            <h2 className="panel-title">
              Retrievers <Badge tone="muted">{chosen.length} / {MAX}</Badge>
            </h2>
            <div className="compare-picker">
              {all.map(({ id, def: r }) => {
                const on = chosen.includes(id);
                return (
                  <label key={id} className={`choice${on ? ' active' : ''}${!on && chosen.length >= MAX ? ' disabled' : ''}`}>
                    <input type="checkbox" checked={on} disabled={!on && chosen.length >= MAX} onChange={() => toggle(id)} />
                    {r ? (
                      <span>
                        <strong>{r.name || r.id}</strong> <code className="muted small">{r.id}</code>
                        <span className="muted small">
                          {' '}
                          — {r.unit} · {r.method} → {r.presentation} · {r.budget.toLocaleString()} chars ·{' '}
                          {r.sources.map((s) => s.dataset).join(', ') || 'no sources'}
                        </span>{' '}
                        {usesLlm(r) && <Badge tone="warn">LLM</Badge>} <IndexBadge index={r.index} />
                      </span>
                    ) : (
                      <span>
                        <strong>{id}</strong> <span className="muted small">(details unavailable)</span>
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
            {chosen.length < 2 && <div className="field-hint">Pick 2–{MAX} retrievers.</div>}
          </section>
          <section className="panel">
            <h2 className="panel-title">Request</h2>
            <RunInputs value={inputs} onChange={setInputs} onRun={runAll} />
            {!canEdit && <div className="muted small">Running retrievers needs the editor role.</div>}
            <div className="row gap-sm" hidden={!canEdit}>
              <button className="btn btn-primary" disabled={running || chosen.length < 2 || !canRun(inputs)} onClick={runAll}>
                {running ? (
                  <>
                    <Spinner /> Running…
                  </>
                ) : (
                  `Run ${chosen.length >= 2 ? chosen.length : ''} retrievers`
                )}
              </button>
              {running && (
                <button className="btn btn-sm btn-ghost" onClick={cancel}>
                  Cancel
                </button>
              )}
              {llmCount > 0 && <span className="small text-warn">{llmCount} of them make LLM calls (real cost).</span>}
            </div>
          </section>
        </div>
      )}

      {ranIds.length > 0 && (
        <>
          <h2 className="section-title">Results</h2>
          <div className="table-wrap">
            <table className="table compare-summary">
              <thead>
                <tr>
                  <th>Retriever</th>
                  <th>Method</th>
                  <th className="num">Total time</th>
                  <th className="num">Select</th>
                  <th className="num">Chars / budget</th>
                  <th className="num">Selected · shown</th>
                  <th className="num">Items</th>
                  <th className="num">LLM calls</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {results.map(({ id, state, def }) => {
                  const r = state?.result;
                  const m = r?.meta;
                  const items = r ? new Set(r.passages.map((p) => p.item_key)).size : 0;
                  return (
                    <tr key={id}>
                      <td>
                        <Link to={`/data/retrievers/${id}`}>
                          <strong>{def?.name || id}</strong>
                        </Link>
                      </td>
                      <td className="small">{methodLine(def, m)}</td>
                      {state?.loading ? (
                        <td colSpan={7} className="muted small">
                          <Spinner /> running…
                        </td>
                      ) : state?.error != null ? (
                        <td colSpan={7} className="text-danger small">
                          failed
                        </td>
                      ) : m ? (
                        <>
                          <td className={`num${done.length > 1 && m.ms?.total === fastest ? ' best' : ''}`}>{fmtMs(m.ms?.total)}</td>
                          <td className="num small muted">{fmtMs(m.ms?.select)}</td>
                          <td className="num">
                            {(m.chars ?? 0).toLocaleString()} <span className="muted small">/ {m.budget.toLocaleString()}</span>
                          </td>
                          <td className="num">
                            {m.selected ?? 0} · {m.shown ?? 0}
                          </td>
                          <td className="num">{items}</td>
                          <td className="num">{m.llm_calls ?? 0}</td>
                          <td className={`num${done.length > 1 && (m.cost ?? 0) === cheapest ? ' best' : ''}`}>{fmtCost(m.cost, '$0')}</td>
                        </>
                      ) : (
                        <td colSpan={7} />
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="row gap-sm compare-view-toggle">
            <span className="muted small">Columns show:</span>
            <div className="seg">
              <button type="button" className={view === 'text' ? 'active' : ''} onClick={() => setView('text')}>
                Rendered text
              </button>
              <button type="button" className={view === 'passages' ? 'active' : ''} onClick={() => setView('passages')}>
                Passages
              </button>
            </div>
            <span className="muted small">
              <Badge tone="accent">+N</Badge> = the item was also picked by N other retriever(s).
            </span>
          </div>

          <div className="compare-grid" style={{ gridTemplateColumns: `repeat(${ranIds.length}, minmax(280px, 1fr))` }}>
            {results.map(({ id, state, def }) => (
              <div key={id} className="compare-col panel">
                <div className="compare-col-head">
                  <Link to={`/data/retrievers/${id}`}>
                    <strong>{def?.name || id}</strong>
                  </Link>
                  <div className="badges">
                    {(def ?? state?.result?.meta) && (
                      <>
                        <Badge tone="neutral">{(def ?? state?.result?.meta)?.method}</Badge>
                        <Badge tone="muted">{(def ?? state?.result?.meta)?.unit}</Badge>
                        <Badge tone="muted">{(def ?? state?.result?.meta)?.presentation}</Badge>
                      </>
                    )}
                  </div>
                </div>
                {state?.loading && <Loading label="Running… (a first run builds the index)" />}
                {state?.error != null && <ErrorBox error={state.error} />}
                {state?.result && (
                  <>
                    <TitlesList result={state.result} overlap={overlapFor} />
                    {view === 'text' ? (
                      <pre className="code-block rendered-text compare-text">{state.result.text || '(empty)'}</pre>
                    ) : (
                      <PassagesTable result={state.result} overlap={overlapFor} />
                    )}
                    <Collapsible className="compact" title="Details">
                      <MetaDetails meta={state.result.meta} />
                    </Collapsible>
                  </>
                )}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function methodLine(def: RetrieverSummary | undefined, meta: RunMeta | undefined): string {
  const src = def ?? meta;
  return src ? `${src.unit} · ${src.method} → ${src.presentation}` : '';
}

/** One line per picked item (first passage of each), with overlap badges. */
function TitlesList({ result, overlap }: { result: RunResult; overlap: Map<string, number> }) {
  const seen = new Set<string>();
  const items = result.passages.filter((p) => (seen.has(p.item_key) ? false : (seen.add(p.item_key), true)));
  const perItem = new Map<string, number>();
  for (const p of result.passages) perItem.set(p.item_key, (perItem.get(p.item_key) ?? 0) + 1);
  if (!items.length) return <div className="muted small">No passages selected.</div>;
  return (
    <ol className="titles-list small">
      {items.map((p) => {
        const others = overlap.get(p.item_key) ?? 0;
        const n = perItem.get(p.item_key) ?? 1;
        return (
          <li key={p.item_key} title={p.item_key}>
            {p.title || '(untitled)'}
            {n > 1 && <span className="muted"> ×{n}</span>}{' '}
            {others > 0 && <Badge tone="accent">+{others}</Badge>}
          </li>
        );
      })}
    </ol>
  );
}
