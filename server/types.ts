export type RunStatus = 'queued' | 'running' | 'completed' | 'failed';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  title: string;
  severity: Severity;
  confidence: 'high' | 'medium' | 'low';
  pageUrl: string;
  details: string;
  whyItMatters?: string;
  suggestedAction?: string;
  technicalDetails?: string;
  evidence?: string;
}

export interface QaRun {
  id: string;
  targetUrl: string;
  status: RunStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  progress: string;
  pagesChecked: number;
  linksChecked: number;
  contentItemsObserved?: number;
  contentItemsSource?: string;
  contentItemSignatures?: string[];
  isContentBaseline?: boolean;
  baselineRunId?: string;
  baselineContentSignatures?: string[];
  reportSummary?: string;
  findings: Finding[];
  screenshot?: string;
  error?: string;
}
