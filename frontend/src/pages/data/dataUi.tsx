// Small pieces shared by the Data pages (datasets, retrievers, compare).

import { Link, NavLink } from 'react-router-dom';
import { Badge, Spinner, type Tone } from '../../components/ui';
import { fmtMs } from '../../lib/util';
import type { DatasetStats, IndexStatus, Presentation, RetrieverMethod, RetrieverUnit, RetrieverUsage } from '../../types';

const TABS = [
  { to: '/data/datasets', label: 'Datasets' },
  { to: '/data/retrievers', label: 'Retrievers' },
  { to: '/data/compare', label: 'Compare' },
];

/** Sub-navigation of the Data section. */
export function DataTabs() {
  return (
    <div className="tabs">
      {TABS.map((t) => (
        <NavLink key={t.to} to={t.to} className={({ isActive }) => `tab${isActive ? ' active' : ''}`}>
          {t.label}
        </NavLink>
      ))}
    </div>
  );
}

export const STATUS_TONE: Record<string, Tone> = {
  ready: 'ok',
  queued: 'muted',
  processing: 'accent',
  error: 'danger',
  unsupported: 'warn',
};

const STATUS_ORDER = ['ready', 'processing', 'queued', 'error', 'unsupported'];

export function FileStatusBadge({ status, stage }: { status: string; stage?: string | null }) {
  const busy = status === 'processing' || status === 'queued';
  return (
    <Badge tone={STATUS_TONE[status] ?? 'neutral'} title={stage ?? undefined}>
      {status === 'processing' && <Spinner />}
      {status}
      {busy && stage && status === 'processing' ? `: ${stage}` : ''}
    </Badge>
  );
}

/** "12 ready · 2 processing · 1 error" */
export function StatusSummary({ stats }: { stats: DatasetStats }) {
  const rank = (s: string) => {
    const i = STATUS_ORDER.indexOf(s);
    return i < 0 ? STATUS_ORDER.length : i;
  };
  const entries = Object.entries(stats.status)
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => rank(a) - rank(b));
  if (!entries.length) return <span className="muted small">no files</span>;
  return (
    <span className="status-summary small">
      {entries.map(([status, n], i) => (
        <span key={status}>
          {i > 0 && <span className="muted"> · </span>}
          <span className={`status-${STATUS_TONE[status] ?? 'neutral'}`}>
            {n} {status}
          </span>
        </span>
      ))}
    </span>
  );
}

export function isBusyStatus(status: string): boolean {
  return status === 'queued' || status === 'processing';
}

export const METHOD_HELP: Record<RetrieverMethod, string> = {
  hybrid: 'Dense embeddings + BM25 keyword search, fused; the top k passages (no LLM unless query rewrite is on).',
  facets: 'An LLM lists the angles of the situation; coverage selection picks passages that cover every angle.',
  catalog: 'An LLM picks items from a one-line-per-item catalog of the whole library.',
  all: 'Everything in scope — for small datasets, or with a brief (map-reduce over the whole library).',
};

export const UNIT_HELP: Record<RetrieverUnit, string> = {
  chunks: 'Search document chunks (best for long documents).',
  items: 'Search whole items (one entry per document or row).',
  'items+chunks': 'Search both items and their chunks.',
};

export const PRESENTATION_HELP: Record<Presentation, string> = {
  passages: 'Numbered passages with titles and item ids, cut to the budget.',
  json: "The items' extracted fields as raw JSON.",
  template: 'Your own Jinja over passages / items / request.',
  brief: 'An LLM writes a brief from the passages for this situation (costs LLM calls).',
};

/** Whether a method/presentation makes LLM calls (for cost hints). */
export function usesLlm(r: { method: RetrieverMethod; presentation: Presentation; query_rewrite: boolean }): boolean {
  return r.method === 'facets' || r.method === 'catalog' || r.presentation === 'brief' || (r.method === 'hybrid' && r.query_rewrite);
}

export function IndexBadge({ index }: { index: IndexStatus | undefined }) {
  if (!index) return <span className="muted small">—</span>;
  if (index.error) return <Badge tone="danger" title={index.error}>error</Badge>;
  if (index.building)
    return (
      <Badge tone="accent">
        <Spinner /> building
      </Badge>
    );
  if (!index.built) return <Badge tone="muted" title="Built on first use, or with Build index">not built</Badge>;
  return (
    <Badge tone="ok" title={`${index.items ?? 0} items · embedder ${index.embedder ?? '?'} · built in ${fmtMs(index.build_ms)}`}>
      {index.entries ?? 0} entries
    </Badge>
  );
}

export function UsageLinks({ usage }: { usage: RetrieverUsage[] }) {
  if (!usage.length) return <span className="muted small">unused</span>;
  return (
    <div className="badges">
      {usage.map((u) => (
        <Link
          key={`${u.kind}/${u.id}`}
          to={u.kind === 'system' ? `/systems/${u.id}` : `/agents/${u.id}`}
          className={`badge ${u.kind === 'system' ? 'badge-accent' : 'badge-neutral'}`}
          title={u.nodes?.length ? `nodes: ${u.nodes.join(', ')}` : u.kind}
          onClick={(e) => e.stopPropagation()}
        >
          {u.kind === 'agent' && '◉ '}
          {u.id}
        </Link>
      ))}
    </div>
  );
}
