// tests/hiringLocation.test.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyHiringLocationEvidence, assessHiringLocation, formatHimalayasLocationRestrictions, HIMALAYAS_WORLDWIDE } from '../src/core/hiringLocation.js';
import { evaluateVacancyPreFilter } from '../src/core/preFilter.js';
import { collectJobsFromSources } from '../src/core/jobCollector.js';
import { buildJobAnalysisUserPrompt } from '../src/core/aiPromptBuilder.js';
import { parseAndValidateAiAnalysis } from '../src/core/aiAnalysisValidator.js';
import { AiRouter } from '../src/core/aiRouter.js';
import { CORE_CANDIDATE_PROFILE, OLEG_CANDIDATE_PROFILE, OLEG_PREFILTER_RULES } from '../src/domain/candidateProfile.js';
import { computeJobDedupeHash, computeJobContentHash, normalizeJobUrl } from '../src/core/deduplicator.js';
import type { AiAnalysisInput, AiAnalysisProvider } from '../src/domain/interfaces.js';
import type { RawDiscoveredJob, StructuredJobAnalysis } from '../src/domain/types.js';
import { HimalayasSourceAdapter } from '../src/providers/sources/himalayasSource.js';
import { WorkerInternalApiClient } from '../src/jobs/internalApiClient.js';
import { runCollectorPipeline } from '../src/jobs/runCollector.js';
import { D1JobRepository, DEFAULT_NOTIFICATION_SETTINGS } from '../src/worker/d1Repository.js';
import { createWorkerApp, type WorkerEnv } from '../src/worker/index.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';
import { createValidAiJsonString } from './helpers/aiTestFixtures.js';

const rmaUrl = 'https://himalayas.app/companies/rma-group-company-limited/jobs/graphic-designer-kgm?utm_source=api';
const fixtureJob = (overrides: Partial<RawDiscoveredJob> = {}): RawDiscoveredJob => ({
  sourceId: 'himalayas-remote', sourceName: 'Himalayas API', externalId: 'fixture',
  originalUrl: 'https://himalayas.app/companies/test/jobs/frontend', title: 'Frontend Developer',
  company: 'Fixture Company', rawDescription: 'React TypeScript REST API. Work with a product team.',
  location: 'Cambodia', workFormatHint: 'remote', employmentTypeHint: 'full_time',
  salaryTextHint: null, publishedAt: null, ...overrides
});
const analysisInput = (job: RawDiscoveredJob): AiAnalysisInput => ({
  job, canonicalUrl: normalizeJobUrl(job.originalUrl), priority: 'A', matchedCategoryLabel: 'Frontend',
  candidateProfile: CORE_CANDIDATE_PROFILE, recentFeedbackSummary: null
});
const contacts = { careerPageUrl: null, recruiterNames: [], contactEmails: [], publicContactLinks: [] };
function analyzed(job: RawDiscoveredJob, eligibility: StructuredJobAnalysis['ukraineEligible'] = 'uncertain') {
  const json = JSON.parse(createValidAiJsonString());
  return parseAndValidateAiAnalysis(JSON.stringify({ ...json, ukraineEligible: eligibility,
    ukraineEligibilityEvidence: 'Location unknown in legacy report' }), analysisInput(job), 'mock');
}
function environment() {
  const db = new InMemoryD1Database();
  const env: WorkerEnv = { DB: db, TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_ALLOWED_USER_ID: 'owner',
    OLEG_TELEGRAM_USER_ID: 'oleg-test', TELEGRAM_WEBHOOK_SECRET: 'test', INTERNAL_API_SECRET: 'internal-test' };
  const app = createWorkerApp({ fetchFn: async () => Response.json({ ok: true, result: { message_id: 123 } }) });
  const client = new WorkerInternalApiClient({ baseUrl: 'https://worker.test', internalApiSecret: 'internal-test',
    fetchFn: (input, init) => app.fetch(new Request(input, init), env) });
  const repo = new D1JobRepository(db);
  return { db, env, app, client, repo };
}

describe('deterministic hiring-country eligibility', () => {
  it('reads the public RMA schema and distinguishes countries, worldwide, empty/invalid/missing and time zones', async () => {
    const restrictions = [['Cambodia'], ['Ukraine'], ['Poland','Ukraine'], [], undefined, null, ['Cambodia',null], [''], ['Europe']];
    const items = restrictions.map((restriction, i) => ({
      title: i ? 'Frontend Developer ' + i : 'Graphic Designer (KGM)',
      companyName: i ? 'Fixture' : 'RMA Group Company Limited',
      guid: 'fixture-' + i, applicationLink: i ? 'https://himalayas.app/companies/test/jobs/' + i : rmaUrl,
      description: 'React TypeScript REST API. Mock skills for regression, not employer evidence.',
      locationRestrictions: restriction, timezoneRestrictions: [7], employmentType: 'Full Time'
    }));
    const jobs = await new HimalayasSourceAdapter({fetchFn: async () => Response.json({jobs:items})}).fetchLatestJobs();
    assert.deepEqual(jobs.map(job => job.location), ['Cambodia','Ukraine','Poland, Ukraine',HIMALAYAS_WORLDWIDE,'Unknown','Unknown','Unknown','Unknown','Europe']);
    assert.deepEqual(jobs.map(job => assessHiringLocation(job,'Ukraine').status),
      ['not_eligible','eligible','eligible','eligible','uncertain','uncertain','uncertain','uncertain','uncertain']);
    assert.equal(evaluateVacancyPreFilter(jobs[0]!).accepted,false);
    for (const job of jobs.slice(1)) assert.equal(evaluateVacancyPreFilter(job).accepted,true);
    assert.equal(formatHimalayasLocationRestrictions([' UA ','PL']), 'UA, PL');
    assert.equal(assessHiringLocation(fixtureJob({location:'UA, PL'}),'Ukraine').status,'eligible');
    assert.equal(assessHiringLocation(fixtureJob({location:'Worldwide Remote'}),'Ukraine').status,'uncertain');
  });

  it('uses each profile country, recognizes aliases and refuses to confuse headquarters, city and time zone with a hard country', () => {
    const art = fixtureJob({title:'Character Artist',rawDescription:'ZBrush Maya anatomy sculpting'});
    assert.equal(evaluateVacancyPreFilter(art,[],OLEG_PREFILTER_RULES,OLEG_CANDIDATE_PROFILE.locationCountry).accepted,false);
    assert.equal(evaluateVacancyPreFilter({...art,location:'Ukraine'},[],OLEG_PREFILTER_RULES,OLEG_CANDIDATE_PROFILE.locationCountry).accepted,true);
    assert.equal(evaluateVacancyPreFilter(art,[],OLEG_PREFILTER_RULES,'Cambodia').accepted,true);
    assert.equal(assessHiringLocation(fixtureJob({location:'KH'}),'Cambodia').status,'eligible');
    assert.equal(assessHiringLocation(fixtureJob({location:'US, UK'}),'Ukraine').status,'not_eligible');
    for (const sourceId of ['remotive-remote','jobicy-api']) {
      assert.equal(assessHiringLocation(fixtureJob({sourceId,location:'Vietnam'}),'Ukraine').status,'not_eligible');
      assert.equal(assessHiringLocation(fixtureJob({sourceId,location:'Worldwide'}),'Ukraine').status,'eligible');
    }
    const ordinary = fixtureJob({sourceId:'arbeitnow-remote',location:'London, UK',rawDescription:'Company HQ in London. Work UTC+7 overlap.'});
    assert.equal(assessHiringLocation(ordinary,'Ukraine').status,'uncertain');
    assert.equal(evaluateVacancyPreFilter(ordinary).accepted,true);
    assert.equal(assessHiringLocation({...ordinary,location:'Cambodia'},'Unknown').status,'uncertain');
    assert.equal(assessHiringLocation({...ordinary,location:'Remote (Cambodia only)'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...ordinary,title:'Frontend Developer (Cambodia only)'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...ordinary,rawDescription:'Applicants must reside in Cambodia or Ukraine.'},'Ukraine').status,'eligible');
    assert.equal(assessHiringLocation({...ordinary,rawDescription:'We can only hire in Vietnam.'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...ordinary,rawDescription:'Must be located in Cambodia.'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...ordinary,rawDescription:'U.S. only.'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...ordinary,location:'US-based only'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...ordinary,rawDescription:'Candidates must reside in Vietnam. Eligible countries: Ukraine and Poland.'},'Ukraine').status,'uncertain');
    assert.equal(assessHiringLocation(fixtureJob({location:HIMALAYAS_WORLDWIDE,rawDescription:'Candidates must be based in Cambodia.'}),'Ukraine').status,'uncertain');
    assert.equal(assessHiringLocation({...ordinary,rawDescription:'Eligible countries: Ukraine, Poland'},'Ukraine').status,'eligible');
    assert.equal(assessHiringLocation(fixtureJob({location:'Ukraine',rawDescription:'Candidates must be based in Cambodia.'}),'Ukraine').status,'uncertain');
    assert.equal(assessHiringLocation(fixtureJob({location:'Cambodia, EMEA'}),'Ukraine').status,'uncertain');
  });

  it('retains a documented relocation plus sponsorship option as conditional, not as eligible remotely', () => {
    const job = fixtureJob({rawDescription:'We offer relocation assistance and visa sponsorship. React TypeScript.'});
    assert.equal(assessHiringLocation(job,'Ukraine').status,'conditional');
    assert.equal(evaluateVacancyPreFilter(job).accepted,true);
    assert.ok(evaluateVacancyPreFilter(job).locationRestrictionNote);
    assert.equal(assessHiringLocation({...job,rawDescription:'We offer relocation assistance. Visa sponsorship not available.'},'Ukraine').status,'not_eligible');
    assert.equal(assessHiringLocation({...job,rawDescription:'We offer relocation assistance but do not offer visa sponsorship.'},'Ukraine').status,'not_eligible');
    const corrected = applyHiringLocationEvidence(analyzed(job,'eligible'),job,'Ukraine');
    assert.equal(corrected.ukraineEligible,'uncertain');
    const blocked = fixtureJob();
    const transformed = applyHiringLocationEvidence(analyzed(blocked,'uncertain'),blocked,'Ukraine');
    assert.equal(transformed.ukraineEligible,'not_eligible');
    assert.equal(transformed.overallRecommendation,'reject');
    assert.match(transformed.recommendationSummary,/Cambodia/);
    assert.notEqual(applyHiringLocationEvidence(analyzed(blocked),blocked,'Cambodia').overallRecommendation,'reject');
    assert.equal(applyHiringLocationEvidence(analyzed(blocked),blocked,'Cambodia').ukraineEligible,'not_eligible');
    const allowed = fixtureJob({location:'Ukraine'});
    assert.equal(applyHiringLocationEvidence(analyzed(allowed,'uncertain'),allowed,'Ukraine').ukraineEligible,'eligible');
    const conflict = fixtureJob({location:'Ukraine',rawDescription:'Candidates must live in Cambodia.'});
    assert.equal(applyHiringLocationEvidence(analyzed(conflict,'eligible'),conflict,'Ukraine').ukraineEligible,'uncertain');
    const unknown = fixtureJob({location:'Unknown'});
    assert.equal(applyHiringLocationEvidence(analyzed(unknown,'eligible'),unknown,'Ukraine').ukraineEligible,'uncertain');
    assert.equal(applyHiringLocationEvidence(analyzed(unknown,'not_eligible'),unknown,'Ukraine').ukraineEligible,'not_eligible');
    assert.match(JSON.parse(buildJobAnalysisUserPrompt(analysisInput(blocked))).vacancy.hiringCountryEvidence.evidence,/Cambodia/);
  });

  it('hides an exact legacy RMA digest row before limits/pagination and keeps explicitly saved history', async () => {
    const { db,repo } = environment();
    const rma = fixtureJob({externalId:'rma',originalUrl:rmaUrl,title:'Graphic Designer (KGM)',company:'RMA Group Company Limited'});
    const good = fixtureJob({externalId:'good',originalUrl:'https://himalayas.app/test/good',location:'Ukraine'});
    for (const [id,job] of [['rma',rma],['good',good]] as const) {
      await repo.ensureSourceRegistered({id:job.sourceId,name:job.sourceName,sourceType:'api',endpointOrToken:job.sourceId});
      await repo.insertQueuedJob({id,dedupeHash:id,canonicalUrl:normalizeJobUrl(job.originalUrl),contentHash:id,job,
        priority:id==='rma'?'B':'A',matchedCategoryLabel:'test',prefilterScore:75,contacts});
      const analysis = analyzed(job,id==='rma'?'uncertain':'eligible');
      await repo.saveAnalysisResult(id,{...analysis,skillsMatchScore:75,hireabilityScore:84});
    }
    const digest = await repo.getPendingDailyDigestJobs({...DEFAULT_NOTIFICATION_SETTINGS,maxDigestJobs:1});
    assert.deepEqual(digest.map(job=>job.jobId),['good']);
    assert.deepEqual((await repo.getVacanciesPage('all',1,1)).items.map(job=>job.jobId),['good']);
    assert.equal((await repo.getVacanciesPage('all')).totalCount,1);
    assert.deepEqual((await repo.getRecentAnalyzedJobs()).map(job=>job.jobId),['good']);
    const historic = await repo.getAnalyzedJobViewById('rma');
    assert.equal(historic?.analysis.ukraineEligible,'not_eligible');
    assert.equal(historic?.analysis.overallRecommendation,'reject');
    await repo.markJobDismissedOrSaved('rma','saved');
    assert.deepEqual((await repo.getVacanciesPage('saved')).items.map(job=>job.jobId),['rma']);
    assert.equal((await repo.getSavedJobs())[0]?.analysis.ukraineEligible,'not_eligible');
    assert.equal(db.rawDatabase.prepare('SELECT count(*) n FROM jobs').get()?.n,2);
  });

  it('runs the actual Collector -> Worker -> D1 -> AI -> notifications path and updates legacy restrictions without duplicate or deletion', async () => {
    const { db,repo,env,app,client } = environment();
    const allowed = fixtureJob({externalId:'same',location:'Ukraine'});
    const blocked = {...allowed,location:'Cambodia'};
    const source = new HimalayasSourceAdapter({fetchFn: async () => Response.json({jobs:[{
      guid:'same',title:allowed.title,companyName:allowed.company,applicationLink:allowed.originalUrl,
      description:allowed.rawDescription,locationRestrictions:countryList
    },{ guid:'oleg',title:'Character Artist',companyName:'Fixture Company',
      applicationLink:'https://himalayas.app/test/oleg',description:'ZBrush Maya anatomy sculpting',locationRestrictions:['Ukraine']
    }]})});
    let countryList = ['Ukraine'];
    const analyzedTitles: string[] = [];
    const provider: AiAnalysisProvider = {
      providerName:'mock',isEnabled:()=>true,isConfigured:()=>true,
      async analyzeVacancy(input) { analyzedTitles.push(input.job.title);return analyzed(input.job); }
    };
    const run = () => runCollectorPipeline({env:{AI_INTER_ITEM_DELAY_MS:'0'},apiClient:client,sources:[source],aiRouter:new AiRouter([provider])});
    assert.equal((await run()).jobsAnalyzed,2);
    assert.ok(analyzedTitles.includes('Frontend Developer'));
    assert.ok(analyzedTitles.includes('Character Artist'));
    const id = String(db.rawDatabase.prepare("SELECT id FROM jobs WHERE title='Frontend Developer'").get()?.id);
    const before = db.rawDatabase.prepare("SELECT COUNT(*) n FROM notification_logs WHERE job_id=?").get(id)?.n;
    assert.equal((await repo.getAnalyzedJobViewById(id))?.analysis.ukraineEligible,'eligible');
    assert.equal((await repo.getVacanciesPage('all',1,5,'primary')).totalCount,1);
    assert.equal((await repo.getVacanciesPage('all',1,5,'oleg')).totalCount,1);

    countryList = ['Cambodia'];
    assert.equal((await run()).jobsAnalyzed,0);
    assert.equal((await repo.getVacanciesPage('all')).totalCount,0);
    assert.equal((await repo.getAnalyzedJobViewById(id))?.analysis.ukraineEligible,'not_eligible');
    assert.equal(db.rawDatabase.prepare("SELECT count(*) n FROM jobs WHERE id=?").get(id)?.n,1);
    assert.equal(db.rawDatabase.prepare("SELECT COUNT(*) n FROM notification_logs WHERE job_id=?").get(id)?.n,before);
    const rogue = {userId:'primary',dedupeHash:'bad',job:allowed};
    const invalid = await app.fetch(new Request('https://worker.test/internal/jobs/ingest',{method:'POST',
      headers:{Authorization:'Bearer internal-test'},body:JSON.stringify({items:[],geoBlocked:[rogue]})}),env);
    assert.equal(invalid.status,400);
    const invalidProfile = await app.fetch(new Request('https://worker.test/internal/jobs/ingest',{method:'POST',
      headers:{Authorization:'Bearer internal-test'},body:JSON.stringify({items:[],geoBlocked:[{...rogue,userId:'unknown-profile',job:blocked}]})}),env);
    assert.equal(invalidProfile.status,400);
    const oldClientResult = await client.ingestJobsBatch([{
      dedupeHash:computeJobDedupeHash(allowed.company,allowed.title,normalizeJobUrl(allowed.originalUrl)),
      canonicalUrl:normalizeJobUrl(allowed.originalUrl),contentHash:'old client',job:blocked,
      priority:'A',matchedCategoryLabel:'Frontend',prefilterScore:80,contacts
    }]);
    assert.equal(oldClientResult.inserted,0);
    assert.equal(oldClientResult.updated,0);
    const direct = await collectJobsFromSources([source],repo);
    assert.equal(direct.totalRejectedPrefilter,2);

    countryList = ['Ukraine'];
    assert.equal((await run()).jobsIngestedNew,0);
    assert.equal((await repo.getVacanciesPage('all')).totalCount,1);
    assert.equal((await repo.getAnalyzedJobViewById(id))?.analysis.ukraineEligible,'eligible');
    assert.equal(db.rawDatabase.prepare("SELECT COUNT(*) n FROM notification_logs WHERE job_id=?").get(id)?.n,before);
    assert.deepEqual(analyzedTitles.sort(),['Character Artist','Frontend Developer'].sort());
  });

  it('keeps a legacy pending item out of AI queue until the same job becomes eligible', async () => {
    const {repo} = environment();
    const job = fixtureJob();
    await repo.ensureSourceRegistered({id:job.sourceId,name:job.sourceName,sourceType:'api',endpointOrToken:job.sourceId});
    const data = {userId:'primary',dedupeHash:computeJobDedupeHash(job.company,job.title,normalizeJobUrl(job.originalUrl)),
      canonicalUrl:normalizeJobUrl(job.originalUrl),contentHash:computeJobContentHash(job),job,
      priority:'A' as const, matchedCategoryLabel:'Frontend',prefilterScore:85,contacts};
    const result = await repo.upsertJobFromDiscovery(data);
    assert.equal((await repo.claimNextPendingBatch(5)).length,0);
    await repo.upsertJobFromDiscovery({...data,job:{...job,location:'Ukraine'}});
    assert.equal((await repo.claimNextPendingBatch(5))[0]?.jobId,result.jobId);
  });
});
