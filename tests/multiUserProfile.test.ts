import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getUserProfileConfig, OLEG_PREFILTER_RULES } from '../src/domain/candidateProfile.js';
import { evaluateVacancyPreFilter } from '../src/core/preFilter.js';
import type { RawDiscoveredJob } from '../src/domain/types.js';

function makeJob(overrides: Partial<RawDiscoveredJob>): RawDiscoveredJob {
  return {
    sourceId: 'artstation',
    sourceName: 'ArtStation Jobs',
    externalId: 'job-1',
    originalUrl: 'https://www.artstation.com/jobs/1',
    title: '3D Character Artist',
    company: 'Cinematic Studio',
    rawDescription: 'Realistic character sculpting in ZBrush, Maya, Mari, Arnold.',
    location: 'Remote',
    workFormatHint: 'remote',
    employmentTypeHint: 'full_time',
    salaryTextHint: null,
    publishedAt: null,
    ...overrides
  };
}

describe('Multi-user profile and Oleg 3D Character Artist preFilter', () => {
  it('returns primary and oleg profiles from registry', () => {
    const primary = getUserProfileConfig('primary');
    const oleg = getUserProfileConfig('oleg');

    assert.equal(primary.userId, 'primary');
    assert.equal(oleg.userId, 'oleg');
    assert.equal(oleg.portfolioUrl, 'https://kotesadko.artstation.com');
  });

  it('accepts realistic 3D Character Artist roles as Priority A for Oleg', () => {
    const decision = evaluateVacancyPreFilter(
      makeJob({
        title: 'Senior 3D Character Artist (Realistic)',
        rawDescription: 'Looking for realistic character and creature sculpting in ZBrush, Maya, Substance Painter.'
      }),
      [],
      OLEG_PREFILTER_RULES
    );

    assert.equal(decision.accepted, true);
    assert.equal(decision.priority, 'A');
  });

  it('rejects stylized, mobile, and ArchViz roles for Oleg', () => {
    const stylized = evaluateVacancyPreFilter(
      makeJob({
        title: '3D Character Artist (Stylized)',
        rawDescription: 'Stylized cartoon characters for mobile game.'
      }),
      [],
      OLEG_PREFILTER_RULES
    );
    const archviz = evaluateVacancyPreFilter(
      makeJob({
        title: '3D ArchViz Artist',
        rawDescription: 'Architectural visualization in 3ds Max and Corona.'
      }),
      [],
      OLEG_PREFILTER_RULES
    );

    assert.equal(stylized.accepted, false);
    assert.equal(archviz.accepted, false);
  });
});
