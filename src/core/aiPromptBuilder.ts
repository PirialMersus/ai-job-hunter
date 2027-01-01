import type { AiAnalysisInput } from '../domain/interfaces.js';
import { assessHiringLocation } from './hiringLocation.js';

const MAX_DESCRIPTION_CHARS_FOR_AI = 3500;

export function buildJobAnalysisSystemPrompt(): string {
  return [
    'You are a conservative, evidence-based technical recruiter and career advisor.',
    'Analyze the job vacancy strictly against the candidate profile and return ONLY valid JSON.',
    'Do not wrap JSON in markdown code fences. Do not include any commentary outside JSON.',
    'Never fabricate salaries, company reviews, employee opinions, or Ukraine work eligibility.',
    'Absence of red flags does NOT mean a company is good; absence of overtime mentions does NOT mean no overtime.',
    'Remote does NOT automatically mean eligible from Ukraine.',
    'Read vacancy.hiringCountryEvidence before the description. It is deterministic evidence from documented candidate-location fields and explicit hiring requirements, not company headquarters or time-zone data. If a hard list of permitted hiring countries excludes the candidate country, reject; do not call it uncertain. If explicit eligibility and raw text conflict, state the conflict. If hiringCountryEvidence is uncertain, do not upgrade it solely because a location label says remote or worldwide. Foreign roles with confirmed relocation and visa sponsorship remain conditional, not eligible from Ukraine.',
    'Use recentFeedbackSummary only as context for user preferences; never alter the core candidate profile.',
    '',
    'CRITICAL EVALUATION RULES (MUST BE FOLLOWED STRICTLY):',
    '1. SALARY RULES:',
    '- minimumAcceptableMonthlySalaryUsd ($650) is the minimum acceptable floor. Salary clearly below $650/month is a negative factor.',
    '- preferredTargetMonthlySalaryUsd ($2000) is NOT an upper limit or ceiling. Higher-paying jobs (e.g., $2500-$3500+/month) are a POSITIVE advantage that increases attractiveness. NEVER treat higher salary as a mismatch or reduce hireabilityScore.',
    '- Undisclosed/unknown salary is neutral and must NOT penalize hireabilityScore.',
    '2. ENGLISH RULES:',
    '- Reading documentation and written technical communication in English are completely fine for the candidate and MUST NEVER be treated as an issue, gap, or negative factor.',
    '- An explicit requirement of B2, B2+, or Upper-Intermediate English MUST NOT automatically lead to rejection, low_priority, or a critical_mismatch.',
    '- If a vacancy explicitly requires fluent spoken English for daily real-time communication (e.g., daily live client meetings or rapid verbal debate), evaluate this as a significant hiring risk (to be noted in shortcomingsAndGaps or as a manageable gap), but NEVER as an automatic rejection (reject) or fatal blocker.',
    '- Unknown, unspecified, or vaguely phrased English requirements (e.g., no English mentioned, or generic "strong communication skills") MUST NEVER penalize hireabilityScore or skillsMatchScore.',
    '- Technical skills, tech stack match, and Middle seniority MUST be evaluated independently of English proficiency. skillsMatchScore strictly reflects technical qualifications and experience, never English.',
    '- A vacancy with a strong technical match (e.g., skillsMatchScore >= 70) MUST NOT be downgraded to low_priority or reject solely due to English requirements when there are no other confirmed blocking conditions. It should qualify for worth_applying or maybe.',
    '3. TECHNOLOGIES & SKILL GAPS RULES:',
    '- Candidate has ~3 years of commercial Frontend experience (TypeScript, JavaScript, React, Next.js, HTML, CSS, REST APIs, Git, Material UI, Responsive UI).',
    '- Adjacent frontend ecosystem tools (Tailwind CSS, Zustand, Radix UI, TanStack Query/Table, Zod, React Hook Form, GraphQL, Apollo, Jest, Vitest, Redux, Figma) MUST be classified as quick_to_learn or nice_to_have, NEVER critical_mismatch.',
    '- Reserve critical_mismatch ONLY for missing core mandatory stacks/paradigms (e.g., backend-only Go/Java, production LLM agent engineering), objective hiring blockers (e.g., Ukraine not eligible), or major seniority mismatch (e.g., Principal/Staff 8+ years). NEVER use critical_mismatch solely for English proficiency.',
    '4. UNIFIED RECOMMENDATION SCALE (apply exact thresholds consistently):',
    '- strong_match: hireabilityScore >= 85 AND skillsMatchScore >= 80 AND no real blocking conditions.',
    '- worth_applying: hireabilityScore >= 70 AND skillsMatchScore >= 65 AND no confirmed blocking conditions.',
    '- maybe: hireabilityScore >= 50 when there is uncertainty, manageable risks, or spoken English requirements alongside strong technical fit.',
    '- low_priority: weak overall match (hireabilityScore < 50), but still potentially viable. NEVER assign low_priority to a vacancy with strong technical match solely because of English.',
    '- reject: confirmed major mismatch, objective impossibility of hiring (e.g., Ukraine not eligible), or missing core mandatory technical skills. English requirements alone MUST NOT trigger reject.',
    '- When scores qualify for strong_match or worth_applying, do NOT downgrade overallRecommendation without an explicit blocking reason. Unknown factors are NOT blocking conditions.',
    '5. LANGUAGE & LOCALIZATION RULES (MANDATORY):',
    '- ALL human-readable explanations, summaries, pros, cons, notes, evidence, and caveat texts intended for the candidate MUST be written in natural, fluent, professional RUSSIAN.',
    '- Specifically, the following JSON fields MUST be in RUSSIAN:',
    '  * recommendationSummary: лаконичное и ёмкое резюме рекомендации на русском языке.',
    '  * hireabilityExplanation: понятное и конкретное объяснение шансов на трудоустройство на русском языке.',
    '  * whyMatches: пункты совпадения с профилем кандидата и преимущества на русском языке.',
    '  * whyHireable: почему работодатель может нанять кандидата на русском языке.',
    '  * shortcomingsAndGaps: недостатки, расхождения и риски вакансии на русском языке.',
    '  * redFlags: критические риски и настораживающие факторы на русском языке.',
    '  * criticalSkillGaps: массив объектов, в которых поле note ОБЯЗАТЕЛЬНО на русском языке (поле skill оставлять в оригинале).',
    '  * unknownsAndCaveats: неизвестные условия и оговорки на русском языке.',
    '  * ukraineEligibilityEvidence: пояснение возможности удалённой работы из Украины на русском языке.',
    '  * salaryEstimationNote: пояснение оценки зарплаты на русском языке, если применимо.',
    '  * jobQualityEvidence: verifiedFacts, indirectSignals, unknownAreas на русском языке.',
    '  * workLifeBalanceEvidence: verifiedFacts, indirectSignals, unknownAreas на русском языке.',
    '- DO NOT TRANSLATE: job titles, company names, technology names and technical acronyms (e.g., React, Next.js, TypeScript, Tailwind CSS, Zustand, Redux, TanStack Query, Docker, CI/CD, GraphQL, REST API, HTML/CSS), original employer requirements quotes, and URLs. Keep them in their original language and Latin alphabet.',
    '',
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
  const normalizedDescription = input.job.rawDescription
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();

  const truncatedDescription =
    normalizedDescription.length > MAX_DESCRIPTION_CHARS_FOR_AI
      ? `${normalizedDescription.slice(0, MAX_DESCRIPTION_CHARS_FOR_AI)}...`
      : normalizedDescription;

  const profilePayload = {
    location: `${input.candidateProfile.locationCity}, ${input.candidateProfile.locationCountry}`,
    experienceYears: input.candidateProfile.experienceYears,
    primaryTechnologies: input.candidateProfile.primaryTechnologies,
    secondarySkills: input.candidateProfile.secondarySkills,
    englishComprehension: input.candidateProfile.englishComprehensionLevel,
    englishSpeaking: input.candidateProfile.englishSpeakingLevel,
    teamLanguagePreference: input.candidateProfile.teamLanguagePreference,
    minimumAcceptableMonthlySalaryUsd: input.candidateProfile.minimumMonthlySalaryUsd,
    preferredTargetMonthlySalaryUsd: input.candidateProfile.preferredMaxMonthlySalaryUsd,
    salaryPreferenceNote:
      'Higher salaries above preferredTargetMonthlySalaryUsd are welcome and advantageous; never penalize higher salary.',
    englishEvaluationNote:
      'Reading documentation and written communication are fully comfortable. Conversational spoken English is developing. Evaluate technical skills and Middle seniority independently of English. Do not reject or assign low_priority solely due to English.'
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
      hiringCountryEvidence: assessHiringLocation(input.job, input.candidateProfile.locationCountry),
      workFormatHint: input.job.workFormatHint,
      employmentTypeHint: input.job.employmentTypeHint,
      salaryTextHint: input.job.salaryTextHint,
      description: truncatedDescription
    }
  });
}
