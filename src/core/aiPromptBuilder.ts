import type { AiAnalysisInput } from '../domain/interfaces.js';

const MAX_DESCRIPTION_CHARS_FOR_AI = 4500;

export function buildJobAnalysisSystemPrompt(): string {
  return [
    'You are a conservative, evidence-based technical recruiter and career advisor.',
    'Analyze the job vacancy strictly against the candidate profile and return ONLY valid JSON.',
    'Do not wrap JSON in markdown code fences. Do not include any commentary outside JSON.',
    'Never fabricate salaries, company reviews, employee opinions, or Ukraine work eligibility.',
    'Absence of red flags does NOT mean a company is good; absence of overtime mentions does NOT mean no overtime.',
    'Remote does NOT automatically mean eligible from Ukraine.',
    'Do not inflate hireabilityScore merely from keyword overlap; evaluate realistic seniority, 3 years experience, spoken English constraints, location eligibility, and critical skill gaps.',
    'Use recentFeedbackSummary only as context for user preferences; never alter the core candidate profile.',
    'Required JSON keys and types:',
    '- workFormat: "remote" | "hybrid" | "office" | "unknown"',
    '- employmentType: "full_time" | "part_time" | "contract" | "freelance" | "unknown"',
    '- salaryMin: number | null',
    '- salaryMax: number | null',
    '- salaryCurrency: string | null',
    '- salaryPeriod: "monthly" | "yearly" | "hourly" | "project" | "unknown"',
    '- salaryGrossOrNet: "gross" | "net" | "unknown"',
    '- salaryTransparency: "disclosed" | "partial" | "not_disclosed"',
    '- salaryEstimated: boolean',
    '- salaryConfidence: "high" | "medium" | "low" | "none"',
    '- salaryEstimationNote: string | null',
    '- ukraineEligible: "eligible" | "not_eligible" | "uncertain"',
    '- ukraineEligibilityEvidence: string',
    '- requiredTechnologies: string[]',
    '- requiredExperience: string',
    '- englishRequirements: string',
    '- skillsMatchScore: integer 0..100',
    '- hireabilityScore: integer 0..100',
    '- hireabilityExplanation: string (concise, concrete)',
    '- criticalSkillGaps: Array<{ skill: string, severity: "critical_mismatch" | "nice_to_have" | "quick_to_learn", note: string }>',
    '- jobQualityScore: integer 0..100',
    '- jobQualityEvidence: { verifiedFacts: string[], indirectSignals: string[], unknownAreas: string[] }',
    '- workLifeBalanceScore: integer 0..100',
    '- workLifeBalanceEvidence: { verifiedFacts: string[], indirectSignals: string[], unknownAreas: string[] }',
    '- whyMatches: string[] (compact bullets)',
    '- whyHireable: string[] (compact bullets)',
    '- shortcomingsAndGaps: string[] (compact bullets)',
    '- redFlags: string[] (only evidence-backed or empty array)',
    '- unknownsAndCaveats: string[]',
    '- overallRecommendation: "strong_match" | "worth_applying" | "maybe" | "low_priority" | "reject"',
    '- recommendationSummary: string (concise, specific, no generic fluff)'
  ].join('\n');
}

export function buildJobAnalysisUserPrompt(input: AiAnalysisInput): string {
  const truncatedDescription =
    input.job.rawDescription.length > MAX_DESCRIPTION_CHARS_FOR_AI
      ? `${input.job.rawDescription.slice(0, MAX_DESCRIPTION_CHARS_FOR_AI)}...`
      : input.job.rawDescription;

  const profilePayload = {
    location: `${input.candidateProfile.locationCity}, ${input.candidateProfile.locationCountry}`,
    experienceYears: input.candidateProfile.experienceYears,
    primaryTechnologies: input.candidateProfile.primaryTechnologies,
    secondarySkills: input.candidateProfile.secondarySkills,
    englishComprehension: input.candidateProfile.englishComprehensionLevel,
    englishSpeaking: input.candidateProfile.englishSpeakingLevel,
    teamLanguagePreference: input.candidateProfile.teamLanguagePreference,
    minimumMonthlySalaryUsd: input.candidateProfile.minimumMonthlySalaryUsd,
    preferredMaxMonthlySalaryUsd: input.candidateProfile.preferredMaxMonthlySalaryUsd
  };

  return JSON.stringify({
    candidateProfile: profilePayload,
    recentFeedbackSummary: input.recentFeedbackSummary,
    vacancy: {
      priorityCategory: input.priority,
      matchedCategoryLabel: input.matchedCategoryLabel,
      title: input.job.title,
      company: input.job.company,
      source: input.job.sourceName,
      url: input.canonicalUrl,
      location: input.job.location,
      workFormatHint: input.job.workFormatHint,
      employmentTypeHint: input.job.employmentTypeHint,
      salaryTextHint: input.job.salaryTextHint,
      description: truncatedDescription
    }
  });
}
