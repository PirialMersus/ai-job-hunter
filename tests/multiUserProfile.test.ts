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

  it('rejects US-citizens-only and fluent-English roles for Oleg', () => {
    const usOnly = evaluateVacancyPreFilter(
      makeJob({
        title: '3D Character Artist',
        rawDescription: 'US citizens only. Security clearance required.'
      }),
      [],
      OLEG_PREFILTER_RULES
    );
    const fluent = evaluateVacancyPreFilter(
      makeJob({
        title: '3D Character Artist',
        rawDescription: 'Fluent English is mandatory for this role.'
      }),
      [],
      OLEG_PREFILTER_RULES
    );

    assert.equal(usOnly.accepted, false);
    assert.equal(fluent.accepted, false);
  });
});
