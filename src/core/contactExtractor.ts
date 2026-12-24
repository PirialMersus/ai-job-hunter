import type { PublicContacts } from '../domain/types.js';

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const URL_PATTERN = /https?:\/\/[^\s<>"')\]]+/gi;
const RECRUITER_LABEL_PATTERN = /(?:recruiter|hr\s*manager|talent\s*acquisition|hiring\s*manager|contact\s*person|контакт)\s*[:\-]\s*([A-ZА-ЯЁІЇЄ][a-zа-яёіїє'-]+(?:\s+[A-ZА-ЯЁІЇЄ][a-zа-яёіїє'-]+){0,2})/gi;

const IGNORED_EMAIL_PREFIXES = ['noreply@', 'no-reply@', 'donotreply@', 'do-not-reply@'];
const IGNORED_EMAIL_DOMAINS = ['example.com', 'sentry.io', 'wixpress.com'];

function isPublicEmployerEmail(email: string): boolean {
  const lower = email.toLowerCase();
  if (IGNORED_EMAIL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  const domain = lower.slice(lower.indexOf('@') + 1);
  return !IGNORED_EMAIL_DOMAINS.includes(domain);
}

function isRelevantContactOrCareerUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes('t.me/') ||
    lower.includes('telegram.me/') ||
    lower.includes('linkedin.com/in/') ||
    lower.includes('linkedin.com/company/') ||
    lower.includes('/careers') ||
    lower.includes('/jobs') ||
    lower.includes('/contact')
  );
}

function stripTrailingUrlPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/, '');
}

export function extractPublicContactsFromVacancy(
  rawTextOrHtml: string,
  officialVacancyUrl: string
): PublicContacts {
  const emailMatches = rawTextOrHtml.match(EMAIL_PATTERN) ?? [];
  const contactEmails = Array.from(
    new Set(emailMatches.map((item) => item.toLowerCase()).filter(isPublicEmployerEmail))
  );

  const urlMatches = rawTextOrHtml.match(URL_PATTERN) ?? [];
  const cleanedUrls = urlMatches.map(stripTrailingUrlPunctuation);
  const publicContactLinks = Array.from(
    new Set(cleanedUrls.filter(isRelevantContactOrCareerUrl))
  );

  const careerPageUrl =
    publicContactLinks.find((link) => {
      const lower = link.toLowerCase();
      return lower.includes('/careers') || lower.includes('/jobs');
    }) ?? (officialVacancyUrl.trim().length > 0 ? officialVacancyUrl.trim() : null);

  const recruiterNamesSet = new Set<string>();
  let recruiterMatch: RegExpExecArray | null = RECRUITER_LABEL_PATTERN.exec(rawTextOrHtml);
  while (recruiterMatch !== null) {
    const candidateName = recruiterMatch[1]?.trim();
    if (candidateName && candidateName.length >= 2) {
      recruiterNamesSet.add(candidateName);
    }
    recruiterMatch = RECRUITER_LABEL_PATTERN.exec(rawTextOrHtml);
  }
  RECRUITER_LABEL_PATTERN.lastIndex = 0;

  return {
    careerPageUrl,
    recruiterNames: Array.from(recruiterNamesSet),
    contactEmails,
    publicContactLinks
  };
}
