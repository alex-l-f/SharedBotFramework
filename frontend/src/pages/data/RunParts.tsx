// Test-run pieces shared by the retriever playground and the compare page.

import { useState } from 'react';
import { Badge, Collapsible, NumberInput } from '../../components/ui';
import { clipText, fmtCost, fmtMs } from '../../lib/util';
import type { ConversationTurn, RunMeta, RunRequest, RunResult } from '../../types';
import { withBase } from '../../lib/base';

export interface RunInputsValue {
  query: string;
  conversation: ConversationTurn[];
  budget: number | null;
  /** Restrict to these source datasets (empty = all). */
  datasets: string[];
}

export const EMPTY_INPUTS: RunInputsValue = { query: '', conversation: [], budget: null, datasets: [] };

/** The request part of POST /retrievers/run built from the inputs. */
export function runBody(v: RunInputsValue): Omit<RunRequest, 'retriever' | 'draft'> {
  return {
    query: v.query.trim(),
    conversation: v.conversation.filter((t) => t.content.trim()),
    budget: v.budget,
    datasets: v.datasets.length ? v.datasets : null,
  };
}

export function canRun(v: RunInputsValue): boolean {
  return !!v.query.trim() || v.conversation.some((t) => t.content.trim());
}

/** Query + optional conversation, budget and dataset scope. */
export function RunInputs({
  value,
  onChange,
  onRun,
  datasetOptions,
  budgetPlaceholder,
}: {
  value: RunInputsValue;
  onChange: (v: RunInputsValue) => void;
  onRun?: () => void;
  /** Source datasets offered as scope (omit to hide the scope picker). */
  datasetOptions?: { id: string; label: string }[];
  budgetPlaceholder?: string;
}) {
  const set = (patch: Partial<RunInputsValue>) => onChange({ ...value, ...patch });
  const turns = value.conversation;
  const setTurn = (i: number, patch: Partial<ConversationTurn>) => set({ conversation: turns.map((t, j) => (j === i ? { ...t, ...patch } : t)) });
  const [showConv, setShowConv] = useState(turns.length > 0);

  return (
    <div className="run-inputs">
      <div className="field">
        <div className="field-label-row">
          <span className="field-label">Query</span>
          <span className="muted small">Ctrl+Enter runs</span>
        </div>
        <textarea
          rows={2}
          value={value.query}
          placeholder="What is needed now, e.g. “I can't sleep before deployments, what can I do?”"
          onChange={(e) => set({ query: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && onRun) {
              e.preventDefault();
              onRun();
            }
          }}
        />
      </div>
      <div className="row gap-sm wrap">
        <label className="field-inline small">
          Budget
          <NumberInput className="budget-input" integer min={500} value={value.budget} placeholder={budgetPlaceholder ?? 'default'} onChange={(b) => set({ budget: b })} />
          chars
        </label>
        <button type="button" className="btn btn-sm" onClick={() => setShowConv(!showConv)}>
          {showConv ? '▾' : '▸'} Conversation{turns.length ? ` (${turns.length})` : ''}
        </button>
        {datasetOptions && datasetOptions.length > 1 && (
          <span className="row gap-sm small">
            Scope:
            {datasetOptions.map((d) => (
              <label key={d.id} className="check small">
                <input
                  type="checkbox"
                  checked={value.datasets.includes(d.id)}
                  onChange={(e) => set({ datasets: e.target.checked ? [...value.datasets, d.id] : value.datasets.filter((x) => x !== d.id) })}
                />
                {d.label}
              </label>
            ))}
            {value.datasets.length === 0 && <span className="muted">(all)</span>}
          </span>
        )}
      </div>
      {showConv && (
        <div className="conversation-editor">
          <div className="muted small">
            Earlier turns give LLM methods (facets, catalog, query rewrite, brief) the situation; hybrid without rewrite searches the query (or the user turns).
          </div>
          {turns.map((t, i) => (
            <div key={i} className="conv-turn">
              <select value={t.role} onChange={(e) => setTurn(i, { role: e.target.value as ConversationTurn['role'] })}>
                <option value="user">user</option>
                <option value="assistant">assistant</option>
              </select>
              <textarea rows={2} value={t.content} onChange={(e) => setTurn(i, { content: e.target.value })} />
              <button type="button" className="btn btn-ghost btn-icon danger" title="Remove turn" onClick={() => set({ conversation: turns.filter((_, j) => j !== i) })}>
                ×
              </button>
            </div>
          ))}
          <div className="row gap-sm">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => set({ conversation: [...turns, { role: turns.length && turns[turns.length - 1].role === 'user' ? 'assistant' : 'user', content: '' }] })}
            >
              + Add turn
            </button>
            {turns.length > 0 && (
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => set({ conversation: [] })}>
                Clear
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Key numbers of a run as compact badges. */
export function MetaBadges({ meta }: { meta: RunMeta }) {
  return (
    <div className="badges">
      <Badge tone="neutral" title="Total time (index + select + present)">
        ⏱ {fmtMs(meta.ms?.total)}
      </Badge>
      <Badge tone="muted" title="Characters of the rendered text / budget">
        {(meta.chars ?? 0).toLocaleString()} / {meta.budget.toLocaleString()} chars
      </Badge>
      <Badge tone="muted" title="Passages selected / shown within the budget">
        {meta.selected ?? 0} sel · {meta.shown ?? 0} shown
      </Badge>
      <Badge tone={meta.llm_calls ? 'warn' : 'muted'} title={`${(meta.tokens ?? 0).toLocaleString()} tokens`}>
        {meta.llm_calls ?? 0} LLM · {fmtCost(meta.cost, '$0')}
      </Badge>
      {meta.warnings && meta.warnings.length > 0 && <Badge tone="danger">{meta.warnings.length} warning(s)</Badge>}
    </div>
  );
}

/** Everything in meta: queries, timings, picks, warnings, other keys. */
export function MetaDetails({ meta }: { meta: RunMeta }) {
  const known = new Set(['retriever', 'method', 'presentation', 'unit', 'budget', 'entries', 'queries', 'selected', 'shown', 'chars', 'ms', 'warnings', 'picked', 'llm_calls', 'cost', 'tokens']);
  const rest = Object.entries(meta).filter(([k]) => !known.has(k));
  return (
    <div className="meta-details small">
      <div className="meta-grid">
        <span className="muted">method</span>
        <span>
          {meta.method} · {meta.unit} → {meta.presentation}
        </span>
        <span className="muted">entries</span>
        <span>{meta.entries ?? '—'} searched</span>
        {meta.ms && (
          <>
            <span className="muted">timings</span>
            <span>
              index {fmtMs(meta.ms.index)} · select {fmtMs(meta.ms.select)} · present {fmtMs(meta.ms.present)} · <strong>total {fmtMs(meta.ms.total)}</strong>
            </span>
          </>
        )}
        <span className="muted">LLM</span>
        <span>
          {meta.llm_calls ?? 0} call(s) · {(meta.tokens ?? 0).toLocaleString()} tokens · {fmtCost(meta.cost, '$0')}
        </span>
        {rest.map(([k, v]) => (
          <span key={k} className="contents">
            <span className="muted">{k}</span>
            <span className="mono">{typeof v === 'string' ? v : JSON.stringify(v)}</span>
          </span>
        ))}
      </div>
      {meta.queries && meta.queries.length > 0 && (
        <div>
          <div className="muted">Queries used</div>
          <ol className="tight-list">
            {meta.queries.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ol>
        </div>
      )}
      {meta.picked && meta.picked.length > 0 && (
        <div>
          <div className="muted">Picked from the catalog</div>
          <ol className="tight-list">
            {meta.picked.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ol>
        </div>
      )}
      {meta.warnings && meta.warnings.length > 0 && (
        <div className="notice notice-warn">
          <ul>
            {meta.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** Full view of one run (retriever playground). */
export function RunResultView({ result }: { result: RunResult }) {
  const { meta, passages } = result;
  return (
    <div className="run-result">
      <MetaBadges meta={meta} />
      <Collapsible title="Rendered text (what the model sees)" defaultOpen>
        <pre className="code-block rendered-text">{result.text || '(empty)'}</pre>
      </Collapsible>
      <Collapsible title={<span>Passages <Badge tone="muted">{passages.length}</Badge></span>} defaultOpen>
        <PassagesTable result={result} />
      </Collapsible>
      <Collapsible title="Details: queries, timings, cost" defaultOpen={!!meta.warnings?.length}>
        <MetaDetails meta={meta} />
      </Collapsible>
    </div>
  );
}

export function PassagesTable({ result, overlap }: { result: RunResult; overlap?: Map<string, number> }) {
  if (!result.passages.length) return <div className="muted small">No passages selected.</div>;
  return (
    <div className="table-wrap">
      <table className="table table-compact passages-table">
        <thead>
          <tr>
            <th className="num">#</th>
            <th>Title</th>
            <th>Item</th>
            <th>Kind</th>
            <th className="num">Score</th>
          </tr>
        </thead>
        <tbody>
          {result.passages.map((p, i) => {
            const shown = i < (result.meta.shown ?? result.passages.length);
            const others = overlap?.get(p.item_key) ?? 0;
            return (
              <tr key={i} className={shown ? '' : 'row-dim'} title={shown ? clipText(p.text ?? '', 600) : 'Selected but cut by the budget'}>
                <td className="num muted">{i + 1}</td>
                <td>
                  {p.url ? (
                    <a href={withBase(p.url)} target="_blank" rel="noreferrer">
                      {p.title || '(untitled)'}
                    </a>
                  ) : (
                    p.title || '(untitled)'
                  )}
                  {others > 0 && (
                    <>
                      {' '}
                      <Badge tone="accent" title="Also picked by other retrievers in this comparison">
                        +{others}
                      </Badge>
                    </>
                  )}
                </td>
                <td className="nowrap">
                  <code className="small">{p.item_key}</code>
                </td>
                <td className="small">
                  {p.kind}
                  {p.label && <span className="muted"> · {clipText(p.label, 40)}</span>}
                </td>
                <td className="num small">{p.score ? p.score.toFixed(3) : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
