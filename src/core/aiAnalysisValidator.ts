import { errorMessage } from '../utils/request.js';
import type { AiAnalysisInput } from '../domain/interfaces.js';
import type {
  CriticalSkillGap,
  EmploymentType,
  EvidenceAssessment,
  OverallRecommendation,
  SalaryConfidence,
  SalaryGrossOrNet,
  SalaryPeriod,
  SalaryTransparency,
  SkillGapSeverity,
  StructuredJobAnalysis,
  UkraineEligibility,
  WorkFormat
} from '../domain/types.js';

export class AiResponseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiResponseValidationError';
  }
}

const VALID_WORK_FORMATS: readonly WorkFormat[] = ['remote', 'hybrid', 'office', 'unknown'];
const VALID_EMPLOYMENT_TYPES: readonly EmploymentType[] = [
  'full_time',
  'part_time',
  'contract',
  'freelance',
  'unknown'
];
const VALID_SALARY_PERIODS: readonly SalaryPeriod[] = [
  'monthly',
  'yearly',
  'hourly',
  'project',
  'unknown'
];
const VALID_GROSS_OR_NET: readonly SalaryGrossOrNet[] = ['gross', 'net', 'unknown'];
const VALID_SALARY_TRANSPARENCY: readonly SalaryTransparency[] = [
  'disclosed',
  'partial',
  'not_disclosed'
];
const VALID_SALARY_CONFIDENCE: readonly SalaryConfidence[] = ['high', 'medium', 'low', 'none'];
const VALID_UKRAINE_ELIGIBILITY: readonly UkraineEligibility[] = [
  'eligible',
  'not_eligible',
  'uncertain'
];
const VALID_GAP_SEVERITIES: readonly SkillGapSeverity[] = [
  'critical_mismatch',
  'nice_to_have',
  'quick_to_learn'
];
const VALID_RECOMMENDATIONS: readonly OverallRecommendation[] = [
  'strong_match',
  'worth_applying',
  'maybe',
  'low_priority',
  'reject'
];

function stripCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch?.[1]) {
    return fenceMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  if (firstBrace === -1) {
    return trimmed;
  }
  const fromFirstBrace = trimmed.slice(firstBrace);
  const lastBrace = fromFirstBrace.lastIndexOf('}');
  if (lastBrace !== -1) {
    const afterLastBrace = fromFirstBrace.slice(lastBrace + 1).trim();
    const hasJsonSyntaxAfterLastBrace = /["\[\]{}:,]/.test(afterLastBrace);
    if (!hasJsonSyntaxAfterLastBrace) {
      return fromFirstBrace.slice(0, lastBrace + 1).trim();
    }
  }
  return fromFirstBrace.trim();
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AiResponseValidationError(`Expected object for ${label}`);
  }
  return value as Record<string, unknown>;
}

function assertEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fieldName: string
): T {
  if (typeof value === 'string' && allowed.includes(value as T)) {
    return value as T;
  }
  throw new AiResponseValidationError(`Invalid enum value for ${fieldName}: ${String(value)}`);
}

function assertScore(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0 || value > 100) {
    throw new AiResponseValidationError(`Invalid score 0..100 for ${fieldName}: ${String(value)}`);
  }
  return Math.round(value);
}

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AiResponseValidationError(`Missing or empty string for ${fieldName}`);
  }
  return value.trim();
}

function assertStringArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new AiResponseValidationError(`Expected array for ${fieldName}`);
  }
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

function parseEvidenceAssessment(value: unknown, fieldName: string): EvidenceAssessment {
  const record = assertRecord(value, fieldName);
  return {
    verifiedFacts: assertStringArray(record.verifiedFacts, `${fieldName}.verifiedFacts`),
    indirectSignals: assertStringArray(record.indirectSignals, `${fieldName}.indirectSignals`),
    unknownAreas: assertStringArray(record.unknownAreas, `${fieldName}.unknownAreas`)
  };
}

function parseCriticalSkillGaps(value: unknown): CriticalSkillGap[] {
  if (!Array.isArray(value)) {
    throw new AiResponseValidationError('Expected array for criticalSkillGaps');
  }
  return value.map((item, index) => {
    const record = assertRecord(item, `criticalSkillGaps[${index}]`);
    return {
      skill: assertNonEmptyString(record.skill, `criticalSkillGaps[${index}].skill`),
      severity: assertEnum(
        record.severity,
        VALID_GAP_SEVERITIES,
        `criticalSkillGaps[${index}].severity`
      ),
      note: typeof record.note === 'string' ? record.note.trim() : ''
    };
  });
}

function parseOptionalNumber(value: unknown, fieldName: string): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new AiResponseValidationError(`Invalid numeric value for ${fieldName}`);
  }
  return value;
}

function attemptRepairTruncatedJson(jsonString: string): string {
  const trimmed = jsonString.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  let inStringLiteral = false;
  let isEscapedCharacter = false;
  const bracketStack: string[] = [];

  for (let index = 0; index < trimmed.length; index += 1) {
    const character = trimmed[index];
    if (isEscapedCharacter) {
      isEscapedCharacter = false;
      continue;
    }
    if (character === '\\') {
      isEscapedCharacter = true;
      continue;
    }
    if (character === '"') {
      inStringLiteral = !inStringLiteral;
      continue;
    }
    if (!inStringLiteral) {
      if (character === '{' || character === '[') {
        bracketStack.push(character);
      } else if (character === '}') {
        if (bracketStack.length > 0 && bracketStack[bracketStack.length - 1] === '{') {
          bracketStack.pop();
        }
      } else if (character === ']') {
        if (bracketStack.length > 0 && bracketStack[bracketStack.length - 1] === '[') {
          bracketStack.pop();
        }
      }
    }
  }

  let repairedString = trimmed;
  if (inStringLiteral) {
    repairedString += '"';
  }
  repairedString = repairedString.replace(/,\s*$/, '');
  while (bracketStack.length > 0) {
    const openBracket = bracketStack.pop();
    if (openBracket === '{') {
      repairedString += '}';
    } else if (openBracket === '[') {
      repairedString += ']';
    }
  }
  return repairedString;
}

export function parseAndValidateAiAnalysis(
  rawResponseText: string,
  input: AiAnalysisInput,
  providerName: string
): StructuredJobAnalysis {
  const cleanedText = stripCodeFences(rawResponseText);
  let parsed: unknown;

  try {
    parsed = JSON.parse(cleanedText);
  } catch (initialError) {
    const withoutTrailingCommas = cleanedText.replace(/,\s*([}\]])/g, '$1');
    try {
      parsed = JSON.parse(withoutTrailingCommas);
    } catch {
      try {
        const repairedText = attemptRepairTruncatedJson(withoutTrailingCommas);
        parsed = JSON.parse(repairedText);
      } catch {
        const message = errorMessage(initialError);
        throw new AiResponseValidationError(`Malformed JSON from ${providerName}: ${message}`);
      }
    }
  }

  const record = assertRecord(parsed, 'root');

  return {
    jobTitle: input.job.title,
    company: input.job.company,
    originalJobUrl: input.canonicalUrl,
    source: input.job.sourceName,
    dateDiscovered: input.job.publishedAt ?? new Date().toISOString(),
    location: input.job.location,
    workFormat: assertEnum(record.workFormat, VALID_WORK_FORMATS, 'workFormat'),
    employmentType: assertEnum(record.employmentType, VALID_EMPLOYMENT_TYPES, 'employmentType'),
    salaryMin: parseOptionalNumber(record.salaryMin, 'salaryMin'),
    salaryMax: parseOptionalNumber(record.salaryMax, 'salaryMax'),
    salaryCurrency:
      typeof record.salaryCurrency === 'string' && record.salaryCurrency.trim().length > 0
        ? record.salaryCurrency.trim().toUpperCase()
        : null,
    salaryPeriod: assertEnum(record.salaryPeriod, VALID_SALARY_PERIODS, 'salaryPeriod'),
    salaryGrossOrNet: assertEnum(record.salaryGrossOrNet, VALID_GROSS_OR_NET, 'salaryGrossOrNet'),
    salaryTransparency: assertEnum(
      record.salaryTransparency,
      VALID_SALARY_TRANSPARENCY,
      'salaryTransparency'
    ),
    salaryEstimated: Boolean(record.salaryEstimated),
    salaryConfidence: assertEnum(record.salaryConfidence, VALID_SALARY_CONFIDENCE, 'salaryConfidence'),
    salaryEstimationNote:
      typeof record.salaryEstimationNote === 'string' && record.salaryEstimationNote.trim().length > 0
        ? record.salaryEstimationNote.trim()
        : null,
    ukraineEligible: assertEnum(record.ukraineEligible, VALID_UKRAINE_ELIGIBILITY, 'ukraineEligible'),
    ukraineEligibilityEvidence: assertNonEmptyString(
      record.ukraineEligibilityEvidence,
      'ukraineEligibilityEvidence'
    ),
    requiredTechnologies: assertStringArray(record.requiredTechnologies, 'requiredTechnologies'),
    requiredExperience: assertNonEmptyString(record.requiredExperience, 'requiredExperience'),
    englishRequirements: assertNonEmptyString(record.englishRequirements, 'englishRequirements'),
    skillsMatchScore: assertScore(record.skillsMatchScore, 'skillsMatchScore'),
    hireabilityScore: assertScore(record.hireabilityScore, 'hireabilityScore'),
    hireabilityExplanation: assertNonEmptyString(
      record.hireabilityExplanation,
      'hireabilityExplanation'
    ),
    criticalSkillGaps: parseCriticalSkillGaps(record.criticalSkillGaps),
    jobQualityScore: assertScore(record.jobQualityScore, 'jobQualityScore'),
    jobQualityEvidence: parseEvidenceAssessment(record.jobQualityEvidence, 'jobQualityEvidence'),
    workLifeBalanceScore: assertScore(record.workLifeBalanceScore, 'workLifeBalanceScore'),
    workLifeBalanceEvidence: parseEvidenceAssessment(
      record.workLifeBalanceEvidence,
      'workLifeBalanceEvidence'
    ),
    whyMatches: assertStringArray(record.whyMatches, 'whyMatches'),
    whyHireable: assertStringArray(record.whyHireable, 'whyHireable'),
    shortcomingsAndGaps: Array.isArray(record.shortcomingsAndGaps)
      ? assertStringArray(record.shortcomingsAndGaps, 'shortcomingsAndGaps')
      : typeof record.shortcomingsAndGaps === 'string' && record.shortcomingsAndGaps.trim().length > 0
        ? [record.shortcomingsAndGaps.trim()]
        : record.shortcomingsAndGaps === null || record.shortcomingsAndGaps === undefined
          ? []
          : assertStringArray(record.shortcomingsAndGaps, 'shortcomingsAndGaps'),
    redFlags: assertStringArray(record.redFlags, 'redFlags'),
    unknownsAndCaveats: assertStringArray(record.unknownsAndCaveats, 'unknownsAndCaveats'),
    overallRecommendation: assertEnum(
      record.overallRecommendation,
      VALID_RECOMMENDATIONS,
      'overallRecommendation'
    ),
    recommendationSummary: assertNonEmptyString(
      record.recommendationSummary,
      'recommendationSummary'
    ),
    aiProviderUsed: providerName
  };
}
