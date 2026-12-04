import type { GraphMetricsJson } from '@trellis/api';
import type { Api } from '../api/client';
import { concerns } from '../api/changeBus';
import { useLoad } from '../api/useLoad';
import { S } from '../strings';

const usd = (v: number | null): string => (v === null ? S.metrics.none : `$${v.toFixed(2)}`);
const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/** Disagreement rate over every pair of the task: confirmed-flag first rounds / first rounds, a whole percentage; a dash without first rounds. */
function rate(pairs: GraphMetricsJson['review']['pairs']): string {
  const first = pairs.reduce((n, p) => n + p.firstRounds, 0);
  if (first === 0) return S.metrics.none;
  return `${Math.round((pairs.reduce((n, p) => n + p.flagged, 0) / first) * 100)}%`;
}

function totalRows(t: GraphMetricsJson['totals']): [string, string][] {
  const l = S.metrics.total;
  return [
    [l.turns, String(t.turns)], [l.inputTokens, String(t.inputTokens)], [l.outputTokens, String(t.outputTokens)],
    [l.cachedInputTokens, String(t.cachedInputTokens)], [l.costUsd, usd(t.costUsd)], [l.toolCalls, String(t.toolCalls)],
    [l.fileChanges, String(t.fileChanges)],
  ];
}

/** The task's metrics: totals, counters and a row per node, reloaded whenever the task changes. */
export function MetricsView(props: { api: Pick<Api, 'getMetrics'>; taskId: string }) {
  const { api, taskId } = props;
  const m = useLoad<GraphMetricsJson>(() => api.getMetrics(taskId), (c) => concerns(c, taskId), [api, taskId]);
  if (m.data === null) {
    return m.error !== null
      ? <div className="notice notice-error" role="alert">{S.loadFailed}：{m.error}</div>
      : <p className="muted">{S.loading}</p>;
  }
  const d = m.data;
  const col = S.metrics.col;
  return (
    <section className="metrics-view" aria-label={S.metrics.title}>
      <h2 className="plan-title">{S.metrics.title}</h2>
      <p className="muted">{S.metrics.summary(S.status[d.status], d.durationMs)}</p>

      <h3>{S.metrics.totals}</h3>
      <table className="metrics-table">
        <tbody>
          {totalRows(d.totals).map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}
          <tr><th scope="row">{S.metrics.depth}</th><td>{S.metrics.depthRow(d.depth.max, d.depth.byDepth)}</td></tr>
        </tbody>
      </table>

      <h3>{S.metrics.counters}</h3>
      <table className="metrics-table">
        <tbody>
          {(Object.keys(S.metrics.counter) as (keyof typeof S.metrics.counter)[]).map((k) => (
            <tr key={k}><th scope="row">{S.metrics.counter[k]}</th><td>{d.counters[k]}</td></tr>
          ))}
        </tbody>
      </table>

      <h3>{S.metrics.memory.title}</h3>
      <table className="metrics-table">
        <tbody>
          {([
            [S.metrics.memory.hits, String(d.memory.hits)], [S.metrics.memory.recurrences, String(d.memory.recurrences)],
            [S.metrics.memory.writes, String(d.memory.writes)], [S.metrics.memory.draftCostUsd, usd(d.memory.draftCostUsd)],
          ] as [string, string][]).map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}
        </tbody>
      </table>

      <h3>{S.metrics.review.title}</h3>
      {!d.review.enabled && <p className="muted">{S.metrics.review.disabled}</p>}
      <table className="metrics-table">
        <tbody>
          {([
            [S.metrics.review.rounds, String(d.review.rounds)], [S.metrics.review.flagged, String(d.review.flagged)],
            [S.metrics.review.errors, String(d.review.errors)], [S.metrics.review.rate, rate(d.review.pairs)],
          ] as [string, string][]).map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}
        </tbody>
      </table>

      <h3>{S.metrics.channels.title}</h3>
      <table className="metrics-table">
        <tbody>
          {([
            [S.metrics.channels.asks, String(d.channels.asks)], [S.metrics.channels.answered, String(d.channels.answered)],
            [S.metrics.channels.refused, String(d.channels.refused)], [S.metrics.channels.failed, String(d.channels.failed)],
            [S.metrics.channels.provisional, String(d.channels.provisionalDecisions)],
            [S.metrics.channels.repeated, d.channels.repeated.length === 0 ? S.metrics.none
              : d.channels.repeated.map((r) => S.metrics.channels.pair(r.from, r.to, r.count)).join('；')],
          ] as [string, string][]).map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td>{v}</td></tr>)}
        </tbody>
      </table>

      <h3>{S.metrics.ownership.title}</h3>
      <table className="metrics-table">
        <tbody><tr><th scope="row">{S.metrics.ownership.overlaps}</th><td>{d.ownership.overlaps}</td></tr></tbody>
      </table>

      <h3>{S.metrics.nodes}</h3>
      <div className="plan-table-wrap">
        <table className="metrics-table">
          <thead>
            <tr>
              {[col.node, col.vendor, col.model, col.version, col.status, col.turns, col.input, col.output, col.cost, col.tools, col.files, col.duration]
                .map((h) => <th key={h} scope="col">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {d.nodes.map((n) => (
              <tr key={n.nodeId}>
                <th scope="row">{n.title}</th>
                <td>{n.vendor === 'claude' || n.vendor === 'codex' ? S.vendor[n.vendor] : n.vendor}</td>
                <td>{n.model ?? S.metrics.none}</td>
                <td>{S.node.version(n.version)}</td>
                <td>{S.node.status[n.status]}</td>
                <td>{n.metrics.turns}</td>
                <td>{n.metrics.inputTokens}</td>
                <td>{n.metrics.outputTokens}</td>
                <td>{usd(n.metrics.costUsd)}</td>
                <td>{n.metrics.toolCalls}</td>
                <td>{n.metrics.fileChanges}</td>
                <td>{secs(n.metrics.durationMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
