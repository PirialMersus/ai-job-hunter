// tests/dailySearchReport.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryD1Database } from './helpers/inMemoryD1.js';
import {
  reportWindow,
  sendDailySearchReport,
  buildDailyReport
} from '../src/worker/dailySearchReport.js';
import { createWorkerApp, type WorkerEnv } from '../src/worker/index.js';
import { TelegramApiError } from '../src/providers/telegram/telegramClient.js';
import type { D1DatabaseLike } from '../src/worker/d1Repository.js';

const at = Date.parse('2027-01-01T07:00:00Z');
const time = (s: string) => Date.parse(s);
function setup() {
  const db = new InMemoryD1Database();
  db.rawDatabase.exec(
    "UPDATE app_settings SET setting_value='2020-01-01' WHERE setting_key='daily_search_report_enabled_at'"
  );
  const env: WorkerEnv = {
    DB: db,
    TELEGRAM_WEBHOOK_SECRET: 'wh',
    TELEGRAM_ALLOWED_USER_ID: 'owner',
    TELEGRAM_BOT_TOKEN: 'test',
    INTERNAL_API_SECRET: 'this-test',
    GITHUB_TOKEN: 'test',
    GITHUB_OWNER: 'o',
    GITHUB_REPO: 'r'
  };
  const messages: string[] = [];
  const calls: string[] = [];
  const app = createWorkerApp({
    fetchFn: async (url, opts) => {
      calls.push(String(url));
      if (String(url).includes('/sendMessage')) {
        const body = JSON.parse(String(opts?.body));
        assert.equal(body.chat_id, 'owner');
        messages.push(body.text);
        return Response.json({ ok: true, result: { message_id: messages.length } });
      }
      return new Response(null, { status: 204 });
    }
  });
  async function tick(ts: number, cron = '*/30 * * * *') {
    const wait: Promise<unknown>[] = [];
    await app.scheduled({ cron, scheduledTime: ts }, env, {
      waitUntil: (p) => {
        wait.push(p);
      }
    });
    await Promise.all(wait);
  }
  return { db, env, messages, calls, app, tick };
}
const status = (db: InMemoryD1Database) =>
  db.rawDatabase.prepare('SELECT state FROM daily_search_reports').get()?.state;
const add = (
  db: InMemoryD1Database,
  id: string,
  done: string,
  kind = 'collector_and_ai',
  state = 'completed',
  prune: number | null = 2
) =>
  db.rawDatabase
    .prepare(
      `INSERT INTO task_runs(id,run_type,status,finished_at,jobs_analyzed,jobs_queued,
   sources_count,jobs_filtered_in,jobs_discovered,jobs_pruned,errors_count,notifications_sent,error_summary)
   VALUES(?,?,?,?,3,4,2,8,10,?,1,5,'<test> &')`
    )
    .run(id, kind, state, done, prune);
const noop = { sendMessage: async () => [] };
describe('daily technical report at 09:00 Kyiv', () => {
  it('uses adjoining local 09:00 boundaries on year change, DST jump and DST fold', () => {
    assert.equal(reportWindow(at - 1), null);
    assert.deepEqual(reportWindow(at), {
      date: '2027-01-01',
      previous: '2026-12-31',
      start: '2026-12-31 07:00:00',
      end: '2027-01-01 07:00:00'
    });
    assert.equal(reportWindow(time('2026-03-29T05:59:59Z')), null);
    assert.deepEqual(reportWindow(time('2026-03-29T06:00:00Z')), {
      date: '2026-03-29',
      previous: '2026-03-28',
      start: '2026-03-28 07:00:00',
      end: '2026-03-29 06:00:00'
    });
    assert.deepEqual(reportWindow(time('2026-10-25T07:00:00Z')), {
      date: '2026-10-25',
      previous: '2026-10-24',
      start: '2026-10-24 06:00:00',
      end: '2026-10-25 07:00:00'
    });
  });
  it('does not send at finish, stores pruning once, reports every existing counter and includes queue work only once', async () => {
    const { app, env, db, messages, tick, calls } = setup();
    const post = (path: string, body: unknown) =>
      app.fetch(
        new Request('https://example.test/internal/runs/' + path, {
          method: 'POST',
          headers: { Authorization: 'Bearer this-test' },
          body: JSON.stringify(body)
        }),
        env
      );
    const acquired = (await (await post('acquire', {})).json()) as { runId: string };
    const finish = {
      runId: acquired.runId,
      status: 'completed',
      jobsAnalyzed: 2,
      jobsQueued: 5,
      sourcesCount: 2,
      jobsDiscovered: 15,
      jobsFilteredIn: 8,
      jobsPruned: 6,
      errorsCount: 0,
      errorSummary: null,
      notificationsSent: 1
    };
    assert.equal((await post('finish', finish)).status, 200);
    await post('finish', { ...finish, jobsPruned: 999 });
    assert.equal(messages.length, 0);
    db.rawDatabase
      .prepare("UPDATE task_runs SET finished_at='2026-12-31 07:00:00' WHERE id=?")
      .run(acquired.runId);
    add(db, 'queue', '2027-01-01 06:59:59', 'queue_only', 'partial', 2);
    add(db, 'prior', '2026-12-31 06:59:59');
    add(db, 'next', '2027-01-01 07:00:00');
    add(db, 'busy', '2027-01-01 06:00:00', 'collector_and_ai', 'running');
    add(db, 'other', '2027-01-01 06:00:00', 'maintenance');
    await tick(at - 1800000);
    assert.equal(messages.length, 0);
    await Promise.all([tick(at), tick(at)]);
    await tick(at + 1800000);
    assert.equal(messages.length, 1);
    const html = messages[0]!;
    for (const [label, value] of [
      ['Завершённых запусков', 2],
      ['Обработано источников (сумма проверок)', 4],
      ['Найдено вакансий', 25],
      ['Прошли фильтрацию', 16],
      ['Новых вакансий', 9],
      ['Удалено устаревших', 8],
      ['Проанализировано ИИ', 5],
      ['Отправлено уведомлений', 6],
      ['Количество ошибок', 1]
    ]) {
      assert.ok(html.includes(label + ': <b>' + value + '</b>'), String(label));
    }
    assert.match(html, /частично: 1/);
    assert.match(html, /&lt;test&gt; &amp;/);
    assert.equal(status(db), 'sent');
    assert.ok(calls.filter((u) => u.includes('queue-processor.yml')).length >= 3);
    await tick(at + 86400000);
    assert.equal(messages.length, 2);
    assert.match(messages[1]!, /Проанализировано ИИ: <b>3<\/b>/);
  });
  it('does not back-send on deployment; no empty-period ambiguity on the next day', async () => {
    const { db, tick, messages } = setup();
    db.rawDatabase.exec(
      "UPDATE app_settings SET setting_value='2027-01-01 08:01:00' WHERE setting_key='daily_search_report_enabled_at'"
    );
    await tick(at + 7200000);
    assert.equal(messages.length, 0);
    await tick(at + 86400000);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /не завершилось ни одного запуска/);
  });
  it('shows unknown legacy pruning and groups database profiles; missing data is not reported as zero', async () => {
    const { db } = setup();
    add(db, 'before-release', '2027-01-01 00:00:00', 'collector_and_ai', 'failed', null);
    db.rawDatabase.exec(
      "INSERT INTO sources (id,name,source_type,endpoint_or_token) VALUES ('s','s','rss','s'); INSERT INTO jobs(id,dedupe_hash,source_id,original_url,canonical_url,title,company,raw_description,category_priority,matched_category_label,user_id) VALUES ('d','d','s','https://ex.test','https://ex.test','x','c','desc','B','web','oleg')"
    );
    const html = await buildDailyReport(db, reportWindow(at)!);
    assert.match(html, /не менее 0/);
    assert.match(html, /• oleg: 1/);
    assert.match(html, /сбоев: 1/);
  });
  it('catches up after downtime, avoids replay after restart and suppresses sends without an owner', async () => {
    const { db } = setup();
    let calls = 0;
    const target = {
      sendMessage: async () => {
        calls++;
        return [];
      }
    };
    await sendDailySearchReport(db, target, '', at);
    await sendDailySearchReport(db, target, 'owner', at + 3600000);
    await sendDailySearchReport(db, target, 'owner', at + 7200000);
    assert.equal(calls, 1);
  });
  it('does not claim if reading data fails; tolerates a lost reservation race', async () => {
    const { db } = setup();
    const stub = (from: string, ret: any) =>
      ({
        prepare: (sql: string) => (sql.includes(from) ? ret : db.prepare(sql))
      }) as D1DatabaseLike;
    const missing = {
      bind() {
        return this;
      },
      first: async () => null
    };
    await assert.rejects(
      sendDailySearchReport(stub('COUNT(*) runs', missing), noop, 'owner', at),
      /Missing daily/
    );
    assert.equal(status(db), undefined);
    const lost = {
      bind() {
        return this;
      },
      run: async () => ({ success: true })
    };
    await sendDailySearchReport(
      stub('INSERT INTO daily_search_reports', lost),
      {
        sendMessage: async () => {
          throw Error('Unexpected send');
        }
      },
      'owner',
      at
    );
    assert.equal(status(db), undefined);
  });
  it('waits for Telegram retry_after on explicit 429, with or without a duration', async () => {
    for (const interval of [null, 90]) {
      const { db } = setup();
      const start = Date.now();
      await assert.rejects(
        sendDailySearchReport(
          db,
          {
            sendMessage: async () => {
              throw new TelegramApiError('busy', 429, interval);
            }
          },
          'owner',
          at
        )
      );
      assert.equal(status(db), 'retry');
      const row = db.rawDatabase.prepare('SELECT retry_at FROM daily_search_reports').get()!;
      assert.ok(Number(row.retry_at) >= start + (interval ?? 60) * 1000);
      db.rawDatabase.exec('UPDATE daily_search_reports SET retry_at=9999999999999');
      await sendDailySearchReport(db, noop, 'owner', at);
      assert.equal(status(db), 'retry');
      db.rawDatabase.exec('UPDATE daily_search_reports SET retry_at=0');
      await sendDailySearchReport(db, noop, 'owner', at);
      assert.equal(status(db), 'sent');
    }
  });
  it('records rejected and ambiguous results without re-POSTing, including after instance restart', async () => {
    for (const [err, expected] of [
      [new TelegramApiError('blocked', 403), 'rejected'],
      [new Error('network lost'), 'unknown'],
      [new TelegramApiError('upstream', 502), 'unknown'],
      [new TelegramApiError('timeout', 0), 'unknown']
    ] as const) {
      const { db } = setup();
      let calls = 0;
      const target = {
        sendMessage: async () => {
          calls++;
          throw err;
        }
      };
      await assert.rejects(sendDailySearchReport(db, target, 'owner', at));
      await sendDailySearchReport(db, target, 'owner', at + 1800000);
      assert.equal(status(db), expected);
      assert.equal(calls, 1);
    }
  });
});
