import { normalizeCompanyName, normalizeJobTitle } from './deduplicator.js';
import type { ProfilePreFilterRules } from '../domain/candidateProfile.js';
import type {
  JobPriority,
  PreFilterDecision,
  PriorityRank,
  RawDiscoveredJob,
  SuppressedPattern
} from '../domain/types.js';

interface CategoryMatcherRule {
  priority: JobPriority;
  priorityRank: PriorityRank;
  label: string;
  titleKeywords: readonly string[];
  bodyKeywords: readonly string[];
}

const NON_DEV_ROLE_PATTERN = /\b(language expert|language specialist|linguistic|translator|interpreter|ai trainer|data annotator|data annotation|content manager|social & content|social media manager|community manager|copywriter|seo specialist|recruiter|talent acquisition|sales representative|account executive)\b/i;

const DEV_TITLE_SIGNAL_PATTERN = /\b(frontend|front-end|front end|react|next\.js|nextjs|typescript|javascript|web developer|web development|ui engineer|ui developer|software engineer|full-stack|fullstack)\b/i;

const HARD_REJECTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(cold calling|telemarketing|outbound sales|call center agent|call-center agent)\b/i,
    reason: 'Call-center or cold-calling sales role'
  },
  {
    pattern: /\b(us citizens? only|u\.s\. citizens? only|security clearance required|top secret clearance|w2 only|no corp-to-corp)\b/i,
    reason: 'Explicit US citizenship, clearance, or W2 restriction'
  }
];

const CATEGORY_MATCHER_RULES: readonly CategoryMatcherRule[] = [
  {
    priority: 'A',
    priorityRank: 1,
    label: 'Frontend / React / TypeScript / Next.js',
    titleKeywords: [
      'frontend',
      'front-end',
      'front end',
      'react',
      'next.js',
      'nextjs',
      'typescript',
      'ui engineer',
      'ui developer',
      'web developer',
      'javascript developer'
    ],
    bodyKeywords: ['react', 'next.js', 'nextjs', 'typescript', 'material ui', 'mui', 'html', 'css']
  },
  {
    priority: 'B',
    priorityRank: 2,
    label: 'QA / Technical Support / CMS / Web Ops / Junior Automation',
    titleKeywords: [
      'qa',
      'quality assurance',
      'manual tester',
      'software tester',
      'technical support',
      'tech support',
      'support engineer',
      'cms',
      'website administrator',
      'web administrator',
      'webmaster',
      'web operations',
      'web ops',
      'junior automation',
      'qa automation'
    ],
    bodyKeywords: ['manual testing', 'test cases', 'bug tracking', 'wordpress', 'webflow', 'shopify', 'zendesk', 'jira']
  },
  {
    priority: 'C',
    priorityRank: 3,
    label: 'AI Evaluation / Data Quality / Content & Digital Operations',
    titleKeywords: [
      'ai evaluator',
      'ai trainer',
      'ai response',
      'ai data',
      'data annotation',
      'data annotator',
      'data quality',
      'content manager',
      'content operations',
      'digital operations',
      'llm evaluator'
    ],
    bodyKeywords: ['ai evaluation', 'rlhf', 'annotation', 'rubrics', 'prompt evaluation', 'content operations']
  }
];

const CANDIDATE_TECH_BONUS_KEYWORDS: readonly string[] = [
  'typescript',
  'javascript',
  'react',
  'next.js',
  'nextjs',
  'material ui',
  'mui',
  'rest api',
  'git',
  'html',
  'css',
  'responsive'
];

const ODESA_LOCATION_PATTERN = /(?<![\p{L}\p{N}])(odesa|odessa|одеса|одесса|одесі|одессе)(?![\p{L}\p{N}])/iu;
const UKRAINE_OR_GLOBAL_REMOTE_PATTERN = /(?<![\p{L}\p{N}])(ukraine|україна|україні|украина|украине|worldwide|global|anywhere|emea|europe)(?![\p{L}\p{N}])/iu;
const REMOTE_WORD_PATTERN = /(?<![\p{L}\p{N}])(remote|віддалено|удаленно|удалённо)(?![\p{L}\p{N}])/iu;
const UNKNOWN_LOCATION_PATTERN = /^(unknown|unspecified|n\/a|none|\s*)$/i;
const DISALLOWED_LOCATION_PATTERN = /\b(united states|u\.s\.a?\.?|usa|us|canada|united kingdom|uk|australia|new zealand|north america|latam|latin america|apac|india|germany|france|spain|italy|netherlands|poland|brazil|mexico|singapore|japan)\b/i;
const EXPLICIT_FOREIGN_ONLY_PATTERN = /\b(united states only|u\.s\. only|us only|usa only|us-based only|canada only|uk only|north america only|must be located in (the )?(us|u\.s\.|usa|united states|canada|uk)|must reside in (the )?(us|u\.s\.|usa|united states|canada|uk))\b/i;

function getDisallowedGeoReason(job: RawDiscoveredJob): string | null {
  const location = job.location.trim();
  const combinedText = `${job.title} ${location} ${job.rawDescription}`;
  const hasAllowedGeoInLocation =
    UKRAINE_OR_GLOBAL_REMOTE_PATTERN.test(location) || ODESA_LOCATION_PATTERN.test(location);
  const hasAllowedGeoAnywhere =
    hasAllowedGeoInLocation || UKRAINE_OR_GLOBAL_REMOTE_PATTERN.test(combinedText);
  const isOfficeOrHybrid = job.workFormatHint === 'office' || job.workFormatHint === 'hybrid';

  if (!hasAllowedGeoInLocation && EXPLICIT_FOREIGN_ONLY_PATTERN.test(combinedText)) {
    return 'Explicitly restricted to another country/region';
  }

  if (
    !isOfficeOrHybrid &&
    !hasAllowedGeoAnywhere &&
    !UNKNOWN_LOCATION_PATTERN.test(location) &&
    DISALLOWED_LOCATION_PATTERN.test(location)
  ) {
    return `Restricted to location: ${location}`;
  }

  return null;
}

function isMatchedBySuppressedPatterns(
  job: RawDiscoveredJob,
  suppressedPatterns: readonly SuppressedPattern[]
): boolean {
  const normalizedCompany = normalizeCompanyName(job.company);
  const normalizedTitle = normalizeJobTitle(job.title);

  for (const pattern of suppressedPatterns) {
    const companyMatches =
      pattern.companyNormalized === null ||
      pattern.companyNormalized === normalizedCompany;

    if (!companyMatches || pattern.titleKeywords.length === 0) {
      continue;
    }

    const allKeywordsPresent = pattern.titleKeywords.every((keyword) =>
      normalizedTitle.includes(keyword.toLowerCase())
    );

    if (allKeywordsPresent) {
      return true;
    }
  }

  return false;
}

function evaluateLocationAdjustment(job: RawDiscoveredJob): {
  scoreDelta: number;
  reason: string | null;
  restrictionNote: string | null;
} {
  const combinedLocation = `${job.location} ${job.title}`;
  const combinedText = `${combinedLocation} ${job.rawDescription}`;

  if (ODESA_LOCATION_PATTERN.test(combinedText)) {
    return {
      scoreDelta: 14,
      reason: 'Odesa office/hybrid/local priority match',
      restrictionNote: null
    };
  }

  const isRemote = job.workFormatHint === 'remote' || REMOTE_WORD_PATTERN.test(combinedText);

  if (isRemote && UKRAINE_OR_GLOBAL_REMOTE_PATTERN.test(combinedText)) {
    return {
      scoreDelta: 8,
      reason: 'Remote with Ukraine or global eligibility',
      restrictionNote: null
    };
  }

  if (isRemote) {
    return {
      scoreDelta: 4,
      reason: 'Remote role (Ukraine eligibility requires verification)',
      restrictionNote: null
    };
  }

  const isExplicitlyOtherCityOfficeOrHybrid =
    (job.workFormatHint === 'office' || job.workFormatHint === 'hybrid') &&
    !UNKNOWN_LOCATION_PATTERN.test(job.location.trim());

  if (isExplicitlyOtherCityOfficeOrHybrid) {
    return {
      scoreDelta: -20,
      reason: null,
      restrictionNote: `Requires on-site or hybrid presence in ${job.location} (relocation or local presence)`
    };
  }

  return {
    scoreDelta: 0,
    reason: 'Unknown geography retained for additional verification',
    restrictionNote: null
  };
}

export function evaluateVacancyPreFilter(
  job: RawDiscoveredJob,
  suppressedPatterns: readonly SuppressedPattern[] = [],
  profileRules?: ProfilePreFilterRules
): PreFilterDecision {
  const combinedText = `${job.title} ${job.location} ${job.rawDescription}`.toLowerCase();
  const normalizedTitle = job.title.toLowerCase();
  const hardRejectionPatterns = profileRules?.hardRejectionPatterns ?? HARD_REJECTION_PATTERNS;
  const categoryRules = profileRules?.categoryRules ?? CATEGORY_MATCHER_RULES;
  const techBonusKeywords = profileRules?.techBonusKeywords ?? CANDIDATE_TECH_BONUS_KEYWORDS;

  if (isMatchedBySuppressedPatterns(job, suppressedPatterns)) {
    return {
      accepted: false,
      priority: 'C',
      priorityRank: 3,
      matchedCategoryLabel: 'Suppressed',
      prefilterScore: 0,
      matchReasons: [],
      locationRestrictionNote: null,
      rejectionReason: 'Matched user hide_similar suppression rule'
    };
  }

  for (const rule of hardRejectionPatterns) {
    if (rule.pattern.test(combinedText)) {
      return {
        accepted: false,
        priority: 'C',
        priorityRank: 3,
        matchedCategoryLabel: 'Rejected',
        prefilterScore: 0,
        matchReasons: [],
        locationRestrictionNote: null,
        rejectionReason: rule.reason
      };
    }
  }

  const disallowedGeoReason = getDisallowedGeoReason(job);
  if (disallowedGeoReason !== null) {
    return {
      accepted: false,
      priority: 'C',
      priorityRank: 3,
      matchedCategoryLabel: 'Rejected',
      prefilterScore: 0,
      matchReasons: [],
      locationRestrictionNote: null,
      rejectionReason: disallowedGeoReason
    };
  }

  let matchedRule: CategoryMatcherRule | null = null;
  const matchReasons: string[] = [];

  for (const rule of categoryRules) {
    const matchedTitleKeywords = rule.titleKeywords.filter((keyword) =>
      normalizedTitle.includes(keyword)
    );
    if (matchedTitleKeywords.length > 0) {
      matchedRule = rule;
      matchReasons.push(`Title match (${rule.priority}): ${matchedTitleKeywords.join(', ')}`);
      break;
    }
  }

  if (matchedRule === null) {
    for (const rule of categoryRules) {
      const matchedBodyKeywords = rule.bodyKeywords.filter((keyword) =>
        combinedText.includes(keyword)
      );
      if (matchedBodyKeywords.length >= 2) {
        matchedRule = rule;
        matchReasons.push(`Description match (${rule.priority}): ${matchedBodyKeywords.join(', ')}`);
        break;
      }
    }
  }

  if (matchedRule === null) {
    return {
      accepted: false,
      priority: 'C',
      priorityRank: 3,
      matchedCategoryLabel: 'Unmatched',
      prefilterScore: 0,
      matchReasons: [],
      locationRestrictionNote: null,
      rejectionReason: 'No match for Priority A, B, or C job categories'
    };
  }

  const matchedTechCount = techBonusKeywords.filter((tech) =>
    combinedText.includes(tech)
  ).length;

  if (
    profileRules === undefined &&
    NON_DEV_ROLE_PATTERN.test(normalizedTitle) &&
    !DEV_TITLE_SIGNAL_PATTERN.test(normalizedTitle) &&
    matchedTechCount < 2
  ) {
    return {
      accepted: false,
      priority: 'C',
      priorityRank: 3,
      matchedCategoryLabel: 'Rejected',
      prefilterScore: 0,
      matchReasons: [],
      locationRestrictionNote: null,
      rejectionReason: 'Non-technical role without sufficient frontend/dev skills'
    };
  }

  const baseScoreByPriority: Record<JobPriority, number> = {
    A: 60,
    B: 45,
    C: 35
  };

  let prefilterScore = baseScoreByPriority[matchedRule.priority];
  prefilterScore += Math.min(20, matchedTechCount * 4);

  const locationAdjustment = evaluateLocationAdjustment(job);
  prefilterScore += locationAdjustment.scoreDelta;
  if (locationAdjustment.reason !== null) {
    matchReasons.push(locationAdjustment.reason);
  }
  if (locationAdjustment.restrictionNote !== null) {
    matchReasons.push(`Location restriction: ${locationAdjustment.restrictionNote}`);
  }

  if (job.salaryTextHint !== null && job.salaryTextHint.trim().length > 0) {
    prefilterScore += 4;
    matchReasons.push('Salary disclosed');
  }

  return {
    accepted: true,
    priority: matchedRule.priority,
    priorityRank: matchedRule.priorityRank,
    matchedCategoryLabel: matchedRule.label,
    prefilterScore: Math.max(5, Math.min(100, prefilterScore)),
    matchReasons,
    locationRestrictionNote: locationAdjustment.restrictionNote,
    rejectionReason: null
  };
}
