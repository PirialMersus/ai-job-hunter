import type { CandidateProfile, StructuredJobAnalysis } from '../domain/types.js';

export interface CoverLetterAiCompleter {
  generateText(systemPrompt: string, userPrompt: string): Promise<string>;
}

function buildEvidenceBasedFallbackDraft(
  analysis: StructuredJobAnalysis,
  profile: CandidateProfile
): string {
  const matchedTechnologies = analysis.requiredTechnologies.filter((tech) =>
    profile.primaryTechnologies.some(
      (candidateTech) => candidateTech.toLowerCase() === tech.toLowerCase()
    )
  );

  const highlightedTechs =
    matchedTechnologies.length > 0
      ? matchedTechnologies.slice(0, 5).join(', ')
      : profile.primaryTechnologies.slice(0, 4).join(', ');

  return [
    `Hello ${analysis.company} team,`,
    '',
    `I am applying for the ${analysis.jobTitle} position. I have ${profile.experienceYears} years of commercial frontend development experience based in ${profile.locationCity}, ${profile.locationCountry}, working with ${highlightedTechs}, REST APIs, and responsive UI development.`,
    '',
    'I would be glad to share my portfolio and discuss how my experience can contribute to your team.',
    '',
    'Best regards'
  ].join('\n');
}

export async function generateCoverLetterDraft(
  analysis: StructuredJobAnalysis,
  profile: CandidateProfile,
  aiCompleter?: CoverLetterAiCompleter
): Promise<string> {
  if (!aiCompleter) {
    return buildEvidenceBasedFallbackDraft(analysis, profile);
  }

  const systemPrompt = [
    'Write a short, natural, honest cover letter (120-170 words) for a job application.',
    'Use ONLY technologies and experience present in the candidate profile.',
    'NEVER invent experience, years, frameworks, or achievements.',
    'Do not use generic buzzwords or exaggerated claims.',
    'Match the language of the vacancy (English by default, or Russian/Ukrainian if the vacancy is clearly in Russian/Ukrainian).'
  ].join('\n');

  const userPrompt = JSON.stringify({
    candidateProfile: {
      location: `${profile.locationCity}, ${profile.locationCountry}`,
      experienceYears: profile.experienceYears,
      primaryTechnologies: profile.primaryTechnologies,
      secondarySkills: profile.secondarySkills,
      englishLevel: `${profile.englishComprehensionLevel}; ${profile.englishSpeakingLevel}`
    },
    vacancy: {
      jobTitle: analysis.jobTitle,
      company: analysis.company,
      requiredTechnologies: analysis.requiredTechnologies,
      requiredExperience: analysis.requiredExperience,
      whyMatches: analysis.whyMatches,
      criticalSkillGaps: analysis.criticalSkillGaps
    }
  });

  try {
    const generated = (await aiCompleter.generateText(systemPrompt, userPrompt)).trim();
    return generated.length > 30 ? generated : buildEvidenceBasedFallbackDraft(analysis, profile);
  } catch {
    return buildEvidenceBasedFallbackDraft(analysis, profile);
  }
}
