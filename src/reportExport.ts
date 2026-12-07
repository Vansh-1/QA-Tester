import {
  Document,
  HeadingLevel,
  ImageRun,
  Packer,
  Paragraph,
  TextRun,
} from 'docx';

export type ReportSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export interface ReportFinding {
  title: string;
  severity: ReportSeverity;
  confidence: 'high' | 'medium' | 'low';
  pageUrl: string;
  details: string;
  whyItMatters?: string;
  suggestedAction?: string;
  technicalDetails?: string;
  evidence?: string;
}
export interface ReportRun {
  id: string;
  targetUrl: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  createdAt: string;
  finishedAt?: string;
  pagesChecked: number;
  linksChecked: number;
  contentItemsObserved?: number;
  contentItemsSource?: string;
  baselineContentSignatures?: string[];
  lazyLoadChecks?: Array<{ pageUrl: string; initialItems: number; discoveredItems: number; newItemsDuringScan: number; scrollSteps: number; loadMoreClicks: number; reachedBottom: boolean; stopReason: string; itemSource: string }>;
  reportSummary?: string;
  findings: ReportFinding[];
  screenshot?: string;
  error?: string;
}

const font = 'Times New Roman';
const bodyRun = (text: string) => new TextRun({ text, font, size: 24, color: '27332D' });
const labelRun = (text: string) => new TextRun({ text, font, size: 22, bold: true, color: '354A3A' });
const para = (children: (TextRun | ImageRun)[], after = 120) => new Paragraph({ children, spacing: { before: 0, after } });

function fileStamp(value: string): string {
  return value.replace(/[^a-z0-9.-]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase();
}

async function loadScreenshot(path: string, runId: string): Promise<Uint8Array | undefined> {
  if (!path.startsWith(`/artifacts/${runId}/`) || path.includes('..')) return undefined;
  try {
    const response = await fetch(path);
    if (!response.ok || !response.headers.get('content-type')?.includes('image/png')) return undefined;
    return new Uint8Array(await response.arrayBuffer());
  } catch { return undefined; }
}

async function screenshotImage(data: Uint8Array): Promise<ImageRun> {
  let width = 624;
  let height = 360;
  try {
    const imageBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    const bitmap = await createImageBitmap(new Blob([imageBuffer], { type: 'image/png' }));
    const scale = Math.min(624 / bitmap.width, 380 / bitmap.height, 1);
    width = Math.round(bitmap.width * scale);
    height = Math.round(bitmap.height * scale);
    bitmap.close();
  } catch { /* Use the safe report-width fallback if image inspection is unavailable. */ }
  return new ImageRun({ type: 'png', data, transformation: { width, height } });
}

export async function createReportDocument(run: ReportRun, screenshotBytes: Map<string, Uint8Array> = new Map()): Promise<Document> {
  let host = run.targetUrl;
  try { host = new URL(run.targetUrl).host; } catch { /* Retain the submitted address in malformed legacy reports. */ }
  const created = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' }).format(new Date(run.createdAt));
  const summary = run.reportSummary ?? (run.status === 'failed' ? run.error ?? 'The test run did not complete.' : 'This report was created before plain-language summaries were added.');
  const children: Paragraph[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun({ text: `Website QA Report: ${host}`, font, bold: true, size: 38, color: '1B2623' })], spacing: { before: 0, after: 180 } }),
    para([labelRun('Tested website: '), bodyRun(run.targetUrl)]),
    para([labelRun('Run date: '), bodyRun(created)]),
    para([labelRun('Status: '), bodyRun(run.status === 'completed' ? 'Completed' : run.status === 'failed' ? 'Could not complete' : run.status)]),
    para([labelRun('Coverage: '), bodyRun(`${run.pagesChecked} page URLs and ${run.linksChecked} unique link destinations checked${run.contentItemsObserved === undefined ? '' : `; ${run.contentItemsObserved} content items detected on the starting page${run.contentItemsSource ? ` using ${run.contentItemsSource}` : ''}`}${run.baselineContentSignatures?.length ? `; compared with ${run.baselineContentSignatures.length} items from a saved baseline` : ''}`)], 240),
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text: 'Summary', font, bold: true, size: 30, color: '1B2623' })], spacing: { before: 200, after: 100 } }),
    para([bodyRun(summary)], 220),
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text: `Findings (${run.findings.length})`, font, bold: true, size: 30, color: '1B2623' })], spacing: { before: 200, after: 120 } }),
  ];

  for (const check of run.lazyLoadChecks ?? []) {
    children.push(para([labelRun('Lazy-load investigation: '), bodyRun(`${check.pageUrl} — ${check.initialItems} items initially, ${check.discoveredItems} discovered after scrolling (+${check.newItemsDuringScan}); ${check.scrollSteps} scroll steps; ${check.loadMoreClicks} content-expansion clicks; ${check.reachedBottom ? 'bottom reached' : 'bottom not confirmed'}; stopped: ${check.stopReason}; detector: ${check.itemSource}.`)], 100));
  }

  if (run.findings.length === 0) {
    children.push(para([bodyRun('No issues were flagged in the checks recorded for this run. This does not guarantee that every feature works.')], 160));
  }

  const embedded = new Set<string>();
  for (const [index, finding] of run.findings.entries()) {
    children.push(new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun({ text: `${index + 1}. ${finding.title} — ${finding.severity.toUpperCase()}`, font, bold: true, size: 26, color: '354A3A' })], spacing: { before: 180, after: 100 } }));
    children.push(para([labelRun('What happened: '), bodyRun(finding.details)]));
    if (finding.whyItMatters) children.push(para([labelRun('Why it matters: '), bodyRun(finding.whyItMatters)]));
    if (finding.suggestedAction) children.push(para([labelRun('What to check next: '), bodyRun(finding.suggestedAction)]));
    children.push(para([labelRun('Page: '), bodyRun(finding.pageUrl)]));
    children.push(para([labelRun('Confidence: '), bodyRun(finding.confidence)]));
    if (finding.technicalDetails) children.push(para([labelRun('Technical evidence: '), bodyRun(finding.technicalDetails)]));
    if (finding.evidence && !embedded.has(finding.evidence)) {
      const bytes = screenshotBytes.get(finding.evidence);
      if (bytes) {
        embedded.add(finding.evidence);
        children.push(new Paragraph({ children: [await screenshotImage(bytes)], spacing: { before: 100, after: 40 } }));
        children.push(new Paragraph({ children: [new TextRun({ text: `Screenshot evidence for finding ${index + 1}`, font, size: 18, italics: true, color: '68756D' })], spacing: { after: 140 } }));
      }
    }
  }

  if (run.screenshot && !embedded.has(run.screenshot)) {
    const bytes = screenshotBytes.get(run.screenshot);
    if (bytes) {
      children.push(new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text: 'Starting-page screenshot', font, bold: true, size: 30, color: '1B2623' })], spacing: { before: 240, after: 100 } }));
      children.push(new Paragraph({ children: [await screenshotImage(bytes)] }));
    }
  }

  children.push(new Paragraph({ children: [new TextRun({ text: 'Generated by Fieldnote QA. Automated findings should be reviewed before treating them as confirmed defects.', font, size: 18, italics: true, color: '68756D' })], spacing: { before: 300, after: 0 } }));
  return new Document({
    creator: 'Fieldnote QA',
    title: `Website QA report for ${host}`,
    description: 'A shareable website QA report with findings and screenshot evidence.',
    styles: { default: { document: { run: { font, size: 24 }, paragraph: { spacing: { after: 120 } } } } },
    sections: [{
      properties: { page: { size: { width: 12_240, height: 15_840 }, margin: { top: 1_440, bottom: 1_440, left: 1_440, right: 1_440 } } },
      children,
    }],
  });
}

export async function downloadReportDocx(run: ReportRun): Promise<void> {
  const screenshotPaths = [...new Set([run.screenshot, ...run.findings.map((finding) => finding.evidence)].filter((value): value is string => Boolean(value)))];
  const screenshotBytes = new Map<string, Uint8Array>();
  for (const path of screenshotPaths) {
    const bytes = await loadScreenshot(path, run.id);
    if (bytes) screenshotBytes.set(path, bytes);
  }
  const doc = await createReportDocument(run, screenshotBytes);
  let host = run.targetUrl;
  try { host = new URL(run.targetUrl).host; } catch { /* Keep a safe fallback filename for older malformed reports. */ }
  const blob = await Packer.toBlob(doc);
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `fieldnote-qa-${fileStamp(host)}-${run.id.slice(0, 8)}.docx`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 2_000);
}
