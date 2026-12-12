import { strict as assert } from "node:assert";
import { timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { handleDiaryAdmin, handleDiaryRewriteAdmin } from "../src/api/admin/handlers";
import { claimDiaryJobLease } from "../src/db/diaryJobs";
import { readDreamFollowup, recordDreamFollowup } from "../src/db/dreamFollowup";
import { searchMemoriesByText } from "../src/db/memories";
import { getDailyLog, upsertDailyLog } from "../src/db/v2/logs";
import { invalidateSettingsCache } from "../src/gateway/config";
import worker from "../src/index";
import { enqueueDiaryJob, recoverExpiredDiaryJobs, runDiaryJob } from "../src/memory/diaryJobs";
import { DreamModelTimeoutError } from "../src/memory/dream/modelCall";
import { runMonthlyMemoryReview } from "../src/memory/dream/monthlyReview";
import { runNightlyNamespace } from "../src/memory/dream/nightly";
import { addDaysToDateLabel, getTargetDigestDateLabel } from "../src/memory/dreamDates";
import { DREAM_MONTHLY_REVIEW_SOURCE } from "../src/memory/provenance";
import { runMemoryRetention } from "../src/memory/retention";
import { runWeeklyRollup } from "../src/memory/weeklyRollup";
import { handleQueueMessage } from "../src/queue/consumer";
import type { DiaryWriteQueueMessage, Env, QueueMessage } from "../src/types";
import { sqliteFixture } from "./support/sqlite";

const DATE = "2026-11-30";
const OWNER = "synthetic-owner";
const MODEL = "workers-ai/@cf/openai/gpt-oss-120b";
const JOURNAL = "Synthetic journal";
const DIGEST = { title: "Housekeeping draft", summary: "Synthetic digest", memories_to_add: [], memories_to_update: [], memories_to_delete: [] };

function groundedReply(prompt: string) {
  if (prompt.startsWith("You are Aelios's nightly Dream memory organizer")) return DIGEST;
  if (prompt.includes("Today's raw conversation:") || prompt.includes("raw conversation:") || prompt.includes("Segment notes:")) {
    const id = /\[(msg_[\w]+)\]/.exec(prompt)?.[1];
    return { title: JOURNAL, summary: "Synthetic journal text", source_message_ids: id ? [id] : [] };
  }
  return { memories: [] };
}

function fixture(t: TestContext, reply: (prompt: string, system: string, signal?: AbortSignal) => unknown = groundedReply) {
  const { sqlite, db } = sqliteFixture(t);
  invalidateSettingsCache();
  Object.assign(crypto.subtle, { timingSafeEqual });
  const sent: QueueMessage[] = [];
  const env: Env = {
    DB: db, ENABLE_DREAM: "false", DREAM_TIME_ZONE: "UTC", CLEF_AUTO_REVIEW: "false",
    DREAM_MODEL: MODEL, ROLLING_DREAM: "false", ENABLE_WEEKLY_ROLLUP: "false", ENABLE_MONTHLY_ROLLUP: "false",
    CHATBOX_API_KEY: OWNER,
    MEMORY_QUEUE: { async send(message: QueueMessage) { sent.push(message); } } as unknown as Env["MEMORY_QUEUE"],
    AI: { async run(_model: string, input: { messages: Array<{ content: string }> }, options?: { signal?: AbortSignal }) {
      return { response: await reply(input.messages.at(-1)?.content ?? "", input.messages[0]?.content ?? "", options?.signal) };
    } } as unknown as Ai
  };
  return { env, sqlite, sent };
}

function seedMessages(sqlite: DatabaseSync, namespace: string, date: string, count = 1) {
  const insert = sqlite.prepare(`INSERT INTO messages (id, conversation_id, namespace, role, content, created_at)
    VALUES (?, 'thread', ?, 'user', ?, ?)`);
  for (let i = 0; i < count; i += 1) {
    insert.run(`msg_${namespace}_${date.replaceAll("-", "")}_${i}`, namespace, `Synthetic transcript ${namespace} line ${i}`,
      `${date}T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`);
  }
}

function takeDiaryMessages(sent: QueueMessage[]): DiaryWriteQueueMessage[] {
  return sent.filter((message): message is DiaryWriteQueueMessage => message.type === "diary_write");
}

function adminRewrite(env: Env, body: Record<string, unknown>) {
  return handleDiaryRewriteAdmin(new Request("https://synthetic.test/admin/diary-rewrite", {
    method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" },
    body: JSON.stringify({ namespace: "default", date: DATE, ...body })
  }), env);
}

function seedMemory(sqlite: DatabaseSync, id: string, content: string) {
  sqlite.prepare(`INSERT INTO memories (id,namespace,type,content,status,created_at,updated_at)
    VALUES (?, 'default', 'note', ?, 'active', ?, ?)`).run(id, content, `${DATE}T00:00:00.000Z`, `${DATE}T00:00:00.000Z`);
}

test("cron queues identities independently and a timed-out Dream leaves the other identity free to finish", async t => {
  const { env, sqlite, sent } = fixture(t, (prompt, _system, signal) => {
    if (prompt.startsWith("You are Aelios's nightly Dream memory organizer") && prompt.includes("Synthetic transcript default")) {
      return new Promise(() => { assert.ok(signal); });
    }
    return groundedReply(prompt);
  });
  env.ENABLE_DREAM = "true";
  env.GATEWAY_CONFIG = JSON.stringify({ version: 3, identities: [
    { slug: "first-space", namespace: "default", keys: ["CHATBOX_API_KEY"], models: ["synthetic"] },
    { slug: "another-space", namespace: "other", keys: ["CHATBOX_API_KEY"], models: ["synthetic"] }
  ] });
  seedMessages(sqlite, "default", DATE);
  seedMessages(sqlite, "other", DATE);
  const scheduled: Promise<unknown>[] = [];
  await worker.scheduled({ scheduledTime: Date.parse("2026-12-01T20:10:00.000Z"), cron: "10 20 * * *" } as ScheduledController, env,
    { waitUntil(promise: Promise<unknown>) { scheduled.push(promise); } } as ExecutionContext);
  await Promise.all(scheduled);
  assert.deepEqual(sent.map(message => [message.type, message.namespace]), [["nightly_namespace", "default"], ["nightly_namespace", "other"]]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM dream_runs").get()?.n, 0);
  const [first, second] = sent.splice(0, 2);
  assert.equal(first?.type, "nightly_namespace");
  assert.equal(second?.type, "nightly_namespace");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = handleQueueMessage(first, env);
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(120_001);
  await pending;
  assert.equal(sqlite.prepare("SELECT reason FROM dream_runs WHERE namespace='default'").get()?.reason, "model_timeout");
  await handleQueueMessage(second, env);
  const otherJobs = takeDiaryMessages(sent).filter(job => job.namespace === "other");
  assert.equal(otherJobs.length, 1);
  await handleQueueMessage(otherJobs[0], env);
  assert.equal((await getDailyLog(env.DB, { namespace: "other", date: DATE }))?.title, JOURNAL);
  assert.equal(sqlite.prepare("SELECT status FROM dream_runs WHERE namespace='other'").get()?.status, "ok");
});

for (const failure of ["timeout", "503"] as const) {
  test(`a five-segment diary resumes and retries a ${failure} merge from its saved notes`, async t => {
    let segmentCalls = 0;
    let mergeCalls = 0;
    let timedOutSignal: AbortSignal | undefined;
    const { env, sqlite, sent } = fixture(t, (prompt, _system, signal) => {
      if (prompt.includes("Segment notes:")) {
        mergeCalls += 1;
        if (mergeCalls === 1) {
          if (failure === "503") throw new Error("synthetic upstream unavailable");
          timedOutSignal = signal;
          return new Promise(() => {});
        }
      } else if (prompt.includes("this is segment")) segmentCalls += 1;
      return groundedReply(prompt);
    });
    env.DIARY_SEGMENT_MESSAGES = "10";
    seedMessages(sqlite, "default", DATE, 50);
    const admission = await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "cron" });
    assert.ok(admission.ok);
    const [first] = takeDiaryMessages(sent);
    // Short budget forces a continuation after one segment. The next delivery has a fresh budget.
    await runDiaryJob(env, first, { deadlineAt: Date.now() + 180_000, retryDelayMs: 0 });
    assert.equal(segmentCalls, 1);
    const before = sqlite.prepare("SELECT phase, completed_segments, segment_notes_json FROM diary_jobs WHERE id=?");
    assert.equal(before.get(first.jobId)?.completed_segments, 1);
    const messages = takeDiaryMessages(sent);
    assert.equal(messages[1]?.stage, "segment");
    await runDiaryJob(env, messages[1], { retryDelayMs: 0 });
    const merge = takeDiaryMessages(sent).at(-1);
    assert.equal(merge?.stage, "merge");
    assert.equal(segmentCalls, 5);
    const checkpoint = before.get(first.jobId);
    assert.equal(checkpoint?.phase, "merging");
    assert.equal(checkpoint?.completed_segments, 5);
    assert.equal(JSON.parse(String(checkpoint?.segment_notes_json)).length, 5);
    assert.equal(await getDailyLog(env.DB, { namespace: "default", date: DATE }), null);
    if (failure === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = runDiaryJob(env, merge, { retryDelayMs: 0 });
    if (failure === "timeout") {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(mergeCalls, 1);
      t.mock.timers.tick(120_001);
    }
    await pending;
    if (failure === "timeout") assert.equal(timedOutSignal?.aborted, true);
    await runDiaryJob(env, merge, { retryDelayMs: 0 });
    assert.equal(mergeCalls, 2);
    assert.equal(segmentCalls, 5);
    assert.equal((await getDailyLog(env.DB, { namespace: "default", date: DATE }))?.title, JOURNAL);
    assert.equal(sqlite.prepare("SELECT status FROM diary_jobs WHERE id=?").get(first.jobId)?.status, "ok");
    assert.equal(before.get(first.jobId)?.segment_notes_json, null);
  });
}

test("failed merge handoff can resume directly from the segment checkpoint", async t => {
  let segmentCalls = 0;
  const { env, sqlite, sent } = fixture(t, prompt => {
    if (prompt.includes("this is segment")) segmentCalls += 1;
    return groundedReply(prompt);
  });
  env.DIARY_SEGMENT_MESSAGES = "10";
  seedMessages(sqlite, "default", DATE, 11);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "backfill" });
  const [job] = takeDiaryMessages(sent);
  const queue = env.MEMORY_QUEUE;
  env.MEMORY_QUEUE = { async send() { throw new Error("synthetic lost handoff"); } } as unknown as Env["MEMORY_QUEUE"];
  await assert.rejects(runDiaryJob(env, job), /lost handoff/);
  env.MEMORY_QUEUE = queue;
  await runDiaryJob(env, job);
  assert.equal(segmentCalls, 2);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date: DATE }))?.title, JOURNAL);
});

test("early redelivery schedules a single wakeup and resumes a crashed consumer from its checkpoint", async t => {
  let calls = 0;
  const { env, sqlite, sent } = fixture(t, prompt => { calls += 1; return groundedReply(prompt); });
  env.DIARY_SEGMENT_MESSAGES = "10";
  seedMessages(sqlite, "default", DATE, 15);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "manual" });
  const [first] = takeDiaryMessages(sent);
  await runDiaryJob(env, first, { deadlineAt: Date.now() + 180_000 });
  assert.equal(calls, 1);
  const [continuation] = takeDiaryMessages(sent.splice(1));
  assert.equal(continuation.stage, "segment");
  assert.ok(await claimDiaryJobLease(env.DB, { id: first.jobId, leaseToken: "stopped", stage: "segment" }));
  const wakeups: { body: QueueMessage; delay?: number }[] = [];
  const queue = env.MEMORY_QUEUE;
  env.MEMORY_QUEUE = { async send(body: QueueMessage, options?: QueueSendOptions) {
    wakeups.push({ body, delay: options?.delaySeconds });
  } } as unknown as Env["MEMORY_QUEUE"];
  let ack = 0;
  let retry = 0;
  const deliver = (body: QueueMessage) => worker.queue({ messages: [{ body, attempts: 2,
    ack() { ack += 1; }, retry() { retry += 1; } }] } as unknown as MessageBatch<QueueMessage>, env);
  await deliver(continuation);
  await deliver(continuation);
  assert.equal(wakeups.length, 1);
  assert.ok((wakeups[0].delay ?? 0) >= 16 * 60);
  assert.deepEqual([ack, retry, calls], [2, 0, 1]);
  sqlite.prepare("UPDATE processing_cursors SET updated_at='2000-01-01' WHERE name=?").run(`diary_wakeup:${first.jobId}`);
  await deliver(continuation);
  assert.equal(wakeups.length, 2);
  sqlite.prepare("UPDATE diary_jobs SET lease_until='2000-01-01' WHERE id=?").run(first.jobId);
  env.MEMORY_QUEUE = queue;
  await deliver(wakeups[0].body);
  assert.equal(calls, 2, "the completed first segment is reused");
  const merge = takeDiaryMessages(sent).at(-1);
  assert.equal(merge?.stage, "merge");
  await deliver(merge);
  await deliver(wakeups[1].body);
  assert.deepEqual([ack, retry, calls], [6, 0, 3]);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date: DATE }))?.title, JOURNAL);
  assert.equal(sqlite.prepare("SELECT value FROM processing_cursors WHERE name=?").get(`diary_wakeup:${first.jobId}`), undefined);
});

test("nightly requeues an expired merge under its original id and keeps its checkpoint", async t => {
  let calls = 0;
  const { env, sqlite, sent } = fixture(t, prompt => { calls += 1; return groundedReply(prompt); });
  const date = getTargetDigestDateLabel("UTC");
  env.DIARY_SEGMENT_MESSAGES = "10";
  seedMessages(sqlite, "default", date, 15);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: date, trigger: "cron" });
  const [first] = takeDiaryMessages(sent.splice(0));
  await runDiaryJob(env, first);
  assert.equal(calls, 2);
  assert.ok(await claimDiaryJobLease(env.DB, { id: first.jobId, leaseToken: "stopped", stage: "merge" }));
  const row = sqlite.prepare("SELECT phase, status, segment_notes_json FROM diary_jobs WHERE id=?");
  const notes = row.get(first.jobId)?.segment_notes_json;
  sqlite.prepare("UPDATE diary_jobs SET updated_at='2000-01-01', lease_until='2000-01-01' WHERE id=?").run(first.jobId);
  sent.length = 0;
  await runNightlyNamespace(env, { type: "nightly_namespace", namespace: "default", dateLabel: date });
  const jobs = takeDiaryMessages(sent);
  assert.deepEqual(jobs.map(job => [job.jobId, job.stage]), [[first.jobId, "merge"]]);
  assert.deepEqual({ ...row.get(first.jobId) }, { phase: "merging", status: "queued", segment_notes_json: notes });
  assert.equal((await recoverExpiredDiaryJobs(env)).requeued, 0);
  await handleQueueMessage(jobs[0], env);
  assert.equal(calls, 3);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date }))?.title, JOURNAL);
});

test("a failed nightly recovery send leaves the checkpoint active and the same job retryable", async t => {
  let calls = 0;
  const { env, sqlite, sent } = fixture(t, prompt => { calls += 1; return groundedReply(prompt); });
  const date = getTargetDigestDateLabel("UTC");
  env.DIARY_SEGMENT_MESSAGES = "10";
  seedMessages(sqlite, "default", date, 15);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: date, trigger: "cron" });
  const [first] = takeDiaryMessages(sent.splice(0));
  await runDiaryJob(env, first);
  assert.equal(calls, 2);
  assert.ok(await claimDiaryJobLease(env.DB, { id: first.jobId, leaseToken: "stopped", stage: "merge" }));
  const row = sqlite.prepare("SELECT phase, status, segment_notes_json FROM diary_jobs WHERE id=?");
  const notes = row.get(first.jobId)?.segment_notes_json;
  sqlite.prepare("UPDATE diary_jobs SET updated_at='2000-01-01', lease_until='2000-01-01' WHERE id=?").run(first.jobId);
  sent.length = 0;
  const queue = env.MEMORY_QUEUE;
  const failed: QueueMessage[] = [];
  env.MEMORY_QUEUE = { async send(message: QueueMessage) {
    failed.push(message);
    throw new Error("synthetic lost recovery");
  } } as unknown as Env["MEMORY_QUEUE"];
  await runNightlyNamespace(env, { type: "nightly_namespace", namespace: "default", dateLabel: date });
  assert.deepEqual(failed.map(message => message.type === "diary_write" && [message.jobId, message.stage]), [[first.jobId, "merge"]]);
  assert.deepEqual({ ...row.get(first.jobId) }, { phase: "merging", status: "queued", segment_notes_json: notes });
  env.MEMORY_QUEUE = queue;
  assert.equal((await recoverExpiredDiaryJobs(env)).requeued, 1);
  const jobs = takeDiaryMessages(sent);
  assert.deepEqual(jobs.map(job => [job.jobId, job.stage]), [[first.jobId, "merge"]]);
  assert.deepEqual({ ...row.get(first.jobId) }, { phase: "merging", status: "queued", segment_notes_json: notes });
  assert.equal((await recoverExpiredDiaryJobs(env)).requeued, 0);
  await handleQueueMessage(jobs[0], env);
  assert.equal(calls, 3);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date }))?.title, JOURNAL);
});

test("a lost recovery send leaves the same job available to the next sweep", async t => {
  const { env, sqlite, sent } = fixture(t);
  const { ok } = await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "manual" });
  assert.ok(ok);
  const [job] = takeDiaryMessages(sent.splice(0));
  sqlite.prepare("UPDATE diary_jobs SET updated_at='2000-01-01' WHERE id=?").run(job.jobId);
  const queue = env.MEMORY_QUEUE;
  env.MEMORY_QUEUE = { async send() { throw new Error("synthetic lost recovery"); } } as unknown as Env["MEMORY_QUEUE"];
  assert.equal((await recoverExpiredDiaryJobs(env)).requeued, 0);
  env.MEMORY_QUEUE = queue;
  assert.equal((await recoverExpiredDiaryJobs(env)).requeued, 1);
  assert.equal((await recoverExpiredDiaryJobs(env)).requeued, 0);
  assert.deepEqual(takeDiaryMessages(sent), [job]);
});

test("recovery leaves jobs started over 48 hours ago to the stale timeout, which starts a clean job", async t => {
  let calls = 0;
  const { env, sqlite, sent } = fixture(t, prompt => { calls += 1; return groundedReply(prompt); });
  env.DIARY_SEGMENT_MESSAGES = "10";
  seedMessages(sqlite, "default", DATE, 15);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "manual" });
  const [first] = takeDiaryMessages(sent.splice(0));
  await runDiaryJob(env, first);
  assert.equal(calls, 2);
  assert.ok(await claimDiaryJobLease(env.DB, { id: first.jobId, leaseToken: "stopped", stage: "merge" }));
  const started = new Date(Date.now() - 49 * 60 * 60_000).toISOString();
  sqlite.prepare("UPDATE diary_jobs SET started_at=?, updated_at='2000-01-01', lease_until='2000-01-01' WHERE id=?")
    .run(started, first.jobId);
  const row = sqlite.prepare("SELECT * FROM diary_jobs WHERE id=?");
  const before = { ...row.get(first.jobId) };
  sent.length = 0;
  assert.deepEqual(await recoverExpiredDiaryJobs(env), { scanned: 0, requeued: 0, skippedDisabled: 0 });
  env.ENABLE_DIARY_WRITER = "false";
  assert.deepEqual(await recoverExpiredDiaryJobs(env, { namespace: "default", limit: 50 }),
    { scanned: 0, requeued: 0, skippedDisabled: 0 });
  delete env.ENABLE_DIARY_WRITER;
  assert.deepEqual(sent, []);
  assert.deepEqual({ ...row.get(first.jobId) }, before);
  assert.equal(calls, 2);

  const next = await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "backfill" });
  assert.ok(next.ok && !next.alreadyActive && next.jobId !== first.jobId);
  assert.deepEqual({ ...sqlite.prepare("SELECT phase, status, reason, lease_token, segment_notes_json FROM diary_jobs WHERE id=?")
    .get(first.jobId) }, { phase: "done", status: "error", reason: "stale_timeout", lease_token: null, segment_notes_json: null });
  assert.deepEqual(takeDiaryMessages(sent).map(job => [job.jobId, job.stage]), [[next.jobId, "segment"]]);
  assert.deepEqual({ ...sqlite.prepare("SELECT phase, status, completed_segments, segment_notes_json FROM diary_jobs WHERE id=?")
    .get(next.jobId) }, { phase: "queued", status: "queued", completed_segments: 0, segment_notes_json: null });
});

test("a wakeup for a lease far in the future is clamped to the 12-hour queue delay limit", async t => {
  const { env, sqlite, sent } = fixture(t);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "manual" });
  const [job] = takeDiaryMessages(sent.splice(0));
  assert.ok(await claimDiaryJobLease(env.DB, { id: job.jobId, leaseToken: "stopped", stage: "segment" }));
  sqlite.prepare("UPDATE diary_jobs SET lease_until='2999-01-01T00:00:00.000Z' WHERE id=?").run(job.jobId);
  const delays: (number | undefined)[] = [];
  env.MEMORY_QUEUE = { async send(_body: QueueMessage, options?: QueueSendOptions) {
    delays.push(options?.delaySeconds);
  } } as unknown as Env["MEMORY_QUEUE"];
  await runDiaryJob(env, job);
  assert.deepEqual(delays, [43_200]);
});

for (const entry of ["queue delivery", "expired lease sweep"]) {
  test(`disabling the diary writer before merge prevents model calls on ${entry}`, async t => {
    let calls = 0;
    const { env, sqlite, sent } = fixture(t, prompt => { calls += 1; return groundedReply(prompt); });
    env.DIARY_SEGMENT_MESSAGES = "10";
    seedMessages(sqlite, "default", DATE, 15);
    await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "manual" });
    await runDiaryJob(env, takeDiaryMessages(sent)[0]);
    const merge = takeDiaryMessages(sent).at(-1);
    assert.equal(merge?.stage, "merge");
    assert.equal(calls, 2);
    env.ENABLE_DIARY_WRITER = "false";
    sent.length = 0;
    if (entry === "queue delivery") await handleQueueMessage(merge, env);
    else {
      assert.ok(await claimDiaryJobLease(env.DB, { id: merge.jobId, leaseToken: "stopped", stage: "merge" }));
      sqlite.prepare("UPDATE diary_jobs SET lease_until='2000-01-01' WHERE id=?").run(merge.jobId);
      assert.equal((await recoverExpiredDiaryJobs(env)).skippedDisabled, 1);
    }
    assert.equal(calls, 2);
    assert.equal(sent.length, 0);
    assert.equal(await getDailyLog(env.DB, { namespace: "default", date: DATE }), null);
    assert.deepEqual({ ...sqlite.prepare("SELECT phase, status, reason, segment_notes_json FROM diary_jobs WHERE id=?").get(merge.jobId) },
      { phase: "done", status: "skipped", reason: "disabled", segment_notes_json: null });
    assert.equal((await readDreamFollowup(env.DB, "default", DATE))?.diary?.status, "off");
  });
}

test("nightly queues missing dates and review-only drafts within seven days, protecting their originals", async t => {
  const { env, sqlite, sent } = fixture(t);
  const anchor = getTargetDigestDateLabel("UTC");
  const draftDate = addDaysToDateLabel(anchor, -2, "UTC");
  const seventh = addDaysToDateLabel(anchor, -6, "UTC");
  const outside = addDaysToDateLabel(anchor, -8, "UTC");
  for (const date of [anchor, draftDate, seventh, outside]) seedMessages(sqlite, "default", date);
  for (const date of [anchor, draftDate]) await upsertDailyLog(env.DB, { namespace: "default", date, title: "Existing entry", summary: "Synthetic text" });
  await recordDreamFollowup(env.DB, "default", anchor, "diary", { status: "written" });
  await recordDreamFollowup(env.DB, "default", draftDate, "review", { status: "done", approved: 0, failed: 0 });
  env.MESSAGES_RETENTION_DAYS = "5";
  await runNightlyNamespace(env, { type: "nightly_namespace", namespace: "default", dateLabel: anchor });
  assert.deepEqual(takeDiaryMessages(sent).map(job => [job.dateLabel, job.trigger]), [[draftDate, "backfill"], [seventh, "backfill"]]);
  const retained = sqlite.prepare("SELECT created_at FROM messages ORDER BY created_at").all().map(row => String(row.created_at).slice(0, 10));
  assert.deepEqual(retained, [seventh, draftDate, anchor]);
  for (const job of takeDiaryMessages(sent)) await handleQueueMessage(job, env);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date: draftDate }))?.title, JOURNAL);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date: seventh }))?.title, JOURNAL);
  assert.equal((await getDailyLog(env.DB, { namespace: "default", date: anchor }))?.title, "Existing entry");
  sqlite.prepare("DELETE FROM processing_cursors WHERE name='retention:default'").run();
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: anchor, trigger: "manual" });
  await runMemoryRetention(env, "default");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM messages WHERE created_at LIKE ?").get(`${seventh}%`)?.n, 0);
});

test("the weekly rollup waits only for the week with an active diary job", async t => {
  const { env } = fixture(t, () => ({ title: "Weekly test", summary: "Synthetic weekly reflection" }));
  env.ENABLE_WEEKLY_ROLLUP = "true";
  const activeDate = "2026-10-12";
  const completedDate = "2026-10-05";
  for (const date of [activeDate, completedDate]) await upsertDailyLog(env.DB, { namespace: "default", date, title: "Daily test", summary: "Synthetic diary" });
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: activeDate, trigger: "backfill" });
  const result = await runWeeklyRollup(env, "default");
  assert.equal(result.weeks_processed, 1);
  assert.deepEqual(result.details.map(item => item.start_date), [completedDate]);
});

test("admin rewrites return before model work and share admission with legacy synchronous rewrites", async t => {
  let calls = 0;
  const { env, sqlite, sent } = fixture(t, prompt => { calls += 1; return groundedReply(prompt); });
  seedMessages(sqlite, "default", DATE);
  const responses = await Promise.all([adminRewrite(env, { background: true }), adminRewrite(env, { background: true })]);
  assert.deepEqual(responses.map(response => response.status), [202, 202]);
  const jobs = await Promise.all(responses.map(async response => (await response.json() as any).data));
  assert.deepEqual(jobs.map(job => job.already_active).sort(), [false, true]);
  assert.equal(jobs[0].job_id, jobs[1].job_id);
  assert.equal(sent.length, 1);
  assert.equal(calls, 0);
  assert.equal((await adminRewrite(env, {})).status, 409);
  assert.equal((await adminRewrite(env, { date: "2026-11-29", background: true })).status, 202);
  assert.equal((await adminRewrite(env, { namespace: "other", background: true })).status, 202);
  assert.equal(takeDiaryMessages(sent).length, 3);
  await handleQueueMessage(sent[0], env);
  assert.equal(calls, 1);
  const get = await handleDiaryAdmin(new Request("https://synthetic.test/admin/diary", {
    headers: { authorization: `Bearer ${OWNER}` }
  }), env);
  const { data } = await get.json() as any;
  assert.equal(data.dailies[0].title, JOURNAL);
  const job = data.jobs.find((job: { id: string }) => job.id === jobs[0].job_id);
  assert.equal(job.status, "ok");
  assert.equal(job.lease_token, undefined);
  assert.equal(job.segment_notes_json, undefined);
  const legacy = await adminRewrite(env, {});
  assert.equal(legacy.status, 200);
  assert.equal((await legacy.json() as any).data.stats.ran, true);
  assert.equal(calls, 2);
  assert.equal(takeDiaryMessages(sent).length, 3);
});

test("a source withdrawn during the merge cannot reappear in the diary", async t => {
  const { env, sqlite, sent } = fixture(t, prompt => {
    if (prompt.includes("Segment notes:")) sqlite.prepare("INSERT INTO memory_revocations (namespace, ref) VALUES (?, ?)")
      .run("default", "message:msg_default_20261130_0");
    return groundedReply(prompt);
  });
  env.DIARY_SEGMENT_MESSAGES = "10";
  seedMessages(sqlite, "default", DATE, 11);
  await enqueueDiaryJob(env, { namespace: "default", dateLabel: DATE, trigger: "manual" });
  const [first] = takeDiaryMessages(sent);
  await handleQueueMessage(first, env);
  await handleQueueMessage(takeDiaryMessages(sent)[1], env);
  assert.equal(await getDailyLog(env.DB, { namespace: "default", date: DATE }), null);
  assert.equal(sqlite.prepare("SELECT reason FROM diary_jobs WHERE id=?").get(first.jobId)?.reason, "sources_revoked");
  assert.equal((await readDreamFollowup(env.DB, "default", DATE))?.diary?.status, "skipped");
});

test("the D1 text search matches long UTF-8 phrases and escaped wildcard characters literally", async t => {
  const { env, sqlite } = fixture(t);
  const query = "今天第一次去图书馆找讲旧城区交通规划的那本书并在门口见到同学%_";
  seedMemory(sqlite, "literal", `报告 ${query} 其余文字`);
  seedMemory(sqlite, "different", `报告 ${query.slice(0, -2)}另两字 其余文字`);
  const prepare = env.DB.prepare.bind(env.DB);
  let usedInstr = false;
  env.DB.prepare = (sql) => {
    if (sql.includes("FROM memories WHERE") && sql.includes("ORDER BY pinned DESC")) {
      assert.match(sql, /instr\(lower\(content\), lower\(\?\)\)/);
      assert.doesNotMatch(sql, /LIKE/);
      usedInstr = true;
    }
    return prepare(sql);
  };
  assert.deepEqual((await searchMemoriesByText(env.DB, { namespace: "default", query, limit: 5, tokens: [query] })).map(row => row.id), ["literal"]);
  assert.equal(usedInstr, true);
});

test("monthly review skips malformed provenance and retries a timed-out model call", async t => {
  let calls = 0;
  const { env, sqlite } = fixture(t, (_prompt, system, signal) => {
    assert.match(system, /Review these current memories/);
    calls += 1;
    if (calls === 1) {
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DreamModelTimeoutError()), { once: true }));
    }
    return { proposals: [] };
  });
  env.ENABLE_DREAM = "true";
  seedMemory(sqlite, "eligible", "A synthetic fact for the monthly review.");
  const insert = sqlite.prepare(`INSERT INTO memory_candidates (id,namespace,content,provenance,source,created_at,updated_at)
    VALUES (?, 'default', 'Synthetic candidate', ?, ?, ?, ?)`);
  const bad = ["not JSON", '{"monthly_review":{"entries":42}}', '{"monthly_review":{"entries":["string",{},null,42]}}'];
  for (const [index, value] of bad.entries()) {
    insert.run(String(index), value, DREAM_MONTHLY_REVIEW_SOURCE, DATE, DATE);
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = runMonthlyMemoryReview(env, "default", "2026-11", Date.now() + 300_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  t.mock.timers.tick(120_001);
  assert.deepEqual(await pending, { ran: true, proposals: 0 });
  assert.equal(calls, 2);
});
