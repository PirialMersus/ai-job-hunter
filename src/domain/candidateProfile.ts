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
  englishComprehensionLevel: 'Fluent reading of technical documentation and written communication; good comprehension of spoken English',
  englishSpeakingLevel: 'Comfortable with written and chat communication, documentation, pull requests, and async tasks; spoken English is conversational and developing',
  teamLanguagePreference: 'Russian or Ukrainian speaking teams preferred when available, not mandatory; comfortable in international teams with written or async workflow',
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
