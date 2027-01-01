// tests/sourceBoundaries.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ArbeitnowSourceAdapter } from '../src/providers/sources/arbeitnowSource.js';
import { RemotiveSourceAdapter } from '../src/providers/sources/remotiveSource.js';
import { JobicySourceAdapter } from '../src/providers/sources/jobicySource.js';
import { HimalayasSourceAdapter } from '../src/providers/sources/himalayasSource.js';
import { GreenhouseSourceAdapter } from '../src/providers/sources/greenhouseSource.js';
import { LeverSourceAdapter } from '../src/providers/sources/leverSource.js';
import { RemoteOkSourceAdapter } from '../src/providers/sources/remoteOkSource.js';
import { DjinniRssSourceAdapter } from '../src/providers/sources/djinniRssSource.js';
import { DouRssSourceAdapter } from '../src/providers/sources/douRssSource.js';
import { fetchTextWithTimeout } from '../src/providers/sources/httpFetchHelper.js';
import { buildConfiguredSources } from '../src/jobs/runCollector.js';
import { parseRssFeedXml } from '../src/core/rssParser.js';
import { cleanHtmlToPlainText, decodeHtmlEntities } from '../src/utils/htmlCleaner.js';

const url = 'https://fixture.test/job';
const content = (v: unknown) => async () => Response.json(v);
const types = [undefined, 'Part time', 'Contract', 'Freelance', 'Full time'];
const expected = ['unknown', 'part_time', 'contract', 'freelance', 'full_time'];
describe('source contracts and partial payloads', () => {
  it('fails malformed upstream shapes rather than reporting a successful empty run', async () => {
    const args = {
      fetchFn: content(2),
      boardToken: 'x',
      companyDisplayName: 'X',
      companySlug: 'x'
    };
    for (const C of [
      ArbeitnowSourceAdapter,
      RemotiveSourceAdapter,
      JobicySourceAdapter,
      HimalayasSourceAdapter,
      GreenhouseSourceAdapter,
      LeverSourceAdapter,
      RemoteOkSourceAdapter
    ]) {
      await assert.rejects(new C(args).fetchLatestJobs(), /Unexpected/);
    }
  });
  it('checks configured sources without running them; empty boards never become adapters', () => {
    const base = buildConfiguredSources({});
    const custom = buildConfiguredSources({
      GREENHOUSE_BOARDS: '  A : Acme,,B, :invalid ',
      LEVER_BOARDS: ' L:Lab '
    });
    assert.equal(custom.length, base.length + 3);
    assert.equal(custom.at(-1)?.sourceName, 'Lever (Lab)');
    assert.ok(custom.some((x) => x.sourceName === 'Greenhouse (B)'));
  });
  it('Arbeitnow decodes employment, date, remote flag and missing fields; skips missing URL/title', async () => {
    const data = [
      {},
      { title: 'no url' },
      ...types.map((t, i) => ({
        title: 'X',
        url,
        company_name: i % 2 ? ' ' : undefined,
        location: i % 2 ? ' ' : undefined,
        created_at: i ? 1 : undefined,
        job_types: t ? [t] : undefined,
        remote: i > 0
      }))
    ];
    const r = await new ArbeitnowSourceAdapter({
      apiUrl: url,
      fetchFn: content({ data })
    }).fetchLatestJobs();
    assert.deepEqual(
      r.map((x) => x.employmentTypeHint),
      ['unknown', 'part_time', 'contract', 'contract', 'full_time']
    );
    assert.equal(r[0]!.company, 'Unknown');
    assert.equal(r[0]!.workFormatHint, 'unknown');
    assert.equal(r[1]!.publishedAt, '1970-01-01T00:00:01.000Z');
  });
  it('Remotive handles all employment types, omitted and whitespace salaries', async () => {
    const jobs = [
      {},
      { title: 'X' },
      ...types.map((t, i) => ({
        title: 'X',
        url,
        job_type: t,
        company_name: i ? ' ' : undefined,
        candidate_required_location: i ? ' ' : undefined,
        salary: i === 0 ? ' ' : i === 1 ? ' 500 ' : undefined
      }))
    ];
    const r = await new RemotiveSourceAdapter({
      apiUrl: url,
      fetchFn: content({ jobs })
    }).fetchLatestJobs();
    assert.deepEqual(
      r.map((x) => x.employmentTypeHint),
      expected
    );
    assert.equal(r[0]!.salaryTextHint, null);
    assert.equal(r[1]!.salaryTextHint, '500');
    assert.equal(r[2]!.originalUrl, url);
  });
  it('Himalayas separates no salary, both bounds and one bound and resolves application/guid and location', async () => {
    const jobs = [
      {},
      { title: 'missing link' },
      ...types.map((t, i) => ({
        title: 'X',
        employmentType: t,
        companyName: i ? ' ' : undefined,
        applicationLink: i ? url : undefined,
        guid: i ? undefined : url,
        minSalary: i === 1 ? 20 : i === 3 ? 10 : null,
        maxSalary: i === 2 ? 30 : i === 3 ? 50 : null,
        locationRestrictions: i === 1 ? [] : i === 3 ? ['UA', 'PL'] : undefined,
        pubDate: i === 1 ? 2 : undefined,
        excerpt: i ? 'excerpt' : undefined
      }))
    ];
    const r = await new HimalayasSourceAdapter({
      apiUrl: url,
      fetchFn: content({ jobs })
    }).fetchLatestJobs();
    assert.deepEqual(
      r.map((x) => x.employmentTypeHint),
      expected
    );
    assert.deepEqual(
      r.map((x) => x.salaryTextHint),
      [null, '20 USD/year', '30 USD/year', '10-50 USD/year', null]
    );
    assert.equal(r[3]!.location, 'UA, PL');
    assert.equal(r[0]!.location, 'Unknown');
    assert.equal(r[1]!.location, 'Worldwide Remote (no country restrictions)');
  });
  it('Jobicy distinguishes lower/upper limits from absent/invalid amounts and optional geographies', async () => {
    const jobs = [
      {},
      { jobTitle: 'X' },
      ...types.map((t, i) => ({
        jobTitle: 'X',
        url,
        jobType: i === 1 ? [t] : t,
        companyName: i ? ' ' : undefined,
        jobGeo: i ? ' ' : undefined,
        jobExcerpt: i ? 'desc' : undefined,
        annualSalaryMin: [undefined, 100, undefined, '100', -1][i],
        annualSalaryMax: [undefined, undefined, 500, '500', -4][i],
        salaryCurrency: i === 3 ? 'eur' : undefined
      }))
    ];
    const r = await new JobicySourceAdapter({
      apiUrl: url,
      fetchFn: content({ jobs })
    }).fetchLatestJobs();
    assert.deepEqual(
      r.map((x) => x.employmentTypeHint),
      expected
    );
    assert.deepEqual(
      r.map((x) => x.salaryTextHint),
      [null, 'From USD 100 per year', 'Up to USD 500 per year', 'EUR 100 - 500 per year', null]
    );
    assert.equal(r[1]!.location, 'Remote');
  });
  it('separates Remote OK metadata rows from vacancies and accepts both date/epoch and application URLs', async () => {
    const rows = [
      null,
      5,
      {},
      { position: null },
      { position: 'no url' },
      ...Array.from({ length: 6 }, (_, i) => ({
        position: 'X',
        apply_url: url,
        salary_min: [undefined, 1, undefined, 1, 0, 0][i],
        salary_max: [undefined, undefined, 2, 2, 0, -1][i],
        epoch: [undefined, 1, 'nan', -1][i],
        date: i === 5 ? '2026-01-01' : undefined,
        company: i ? ' ' : undefined,
        location: i ? ' ' : undefined,
        tags: i ? [] : undefined
      }))
    ];
    const r = await new RemoteOkSourceAdapter({
      apiUrl: url,
      fetchFn: content(rows)
    }).fetchLatestJobs();
    assert.deepEqual(
      r.map((x) => x.salaryTextHint),
      [null, 'From $1', 'Up to $2', '$1 - $2', null, null]
    );
    assert.deepEqual(
      r.map((x) => x.publishedAt),
      [null, '1970-01-01T00:00:01.000Z', null, null, null, '2026-01-01']
    );
  });
  it('distinguishes remote/hybrid/onsite ATS postings, preserves employment and prefers explicit plain descriptions', async () => {
    const options = { boardToken: 'acme', companySlug: 'acme', companyDisplayName: 'Acme' };
    const jobs = [
      {},
      { title: 'X' },
      ...['Remote', 'hybrid', 'Bremen', undefined, ' '].map((name) => ({
        absolute_url: url,
        title: 'X',
        location: { name }
      }))
    ];
    const gh = await new GreenhouseSourceAdapter({
      ...options,
      fetchFn: content({ jobs })
    }).fetchLatestJobs();
    assert.deepEqual(
      gh.slice(0, 3).map((x) => x.workFormatHint),
      ['remote', 'hybrid', 'office']
    );
    assert.equal(gh[3]!.location, 'Unknown');
    assert.equal(gh[3]!.workFormatHint, 'unknown');
    const postings = [
      {},
      { text: 'X' },
      ...['remote', 'hybrid', 'on-site', 'onsite', undefined].map((workplaceType, i) => ({
        text: 'X',
        hostedUrl: url,
        workplaceType,
        categories: i < 4 ? { location: i ? ' ' : 'Berlin', commitment: types[i + 1] } : undefined,
        descriptionPlain: i === 0 ? 'text' : ' ',
        description: i > 0 && i < 4 ? '<b>html</b>' : undefined,
        createdAt: i === 1 ? 3 : undefined
      }))
    ];
    const lever = await new LeverSourceAdapter({
      ...options,
      fetchFn: content(postings)
    }).fetchLatestJobs();
    assert.deepEqual(
      lever.map((x) => x.workFormatHint),
      ['remote', 'hybrid', 'office', 'office', 'unknown']
    );
    assert.deepEqual(
      lever.map((x) => x.employmentTypeHint),
      ['part_time', 'contract', 'unknown', 'full_time', 'unknown']
    );
    assert.equal(lever[0]!.rawDescription, 'text');
    assert.equal(lever[1]!.rawDescription, 'html');
  });
  it('handles Atom versus RSS, non-ASCII location, descriptive text and title alone across both Ukrainian feeds', async () => {
    const xml =
      '<feed><entry></entry>' +
      ['гібрид в Одесі', 'офіс', 'remote', 'лист']
        .map(
          (title, i) =>
            '<entry><title>' +
            title +
            '</title><link href="' +
            url +
            '"/><category> Дім </category><category></category><category> </category></entry>'
        )
        .join('') +
      '</feed>';
    assert.deepEqual(parseRssFeedXml(xml)[0]!.categories, ['Дім']);
    assert.deepEqual(parseRssFeedXml('bad'), []);
    for (const C of [DjinniRssSourceAdapter, DouRssSourceAdapter]) {
      const rows = await new C({
        feedUrl: url,
        sourceId: 'sample',
        sourceName: 'Sample',
        fetchFn: async () => new Response(xml)
      }).fetchLatestJobs();
      assert.deepEqual(
        rows.map((x) => x.workFormatHint),
        ['hybrid', 'office', 'remote', 'unknown']
      );
      assert.equal(rows[0]?.location, 'Odesa, Ukraine');
      assert.equal(rows[3]?.company, 'Unknown');
    }
  });
  it('honors upstream deadlines and HTML entities and length limits', async () => {
    const delayed: typeof fetch = async (_url, opts) =>
      new Promise((_resolve, reject) =>
        opts!.signal!.addEventListener('abort', () => reject(Error('deadline')))
      );
    await assert.rejects(fetchTextWithTimeout(url, delayed, 1), /deadline/);
    assert.equal(decodeHtmlEntities('&#x2605; &#9733; &other; &#bad;'), '★ ★ &other; &#bad;');
    assert.equal(cleanHtmlToPlainText('test longer', 4), 'test');
  });
});

it('leaves out-of-range or malformed numeric HTML entities intact and accepts both hex markers', () => {
  assert.equal(
    decodeHtmlEntities('&#X2605; &#x110000; &#99999999; &#BAD;'),
    '★ &#x110000; &#99999999; &#BAD;'
  );
});
