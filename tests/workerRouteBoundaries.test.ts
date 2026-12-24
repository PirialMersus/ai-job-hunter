// tests/workerRouteBoundaries.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkerApp, type WorkerEnv } from '../src/worker/index.js';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';

const routes=['/runs/acquire','/runs/finish','/sources/status','/jobs/ingest','/jobs/prune-source','/queue/claim','/queue/complete','/queue/retry'];
const app=createWorkerApp({fetchFn:async()=>{throw Error('unexpected external call');}});
function ctx(){
  const db=new InMemoryD1Database();
  const env:WorkerEnv={DB:db,INTERNAL_API_SECRET:'internal',TELEGRAM_ALLOWED_USER_ID:'owner',TELEGRAM_BOT_TOKEN:'fixture',TELEGRAM_WEBHOOK_SECRET:'test'};
  function call(path:string,body?:string,headers?:Record<string,string>){
    return app.fetch(new Request('https://example.test'+path,{method:body===undefined?'GET':'POST',
      headers:{authorization:'Bearer internal',...headers},body}),env);
  }
  return {db,env,call};
}
describe('report inputs and Worker route validation',()=>{
  it('rejects missing or malformed JSON, large declared or actual bodies, without touching production',async()=>{
    const {call}=ctx();
    for(const path of routes)assert.equal((await call('/internal'+path,'{')).status,400,path);
    assert.equal((await call('/telegram/webhook','{',{'x-telegram-bot-api-secret-token':'test'})).status,400);
    assert.equal((await call('/internal/queue/claim','{}',{'content-length':'2000000'})).status,413);
    assert.equal((await call('/internal/queue/claim',' '.repeat(1048577),{'content-length':'invalid'})).status,413);
    assert.equal((await call('/internal/queue/claim','{}',{authorization:'Bearer '})).status,401);
  });
  it('rejects incomplete internal records, missing jobs, and unknown routes with explicit statuses',async()=>{
    const {call}=ctx();
    for(const path of ['/runs/finish','/sources/status','/jobs/ingest','/jobs/prune-source','/queue/complete','/queue/retry']){
      assert.equal((await call('/internal'+path,'{}')).status,400,path);
    }
    for(const body of [{sourceId:' '},{sourceId:'src',activeExternalIds:4}])assert.equal((await call('/internal/jobs/prune-source',JSON.stringify(body))).status,400);
    assert.equal((await call('/internal/jobs/ingest',JSON.stringify({items:new Array(16).fill(1)}))).status,400);
    assert.equal((await call('/internal/jobs/')).status,400);assert.equal((await call('/internal/jobs/none')).status,404);
    assert.equal((await call('/other')).status,404);assert.equal((await call('/internal/other')).status,404);
  });
  it('preserves source failures alongside successful runs, can recover the queue and ignores irrelevant queue ids',async()=>{
    const {call,db}=ctx();
    for(const success of [false,true])assert.equal((await call('/internal/sources/status',JSON.stringify({id:'fixture',name:'Fixture',success}))).status,200);
    const row=db.rawDatabase.prepare('SELECT source_type,last_success_at,consecutive_failures FROM sources WHERE id=?').get('fixture');
    assert.equal(row?.source_type,'api');assert.equal(row?.consecutive_failures,0);assert.ok(row?.last_success_at);
    assert.equal((await call('/internal/queue/claim','{}')).status,200);
    for(const mode of ['release','retry','fail'])assert.equal((await call('/internal/queue/retry',JSON.stringify({queueItemId:'missing',errorMessage:'fixture',mode}))).status,200);
    assert.equal((await call('/internal/runs/finish',JSON.stringify({runId:'absent',status:'failed'}))).status,200);
  });
  it('keeps the queue timer running if the daily report fails and vice versa',async()=>{
    const {db,env}=ctx();
    db.rawDatabase.exec("UPDATE app_settings SET setting_value='2000-01-01' WHERE setting_key='daily_search_report_enabled_at'");
    let tg=0,gh=0; const worker=createWorkerApp({fetchFn:async url=>{
      if(String(url).includes('api.telegram.org')){tg++;return new Response(null,{status:429});}
      gh++;throw Error('transport');
    }});
    Object.assign(env,{GITHUB_TOKEN:'fixture',GITHUB_OWNER:'fake',GITHUB_REPO:'fixture'});
    const work:Promise<unknown>[]=[];await worker.scheduled({cron:'*/30 * * * *',scheduledTime:Date.parse('2027-01-01T07:00:00Z')},env,{waitUntil:p=>work.push(p)});
    await Promise.all(work);assert.equal(tg,1);assert.equal(gh,1);
    assert.equal(db.rawDatabase.prepare('SELECT state FROM daily_search_reports').get()?.state,'retry');
    assert.match(String(db.rawDatabase.prepare("SELECT setting_value FROM app_settings WHERE setting_key='last_github_dispatch_result'").get()?.setting_value),/transport/);
  });
});
