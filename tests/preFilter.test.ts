import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateVacancyPreFilter } from '../src/core/preFilter.js';
import type { RawDiscoveredJob, SuppressedPattern } from '../src/domain/types.js';

function createSampleJob(overrides: Partial<RawDiscoveredJob> = {}): RawDiscoveredJob {
  return {
    sourceId: 'src-1',
    sourceName: 'TestSource',
    externalId: 'job-1',
    originalUrl: 'https://example.com/jobs/1',
    title: 'Middle Frontend Developer',
    company: 'TechCorp',
    rawDescription: 'We need React, TypeScript, Next.js, REST API experience. Remote worldwide.',
    location: 'Remote (Ukraine)',
    workFormatHint: 'remote',
    employmentTypeHint: 'full_time',
    salaryTextHint: '$1500 - $2000',
    publishedAt: '2026-11-27T10:00:00Z',
    ...overrides
  };
}

describe('preFilter', () => {
  it('classifies React/TypeScript frontend roles as Priority A', () => {
    const decision = evaluateVacancyPreFilter(createSampleJob());

    assert.equal(decision.accepted, true);
    assert.equal(decision.priority, 'A');
    assert.equal(decision.priorityRank, 1);
    assert.ok(decision.prefilterScore >= 70);
  });

  it('does not auto-reject Senior-titled frontend roles so AI can inspect actual requirements', () => {
    const decision = evaluateVacancyPreFilter(
      createSampleJob({
        title: 'Senior React / TypeScript Engineer',
        rawDescription: '3+ years of React, TypeScript, Material UI, HTML, CSS.'
      })
    );

    assert.equal(decision.accepted, true);
    assert.equal(decision.priority, 'A');
  });

  it('classifies Manual QA and non-call-center Technical Support as Priority B', () => {
    const qaDecision = evaluateVacancyPreFilter(
      createSampleJob({
        title: 'Junior Manual QA Engineer',
        rawDescription: 'Manual testing, test cases, Jira, web applications.'
      })
    );

    assert.equal(qaDecision.accepted, true);
    assert.equal(qaDecision.priority, 'B');
    assert.equal(qaDecision.priorityRank, 2);
  });

  it('classifies AI Evaluator and Data Quality roles as Priority C', () => {
    const aiEvalDecision = evaluateVacancyPreFilter(
      createSampleJob({
        title: 'AI Response Quality Analyst',
        rawDescription: 'Evaluate LLM outputs, data quality, and rubrics. Remote.'
      })
    );

    assert.equal(aiEvalDecision.accepted, true);
    assert.equal(aiEvalDecision.priority, 'C');
    assert.equal(aiEvalDecision.priorityRank, 3);
  });

  it('rejects call-center and US-citizens-only roles', () => {
    const callCenterDecision = evaluateVacancyPreFilter(
      createSampleJob({
        title: 'Technical Support Specialist',
        rawDescription: 'Outbound sales and cold calling in a call center agent role.'
      })
    );
    const usOnlyDecision = evaluateVacancyPreFilter(
      createSampleJob({
        title: 'Frontend Developer',
        rawDescription: 'React and TypeScript. US Citizens only, security clearance required.'
      })
    );

    assert.equal(callCenterDecision.accepted, false);
    assert.equal(usOnlyDecision.accepted, false);
  });

  it('keeps on-site roles outside Odesa with reduced priority and location restriction note', () => {
    const officeLondonDecision = evaluateVacancyPreFilter(
      createSampleJob({
        location: 'London, UK',
        workFormatHint: 'office',
        rawDescription: 'We need React, TypeScript, Next.js experience. On-site in London.'
      })
    );
    const officeOdesaDecision = evaluateVacancyPreFilter(
      createSampleJob({
        location: 'Odesa, Ukraine',
        workFormatHint: 'office'
      })
    );
    const unknownLocationDecision = evaluateVacancyPreFilter(
      createSampleJob({
        location: 'Unknown',
        workFormatHint: 'unknown'
      })
    );

    assert.equal(officeLondonDecision.accepted, true);
    assert.ok(officeLondonDecision.locationRestrictionNote !== null);
    assert.ok(officeLondonDecision.prefilterScore < officeOdesaDecision.prefilterScore);
    assert.equal(officeOdesaDecision.accepted, true);
    assert.equal(officeOdesaDecision.locationRestrictionNote, null);
    assert.equal(unknownLocationDecision.accepted, true);
  });

  it('respects user hide_similar suppression patterns', () => {
    const patterns: SuppressedPattern[] = [
      {
        id: 'pat-1',
        companyNormalized: 'spamcorp',
        titleKeywords: ['frontend', 'unpaid']
      }
    ];

    const decision = evaluateVacancyPreFilter(
      createSampleJob({
        company: 'SpamCorp LLC',
        title: 'Frontend Unpaid Intern'
      }),
      patterns
    );

    assert.equal(decision.accepted, false);
    assert.match(decision.rejectionReason ?? '', /hide_similar/);
  });
});

it('separates explicit foreign restriction, office geography, and unknown geography before scoring',()=>{
  const check=(o:Partial<RawDiscoveredJob>)=>evaluateVacancyPreFilter(createSampleJob({rawDescription:'web role',...o}));
  assert.match(check({sourceId:'himalayas-remote',location:'Canada',workFormatHint:'remote'}).rejectionReason!,/не входит/);
  assert.equal(check({sourceId:'arbeitnow-remote',location:'Canada',workFormatHint:'remote'}).accepted,true);
  assert.match(check({location:'remote',rawDescription:'UK only'}).rejectionReason!,/не входит/);
  assert.ok(check({location:'unspecified',workFormatHint:'hybrid'}).matchReasons.some(s=>s.includes('Unknown geography')));
  assert.equal(check({location:'Kosovo',workFormatHint:'office'}).accepted,true);
  assert.equal(check({title:'Content Manager',rawDescription:'Maintain editorial calendar'}).accepted,false);
  assert.equal(check({title:'Content Manager',rawDescription:'React and TypeScript'}).accepted,true);
  assert.equal(check({title:'React Developer and Content Manager',rawDescription:'Maintain CMS'}).accepted,true);
  assert.equal(evaluateVacancyPreFilter(createSampleJob(),[{id:'a',companyNormalized:null,titleKeywords:[]},{id:'b',companyNormalized:'other',titleKeywords:['frontend']}]).accepted,true);
});
