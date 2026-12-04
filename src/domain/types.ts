export type JobPriority = 'A' | 'B' | 'C';

export type PriorityRank = 1 | 2 | 3;

export type WorkFormat = 'remote' | 'hybrid' | 'office' | 'unknown';

export type EmploymentType = 'full_time' | 'part_time' | 'contract' | 'freelance' | 'unknown';

export type SalaryPeriod = 'monthly' | 'yearly' | 'hourly' | 'project' | 'unknown';

export type SalaryGrossOrNet = 'gross' | 'net' | 'unknown';

export type SalaryTransparency = 'disclosed' | 'partial' | 'not_disclosed';

export type SalaryConfidence = 'high' | 'medium' | 'low' | 'none';

export type UkraineEligibility = 'eligible' | 'not_eligible' | 'uncertain';

export type SkillGapSeverity = 'critical_mismatch' | 'nice_to_have' | 'quick_to_learn';

export type OverallRecommendation =
  | 'strong_match'
  | 'worth_applying'
  | 'maybe'
  | 'low_priority'
  | 'reject';

export type JobStatus =
  | 'queued_for_ai'
  | 'analyzed'
  | 'rejected_prefilter'
  | 'saved'
  | 'dismissed'
  | 'applied_manual';

export type QueueItemStatus = 'pending' | 'processing' | 'completed' | 'failed';

export type FeedbackAction = 'good_job' | 'not_suitable' | 'save' | 'hide_similar';

export type RejectionReason =
  | 'salary'
  | 'technologies'
  | 'seniority'
  | 'english'
  | 'location_restrictions'
  | 'work_schedule'
  | 'poor_conditions'
  | 'other';

export interface CandidateProfile {
  readonly locationCity: string;
  readonly locationCountry: string;
  readonly experienceYears: number;
  readonly primaryTechnologies: readonly string[];
  readonly secondarySkills: readonly string[];
  readonly englishComprehensionLevel: string;
  readonly englishSpeakingLevel: string;
  readonly teamLanguagePreference: string;
  readonly minimumMonthlySalaryUsd: number;
  readonly preferredMaxMonthlySalaryUsd: number;
  readonly acceptableEmploymentFormats: readonly EmploymentType[];
  readonly preferredOfficeOrHybridCity: string;
}

export interface RawDiscoveredJob {
  sourceId: string;
  sourceName: string;
  externalId: string | null;
  originalUrl: string;
  title: string;
  company: string;
  rawDescription: string;
  location: string;
  workFormatHint: WorkFormat;
  employmentTypeHint: EmploymentType;
  salaryTextHint: string | null;
  publishedAt: string | null;
}

export interface PreFilterDecision {
  accepted: boolean;
  priority: JobPriority;
  priorityRank: PriorityRank;
  matchedCategoryLabel: string;
  prefilterScore: number;
  matchReasons: string[];
  locationRestrictionNote: string | null;
  rejectionReason: string | null;
}

export interface EvidenceAssessment {
  verifiedFacts: string[];
  indirectSignals: string[];
  unknownAreas: string[];
}

export interface CriticalSkillGap {
  skill: string;
  severity: SkillGapSeverity;
  note: string;
}

export interface StructuredJobAnalysis {
  jobTitle: string;
  company: string;
  originalJobUrl: string;
  source: string;
  dateDiscovered: string;
  location: string;
  workFormat: WorkFormat;
  employmentType: EmploymentType;
  salaryMin: number | null;
  salaryMax: number | null;
  salaryCurrency: string | null;
  salaryPeriod: SalaryPeriod;
  salaryGrossOrNet: SalaryGrossOrNet;
  salaryTransparency: SalaryTransparency;
  salaryEstimated: boolean;
  salaryConfidence: SalaryConfidence;
  salaryEstimationNote: string | null;
  ukraineEligible: UkraineEligibility;
  ukraineEligibilityEvidence: string;
  requiredTechnologies: string[];
  requiredExperience: string;
  englishRequirements: string;
  skillsMatchScore: number;
  hireabilityScore: number;
  hireabilityExplanation: string;
  criticalSkillGaps: CriticalSkillGap[];
  jobQualityScore: number;
  jobQualityEvidence: EvidenceAssessment;
  workLifeBalanceScore: number;
  workLifeBalanceEvidence: EvidenceAssessment;
  whyMatches: string[];
  whyHireable: string[];
  shortcomingsAndGaps: string[];
  redFlags: string[];
  unknownsAndCaveats: string[];
  overallRecommendation: OverallRecommendation;
  recommendationSummary: string;
  aiProviderUsed: string;
}

export interface PublicContacts {
  careerPageUrl: string | null;
  recruiterNames: string[];
  contactEmails: string[];
  publicContactLinks: string[];
}

export interface StoredJobRecord {
  id: string;
  userId?: string;
  dedupeHash: string;
  sourceId: string;
  externalId: string | null;
  originalUrl: string;
  canonicalUrl: string;
  title: string;
  company: string;
  rawDescription: string;
  contentHash: string;
  categoryPriority: JobPriority;
  matchedCategoryLabel: string;
  prefilterScore: number;
  location: string;
  workFormat: WorkFormat;
  employmentType: EmploymentType;
  status: JobStatus;
  discoveredAt: string;
}

export interface AnalysisQueueItem {
  id: string;
  jobId: string;
  priorityRank: PriorityRank;
  prefilterScore: number;
  attempts: number;
  maxAttempts: number;
  status: QueueItemStatus;
  nextRetryAt: string;
  lastError: string | null;
}

export interface JobFeedbackRecord {
  id: string;
  jobId: string;
  action: FeedbackAction;
  rejectionReason: RejectionReason | null;
  notes: string | null;
  createdAt: string;
}

export interface SuppressedPattern {
  id: string;
  companyNormalized: string | null;
  titleKeywords: string[];
}

export interface AiProviderQuotaConfig {
  providerName: string;
  modelName: string;
  enabled: boolean;
  maxRequestsPerMinute: number | null;
  maxRequestsPerDay: number | null;
  maxTokensPerMinute: number | null;
  timeoutMs: number;
}

export interface NotificationSettings {
  digestTimeKyiv: string;
  instantAlertsEnabled: boolean;
  instantMinHireabilityScore: number;
  instantMinSkillsMatchScore: number;
  instantMinJobQualityScore: number;
  maxDigestJobs: number;
  includePriorityB: boolean;
  includePriorityC: boolean;
}

export interface AnalyzedJobView {
  jobId: string;
  title: string;
  company: string;
  sourceId: string;
  originalUrl: string;
  canonicalUrl: string;
  categoryPriority: JobPriority;
  status: JobStatus;
  discoveredAt: string;
  analyzedAt: string | null;
  contacts: PublicContacts;
  analysis: StructuredJobAnalysis;
  coverLetterDraft: string | null;
}

export interface SystemStatsSummary {
  totalJobs: number;
  analyzedJobs: number;
  queuedForAiJobs: number;
  savedJobs: number;
  dismissedJobs: number;
  byPriority: Record<JobPriority, number>;
  instantNotificationsSent: number;
  digestNotificationsSent: number;
}

export interface SourceHealthRow {
  id: string;
  name: string;
  isEnabled: boolean;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

export interface SystemStatusSummary {
  pendingQueueCount: number;
  processingQueueCount: number;
  failedQueueCount: number;
  sources: SourceHealthRow[];
  lastTaskRun: {
    runType: string;
    status: string;
    startedAt: string;
    finishedAt: string | null;
  } | null;
}

export type VacancyFilter = 'all' | 'new' | 'strong_match' | 'worth_applying' | 'saved';

export interface PaginatedVacanciesResult {
  items: AnalyzedJobView[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  filter: VacancyFilter;
}

export interface TaskRunRecord {
  id: string;
  runType: string;
  status: 'running' | 'completed' | 'partial' | 'failed';
  jobsDiscovered: number;
  jobsQueued: number;
  jobsFilteredIn: number;
  jobsAnalyzed: number;
  notificationsSent: number;
  sourcesCount: number;
  errorsCount: number;
  errorSummary: string | null;
  startedAt: string;
  finishedAt: string | null;
}
