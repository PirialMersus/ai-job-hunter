import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractPublicContactsFromVacancy } from '../src/core/contactExtractor.js';
import { parseRssFeedXml } from '../src/core/rssParser.js';
import { ArbeitnowSourceAdapter } from '../src/providers/sources/arbeitnowSource.js';
import { DjinniRssSourceAdapter } from '../src/providers/sources/djinniRssSource.js';
import { DouRssSourceAdapter } from '../src/providers/sources/douRssSource.js';
import { GreenhouseSourceAdapter } from '../src/providers/sources/greenhouseSource.js';
import { HimalayasSourceAdapter } from '../src/providers/sources/himalayasSource.js';
import { JobicySourceAdapter } from '../src/providers/sources/jobicySource.js';
import { LeverSourceAdapter } from '../src/providers/sources/leverSource.js';
import { RemoteOkSourceAdapter } from '../src/providers/sources/remoteOkSource.js';
import { RemotiveSourceAdapter } from '../src/providers/sources/remotiveSource.js';
import { cleanHtmlToPlainText } from '../src/utils/htmlCleaner.js';

function createMockFetch(status: number, body: string): typeof fetch {
  return (async () =>
    new Response(body, {
      status,
      headers: { 'Content-Type': 'application/json' }
    })) as typeof fetch;
}

describe('htmlCleaner and contactExtractor', () => {
  it('cleans HTML tags, scripts, and entities into readable plain text', () => {
    const rawHtml =
      '<script>alert(1)</script><p>Hello&nbsp;<strong>React</strong> &amp; TypeScript!</p><ul><li>Remote</li></ul>';
    const plain = cleanHtmlToPlainText(rawHtml);

    assert.equal(plain.includes('alert'), false);
    assert.match(plain, /Hello React & TypeScript!/);
    assert.match(plain, /- Remote/);
  });

  it('extracts only explicitly published employer contacts and ignores noreply emails', () => {
    const text =
      'Recruiter: Olena Kovalenko. Send CV to jobs@acme-dev.com or noreply@acme-dev.com. Telegram: https://t.me/olena_hr and https://acme-dev.com/careers.';
    const contacts = extractPublicContactsFromVacancy(text, 'https://acme-dev.com/jobs/1');

    assert.deepEqual(contacts.contactEmails, ['jobs@acme-dev.com']);
    assert.deepEqual(contacts.recruiterNames, ['Olena Kovalenko']);
    assert.ok(contacts.publicContactLinks.includes('https://t.me/olena_hr'));
    assert.equal(contacts.careerPageUrl, 'https://acme-dev.com/careers');
  });
});

describe('RSS and API source adapters with fixtures', () => {
  it('parses DOU and Djinni RSS feeds accurately', async () => {
    const douXml = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0"><channel>
        <item>
          <title>Middle Frontend Developer (React, TS) в EvoTech</title>
          <link>https://jobs.dou.ua/companies/evotech/vacancies/123/</link>
          <description><![CDATA[<p>Одеса або віддалено. React, TypeScript.</p>]]></description>
          <pubDate>Thu, 26 Nov 2026 10:00:00 +0200</pubDate>
          <guid>dou-123</guid>
        </item>
      </channel></rss>`;

    const djinniXml = `<?xml version="1.0" encoding="utf-8"?>
      <rss version="2.0"><channel>
        <item>
          <title>Frontend Engineer at CloudSoft</title>
          <link>https://djinni.co/jobs/999-frontend/</link>
          <description>Remote Ukraine. Next.js and Material UI.</description>
          <guid>djinni-999</guid>
        </item>
      </channel></rss>`;

    const douJobs = await new DouRssSourceAdapter({
      fetchFn: createMockFetch(200, douXml)
    }).fetchLatestJobs();
    const djinniJobs = await new DjinniRssSourceAdapter({
      fetchFn: createMockFetch(200, djinniXml)
    }).fetchLatestJobs();

    assert.equal(douJobs.length, 1);
    assert.equal(douJobs[0]?.company, 'EvoTech');
    assert.equal(douJobs[0]?.location, 'Odesa, Ukraine');
    assert.equal(djinniJobs.length, 1);
    assert.equal(djinniJobs[0]?.company, 'CloudSoft');
    assert.equal(djinniJobs[0]?.workFormatHint, 'remote');
  });

  it('parses Arbeitnow, Himalayas, Remotive, Greenhouse, and Lever JSON fixtures', async () => {
    const arbeitnowJobs = await new ArbeitnowSourceAdapter({
      fetchFn: createMockFetch(
        200,
        JSON.stringify({
          data: [
            {
              slug: 'fe-1',
              company_name: 'EuroTech',
              title: 'React Developer',
              description: '<p>TypeScript</p>',
              remote: true,
              url: 'https://www.arbeitnow.com/view/fe-1',
              job_types: ['full-time'],
              location: 'Remote',
              created_at: 1795700000
            }
          ]
        })
      )
    }).fetchLatestJobs();

    const himalayasJobs = await new HimalayasSourceAdapter({
      fetchFn: createMockFetch(
        200,
        JSON.stringify({
          jobs: [
            {
              guid: 'him-1',
              title: 'TypeScript Engineer',
              companyName: 'GlobalCo',
              employmentType: 'Full Time',
              minSalary: 1500,
              maxSalary: 2500,
              salaryPeriod: 'month',
              currency: 'USD',
              locationRestrictions: ['Ukraine'],
              description: '<p>Next.js</p>',
              applicationLink: 'https://globalco.example/apply'
            }
          ]
        })
      )
    }).fetchLatestJobs();

    const remotiveJobs = await new RemotiveSourceAdapter({
      fetchFn: createMockFetch(
        200,
        JSON.stringify({
          jobs: [
            {
              id: 55,
              url: 'https://remotive.com/jobs/55',
              title: 'Junior QA Engineer',
              company_name: 'TestLab',
              job_type: 'full_time',
              candidate_required_location: 'Worldwide',
              salary: '$1000/mo',
              description: '<p>Manual testing</p>'
            }
          ]
        })
      )
    }).fetchLatestJobs();

    const greenhouseJobs = await new GreenhouseSourceAdapter({
      boardToken: 'gitlab',
      companyDisplayName: 'GitLab',
      fetchFn: createMockFetch(
        200,
        JSON.stringify({
          jobs: [
            {
              id: 800,
              title: 'Frontend Engineer',
              absolute_url: 'https://job-boards.greenhouse.io/gitlab/jobs/800',
              location: { name: 'Remote, EMEA' },
              content: '<p>Vue / TypeScript</p>'
            }
          ]
        })
      )
    }).fetchLatestJobs();

    const leverJobs = await new LeverSourceAdapter({
      companySlug: 'acme',
      companyDisplayName: 'Acme',
      fetchFn: createMockFetch(
        200,
        JSON.stringify([
          {
            id: 'lev-1',
            text: 'Technical Support Specialist',
            hostedUrl: 'https://jobs.lever.co/acme/lev-1',
            descriptionPlain: 'Technical support via tickets, no cold calls.',
            workplaceType: 'remote',
            categories: { location: 'Europe', commitment: 'Full-time' }
          }
        ])
      )
    }).fetchLatestJobs();

    assert.equal(arbeitnowJobs[0]?.title, 'React Developer');
    assert.equal(himalayasJobs[0]?.salaryTextHint, '1500-2500 USD/month');
    assert.equal(remotiveJobs[0]?.title, 'Junior QA Engineer');
    assert.equal(greenhouseJobs[0]?.company, 'GitLab');
    assert.equal(leverJobs[0]?.workFormatHint, 'remote');

    const remoteOkPayload = JSON.stringify([
      { legal: 'disclaimer' },
      {
        id: 'ro-101',
        position: 'Senior React Developer',
        company: 'RemoteTech',
        location: 'Worldwide',
        tags: ['react', 'typescript', 'next.js'],
        description: '<p>Join our React team</p>',
        salary_min: 70000,
        salary_max: 90000,
        url: 'https://remoteok.com/remote-jobs/101',
        date: '2026-11-28T12:00:00Z'
      }
    ]);
    const remoteOkJobs = await new RemoteOkSourceAdapter({
      fetchFn: createMockFetch(200, remoteOkPayload)
    }).fetchLatestJobs();
    assert.equal(remoteOkJobs.length, 1);
    assert.equal(remoteOkJobs[0]?.title, 'Senior React Developer');
    assert.equal(remoteOkJobs[0]?.company, 'RemoteTech');
    assert.equal(remoteOkJobs[0]?.salaryTextHint, '$70000 - $90000');
    assert.match(remoteOkJobs[0]?.rawDescription ?? '', /Tags: react, typescript, next.js/);

    const jobicyPayload = JSON.stringify({
      jobs: [
        {
          id: 555,
          jobTitle: 'Frontend Engineer (Next.js)',
          companyName: 'JobicyCorp',
          jobGeo: 'Europe, LATAM',
          jobType: 'Full-time',
          pubDate: '2026-11-29T10:00:00Z',
          url: 'https://jobicy.com/jobs/555',
          annualSalaryMin: 80000,
          annualSalaryMax: 100000,
          salaryCurrency: 'EUR',
          jobDescription: '<p>Strong TypeScript and React required.</p>'
        }
      ]
    });
    const jobicyJobs = await new JobicySourceAdapter({
      fetchFn: createMockFetch(200, jobicyPayload)
    }).fetchLatestJobs();
    assert.equal(jobicyJobs.length, 1);
    assert.equal(jobicyJobs[0]?.title, 'Frontend Engineer (Next.js)');
    assert.equal(jobicyJobs[0]?.company, 'JobicyCorp');
    assert.equal(jobicyJobs[0]?.location, 'Europe, LATAM');
    assert.equal(jobicyJobs[0]?.salaryTextHint, 'EUR 80000 - 100000 per year');
    assert.equal(jobicyJobs[0]?.employmentTypeHint, 'full_time');
  });

  it('handles empty, malformed, and HTTP error responses gracefully', async () => {
    assert.deepEqual(parseRssFeedXml('not xml at all'), []);
    assert.deepEqual(parseRssFeedXml('<rss><channel></channel></rss>'), []);

    await assert.rejects(
      () =>
        new ArbeitnowSourceAdapter({
          fetchFn: createMockFetch(403, 'Forbidden')
        }).fetchLatestJobs(),
      /HTTP 403/
    );

    await assert.rejects(
      () =>
        new HimalayasSourceAdapter({
          fetchFn: createMockFetch(200, '{invalid-json')
        }).fetchLatestJobs(),
      /Invalid JSON/
    );

    await assert.rejects(
      () =>
        new RemotiveSourceAdapter({
          fetchFn: createMockFetch(200, '')
        }).fetchLatestJobs(),
      /Empty response body/
    );
  });
});
