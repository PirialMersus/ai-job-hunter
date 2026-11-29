import type { CandidateProfile } from './types.js';

export const CORE_CANDIDATE_PROFILE: CandidateProfile = Object.freeze({
  locationCity: 'Odesa',
  locationCountry: 'Ukraine',
  experienceYears: 3,
  primaryTechnologies: Object.freeze([
    'TypeScript',
    'JavaScript',
    'React',
    'Next.js',
    'HTML',
    'CSS',
    'REST APIs',
    'Git',
    'Material UI',
    'Responsive development'
  ]),
  secondarySkills: Object.freeze([
    'Manual QA',
    'Technical Support',
    'CMS Administration',
    'Web Operations',
    'Content Operations',
    'AI Response Evaluation',
    'Data Annotation',
    'Basic Automation'
  ]),
  englishComprehensionLevel: 'Good understanding of spoken and written English',
  englishSpeakingLevel: 'Not fluent in spoken English (comfortable with written/technical communication and reading documentation)',
  teamLanguagePreference: 'Russian-speaking teams preferred when available, not mandatory',
  minimumMonthlySalaryUsd: 650,
  preferredMaxMonthlySalaryUsd: 2000,
  acceptableEmploymentFormats: Object.freeze([
    'full_time',
    'part_time',
    'contract',
    'freelance'
  ] as const),
  preferredOfficeOrHybridCity: 'Odesa'
});
