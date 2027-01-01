// src/core/hiringLocation.ts
import type { StructuredJobAnalysis, UkraineEligibility, WorkFormat } from '../domain/types.js';

export interface HiringLocationInput {
  sourceId: string;
  location: string;
  title: string;
  rawDescription: string;
  workFormatHint: WorkFormat;
}

export interface HiringLocationAssessment {
  status: UkraineEligibility | 'conditional';
  evidence: string;
  conflict?: boolean;
}

export const HIMALAYAS_WORLDWIDE = 'Worldwide Remote (no country restrictions)';
const sourceFields: Readonly<Record<string, string>> = {
  'himalayas-remote': 'Himalayas locationRestrictions',
  'remotive-remote': 'Remotive candidate_required_location',
  'jobicy-api': 'Jobicy jobGeo'
};
export const hiringLocationSourceIds = Object.keys(sourceFields);

const isoCodes = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT ' +
  'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
  'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG ' +
  'UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[.’']/g, '').replace(/\s+/g, ' ').trim();
const countryNames = new Map<string, string>();
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
for (const country of isoCodes) {
  countryNames.set(normalize(country), country);
  countryNames.set(normalize(regionNames.of(country)!), country);
}
for (const [alias, country] of Object.entries({
  USA: 'US', 'United States of America': 'US', UK: 'GB', 'Great Britain': 'GB',
  'South Korea': 'KR', 'North Korea': 'KP', Czechia: 'CZ', 'Czech Republic': 'CZ',
  Russia: 'RU', 'Russian Federation': 'RU', Vietnam: 'VN', 'Viet Nam': 'VN',
  'Republic of Moldova': 'MD', 'Україна': 'UA', 'Украина': 'UA'
})) countryNames.set(normalize(alias), country);

export function formatHimalayasLocationRestrictions(value: unknown): string {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    return 'Unknown';
  }
  return value.length === 0 ? HIMALAYAS_WORLDWIDE : value.map(item => item.trim()).join(', ');
}

function parseCountryList(value: string): string[] | null {
  const normalized = normalize(value.replace(/^(?:remote\s*[:\-–—]?\s*)/i, '').replace(/^\(|\)$/g, '').replace(/\s+only$/i, '').replace(/(?:\s+|-)based$/i, ''));
  const direct = countryNames.get(normalized);
  if (direct) return [direct];
  const names = normalized.split(/\s*[,;/|]\s*|\s+(?:and|or)\s+/i);
  const countries = names.map(name => countryNames.get(name));
  return countries.every(country => country !== undefined) ? countries as string[] : null;
}

function explicitCountryLists(job: HiringLocationInput): string[] {
  const lists: string[] = [];
  const locationOnly = job.location.trim().match(/^(?:remote\s*[:\-–—]?\s*)?\(?(.+?)\s+only\)?$/i);
  if (locationOnly && parseCountryList(locationOnly[1]!)) lists.push(locationOnly[1]!);
  const titleOnly = job.title.match(/\((?:remote\s*[:\-–—]?\s*)?([^()]+?)\s+only\)\s*$/i);
  if (titleOnly && parseCountryList(titleOnly[1]!)) lists.push(titleOnly[1]!);
  const description = job.rawDescription.replace(/\bU\.S\.(?:A\.)?/gi, 'US');
  for (const line of description.split(/[\n.!?]+/)) {
    const clause = line.trim().match(/^(?:remote\s*[:\-–—]?\s*)?\(?(.+?)\s+only\)?$/i)
      ?? line.match(/(?:^\s*[-•]?\s*|\b(?:candidates|applicants|you)\s+)must\s+(?:be (?:based|located)|reside|live)\s+in\s+(.+)$/i)
      ?? line.match(/\b(?:we|the company)\s+(?:can\s+)?only\s+hire\s+(?:candidates\s+)?(?:in|from)\s+(.+)$/i)
      ?? line.match(/^\s*(?:eligible|allowed|hiring) countries\s*:\s*(.+)$/i);
    if (clause && parseCountryList(clause[1]!)) lists.push(clause[1]!);
  }
  return lists;
}

function relocationWithSponsorship(description: string): boolean {
  const noSupport = /\b(?:no\s+(?:visa sponsorship|relocation)|(?:visa sponsorship|relocation(?: assistance| support)?)\s+(?:is\s+)?(?:not available|not provided|not offered|unavailable)|(?:do not|don't|cannot|can't)\s+(?:offer|provide)\s+(?:visa sponsorship|relocation))\b/i;
  const positiveRelocation = /\b(?:(?:we\s+)?(?:offer|provide)\s+relocation(?: assistance| support| packages?)?|relocation (?:assistance|support|package)\s+(?:is\s+)?(?:provided|available|offered|included))\b/i;
  const positiveVisa = /\b(?:(?:we\s+)?(?:offer|provide)\s+(?:relocation(?: assistance| support| packages?)?\s+and\s+)?visa sponsorship|visa sponsorship\s+(?:is\s+)?(?:provided|available|offered|included))\b/i;
  return !noSupport.test(description) && positiveRelocation.test(description) && positiveVisa.test(description);
}

export function assessHiringLocation(job: HiringLocationInput, candidateCountry: string): HiringLocationAssessment {
  const profileCountry = countryNames.get(normalize(candidateCountry));
  const unknown: HiringLocationAssessment = { status: 'uncertain', evidence: 'Явное ограничение страны найма не установлено.' };
  if (!profileCountry) return unknown;

  const field = Object.hasOwn(sourceFields, job.sourceId) ? sourceFields[job.sourceId] : undefined;
  const location = job.location.trim();
  const declaredList = field ? parseCountryList(location) : null;
  const explicitLists = explicitCountryLists(job);
  const textLists = explicitLists.map(list => parseCountryList(list)!);
  const textCountries = textLists[0] ?? null;
  const worldwide = job.sourceId === 'himalayas-remote'
    ? location === HIMALAYAS_WORLDWIDE
    : Boolean(field && /^(?:worldwide|global|anywhere|worldwide remote|work from anywhere)$/i.test(location));
  const restrictions = declaredList ?? textCountries;
  if (restrictions) {
    const evidence = declaredList ? field + ': ' + location : 'Явное требование вакансии: ' + explicitLists.join('; ');
    const expected = restrictions.includes(profileCountry);
    if (textLists.some(countries => countries.includes(profileCountry) !== expected) ||
        (worldwide && !expected)) {
      return { status: 'uncertain', conflict: true,
        evidence: 'Противоречивые требования к стране найма: ' + evidence + '; ' + explicitLists.join('; ') };
    }
    if (restrictions.includes(profileCountry)) {
      return { status: 'eligible', evidence: 'Страна кандидата включена в географический список (' + evidence + ').' };
    }
    if (relocationWithSponsorship(job.rawDescription)) {
      return { status: 'conditional', evidence: 'Работа требует присутствия в другой стране (' + evidence + '); необходимо подтвердить возможность переезда и право на работу.' };
    }
    return { status: 'not_eligible', evidence: 'Страна кандидата не входит в разрешённые страны найма (' + evidence + ').' };
  }

  if (worldwide) {
    return { status: 'eligible', evidence: field + ': географических ограничений страны найма нет.' };
  }
  return unknown;
}

export function applyHiringLocationEvidence(
  analysis: StructuredJobAnalysis,
  job: HiringLocationInput,
  candidateCountry: string
): StructuredJobAnalysis {
  const eligibility = assessHiringLocation(job, 'Ukraine');
  const profile = assessHiringLocation(job, candidateCountry);
  let corrected = analysis;
  if (eligibility.status === 'not_eligible') {
    corrected = { ...analysis, ukraineEligible: 'not_eligible', ukraineEligibilityEvidence: eligibility.evidence };
  } else if (eligibility.status === 'eligible' && analysis.ukraineEligible === 'uncertain') {
    corrected = { ...analysis, ukraineEligible: 'eligible', ukraineEligibilityEvidence: eligibility.evidence };
  } else if (eligibility.status === 'conditional' || eligibility.conflict ||
      (hiringLocationSourceIds.includes(job.sourceId) && eligibility.status === 'uncertain' && analysis.ukraineEligible === 'eligible')) {
    corrected = { ...analysis, ukraineEligible: 'uncertain', ukraineEligibilityEvidence: eligibility.evidence };
  }
  if (profile.status === 'not_eligible') {
    return { ...corrected, overallRecommendation: 'reject', recommendationSummary: profile.evidence };
  }
  return corrected;
}
