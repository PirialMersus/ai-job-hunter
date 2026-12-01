import type {
  AnalysisQueueItem,
  CandidateProfile,
  FeedbackAction,
  JobFeedbackRecord,
  JobPriority,
  PublicContacts,
  RawDiscoveredJob,
  RejectionReason,
  StoredJobRecord,
  StructuredJobAnalysis,
  SuppressedPattern
} from './types.js';

export interface JobSourceAdapter {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly sourceType: 'rss' | 'api' | 'greenhouse' | 'lever';
  fetchLatestJobs(): Promise<RawDiscoveredJob[]>;
}

export interface AiAnalysisInput {
  job: RawDiscoveredJob;
  canonicalUrl: string;
  priority: JobPriority;
  matchedCategoryLabel: string;
  candidateProfile: CandidateProfile;
  recentFeedbackSummary: string | null;
}

export interface AiAnalysisProvider {
  readonly providerName: string;
  isEnabled(): boolean;
  isConfigured(): boolean;
  getModelName?(): string;
  analyzeVacancy(input: AiAnalysisInput): Promise<StructuredJobAnalysis>;
}

export interface JobRepository {
  findExistingByDedupeHash(dedupeHash: string): Promise<string | null>;
  getJobById(jobId: string): Promise<StoredJobRecord | null>;
  insertQueuedJob(params: {
    id: string;
    dedupeHash: string;
    canonicalUrl: string;
    contentHash: string;
    job: RawDiscoveredJob;
    priority: JobPriority;
    matchedCategoryLabel: string;
    prefilterScore: number;
    contacts: PublicContacts;
  }): Promise<void>;
  saveAnalysisResult(jobId: string, analysis: StructuredJobAnalysis): Promise<void>;
  markJobDismissedOrSaved(jobId: string, status: 'saved' | 'dismissed' | 'applied_manual'): Promise<void>;
  getActiveSuppressedPatterns(): Promise<SuppressedPattern[]>;
}

export interface AnalysisQueueRepository {
  enqueueJob(jobId: string, priority: JobPriority, prefilterScore: number): Promise<void>;
  claimNextPendingBatch(limit: number): Promise<AnalysisQueueItem[]>;
  markCompleted(queueItemId: string): Promise<void>;
  scheduleRetry(queueItemId: string, errorMessage: string, retryDelaySeconds: number): Promise<void>;
  markFailedPermanently(queueItemId: string, errorMessage: string): Promise<void>;
}

export interface FeedbackRepository {
  recordFeedback(params: {
    jobId: string;
    action: FeedbackAction;
    rejectionReason: RejectionReason | null;
    notes: string | null;
  }): Promise<JobFeedbackRecord>;
  getRecentFeedbackSummary(limit: number): Promise<string | null>;
}

export interface TelegramNotifier {
  sendInstantAlert(analysis: StructuredJobAnalysis, contacts: PublicContacts, jobId: string): Promise<string>;
  sendDailyDigest(items: Array<{ jobId: string; analysis: StructuredJobAnalysis }>): Promise<void>;
}
