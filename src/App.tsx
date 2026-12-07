import { useCallback, useEffect, useMemo, useState } from 'react';
import { downloadReportDocx } from './reportExport';

type Status = 'queued' | 'running' | 'completed' | 'failed';
type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
interface Finding { id: string; title: string; severity: Severity; confidence: 'high' | 'medium' | 'low'; pageUrl: string; details: string; whyItMatters?: string; suggestedAction?: string; technicalDetails?: string; evidence?: string }
interface Run { id: string; targetUrl: string; status: Status; createdAt: string; startedAt?: string; finishedAt?: string; progress: string; pagesChecked: number; linksChecked: number; contentItemsObserved?: number; contentItemsSource?: string; contentItemSignatures?: string[]; isContentBaseline?: boolean; baselineRunId?: string; baselineContentSignatures?: string[]; lazyLoadChecks?: Array<{ pageUrl: string; initialItems: number; discoveredItems: number; newItemsDuringScan: number; scrollSteps: number; loadMoreClicks: number; reachedBottom: boolean; stopReason: string; itemSource: string }>; reportSummary?: string; findings: Finding[]; screenshot?: string; error?: string }

const severityOrder: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];
const severityNames: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };
const api = async <T,>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  const data = response.status === 204 ? undefined : await response.json();
  if (!response.ok) throw new Error(data.error ?? `Request failed (${response.status})`);
  return data as T;
};

function Icon({ name, size = 18 }: { name: 'spark' | 'globe' | 'arrow' | 'clock' | 'check' | 'alert' | 'external' | 'chevron' | 'report' | 'scan' | 'trash' | 'download'; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true as const };
  const paths = {
    spark: <><path d="m12 3 1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2L12 3Z"/><path d="m19 14 1 2.5 2.5 1-2.5 1L19 21l-1-2.5-2.5-1 2.5-1 1-2.5Z"/></>,
    globe: <><circle cx="12" cy="12" r="9"/><path d="M3.5 9h17M3.5 15h17M12 3c2.4 2.5 3.5 5.5 3.5 9s-1.1 6.5-3.5 9c-2.4-2.5-3.5-5.5-3.5-9S9.6 5.5 12 3Z"/></>,
    arrow: <><path d="M5 12h14M13 6l6 6-6 6"/></>, clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
    check: <><path d="m5 12 4 4L19 6"/></>, alert: <><path d="M10.3 4.3 2.7 18a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/></>,
    external: <><path d="M14 4h6v6m-11 3L20 4"/><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/></>,
    chevron: <path d="m9 18 6-6-6-6"/>, report: <><path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v6h5M9 13h6m-6 4h6"/></>,
    scan: <><path d="M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3m-8 0H5a1 1 0 0 1-1-1v-3M4 12h16"/></>,
    trash: <><path d="M4 7h16m-10 4v6m4-6v6M5 7l1 14h12l1-14M9 7V4h6v3"/></>,
    download: <><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 17v3h14v-3"/></>,
  };
  return <svg {...common}>{paths[name]}</svg>;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));
}
function hostOf(url: string): string { try { return new URL(url).host; } catch { return url; } }

function App() {
  const [runs, setRuns] = useState<Run[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exportMessage, setExportMessage] = useState('');
  const [baselineMessage, setBaselineMessage] = useState('');
  const [savingBaselineId, setSavingBaselineId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Severity | 'all'>('all');
  const selected = runs.find((run) => run.id === selectedId) ?? runs[0] ?? null;

  const refresh = useCallback(async () => {
    try {
      const result = await api<Run[]>('/api/runs');
      setRuns(result);
      setSelectedId((current) => current && result.some((run) => run.id === current) ? current : result[0]?.id ?? null);
    } catch { /* Keep the current report visible if a background refresh fails. */ }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!runs.some((run) => run.status === 'queued' || run.status === 'running')) return;
    const timer = window.setInterval(() => void refresh(), 1800);
    return () => window.clearInterval(timer);
  }, [runs, refresh]);

  async function startRun(event: React.FormEvent) {
    event.preventDefault(); setError(''); setLoading(true);
    try {
      const created = await api<Run>('/api/runs', { method: 'POST', body: JSON.stringify({ url }) });
      setRuns((current) => [created, ...current]); setSelectedId(created.id); setUrl(''); setFilter('all');
      window.setTimeout(() => void refresh(), 250);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not start the run.'); }
    finally { setLoading(false); }
  }

  async function deleteSelectedRun() {
    if (!selected || selected.status === 'queued' || selected.status === 'running') return;
    if (!window.confirm(`Delete this report for ${hostOf(selected.targetUrl)} and its screenshots? This cannot be undone.`)) return;
    setDeletingId(selected.id);
    try {
      await api<void>(`/api/runs/${selected.id}`, { method: 'DELETE' });
      setRuns((current) => current.filter((run) => run.id !== selected.id));
      setSelectedId(null); setFilter('all');
    } catch (reason) {
      window.alert(reason instanceof Error ? reason.message : 'Could not delete this report.');
    } finally { setDeletingId(null); }
  }

  async function exportSelectedRun() {
    if (!selected || selected.status === 'queued' || selected.status === 'running') return;
    setExportingId(selected.id); setExportMessage('');
    try {
      await downloadReportDocx(selected);
      setExportMessage('Word report downloaded. You can attach it to a message for your friend.');
    } catch (reason) {
      setExportMessage(reason instanceof Error ? reason.message : 'Could not create the Word report.');
    } finally { setExportingId(null); }
  }

  async function saveSelectedBaseline() {
    if (!selected || selected.status !== 'completed') return;
    setSavingBaselineId(selected.id); setBaselineMessage('');
    try {
      const result = await api<{ runId: string; clearedBaselineIds: string[] }>(`/api/runs/${selected.id}/baseline`, { method: 'POST' });
      setRuns((current) => current.map((run) => run.id === result.runId ? { ...run, isContentBaseline: true } : result.clearedBaselineIds.includes(run.id) ? { ...run, isContentBaseline: false } : run));
      setBaselineMessage('Saved. Future scans of this same page will compare detected content with this report.');
    } catch (reason) {
      setBaselineMessage(reason instanceof Error ? reason.message : 'Could not save this baseline.');
    } finally { setSavingBaselineId(null); }
  }

  const findings = useMemo(() => {
    if (!selected) return [];
    const ordered = selected.findings.slice().sort((a, b) => severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity));
    return filter === 'all' ? ordered : ordered.filter((item) => item.severity === filter);
  }, [selected, filter]);
  const counts = useMemo(() => severityOrder.map((severity) => ({ severity, count: selected?.findings.filter((f) => f.severity === severity).length ?? 0 })), [selected]);
  const issueCount = selected?.findings.filter((finding) => finding.severity !== 'info').length ?? 0;

  return <div className="app-shell">
    <aside className="sidebar">
      <a className="brand" href="#top" aria-label="Fieldnote home"><span className="brand-mark"><Icon name="scan" size={19} /></span><span>fieldnote<span className="brand-period">.</span></span></a>
      <div className="side-label">WORKSPACE</div>
      <button className="nav-item nav-active"><Icon name="report" size={17} /><span>QA reports</span><span className="nav-count">{runs.length}</span></button>
      <div className="side-divider" />
      <div className="history-heading"><span className="side-label">RECENT RUNS</span><span className="history-total">{runs.length}</span></div>
      <div className="run-history">
        {runs.length === 0 && <p className="history-empty">Your reports will show up here.</p>}
        {runs.slice(0, 12).map((run) => <button key={run.id} className={`history-item ${selected?.id === run.id ? 'history-selected' : ''}`} onClick={() => { setSelectedId(run.id); setFilter('all'); }}>
          <span className={`history-dot dot-${run.status}`} /><span className="history-copy"><span className="history-domain">{hostOf(run.targetUrl)}</span><span className="history-date">{formatDate(run.createdAt)}</span></span>
        </button>)}
      </div>
      <div className="sidebar-bottom"><div className="agent-avatar"><Icon name="spark" size={16} /></div><div><div className="agent-name">Fieldnote QA</div><div className="agent-caption">Website test agent</div></div><span className="online-indicator" title="Local agent ready" /></div>
    </aside>

    <main className="main" id="top">
      <header className="topbar"><div className="breadcrumb"><span>Workspace</span><Icon name="chevron" size={13} /><strong>QA reports</strong></div><div className="topbar-right"><span className="local-badge"><span className="online-indicator" /> Local workspace</span></div></header>
      <div className="content">
        <section className="intro"><div className="eyebrow"><span className="eyebrow-line" /> AUTONOMOUS WEBSITE QA</div><h1>Know what’s broken.<br /><span>Before your users do.</span></h1><p className="intro-copy">Give Fieldnote a URL. It checks pages, links, accessibility basics, browser errors, and mobile layout.</p></section>
        <form className="launch-card" onSubmit={startRun}>
          <div className="launch-icon"><Icon name="globe" size={19} /></div>
          <div className="launch-field"><label htmlFor="target-url">Website to inspect</label><input id="target-url" type="url" placeholder="https://yourwebsite.com" value={url} onChange={(event) => setUrl(event.target.value)} required /></div>
          <button className="launch-button" type="submit" disabled={loading}>{loading ? <><span className="button-spinner" /> Starting</> : <>Start QA run <Icon name="arrow" size={16} /></>}</button>
          {error && <div className="form-error" role="alert"><Icon name="alert" size={15} />{error}</div>}
          <div className="launch-foot"><span><Icon name="clock" size={13} /> Usually takes under a minute</span><span className="secure-note">Keeps 3 reports · 4th run removes oldest finished report</span></div>
        </form>

        {selected ? <section className="report-section">
          <div className="report-heading"><div><div className="eyebrow report-eyebrow">LATEST REPORT</div><h2>{hostOf(selected.targetUrl)}</h2><div className="report-meta"><span>{formatDate(selected.createdAt)}</span><span className="meta-dot">·</span><span className={`status-label status-${selected.status}`}>{selected.status === 'completed' ? 'Report ready' : selected.status === 'failed' ? 'Run failed' : selected.progress}</span>{selected.isContentBaseline && <span className="meta-dot">· Saved content baseline</span>}</div></div><div className="report-actions">{selected.status !== 'queued' && selected.status !== 'running' && <>{selected.status === 'completed' && (selected.contentItemSignatures?.length ?? 0) > 0 && <button className="export-report" onClick={() => void saveSelectedBaseline()} disabled={savingBaselineId === selected.id} aria-label="Save this report as the content baseline"><Icon name="check" size={14} />{savingBaselineId === selected.id ? 'Saving…' : selected.isContentBaseline ? 'Update baseline' : 'Save as baseline'}</button>}<button className="export-report" onClick={() => void exportSelectedRun()} disabled={exportingId === selected.id} aria-label="Download report as a Word document"><Icon name="download" size={14} />{exportingId === selected.id ? 'Preparing…' : 'Download .docx'}</button><button className="delete-report" onClick={() => void deleteSelectedRun()} disabled={deletingId === selected.id} aria-label={`Delete report for ${hostOf(selected.targetUrl)}`}><Icon name="trash" size={14} />{deletingId === selected.id ? 'Deleting…' : 'Delete report'}</button></>}<span className={`run-status status-pill status-${selected.status}`}>{selected.status === 'completed' ? <Icon name="check" size={14} /> : selected.status === 'failed' ? <Icon name="alert" size={14} /> : <span className="status-spinner" />}{selected.status}</span></div></div>
          {exportMessage && <p className="export-message" role="status">{exportMessage}</p>}
          {baselineMessage && <p className="export-message" role="status">{baselineMessage}</p>}
          {selected.status === 'queued' || selected.status === 'running' ? <div className="progress-card"><div className="progress-top"><span className="progress-icon"><Icon name="spark" size={17} /></span><div><strong>{selected.status === 'queued' ? 'Your QA run is in the queue' : 'Fieldnote is inspecting the website'}</strong><p>{selected.progress}</p></div><span className="progress-live">LIVE</span></div><div className="progress-track"><span /></div><div className="progress-foot"><span>Browser checks</span><span>{selected.pagesChecked} pages · {selected.linksChecked} links checked</span></div></div> : selected.status === 'failed' ? <div className="failure-card"><Icon name="alert" size={18} /><div><strong>We couldn’t complete this run</strong><p>{selected.error ?? 'An unexpected browser error stopped the run.'}</p></div></div> : <>
            <div className="summary-grid"><div className="summary-card summary-primary"><div className="summary-top"><span>Issues found</span><span className="summary-icon"><Icon name="alert" size={17} /></span></div><div className="summary-value">{issueCount}<span> {issueCount === 1 ? 'issue' : 'issues'}</span></div><div className="summary-bottom">{selected.findings.length === 0 ? 'Nothing flagged on this pass' : 'Review findings below'}</div></div><div className="summary-card"><div className="summary-top"><span>Pages checked</span><span className="summary-icon"><Icon name="globe" size={17} /></span></div><div className="summary-value">{selected.pagesChecked}</div><div className="summary-bottom">URLs visited · max 8</div></div><div className="summary-card"><div className="summary-top"><span>Content items</span><span className="summary-icon"><Icon name="report" size={17} /></span></div><div className="summary-value">{selected.contentItemsObserved ?? '—'}</div><div className="summary-bottom">{selected.contentItemsSource ? `Detected by ${selected.contentItemsSource}` : 'Articles/list items · start page'}{selected.baselineContentSignatures?.length ? ` · compared with ${selected.baselineContentSignatures.length} saved items` : ''}</div></div><div className="summary-card"><div className="summary-top"><span>Links checked</span><span className="summary-icon"><Icon name="external" size={17} /></span></div><div className="summary-value">{selected.linksChecked}</div><div className="summary-bottom">Unique destinations · max 40</div></div></div>
            <div className="plain-summary"><span className="plain-summary-icon"><Icon name="spark" size={16} /></span><div><strong>In plain terms</strong><p>{selected.reportSummary ?? 'This report was created before multi-page crawling was added, so it checked only the starting page. Start a new run to inspect up to 8 pages on the same website.'}</p></div></div>
            <div className="finding-header"><div><h3>Findings <span>{selected.findings.length}</span></h3><p>Observed issues with supporting details</p></div><a className="site-link" href={selected.targetUrl} target="_blank" rel="noreferrer">Open website <Icon name="external" size={14} /></a></div>
            <div className="severity-filters"><button className={filter === 'all' ? 'filter-active' : ''} onClick={() => setFilter('all')}>All <span>{selected.findings.length}</span></button>{counts.filter((item) => item.count > 0).map(({ severity, count }) => <button key={severity} className={filter === severity ? 'filter-active' : ''} onClick={() => setFilter(severity)}><span className={`severity-dot sev-${severity}`} />{severityNames[severity]} <span>{count}</span></button>)}</div>
            {findings.length > 0 ? <div className="findings-list">{findings.map((finding) => <article className="finding-card" key={finding.id}><div className="finding-mark"><span className={`severity-dot sev-${finding.severity}`} /></div><div className="finding-main"><div className="finding-title-row"><h4>{finding.title}</h4><span className={`severity-tag tag-${finding.severity}`}>{severityNames[finding.severity]}</span></div><div className="finding-explanation"><span>What happened</span><p className="finding-details">{finding.details}</p><span>Why it matters</span><p className="finding-details">{finding.whyItMatters ?? 'This report did not include a plain-language impact. Review the technical details and check the page yourself.'}</p><span>What to check next</span><p className="finding-details">{finding.suggestedAction ?? 'Open the page and check whether this affects what a visitor can see or do.'}</p></div><div className="finding-footer"><span className="finding-url"><Icon name="globe" size={12} />{hostOf(finding.pageUrl)}{new URL(finding.pageUrl).pathname}</span><span className="confidence">{finding.confidence} confidence</span>{finding.evidence && <a className="finding-evidence" href={finding.evidence} target="_blank" rel="noreferrer">Screenshot <Icon name="external" size={12} /></a>}</div>{finding.technicalDetails && <details className="technical-details" open><summary>Technical evidence</summary><code>{finding.technicalDetails}</code></details>}</div></article>)}</div> : <div className="empty-findings"><span className="empty-check"><Icon name="check" size={19} /></span><div><strong>{selected.findings.length === 0 ? 'No issues found in the checks we ran' : 'No findings in this category'}</strong><p>{selected.findings.length === 0 ? 'This does not guarantee every feature works. Review the pages checked and the limits of this report.' : 'Choose another filter to review more findings.'}</p></div></div>}
            <div className="evidence-card"><div className="evidence-heading"><span className="evidence-icon"><Icon name="report" size={16} /></span><div><strong>Run evidence</strong><span>Starting-page screenshot captured after content loading checks</span></div></div>{selected.screenshot && <a className="screenshot-link" href={selected.screenshot} target="_blank" rel="noreferrer"><img src={selected.screenshot} alt="Screenshot of the website captured by Fieldnote" /><span>View screenshot <Icon name="external" size={13} /></span></a>}{selected.lazyLoadChecks?.length ? <details className="technical-details lazy-load-details" open><summary>Lazy-load investigation ({selected.lazyLoadChecks.length} pages)</summary>{selected.lazyLoadChecks.map((check) => <div className="lazy-load-page" key={check.pageUrl}><strong>{hostOf(check.pageUrl)}{new URL(check.pageUrl).pathname}</strong><p>Detected {check.initialItems} items at first and {check.discoveredItems} after scrolling ({check.newItemsDuringScan} additional). Scrolled {check.scrollSteps} times; clicked “Load more” {check.loadMoreClicks} times; {check.reachedBottom ? 'reached the bottom' : 'did not confirm the bottom'}. Stopped: {check.stopReason}. Detector: {check.itemSource}.</p></div>)}</details> : null}<div className="evidence-foot">Fieldnote scrolls up to 24 steps per page and clicks only clearly labeled content-expansion buttons. It does not submit forms or click arbitrary controls.</div></div>
          </>}
        </section> : <section className="first-run"><div className="first-run-illustration"><div className="orbit orbit-one"/><div className="orbit orbit-two"/><div className="first-run-mark"><Icon name="scan" size={30} /></div><span className="orbit-dot orbit-dot-a"/><span className="orbit-dot orbit-dot-b"/></div><div className="eyebrow">YOUR FIRST INSPECTION</div><h2>A clearer picture starts with a URL.</h2><p>Run a first pass and Fieldnote will return a QA report with the pages checked, findings, and a screenshot.</p><div className="checklist"><span><Icon name="check" size={14} /> Page load and title</span><span><Icon name="check" size={14} /> Browser errors</span><span><Icon name="check" size={14} /> Link status</span></div></section>}
        <footer className="page-footer"><span>Fieldnote QA <span className="footer-dot">·</span> Early access</span><span>Each run checks up to 8 same-site pages and 40 links</span></footer>
      </div>
    </main>
  </div>;
}

export default App;
