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

export interface ProfileCategoryRule {
  priority: 'A' | 'B' | 'C';
  priorityRank: 1 | 2 | 3;
  label: string;
  titleKeywords: readonly string[];
  bodyKeywords: readonly string[];
}

export interface ProfilePreFilterRules {
  hardRejectionPatterns: ReadonlyArray<{ pattern: RegExp; reason: string }>;
  categoryRules: readonly ProfileCategoryRule[];
  techBonusKeywords: readonly string[];
  nonDevRolePattern?: RegExp;
  devTitleSignalPattern?: RegExp;
}

export interface UserProfileConfig {
  userId: string;
  displayName: string;
  portfolioUrl?: string;
  candidateProfile: CandidateProfile;
  aiPromptDirectives?: string;
  preFilterRules?: ProfilePreFilterRules;
}

export const OLEG_CANDIDATE_PROFILE: CandidateProfile = Object.freeze({
  locationCity: 'Kharkiv',
  locationCountry: 'Ukraine',
  experienceYears: 10,
  primaryTechnologies: Object.freeze([
    'ZBrush',
    'Autodesk Maya',
    '3ds Max',
    'Substance 3D Painter',
    'Mari',
    'Marvelous Designer',
    'Arnold',
    'V-Ray',
    'Corona Renderer',
    'Adobe Photoshop'
  ]),
  secondarySkills: Object.freeze([
    'Character Modeling',
    'Organic Modeling',
    'Creature Modeling',
    'High-Poly Modeling',
    'Anatomy',
    'Texturing',
    'Shading',
    'Look Development',
    'Lighting',
    'Rendering',
    'Cinematic Asset Production',
    'Hard-Surface Modeling'
  ]),
  englishComprehensionLevel: 'A2-B1. Reject roles requiring fluent, native, advanced, or C1+ English',
  englishSpeakingLevel: 'Simple written English (A2-B1). Cover letters must be short, simple, and never mention citizenship, passports, or country of residence',
  teamLanguagePreference: 'International studios and production companies; remote preferred',
  minimumMonthlySalaryUsd: 1500,
  preferredMaxMonthlySalaryUsd: 5000,
  acceptableEmploymentFormats: Object.freeze([
    'full_time',
    'contract',
    'freelance'
  ] as const),
  preferredOfficeOrHybridCity: 'Remote'
});

export const OLEG_PREFILTER_RULES: ProfilePreFilterRules = Object.freeze({
  hardRejectionPatterns: Object.freeze([
    {
      pattern: /\b(stylized|cartoon|anime|mobile game|casual game|hypercasual|environment artist|motion design|motion designer|archviz|architectural visualization)\b/i,
      reason: 'Excluded 3D specialization (Stylized, Mobile, Casual, Environment, Motion Design, or ArchViz)'
    },
    {
      pattern: /\b(us citizens? only|u\.s\. citizens? only|security clearance required|top secret clearance|w2 only|no corp-to-corp)\b/i,
      reason: 'Explicit US citizenship, clearance, or W2 restriction'
    },
    {
      pattern: /\b(fluent english|native english|c1\+? english|advanced english)\b/i,
      reason: 'Requires fluent/native/C1+ English (candidate level is A2-B1)'
    }
  ]),
  categoryRules: Object.freeze([
    {
      priority: 'A' as const,
      priorityRank: 1 as const,
      label: '3D Character / Creature Artist (Realism / Cinematic / High-Poly)',
      titleKeywords: [
        'character artist',
        'creature artist',
        '3d character',
        'organic modeler',
        'digital sculptor',
        'zbrush',
        'cinematic artist',
        'lookdev',
        'look dev'
      ],
      bodyKeywords: [
        'realistic character',
        'creature',
        'monster',
        'anatomy',
        'sculpting',
        'high-poly',
        'high poly',
        'cinematic',
        'zbrush',
        'mari',
        'marvelous designer',
        'organic modeling'
      ]
    },
    {
      priority: 'B' as const,
      priorityRank: 2 as const,
      label: '3D Props / Hard-Surface Artist (Photorealism / Cinematic)',
      titleKeywords: [
        '3d artist',
        'prop artist',
        'props artist',
        'hard-surface',
        'hard surface',
        'asset artist',
        'look development'
      ],
      bodyKeywords: [
        'photorealism',
        'photorealistic',
        'cinematic',
        'maya',
        '3ds max',
        'substance painter',
        'arnold',
        'v-ray',
        'corona'
      ]
    },
    {
      priority: 'C' as const,
      priorityRank: 3 as const,
      label: 'General 3D Modeling / Texturing / Shading',
      titleKeywords: [
        '3d modeler',
        'texture artist',
        'shading artist',
        'lighting artist'
      ],
      bodyKeywords: [
        '3d modeling',
        'texturing',
        'shading',
        'rendering'
      ]
    }
  ]),
  techBonusKeywords: Object.freeze([
    'zbrush',
    'maya',
    '3ds max',
    'substance',
    'mari',
    'marvelous designer',
    'arnold',
    'v-ray',
    'corona',
    'photoshop',
    'character',
    'creature',
    'high-poly',
    'anatomy'
  ])
});

const PRIMARY_USER_PROFILE: UserProfileConfig = {
  userId: 'primary',
  displayName: 'Primary Candidate',
  candidateProfile: CORE_CANDIDATE_PROFILE
};

export const USER_PROFILES: Readonly<Record<string, UserProfileConfig>> = Object.freeze({
  primary: PRIMARY_USER_PROFILE,
  oleg: {
    userId: 'oleg',
    displayName: 'Oleg Monastyrny',
    portfolioUrl: 'https://kotesadko.artstation.com',
    candidateProfile: OLEG_CANDIDATE_PROFILE,
    preFilterRules: OLEG_PREFILTER_RULES,
    aiPromptDirectives: [
      'Candidate is Oleg Monastyrny, 3D Character / Creature Artist (Realism / Cinematic / High-Poly).',
      'Portfolio: https://kotesadko.artstation.com.',
      'HIGHEST PRIORITY: Realistic Characters, Creatures/Monsters, Anatomy/Sculpting, Cinematic/High-Poly, Organic Modeling.',
      'MEDIUM PRIORITY: Props and Hard-Surface ONLY in photorealism/cinematic context (reject stylized props).',
      'STRICTLY REJECT: Stylized/Cartoon/Anime characters, Mobile/Casual games, Environment Artist, Motion Design, ArchViz.',
      'ENGLISH: A2-B1. Reject if fluent/native/advanced/C1+ English is required.',
      'CITIZENSHIP/LOCATION: Remote preferred. Reject if EU/US work permit is required without relocation. NEVER mention citizenship, passports, Ukraine, or Russia in cover letters.',
      'SALARY: Minimum $1,500 USD/month. If not specified, do not reject (mark unknown).'
    ].join('\n')
  }
});

export function getUserProfileConfig(userId?: string): UserProfileConfig {
  if (userId && USER_PROFILES[userId]) {
    return USER_PROFILES[userId];
  }
  return PRIMARY_USER_PROFILE;
}
