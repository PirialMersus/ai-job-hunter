export function createValidAiJsonString(): string {
  return JSON.stringify({
    workFormat: 'remote',
    employmentType: 'full_time',
    salaryMin: 1500,
    salaryMax: 2000,
    salaryCurrency: 'USD',
    salaryPeriod: 'monthly',
    salaryGrossOrNet: 'unknown',
    salaryTransparency: 'disclosed',
    salaryEstimated: false,
    salaryConfidence: 'high',
    salaryEstimationNote: null,
    ukraineEligible: 'eligible',
    ukraineEligibilityEvidence: 'Vacancy explicitly states Remote from Ukraine.',
    requiredTechnologies: ['React', 'TypeScript', 'Next.js'],
    requiredExperience: '2-3 years',
    englishRequirements: 'Intermediate reading/writing',
    skillsMatchScore: 90,
    hireabilityScore: 84,
    hireabilityExplanation: '3 years of React/TypeScript experience matches the role.',
    criticalSkillGaps: [
      {
        skill: 'GraphQL',
        severity: 'nice_to_have',
        note: 'Mentioned as a plus'
      }
    ],
    jobQualityScore: 76,
    jobQualityEvidence: {
      verifiedFacts: ['Salary range $1500-$2000 disclosed'],
      indirectSignals: ['Clear core stack listed'],
      unknownAreas: ['Interview stages not described']
    },
    workLifeBalanceScore: 65,
    workLifeBalanceEvidence: {
      verifiedFacts: [],
      indirectSignals: [],
      unknownAreas: ['Working hours and overtime policy not mentioned']
    },
    whyMatches: ['Exact stack match: React, TypeScript, Next.js'],
    whyHireable: ['3 years frontend experience fits Middle level'],
    shortcomingsAndGaps: ['Interview process not specified'],
    redFlags: [],
    unknownsAndCaveats: ['Gross vs net salary not specified'],
    overallRecommendation: 'strong_match',
    recommendationSummary: 'Strong match for stack, salary, and Ukraine remote eligibility.'
  });
}
