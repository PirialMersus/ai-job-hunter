import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeJobDedupeHash,
  normalizeCompanyName,
  normalizeJobUrl
} from '../src/core/deduplicator.js';

describe('deduplicator', () => {
  it('strips tracking parameters and sorts remaining query parameters', () => {
    const rawUrl =
      'HTTPS://Example.COM/jobs/123/?utm_source=linkedin&b=2&utm_medium=cpc&a=1#apply';
    const normalized = normalizeJobUrl(rawUrl);

    assert.equal(normalized, 'https://example.com/jobs/123?a=1&b=2');
  });

  it('normalizes company legal suffixes consistently', () => {
    assert.equal(normalizeCompanyName('Acme Software, Inc.'), 'acme software');
    assert.equal(normalizeCompanyName('Acme Software LLC'), 'acme software');
  });

  it('produces identical dedupe hash across different boards for same company and title', () => {
    const hashFromGreenhouse = computeJobDedupeHash(
      'Acme Corp.',
      'Middle Frontend Developer (React)',
      'https://boards.greenhouse.io/acme/jobs/111'
    );
    const hashFromArbeitnow = computeJobDedupeHash(
      'Acme',
      'Middle Frontend Developer React',
      'https://www.arbeitnow.com/view/acme-middle-frontend'
    );

    assert.equal(hashFromGreenhouse, hashFromArbeitnow);
    assert.equal(hashFromGreenhouse.length, 32);
  });

  it('falls back to canonical URL when company is unknown', () => {
    const firstHash = computeJobDedupeHash(
      'Unknown',
      'Frontend Developer',
      'https://example.com/job/42?utm_source=rss'
    );
    const secondHash = computeJobDedupeHash(
      'Unknown',
      'Frontend Developer',
      'https://example.com/job/42'
    );

    assert.equal(firstHash, secondHash);
  });
});
