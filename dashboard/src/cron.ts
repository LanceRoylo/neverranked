/**
 * Dashboard -- Weekly cron scan runner + email digest
 *
 * Triggered every Monday at 6am UTC via Cloudflare Cron Trigger.
 * 1. Scans all active domains sequentially
 * 2. Sends digest emails to opted-in users with their domain results
 */

import type { Env, Domain, User, ScanResult, GscSnapshot } from "./types";
import { runContentPipeline, runContentOutcomeScan } from "./content-pipeline";
import { runScanStreakCheck, runRoadmapStallCheck } from "./safety-sweeps";
import { runRoadmapRefresh, isRefreshDue } from "./roadmap-refresh";
import { hstMonthKey } from "./lib/hst-month";
import { sendDigestEmail, sendRegressionAlert, REGRESSION_THRESHOLD, type DigestData, type GscDigestData, type RoadmapDigestData } from "./email";
import { sendOnboardingDripEmails } from "./onboarding-drip";
import { sendNurtureDripEmails } from "./nurture-drip";
import { getCitationDigestData, type CitationDigestData } from "./citations";
import { type StateOfAeoLatest } from "./state-of-aeo";
import { detectSnippet } from "./snippet-detector";
import { sendSnippetNudgeDay7, sendSnippetNudgeDay14, sendSnippetDay21Reframe, sendSnippetPauseCheckIn, sendSnippetDriftAlert, sendRoadmapStallNudge } from "./agency-emails";
import { getAgency, resolveAgencyForEmail } from "./agency";
import { createAlertIfFresh } from "./admin-alerts";
import { isReadoutShapeSnapshot } from "./lib/snapshot-shape";
import { monthlyRefreshOverdue, snapshotOverdue, WEEKLY_SNAPSHOT_MAX_AGE_DAYS } from "./lib/monthly-refresh";
import { liveClientSlugs } from "./lib/live-clients";
import { endOfPreviousMonthUTC, buildMonthEndSnapshots, type MonthEndBuildResult } from "./lib/month-end-snapshot";
import { autoGenerateRoadmap } from "./auto-provision";
import { runAutomation } from "./automation";

export async function runWeeklyScans(env: Env): Promise<void> {
  const domains = (await env.DB.prepare(
    "SELECT * FROM domains WHERE active = 1 ORDER BY client_slug, domain"
  ).all<Domain>()).results;

  if (domains.length === 0) return;

  let dispatched = 0;
  let dispatchErrors = 0;

  // --- Phase 1: Dispatch a workflow instance per domain ---
  // Each domain runs in its own Worker invocation with its own
  // 1000-subrequest budget. Failures in one don't affect others, and
  // per-step retries are handled by the Workflows runtime.
  for (const d of domains) {
    try {
      await env.SCAN_DOMAIN_WORKFLOW.create({ params: { domainId: d.id } });
      dispatched++;
    } catch (e) {
      dispatchErrors++;
      console.log(`[cron] failed to dispatch scan workflow for domain ${d.id} (${d.domain}): ${e}`);
    }
  }

  console.log(`Weekly scan dispatched: ${dispatched} workflow instances queued, ${dispatchErrors} dispatch failures, ${domains.length} total`);

  // --- Phase 2: WeeklyExtras dispatch ---
  // 2026-05-10: removed from this Monday-only path. WeeklyExtras now
  // dispatches daily from runDailyTasks() with runSnapshot=runGscAndBackup
  // controlled by day-of-week. This avoids double-dispatching on
  // Mondays (the cron handler runs both runDailyTasks AND runWeeklyScans
  // when it's a Monday). All citations/snapshot/GSC/backup work happens
  // through the daily path now.

  // --- Phase 3/4: REMOVED from this path on 2026-05-18 ---
  // Digest + free-tier fan-out used to run here. The original comment
  // claimed "the cron handler is a separate invocation, so per-user
  // dispatches here have a fresh budget" -- that was FALSE. runWeeklyScans
  // runs via ctx.waitUntil() in the SAME 06:00 scheduled() invocation as
  // runDailyTasks (the citation sweep), so it shares ONE subrequest
  // budget. The sweep drained it and every SEND_DIGEST_WORKFLOW.create()
  // here failed silently (~12 days dead before the heartbeat caught it).
  // Delivery dispatch now lives in dispatchWeeklyDeliveries(), invoked by
  // its own dedicated 06:15 cron trigger (a genuinely separate invocation
  // with its own fresh budget). See scheduled() in index.ts.
}


/** Has a clean measurement pass landed for this client since their last
 *  digest? Compares the month's max clean_runs_on_disk against the max as
 *  of the last send: heartbeats fire daily and repeat the same count until
 *  the next pass, so "the count rose" is the only signal that means a new
 *  reading exists, and it can fire at most once per pass. Clients with no
 *  active measurement_registry row return null: they have no pass cadence
 *  and stay on the Monday calendar. */
export async function newPassSince(
  env: Env,
  clientSlug: string,
  now: Date,
): Promise<{ due: boolean; passesDone: number; target: number } | null> {
  const reg = await env.DB.prepare(
    "SELECT category, full_target FROM measurement_registry WHERE client_slug = ? AND active = 1",
  ).bind(clientSlug).first<{ category: string; full_target: number | null }>();
  if (!reg) return null;

  // digest_state, NOT injection_configs. A measurement-only client has no
  // injection row (hosted injection was retired 2026-07-24) and reading send
  // state from that table made every such client permanently "due". See
  // migrations/0107_digest_state.sql.
  const cfg = await env.DB.prepare(
    "SELECT last_digest_sent_at, held_at_passes FROM digest_state WHERE client_slug = ?",
  ).bind(clientSlug).first<{ last_digest_sent_at: number | null; held_at_passes: number | null }>();
  const lastSent = cfg?.last_digest_sent_at ?? 0;
  // A grader hold is not a failure and must not retry like one. See
  // migration 0116. The daily retry above is deliberate and correct for a
  // transient send failure; for a hold it rebuilds the identical document
  // from the identical passes and is held again for the identical reason.
  // 43 holds in 30 days, 0 client deliveries, same verdict on day 9 as day 1.
  const heldAtPasses = cfg?.held_at_passes ?? 0;

  const month = hstMonthKey(now);
  const row = await env.DB.prepare(
    `SELECT
       MAX(CASE WHEN ok = 1 THEN clean_runs_on_disk END) AS month_max,
       MAX(CASE WHEN ok = 1 AND unixepoch(fired_at) <= ? THEN clean_runs_on_disk END) AS at_last_send
     FROM measurement_heartbeats
     WHERE category = ? AND month = ?`,
  ).bind(lastSent, reg.category, month).first<{ month_max: number | null; at_last_send: number | null }>();

  const monthMax = row?.month_max ?? 0;
  const atLastSend = row?.at_last_send ?? 0;
  // Due when a pass has landed that we have neither digested NOR already
  // been held on. A failed send writes no watermark, so its retry survives.
  const watermark = Math.max(atLastSend, heldAtPasses);
  return {
    due: monthMax > watermark,
    passesDone: monthMax,
    target: Number(reg.full_target ?? 3),
  };
}

/** Revenue-critical delivery dispatch. Runs in its OWN Worker invocation
 *  (06:15 cron trigger, DAILY) so the heavy 06:00 citation sweep cannot
 *  starve it of subrequest budget. Returns counts so the caller can record
 *  an honest cron_runs status -- this path must NEVER log success while
 *  delivering zero.
 *
 *  Cadence (retimed 2026-08-24): clients with an active measurement_registry
 *  row get their digest when a measurement pass completes (three per month,
 *  the 1/11/21 forensic cadence), not on the calendar. A weekly email backed
 *  by a three-passes-a-month instrument had nothing to say most weeks, and
 *  the grader correctly held it; the methodology the client signed calls
 *  day-to-day movement weather and tells them not to act on it. Everyone
 *  else (admins, agency users, clients without a registry row) stays on
 *  Mondays. The free-tier fan-out stays on Mondays. */
/**
 * Client slugs currently inside their BASELINE month, i.e. the calendar month
 * (HST) that measurement_start falls in.
 *
 * WHY THIS EXISTS. A weekly digest is a story about movement. In a baseline
 * month there is no movement to report, because there is nothing yet to move
 * from. On 2026-09-02 five digests were held by the grader for exactly that
 * reason, both Prince Waikiki contacts among them, with the same verdict each
 * time: "Empty 'Needs you' section ... no highlights or narrative, just raw
 * metrics." The grader was right. Measurement had run fine, 264 rows across
 * all seven surfaces. There was simply nothing to say on day two.
 *
 * So the fix is not to loosen the grader, it is to stop asking it to pass an
 * email that should never have been built. Suppressing here is cheaper and
 * more honest than generating, grading and discarding.
 *
 * Months are compared in UTC, deliberately. measurement_start marks a CALENDAR
 * MONTH, not an instant: prince-waikiki is stored as 1788220800, which is
 * 2026-09-01 00:00:00 UTC. An earlier version of this shifted by -10h to "get
 * HST", which moved that value to 2026-08-31 14:00 and computed the baseline
 * month as AUGUST. It matched nothing, suppressed nobody, and five empty
 * digests went out on 2026-09-03 while this function reported success.
 *
 * The unit test shipped with that bug asserted Date.UTC(2026,8,1,10,0,0),
 * i.e. midnight HAWAII, and passed. It tested the assumption rather than the
 * value actually in the table. The tests below now use the real stored
 * integer.
 *
 * A client whose measurement_start is unknown is NOT suppressed: absence of a
 * start date must never silence a paying client.
 */
async function baselineMonthSlugs(env: Env, now: Date): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const rows = (await env.DB.prepare(
      `SELECT client_slug, measurement_start FROM measurement_registry
        WHERE client_slug IS NOT NULL AND measurement_start IS NOT NULL`,
    ).all<{ client_slug: string; measurement_start: number }>()).results;
    const monthKey = (ms: number) => {
      const d = new Date(ms);
      return `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    };
    const cur = monthKey(now.getTime());
    for (const r of rows) {
      const v = Number(r.measurement_start);
      if (!Number.isFinite(v) || v <= 0) continue;
      if (monthKey(v * 1000) === cur) out.add(r.client_slug);
    }
  } catch (e) {
    // Fail OPEN. If this lookup breaks, send the digests. A suppression bug
    // must never become the reason a client hears nothing.
    console.log(`[delivery] baseline-month lookup failed, suppressing nobody: ${e instanceof Error ? e.message : String(e)}`);
  }
  return out;
}

export async function dispatchWeeklyDeliveries(
  env: Env,
  isMonday: boolean,
): Promise<{ digestTotal: number; digestDispatched: number; digestErrors: number; freeOk: boolean }> {
  const { logCronRun } = await import("./lib/cron-log");

  // --- Paid digests: one SendDigestWorkflow per due user ---
  let digestTotal = 0;
  let digestDispatched = 0;
  let digestErrors = 0;
  let digestSuppressed = 0;
  const started = Date.now();
  const now = new Date();
  try {
    const users = (await env.DB.prepare(
      "SELECT id, client_slug FROM users WHERE email_digest = 1"
    ).all<{ id: number; client_slug: string | null }>()).results;

    const baseline = await baselineMonthSlugs(env, now);
    const due: { id: number }[] = [];
    for (const u of users) {
      // Baseline month: nothing has moved yet, so there is no digest to write.
      // Counted and logged, never silent -- a suppressed send and a broken
      // send must not look the same from the outside.
      if (u.client_slug && baseline.has(u.client_slug)) { digestSuppressed++; continue; }
      const pass = u.client_slug ? await newPassSince(env, u.client_slug, now) : null;
      if (pass === null ? isMonday : pass.due) due.push({ id: u.id });
    }
    digestTotal = due.length;
    for (const u of due) {
      try {
        await env.SEND_DIGEST_WORKFLOW.create({ params: { userId: u.id } });
        digestDispatched++;
      } catch (e) {
        digestErrors++;
        console.log(`[delivery] failed to dispatch digest for user ${u.id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } catch (e) {
    digestErrors++;
    console.log(`[delivery] failed to enumerate digest users: ${e instanceof Error ? e.message : String(e)}`);
  }
  // SEND_DIGEST_WORKFLOW.create() proves only that the job was ENQUEUED.
  // Everything that can actually fail -- gathering per-user data, building
  // the template, the QA preflight, the Resend call -- happens inside
  // SendDigestWorkflow, where this function cannot see it.
  //
  // Reporting the enqueue count as if it were a delivery count is what hid
  // a 77-day outage: from 2026-05-11 this row read "dispatched=8/8
  // errors=0" every single Monday while email_delivery_log recorded 51
  // consecutive digest failures and 25 of 40 workflow instances errored.
  // The heartbeat then read this row and pronounced the digest healthy.
  //
  // Two changes. Say what is actually known ("enqueued"), and reconcile the
  // PREVIOUS cycle's real outcome from email_delivery_log -- the table that
  // told the truth the whole time. A cycle where nothing was delivered is a
  // failure no matter how cleanly it enqueued.
  let priorDelivered = 0;
  let priorFailed = 0;
  let priorHeld = 0;
  try {
    const prior = await env.DB.prepare(
      `SELECT
         SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS delivered,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         SUM(CASE WHEN status = 'held'   THEN 1 ELSE 0 END) AS held
       FROM email_delivery_log
       WHERE type = 'digest' AND created_at > unixepoch() - 12*86400`
    ).first<{ delivered: number | null; failed: number | null; held: number | null }>();
    priorDelivered = prior?.delivered ?? 0;
    priorFailed = prior?.failed ?? 0;
    priorHeld = prior?.held ?? 0;
  } catch (e) {
    console.log(`[delivery] prior-cycle reconcile failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const enqueueClean = digestErrors === 0 && digestDispatched === digestTotal;
  // No delivery in the reconcile window while users were due means the
  // pipeline is broken downstream of us, even if every enqueue succeeded.
  // A held digest is the quality gate working, not a broken pipeline, so it
  // must not read as "failure". Nothing delivered AND nothing held means the
  // send path itself is down, which is the case this flag exists to catch.
  const deliveryDead = digestTotal > 0 && priorDelivered === 0 && priorHeld === 0;
  // digestTotal === 0 means one of two VERY different things, and the first
  // version of this check conflated them:
  //   (a) nothing was due -- no pass landed, not a Monday. Normal, and the
  //       normal state most days under pass cadence.
  //   (b) the enumeration THREW, so nothing was ever counted. digestTotal is
  //       still at its initial 0 and the catch only bumped digestErrors.
  // Reporting (b) as "no digests due today" would be a synthetic success of
  // exactly the kind that hid the 77-day outage. Caught live 2026-08-25: the
  // digest_state query shipped before its migration, so every measurement
  // client would have thrown, and this line would have called it success.
  // A zero-due day is only clean if nothing errored on the way to zero.
  const nothingDue = digestTotal === 0 && digestErrors === 0;
  const digestStatus =
    nothingDue
      ? "success"
      : deliveryDead || digestDispatched === 0
        ? "failure"
        : enqueueClean && priorFailed === 0 && priorHeld === 0
          ? "success"
          : "partial";
  await logCronRun(
    env,
    "digest_dispatch",
    digestStatus,
    Date.now() - started,
    // Suppression is a THIRD state and must not read as the first. "No digests
    // due (pass cadence)" and "everyone due was suppressed for being in a
    // baseline month" are different facts, and collapsing them would repeat
    // exactly the conflation the block above exists to prevent.
    nothingDue
      ? (digestSuppressed > 0
          ? `no digests sent: ${digestSuppressed} suppressed (baseline month), 0 otherwise due`
          : "no digests due today (pass cadence)")
      : digestTotal === 0
        ? `ENUMERATION FAILED: 0 counted with ${digestErrors} error(s) -- not a quiet day`
        : `enqueued=${digestDispatched}/${digestTotal} errors=${digestErrors}`
          + (digestSuppressed > 0 ? ` suppressed=${digestSuppressed}` : "")
          + ` | last12d delivered=${priorDelivered} held=${priorHeld} failed=${priorFailed}`
  );
  console.log(`[delivery] digest_dispatch ${digestStatus}: ${digestDispatched}/${digestTotal} (errors=${digestErrors}, suppressed=${digestSuppressed})`);

  // --- Free-tier weekly digest fan-out (small per-user load, inline) ---
  // Stays on the Monday calendar: free-tier users have no measurement
  // pass cadence, and this function now runs daily.
  let freeOk = true;
  try {
    if (isMonday) {
      const { runFreeWeeklyDigests } = await import("./free-cron");
      await runFreeWeeklyDigests(env);
    }
  } catch (e) {
    freeOk = false;
    console.log(`[delivery] free weekly digest sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // The founder weekly_summary_email used to run here too, but it
  // consistently failed with "Too many subrequests by single Worker
  // invocation" because digest_dispatch + free weekly digests had
  // already burned the per-invocation budget. Moved 2026-05-23 to its
  // own dedicated cron trigger ("30 6 * * *", Mondays only) routed
  // from index.ts scheduled(). Fresh invocation, fresh subrequest
  // budget. See the cron === "30 6 * * *" branch in scheduled().

  return { digestTotal, digestDispatched, digestErrors, freeOk };
}

/** Send digest emails. If `usersOverride` is supplied, only those users
 *  are processed (used by SendDigestWorkflow to scope to one user per
 *  invocation, since per-user gather queries blow past the per-Worker
 *  subrequest cap when fanned out inline). With no override, all
 *  email_digest=1 users are loaded -- the legacy code path. */
export async function sendWeeklyDigests(
  domains: Domain[],
  env: Env,
  usersOverride?: User[]
): Promise<void> {
  const users = usersOverride ?? (await env.DB.prepare(
    "SELECT * FROM users WHERE email_digest = 1"
  ).all<User>()).results;

  if (users.length === 0) {
    console.log("No users opted in for digest emails");
    return;
  }

  // Build a map of client_slug -> primary domains (non-competitor)
  const clientDomains = new Map<string, Domain[]>();
  for (const d of domains) {
    if (d.is_competitor) continue;
    const arr = clientDomains.get(d.client_slug) || [];
    arr.push(d);
    clientDomains.set(d.client_slug, arr);
  }

  let sent = 0;
  let failed = 0;

  // State of AEO is retired (surface pruned 2026-07-01, generator dead
  // since 2026-05-11, schedule disabled 2026-07-27). The fetch degraded
  // gracefully to null by design, which is why nobody noticed the block
  // had silently vanished from every digest since May. Passing null
  // explicitly rather than fetching a URL known to 404 on every Monday
  // fanout: the honest state is "there is no industry block", not "the
  // industry block failed to load again".
  const stateOfAeo = null;

  for (const user of users) {
    // Admin sees all domains, clients see their own
    const userDomains = user.role === "admin"
      ? domains.filter(d => !d.is_competitor)
      : (user.client_slug ? clientDomains.get(user.client_slug) || [] : []);

    if (userDomains.length === 0) continue;

    // Gather scan data for each domain
    const digests: DigestData[] = [];
    for (const d of userDomains) {
      const recent = (await env.DB.prepare(
        "SELECT * FROM scan_results WHERE domain_id = ? ORDER BY scanned_at DESC LIMIT 2"
      ).bind(d.id).all<ScanResult>()).results;

      const latest = recent[0];
      const previous = recent[1] || null;

      if (latest && !latest.error) {
        digests.push({
          domain: d.domain,
          domainId: d.id,
          clientSlug: d.client_slug,
          latest,
          previous,
        });
      }
    }

    if (digests.length === 0) continue;

    // Gather citation data for each client_slug in the digest
    const citationDataMap = new Map<string, CitationDigestData>();
    const gscDataMap = new Map<string, GscDigestData>();
    const slugsSeen = new Set<string>();
    for (const d of digests) {
      if (slugsSeen.has(d.clientSlug)) continue;
      slugsSeen.add(d.clientSlug);
      const cData = await getCitationDigestData(d.clientSlug, env);
      if (cData) citationDataMap.set(d.clientSlug, cData);

      // Gather GSC data
      const gscSnaps = (await env.DB.prepare(
        "SELECT * FROM gsc_snapshots WHERE client_slug = ? ORDER BY date_end DESC LIMIT 2"
      ).bind(d.clientSlug).all<GscSnapshot>()).results;
      if (gscSnaps.length > 0) {
        const latest = gscSnaps[0];
        const prev = gscSnaps[1] || null;
        let topQuery: string | null = null;
        try {
          const queries: { query: string; clicks: number }[] = JSON.parse(latest.top_queries);
          if (queries.length > 0) topQuery = queries[0].query;
        } catch {}
        gscDataMap.set(d.clientSlug, {
          clientSlug: d.clientSlug,
          clicks: latest.clicks,
          impressions: latest.impressions,
          ctr: latest.ctr,
          position: latest.position,
          prevClicks: prev ? prev.clicks : null,
          prevImpressions: prev ? prev.impressions : null,
          topQuery,
          dateRange: latest.date_start + " to " + latest.date_end,
        });
      }
    }

    // Gather roadmap data per client_slug
    const roadmapDataMap = new Map<string, RoadmapDigestData>();
    const rmSlugsSeen = new Set<string>();
    const oneWeekAgo = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60;
    for (const d of digests) {
      if (rmSlugsSeen.has(d.clientSlug)) continue;
      rmSlugsSeen.add(d.clientSlug);
      const total = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM roadmap_items WHERE client_slug = ?"
      ).bind(d.clientSlug).first<{ cnt: number }>();
      const done = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM roadmap_items WHERE client_slug = ? AND status = 'done'"
      ).bind(d.clientSlug).first<{ cnt: number }>();
      const inProg = await env.DB.prepare(
        "SELECT COUNT(*) as cnt FROM roadmap_items WHERE client_slug = ? AND status = 'in_progress'"
      ).bind(d.clientSlug).first<{ cnt: number }>();
      const recentDone = (await env.DB.prepare(
        "SELECT title FROM roadmap_items WHERE client_slug = ? AND status = 'done' AND completed_at > ? ORDER BY completed_at DESC LIMIT 3"
      ).bind(d.clientSlug, oneWeekAgo).all<{ title: string }>()).results;
      // Citation-gap delta: items added or auto-resolved in the last
      // week with refresh_source / completed_by = 'citation_gap'.
      // Limit 3 each to match the recently-completed line cap and
      // keep the email block scannable.
      const newGapItems = (await env.DB.prepare(
        "SELECT title FROM roadmap_items WHERE client_slug = ? AND refresh_source = 'citation_gap' AND created_at > ? AND status NOT IN ('done', 'cancelled') ORDER BY created_at DESC LIMIT 3"
      ).bind(d.clientSlug, oneWeekAgo).all<{ title: string }>()).results;
      const gapResolved = (await env.DB.prepare(
        "SELECT title FROM roadmap_items WHERE client_slug = ? AND completed_by = 'citation_gap' AND completed_at > ? ORDER BY completed_at DESC LIMIT 3"
      ).bind(d.clientSlug, oneWeekAgo).all<{ title: string }>()).results;

      if (total && total.cnt > 0) {
        roadmapDataMap.set(d.clientSlug, {
          clientSlug: d.clientSlug,
          total: total.cnt,
          done: done?.cnt || 0,
          inProgress: inProg?.cnt || 0,
          // Dedupe by title: roadmap_items can hold same-title rows
          // (citation-gap auto-creation re-adds an item that already
          // exists), which surfaced as the grader-flagged duplicate
          // "Publish canonical bio on social" line in completed items.
          recentlyCompleted: [...new Set(recentDone.map(r => r.title))],
          newGapItems: newGapItems.length > 0 ? [...new Set(newGapItems.map(r => r.title))] : undefined,
          gapResolved: gapResolved.length > 0 ? [...new Set(gapResolved.map(r => r.title))] : undefined,
        });
      }
    }

    // Generate a simple unsub token (base64 of user id + email)
    const unsubToken = btoa(`${user.id}:${user.email}`).replace(/=/g, "");

    // White-label branding: agency for Mode-2 clients, null otherwise.
    const agency = await resolveAgencyForEmail(env, { email: user.email });

    // Pull pending client events for every domain in this digest so the
    // renderer can show a "this week's highlights" section. Respect
    // per-client digest_cadence (weekly vs biweekly) and skip if the
    // last send is too recent. Track which event ids land in this
    // digest so we can mark them delivered after send.
    const { getPendingEvents, markEventsDelivered, getNviReportForDigest, markNviReportSent } = await import("./client-events");
    const { getActionsDigestSection } = await import("./client-actions/digest");
    const eventsByClient = new Map<string, Array<{ kind: string; severity: "info" | "win" | "concern"; title: string; body: string | null; occurred_at: number }>>();
    const nviByClient = new Map<string, { id: number; reporting_period: string; ai_presence_score: number; prev_score: number | null; prompts_evaluated: number; citations_found: number; insight: string | null; action: string | null; pdf_url: string | null }>();
    const actionsByClient = new Map<string, { client_slug: string; total_pending: number; items: Array<{ type: string; title: string; status_label: string; cta_url: string }> }>();
    const nviIdsToMark: number[] = [];
    const eventIdsToMark: number[] = [];
    const nowEpoch = Math.floor(Date.now() / 1000);
    const cadenceSkipSlugs = new Set<string>();
    // Pass framing (2026-08-24): clients on the measurement pass cadence
    // get a "Reading N of M" label in subject and header instead of week
    // framing. Computed here, threaded through to the renderer.
    const passInfoByClient = new Map<string, { passesDone: number; target: number }>();
    for (const d of digests) {
      const pass = await newPassSince(env, d.clientSlug, new Date(nowEpoch * 1000));
      if (pass) {
        passInfoByClient.set(d.clientSlug, { passesDone: pass.passesDone, target: pass.target });
        // Pass cadence supersedes the weekly/biweekly calendar knob: the
        // dispatch gate already decided this client is due (a new clean
        // pass landed), so the recency skip below must not veto it.
        // fall through to event gathering
      } else {
        // Split read: digest_cadence is a client SETTING the inject-admin UI
        // owns and still lives on injection_configs. last_digest_sent_at is
        // SEND STATE and moved to digest_state (migration 0107) -- reading it
        // from injection_configs here would use a frozen value.
        const cfg = await env.DB.prepare(
          `SELECT ic.digest_cadence AS digest_cadence, ds.last_digest_sent_at AS last_digest_sent_at
             FROM injection_configs ic
             LEFT JOIN digest_state ds ON ds.client_slug = ic.client_slug
            WHERE ic.client_slug = ?`,
        ).bind(d.clientSlug).first<{ digest_cadence: string | null; last_digest_sent_at: number | null }>();
        if (cfg?.digest_cadence === "biweekly" && cfg.last_digest_sent_at && nowEpoch - cfg.last_digest_sent_at < 13 * 86400) {
          cadenceSkipSlugs.add(d.clientSlug);
          continue;
        }
      }
      // SCREEN BEFORE RENDERING. getPendingEvents returns everything
      // undelivered with no time bound, which was fine while delivery
      // worked and catastrophic after a blackout: the first automated v2
      // dispatch (2026-08-16) dumped a three-month backlog, 7 to 84 days
      // old, into five digests as though it were this week's news. The
      // grader held all five and was right on every count.
      //
      // A stale fact printed beside current numbers reads as the product
      // contradicting itself: "citations dropped to zero" from June next
      // to today's 18/18 coverage. Screening drops those, drops events
      // naming a domain outside this client's cohort (a real May misfile
      // put neverranked.com at the top of Montaic's section), and keeps
      // only the newest statement of each kind per domain.
      //
      // Dropped events are EXPIRED, not left pending. Leaving them would
      // rebuild the same backlog for next week.
      const bundle = await getPendingEvents(env, d.clientSlug);
      if (bundle.events.length > 0) {
        const { screenEvents } = await import("./event-hygiene");
        const cohort = (
          await env.DB.prepare(
            `SELECT domain FROM domains WHERE client_slug = ? AND active = 1`,
          ).bind(d.clientSlug).all<{ domain: string }>()
        ).results.map((r) => r.domain);

        const { keep, drop } = screenEvents(bundle.events, cohort, nowEpoch);

        if (drop.length > 0) {
          console.log(
            `[digest] ${d.clientSlug}: dropped ${drop.length} event(s) — ` +
              drop.map((x) => `#${x.event.id} ${x.why}`).join("; "),
          );
          // Expire in place. delivered_in_digest_id = 0 means "resolved,
          // never sent", which keeps the row for forensics while making
          // it invisible to every future pending query.
          const expired = drop.map((x) => x.event.id).filter((id): id is number => typeof id === "number");
          if (expired.length > 0) {
            await env.DB.prepare(
              `UPDATE client_events SET delivered_in_digest_id = 0 WHERE id IN (${expired.map(() => "?").join(",")})`,
            ).bind(...expired).run();
          }
        }

        if (keep.length > 0) {
          eventsByClient.set(d.clientSlug, keep.map((e) => ({
            kind: e.kind, severity: e.severity, title: e.title, body: e.body ?? null, occurred_at: e.occurred_at,
          })));
          for (const ev of keep) if (typeof ev.id === "number") eventIdsToMark.push(ev.id);
        }
      }
      // NVI: pull the latest approved-but-unsent report for this client.
      // Hold-back logic (score dropped > 15 pts) lives inside the helper
      // and returns held_back=true so we don't include it in the digest.
      const nvi = await getNviReportForDigest(env, d.clientSlug);
      if (nvi && !nvi.held_back) {
        nviByClient.set(d.clientSlug, {
          id: nvi.id,
          reporting_period: nvi.reporting_period,
          ai_presence_score: nvi.ai_presence_score,
          prev_score: nvi.prev_score,
          prompts_evaluated: nvi.prompts_evaluated,
          citations_found: nvi.citations_found,
          insight: nvi.insight,
          action: nvi.action,
          pdf_url: nvi.pdf_url,
        });
        nviIdsToMark.push(nvi.id);
      }

      // Things to do: pending FAQ proposals + unfinished walkthroughs.
      // The renderer skips the section entirely when this is null.
      try {
        const actions = await getActionsDigestSection(env, d.clientSlug);
        if (actions) {
          actionsByClient.set(d.clientSlug, actions);
        }
      } catch (e) {
        console.log(`[digest] actions section failed for ${d.clientSlug}: ${e}`);
      }
    }
    // If every domain in this digest is on biweekly cooldown, skip the
    // send entirely rather than mail an empty digest.
    const allSkipped = digests.every((d) => cadenceSkipSlugs.has(d.clientSlug));
    if (allSkipped) {
      continue;
    }

    const ok = await sendDigestEmail(user.email, user.name, digests, env, citationDataMap, gscDataMap, roadmapDataMap, unsubToken, agency, stateOfAeo, eventsByClient, nviByClient, actionsByClient, "digest", passInfoByClient);
    if (ok) {
      sent++;
      // Mark events delivered (use digest id = 0 since we don't persist
      // a digest row per send today; the non-null sentinel is enough to
      // exclude these events from next week's bundle).
      if (eventIdsToMark.length > 0) {
        try {
          await markEventsDelivered(env, eventIdsToMark, 0);
        } catch (e) {
          console.log(`[digest] markEventsDelivered failed: ${e}`);
        }
      }
      // Mark NVI reports as sent so they don't reappear in next week's
      // digest. Hold-back reports were never added to nviIdsToMark so
      // they stay 'approved' until Lance reviews + sends manually.
      for (const nviId of nviIdsToMark) {
        try {
          await markNviReportSent(env, nviId);
        } catch (e) {
          console.log(`[digest] markNviReportSent failed for ${nviId}: ${e}`);
        }
      }
      // Bump last_digest_sent_at per client so cadence gating works.
      // ONLY when this send went to that client's own user. Admin and
      // agency digests contain every client's domains, and before this
      // guard an admin send bumped every client's timestamp -- observed
      // live 2026-08-24: all three HTC recipients FAILED at 06:15:29,
      // then the admin sends bumped HTC's last_digest_sent_at at
      // 06:15:30 anyway. Under pass cadence that combination marks the
      // pass as digested while the client got nothing, and cancels the
      // daily retry that a held/failed send is supposed to get.
      for (const d of digests) {
        if (cadenceSkipSlugs.has(d.clientSlug)) continue;
        if (user.client_slug !== d.clientSlug) continue;
        try {
          // UPSERT, not UPDATE. The UPDATE it replaces matched zero rows for
          // any client without an injection_configs row, silently, inside this
          // same swallowing catch -- so the send was never recorded and the
          // gate re-fired forever. A first-time client now writes its own row.
          const res = await env.DB.prepare(
            `INSERT INTO digest_state (client_slug, last_digest_sent_at, updated_at)
             VALUES (?, ?, unixepoch())
             ON CONFLICT (client_slug) DO UPDATE
               SET last_digest_sent_at = excluded.last_digest_sent_at,
                   updated_at          = excluded.updated_at`,
          ).bind(d.clientSlug, nowEpoch).run();
          // Never let a zero-row write pass as success again. This is the one
          // statement standing between "sent once per pass" and "sent daily".
          if (!res.success || (res.meta?.changes ?? 0) === 0) {
            console.log(`[digest] CRITICAL: send-state not recorded for ${d.clientSlug} -- gate will re-fire`);
          }
        } catch (e) {
          console.log(`[digest] CRITICAL: send-state write threw for ${d.clientSlug}: ${e}`);
        }
      }
      try {
        await env.DB.prepare(
          "INSERT INTO email_log (email, type, created_at) VALUES (?, 'digest', ?)"
        ).bind(user.email, nowEpoch).run();
      } catch {
        // Non-critical logging
      }
    } else {
      failed++;
    }

    // Small delay between emails to respect Resend rate limits
    await new Promise(r => setTimeout(r, 200));
  }

  console.log(`Digest emails: ${sent} sent, ${failed} failed, ${users.length} eligible`);
}

/**
 * Citation sweep dispatch: one CitationKeywordWorkflow per (client, keyword),
 * plus the Monday-only WeeklyExtras rollup.
 *
 * SPLIT OUT OF runDailyTasks 2026-09-01. This half staggers dispatch at 2s per
 * keyword, so its wall clock grows linearly with the roster (~4 min at 125
 * keywords, and every new client adds to it). It used to sit at the TOP of one
 * 780-line runDailyTasks, which put every maintenance task -- including the
 * 24th monthly memo drafts, the customer deliverable -- behind that sleep on a
 * shared invocation budget. Evidence: 2026-08-31, the night the roster grew by
 * 30 keywords, measurement completed (596 rows, all 7 engines) but the
 * daily_tasks completion row was never written, i.e. the invocation ended
 * before the tail. The two halves are independent, so they now run
 * concurrently under separate waitUntil calls in index.ts.
 *
 * Keeps the task_name 'daily_tasks' so the existing overdue alarm,
 * /admin/health, and the hub heartbeat keep reading the same signal.
 */
export async function runCitationDispatch(env: Env): Promise<void> {
  // --- Citations daily dispatch ---
  // One CitationKeywordWorkflow per (client, keyword). Each instance
  // gets its own 1000-subrequest budget, which is the only path that
  // reliably completes the full roster (verified empirically:
  // multi-step approaches inside one workflow exhausted the shared
  // budget after ~2 keywords). Then WeeklyExtrasWorkflow runs the
  // snapshot rollup + Monday-only GSC/backup on top.
  // Instrument probe: which model version did each surface actually serve
  // today, and did it change? Own try/catch, same isolation reasoning as
  // everything else in here. See lib/instrument-check.ts for why this is a
  // probe rather than capture inside the measurement path.
  //
  // RUNS BEFORE THE SWEEP DISPATCHES (moved 2026-08-30). It used to run
  // after, which put its single tiny call inside the sweep's own 80,000 TPM
  // burst: it was 429d every time and recorded nothing, on both days it ever
  // ran. That silence read as an engine outage when it was collateral damage
  // from our own dispatch shape. Reading the instrument must not be blocked
  // by the measurement it exists to qualify.
  //
  // SKIPPED WHEN NOTHING IS MEASURED (2026-12-08). With no armed keywords the
  // sweep below dispatches nothing, and five paid calls a day to qualify an
  // empty measurement is spend with no purpose.
  try {
    const { checkInstrumentVersions, hasActiveMeasurement } = await import("./lib/instrument-check");
    if (await hasActiveMeasurement(env)) {
      await checkInstrumentVersions(env);
    } else {
      console.log("[cron daily] instrument probe skipped: no active citation keywords");
    }
  } catch (e) {
    console.log(`[cron daily] instrument probe failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    const { planCitationRun } = await import("./citations");
    const plan = await planCitationRun(env);
    let dispatched = 0;
    let dispatchErrors = 0;
    for (const item of plan.items) {
      try {
        await env.CITATION_KEYWORD_WORKFLOW.create({
          params: {
            clientSlug: item.clientSlug,
            keywordId: item.keywordId,
            // Scheduled sweep only. The manual "Run now" button omits this so
            // a human clicking it still gets an answer in seconds.
            spread: true,
          },
        });
        dispatched++;
        // 2026-08-28: stagger. Creating ~98 instances in a tight loop
        // starts them all at once; OpenAI (slowest engine, 9-16s per
        // call) stops writing ~60s into the sweep while the fast
        // engines finish. Minute-level evidence from the 06:00 UTC
        // run: anthropic wrote 45 rows in minute 00 and 15 more in
        // minute 01; openai wrote 23 in minute 00 and ZERO in minute
        // 01. Spreading dispatch keeps concurrent in-flight calls low.
        // Root cause is not yet identified -- this is a mitigation, and
        // the [engine-failure] logging deployed 08-28 will name the
        // actual error on the next 06:00 UTC sweep.
        // 2s, not 250ms. The 250ms was a guess made on 2026-08-29 before the
        // cause was known; it spread 60 dispatches across 15 seconds, which is
        // still a burst against an 80,000 TPM ceiling. At 2s the roster spreads
        // over ~2 minutes and the per-call backoff in citations.ts absorbs the
        // rest. Kept well under the scheduled handler's wall-clock budget.
        // 250ms, down from 2s. The 2s existed to spread the roster against
        // the OpenAI TPM ceiling, but it burned ~3 minutes of the scheduled
        // handler's wall clock to buy a 3-minute spread that was still too
        // narrow. Pacing now happens inside each workflow (SPREAD_SECONDS in
        // workflows/citation-keyword.ts), which is both wider and free, so
        // this delay goes back to being only what it should be: politeness
        // toward the workflow-creation API.
        await new Promise((r) => setTimeout(r, 250));
      } catch (e) {
        dispatchErrors++;
        console.log(`[cron daily] failed to dispatch citation-keyword workflow for ${item.clientSlug}/${item.keywordId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    console.log(`[cron daily] dispatched ${dispatched}/${plan.items.length} citation-keyword workflows (${dispatchErrors} errors) across ${plan.clientSlugs.length} clients`);
  } catch (e) {
    console.log(`[cron daily] citations dispatch failed: ${e instanceof Error ? e.message : String(e)}`);
  }


  // Snapshot rollup + Monday-only GSC/backup -- separate try/catch so
  // a citation-dispatch failure above does not skip the snapshot path.
  // 2026-05-11: the prior architecture nested this under the citation
  // try-block. Verified empirically the Monday 06:00 UTC cron did not
  // produce a WeeklyExtras workflow instance despite isMonday=true and
  // citation dispatches succeeding -- moved to its own block so the
  // dispatch path is independent of upstream citation logic.
  //
  // The WeeklyExtras workflow itself sleeps ~5 min before the snapshot
  // step so per-keyword workflows have time to complete and write rows
  // before snapshot reads from citation_runs. Verified at deploy time.
  try {
    const isMonday = new Date().getUTCDay() === 1;
    if (isMonday) {
      await env.WEEKLY_EXTRAS_WORKFLOW.create({
        params: {
          runSnapshot: true,
          snapshotLookbackDays: 7,
          runGscAndBackup: true,
          // Replicates run INSIDE the workflow, one step per group. Doing them
          // inline here would be up to 81 sequential API calls in one handler,
          // which is the shape that silently truncated the citation sweep in
          // May and reported success anyway.
          runReplicates: true,
        },
      });
      console.log(`[cron daily] dispatched weekly-extras workflow (snapshot+gsc+backup, Monday)`);

    } else {
      console.log(`[cron daily] skipping weekly-extras (not Monday, UTC day=${new Date().getUTCDay()})`);
    }
  } catch (e) {
    console.log(`[cron daily] failed to dispatch weekly-extras workflow: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Daily maintenance: drip emails, sweeps, watchdogs, monthly memo drafts.
 *
 * Everything that used to follow the citation dispatch inside runDailyTasks.
 * Runs concurrently with it now -- see runCitationDispatch above for why.
 * Ordering within this function is unchanged, and each step keeps its own
 * try/catch so one failure cannot silence the monitors after it.
 */
/** The evaluation layer: what ran, what it means, and what is no longer true.
 *
 *  SPLIT OUT OF runDailyMaintenance 2026-09-13, because it was judging data
 *  that did not exist yet.
 *
 *  The citation sweep is asynchronous. runCitationDispatch() creates one
 *  Cloudflare Workflow per keyword and returns immediately, and those
 *  workflows write their rows over the following ~20 minutes. These four
 *  checks were running in the same 06:00 invocation, about two minutes after
 *  dispatch, so every night they scored the PREVIOUS day and presented it as
 *  today.
 *
 *  Measured 2026-09-13: anomaly_detection ran 06:02:19 and the sweep's rows
 *  landed 06:21 to 06:23. OpenAI had recovered fully that night, 29 runs
 *  level with every peer, and the morning briefing still carried "openai:
 *  row count dropped" and "openai: behind the other surfaces". The same lag
 *  kept an instrument_probe_failed alert open at 24h, because autoCloseAlerts
 *  asks whether the engine has rows in the last 24h and could not yet see the
 *  ones that arrived nineteen minutes later.
 *
 *  An alerting layer that cries wolf every morning gets discounted, and then
 *  the real one is missed. So this now runs on the 06:30 trigger, after the
 *  sweep has finished writing.
 *
 *  ORDER IS load-BEARING and is preserved exactly: detection and health check
 *  produce alerts, dedupe collapses them to one canonical row per engine, and
 *  auto-close only ever considers that canonical row. */
/** Did every keyword write a row? Runs on the 17:00 trigger, ahead of the
 *  morning briefing, not with the 06:30 evaluation: the sweep writes until
 *  about 06:41, so at 06:30 this deferred every night for six weeks.
 *
 *  WIRED 2026-09-14, after five nights of dispatching 78 keywords and writing
 *  67 with no alarm anywhere. The engine checks compare an engine to its own
 *  baseline, or to its peers, or measure its empty-response rate. One client's
 *  eleven keywords went dark on every engine at once, so every engine stayed in
 *  proportion to itself, the peers agreed with each other, and there were no
 *  responses to be empty. Nothing was comparing what the planner asked for
 *  against what came back. */
export async function runSweepCoverageCheck(env: Env): Promise<void> {
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { checkSweepCoverage, DEFERRED_DETAIL } = await import("./lib/sweep-coverage");
    const started = Date.now();
    const r = await checkSweepCoverage(env);
    // A deferral judged nothing, so it must never log as a success.
    await logCronRun(env, "sweep_coverage", r.deferred || r.darkKeywords > 0 ? "partial" : "success", Date.now() - started,
      r.deferred
        ? `${DEFERRED_DETAIL} alerted=${r.alerted}`
        : `dark=${r.darkKeywords}/${r.activeKeywords} alerted=${r.alerted}${r.fullyDark.length ? ` fullyDark=${r.fullyDark.join(",")}` : ""}`);
    console.log(`[cron] sweep_coverage: ${r.deferred ? "deferred" : `${r.darkKeywords}/${r.activeKeywords} dark`}`);
  } catch (e) {
    console.log(`[cron] sweep_coverage failed: ${e instanceof Error ? e.message : String(e)}`);
    try {
      const { logCronRun } = await import("./lib/cron-log");
      await logCronRun(env, "sweep_coverage", "failure", undefined, e instanceof Error ? e.message : String(e));
    } catch { /* logging is best-effort */ }
  }
}

export async function runPostSweepEvaluation(env: Env): Promise<void> {
  // Question-set drift, FIRST, because it invalidates every comparison the
  // checks below make.
  //
  // WIRED 2026-09-13. src/lib/query-set.ts was written complete: hashing,
  // versioning, diffing, and an alert type registered in triage whose own text
  // says "any month-over-month comparison spanning this point is not
  // like-for-like". Nothing ever called it. The table held one row per client,
  // every one with prev_hash NULL, so there was never a prior to diff against
  // and query_set_changed had fired zero times in its life.
  //
  // What that cost, found the same day: a client's set grew from 18 questions
  // to 22 while its engagement plan promised "locked 18-question set, frozen
  // and hashed per run". The September memo then reported six newly-added
  // questions as rises "from 0%" and led with an eleven-point gain. On the
  // original 18 the same client was DOWN four points. A detector that is built
  // and not called is indistinguishable from one that was never written.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { sweepQuerySets } = await import("./lib/query-set");
    const started = Date.now();
    await sweepQuerySets(env);
    await logCronRun(env, "query_set_sweep", "success", Date.now() - started);
    console.log(`[cron] query_set_sweep: done`);
  } catch (e) {
    console.log(`[cron] query_set_sweep failed: ${e instanceof Error ? e.message : String(e)}`);
    try {
      const { logCronRun } = await import("./lib/cron-log");
      await logCronRun(env, "query_set_sweep", "failure", undefined, e instanceof Error ? e.message : String(e));
    } catch { /* logging is best-effort */ }
  }

  // Anomaly detection. Compares last-24h metrics vs 14-day baseline,
  // creates admin_alerts for engine empty-rate spikes, row-count drops,
  // and cron tasks that missed cadence. Idempotent: skips duplicate
  // alerts that already exist unread. The layer that would have caught
  // tonight's three engine bugs automatically the morning after each
  // one happened.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { runAnomalyDetection } = await import("./lib/anomaly-detection");
    const started = Date.now();
    const r = await runAnomalyDetection(env);
    await logCronRun(env, "anomaly_detection", r.totalAlerts > 0 ? "partial" : "success", Date.now() - started,
      `engineAlerts=${r.engineAlerts} cronAlerts=${r.cronAlerts}`);
    console.log(`[cron] anomaly_detection: ${r.totalAlerts} alerts (${r.engineAlerts} engine, ${r.cronAlerts} cron)`);
  } catch (e) {
    console.log(`[cron] anomaly_detection failed: ${e instanceof Error ? e.message : String(e)}`);
    try {
      const { logCronRun } = await import("./lib/cron-log");
      await logCronRun(env, "anomaly_detection", "failure", undefined, e instanceof Error ? e.message : String(e));
    } catch { /* logging is best-effort */ }
  }

  // Engine self-healing health check (Phase 4). Catches engines stuck
  // in a persistently-broken state that anomaly detection misses (the
  // gap that hid Anthropic's dead model name for weeks before tonight).
  // Auto-degrades engines whose 7d empty rate exceeds 40%. Auto-recovers
  // when 24h empty rate drops below 20%. Never auto-disables -- that's
  // a Lance decision.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { runEngineHealthCheck } = await import("./lib/engine-health-check");
    const started = Date.now();
    const r = await runEngineHealthCheck(env);
    await logCronRun(env, "engine_health_check", r.transitions > 0 ? "partial" : "success", Date.now() - started,
      `degraded=${r.degradedCount} recovered=${r.recoveredCount} alerts=${r.alerts}`);
    console.log(`[cron] engine_health_check: ${r.transitions} transitions (${r.degradedCount} degraded, ${r.recoveredCount} recovered)`);
  } catch (e) {
    console.log(`[cron] engine_health_check failed: ${e instanceof Error ? e.message : String(e)}`);
    try {
      const { logCronRun } = await import("./lib/cron-log");
      await logCronRun(env, "engine_health_check", "failure", undefined, e instanceof Error ? e.message : String(e));
    } catch { /* logging is best-effort */ }
  }

  // Alert dedupe. Both anomaly detection and engine health check can
  // flag the same engine for related root causes. Without this cleanup,
  // Lance reads multiple alerts about one issue. Keeps the oldest
  // unread per (engine, 24h window) as canonical, auto-acks the rest.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { dedupeRelatedAlerts } = await import("./lib/alert-dedupe");
    const started = Date.now();
    const r = await dedupeRelatedAlerts(env);
    await logCronRun(env, "alert_dedupe", "success", Date.now() - started,
      `scanned=${r.scanned} acked=${r.acked} groups=${r.groups}`);
    console.log(`[cron] alert_dedupe: scanned ${r.scanned}, acked ${r.acked} dups across ${r.groups} groups`);
  } catch (e) {
    console.log(`[cron] alert_dedupe failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Alert auto-close. Runs AFTER dedupe so it only ever considers the
  // canonical row in a group. An alert describes a moment, but the reader
  // treats the needs-you lane as a list of live problems, and nothing ever
  // reconciled the two. Observed 2026-09-08: a daily_tasks overdue alert
  // 143h old sat above real ones while the task had run clean every day
  // since. Fail-closed by design, so most alert types are untouched and
  // stay a human decision.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { autoCloseAlerts } = await import("./lib/alert-autoclose");
    const started = Date.now();
    const r = await autoCloseAlerts(env, Math.floor(Date.now() / 1000));
    await logCronRun(env, "alert_autoclose", "success", Date.now() - started,
      `closed=${r.closed} kept=${r.kept}${r.notes.length ? ` | ${r.notes.join(", ")}` : ""}`);
    console.log(`[cron] alert_autoclose: closed ${r.closed}, kept ${r.kept}`);
  } catch (e) {
    console.log(`[cron] alert_autoclose failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Held until the NVI report is audited. While true, runMonthStartWork records
 * which subscriptions were due and runs none of them.
 *
 * Two reasons, both found 2026-10-01. The report's "AI Presence Score" is
 * approved without a human reading it, which has not been audited against the
 * claims rules every other client deliverable now passes. And the runner calls
 * runWeeklyCitations() for the client, a full out-of-sweep measurement batch.
 * The only NVI subscriber is now sweep-measured, so that batch would add a
 * day of extra runs to the 1st of every month and skew any volume-based
 * comparison spanning it. No NVI report has been generated since July, so
 * holding it changes nothing a client currently receives.
 */
export const NVI_MONTHLY_PAUSED = true;

export interface MonthStartResult {
  nviDue: string[];
  nviRan: string[];
  nviPaused: boolean;
  recapsAttempted: boolean;
  /** The 1st only: the month-end snapshots built for the month that just
   *  ended. Null on every other day. */
  monthEnd: MonthEndBuildResult | null;
}

/**
 * Work that only does anything on particular days of the month, isolated on
 * its own cron trigger (06:45 UTC) since 2026-10-01.
 *
 * It used to sit inside runDailyMaintenance in the 06:00 invocation. On the
 * 1st of August, September and October that invocation died and left no
 * cron_runs row at all: not a failure row, nothing. The day-2 runs all
 * succeeded, so the killer was day-1-only work, and the heaviest by far was
 * the NVI runner, which performs a full synchronous citation run inside an
 * invocation already carrying the nightly sweep. The 06:00 batch has hit
 * "Too many subrequests by single Worker invocation" twice before (see the
 * 06:30 handler), and once the budget is gone the logging write fails with
 * everything else, which is why nothing recorded the deaths.
 *
 * A separate ctx.waitUntil would NOT fix this: every waitUntil in one
 * scheduled event shares that event's budget. Only a separate trigger gets a
 * fresh one. This uses the fifth and last trigger Cloudflare allows.
 *
 * It runs and logs every day, even when there is nothing due, so the cadence
 * watch can tell a quiet day from a trigger that never fired.
 */
export async function runMonthStartWork(env: Env, nowMs: number = Date.now()): Promise<MonthStartResult> {
  const out: MonthStartResult = { nviDue: [], nviRan: [], nviPaused: NVI_MONTHLY_PAUSED, recapsAttempted: false, monthEnd: null };

  // Month-end snapshots, on the 1st, FIRST. Decided 2026-10-05: the readout
  // drafted on the 2nd covers the whole month, and its snapshot figures used to
  // come from the last Monday's month-to-date row (October's would have stopped
  // around the 26th). See lib/month-end-snapshot.ts for the window and the key.
  // First because this is the paying deliverable and the recaps below fan out
  // per user: on a shared subrequest budget the deliverable goes first. Each
  // client is built in its own try/catch and logs its own cron_runs row.
  if (new Date(nowMs).getUTCDate() === 1) {
    try {
      out.monthEnd = await buildMonthEndSnapshots(env, nowMs);
      console.log(`[cron month_start] month-end ${out.monthEnd.month}: built ${out.monthEnd.built.length}, failed ${out.monthEnd.failed.length}` +
        (out.monthEnd.failed.length ? ` (${out.monthEnd.failed.map((f) => `${f.slug}: ${f.reason}`).join("; ")})` : ""));
    } catch (e) {
      console.log(`[cron month_start] month-end snapshots: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // NVI monthly report runs. Each subscription has a delivery_day (1-28);
  // when today's UTC day matches, the runner fires for that subscription.
  // Reports land as 'pending' for review at /admin/nvi. Idempotent: the
  // runner refuses a second report for the same client and period.
  try {
    const todayDay = new Date(nowMs).getUTCDate();
    const subs = (await env.DB.prepare(
      "SELECT client_slug FROM nvi_subscriptions WHERE active = 1 AND delivery_day = ?"
    ).bind(todayDay).all<{ client_slug: string }>()).results;
    out.nviDue = subs.map((s) => s.client_slug);
    if (subs.length > 0 && NVI_MONTHLY_PAUSED) {
      console.log(`[cron month_start] nvi: ${subs.length} due (${out.nviDue.join(", ")}), NOT run: NVI_MONTHLY_PAUSED`);
    } else if (subs.length > 0) {
      const period = nviCurrentPeriod();
      const { runMonthlyNviReport } = await import("./nvi/runner");
      for (const sub of subs) {
        try {
          const r = await runMonthlyNviReport(env, sub.client_slug, period);
          if (r.ok) out.nviRan.push(sub.client_slug);
          console.log(`[cron month_start] nvi: ${sub.client_slug} ${period} -> ${r.ok ? `report ${r.reportId} score ${r.score}` : `skipped: ${r.reason}`}`);
        } catch (e) {
          console.log(`[cron month_start] nvi runner failed for ${sub.client_slug}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  } catch (e) {
    console.log(`[cron month_start] nvi: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Monthly recap: only fires on days 1-2, self-guards against re-fire via
  // email_delivery_log. Annual recap: early January only.
  try {
    await maybeSendMonthlyRecaps(env);
    await maybeSendAnnualRecaps(env);
    out.recapsAttempted = true;
  } catch (e) {
    console.log(`[cron month_start] recaps failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  return out;
}

/** Day of the month the full-month memo draft runs, for the PREVIOUS month. */
export const MEMO_DRAFT_DAY = 2;

// Lives with the month-end snapshot code since 2026-10-05 so the admin route
// can use it without importing this file. Re-exported for existing callers.
export { endOfPreviousMonthUTC };

export async function runDailyMaintenance(env: Env): Promise<void> {
  // Each of these does its own D1 work and some have an unguarded top-level
  // query (e.g. sendOnboardingDripEmails' initial SELECT). An unwrapped throw
  // here used to abort the rest of runDailyTasks — including the monthly-refresh
  // + memo watchdogs, the alert age-out, the 24th memo-draft cron, and anomaly
  // detection below — while the hub heartbeat tile still read green. Isolate
  // each so one failure can never silence the monitors that follow.
  const dailySteps: Array<[string, () => Promise<unknown>]> = [
    ["onboarding-drip", () => sendOnboardingDripEmails(env)],
    ["nurture-drip", () => sendNurtureDripEmails(env)],
    ["stale-roadmap", () => checkStaleRoadmapItems(env)],
    ["snippet-sweep", () => runSnippetSweep(env)],
    ["missing-roadmap-sweep", () => runMissingRoadmapSweep(env)],
  ];
  for (const [name, step] of dailySteps) {
    try {
      await step();
    } catch (e) {
      console.log(`[cron daily] step ${name} failed (continuing): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Question-set hash + change log. Append-only and idempotent: writes only
  // when a client's active set actually changes, so this is a no-op on almost
  // every run. It exists because the published methodology page states that a
  // question-set change makes runs non-comparable across it, and until
  // 2026-09-06 nothing recorded, hashed, or detected such a change on the
  // customer side. A stated consequence with no detection behind it is the
  // exact gap the 2026-09-06 claims audit was about.
  try {
    const { sweepQuerySets } = await import("./lib/query-set");
    await sweepQuerySets(env);
  } catch (e) {
    console.log(`[cron] query-set sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // One-shot internal validation report for the Gemini grounding-redirect
  // resolver. Microsecond no-op until 2026-05-12, fires once, then no-op
  // forever via automation_log flag. Wrapped so a Resend failure never
  // breaks the daily cron. File is safe to delete after firing.
  try {
    const { maybeReportGeminiCoverage } = await import("./gemini-coverage-report");
    await maybeReportGeminiCoverage(env);
  } catch (e) {
    console.log(`[cron] gemini-coverage-report failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Per-client one-shot historical backfill of the Gemini grounding-
  // redirect resolver. Walks up to 3 unflagged active clients each
  // morning, resolves opaque vertexaisearch URLs in their
  // citation_runs.cited_urls, and re-runs reddit extraction. Per-client
  // automation_log flag prevents repeats. Microsecond no-op once every
  // active client is processed.
  try {
    const { maybeBackfillGeminiHistorical } = await import("./gemini-historical-backfill");
    await maybeBackfillGeminiHistorical(env);
  } catch (e) {
    console.log(`[cron] gemini-historical-backfill failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // SerpApi readiness reminder. Fires HIGH-urgency admin_inbox row the
  // morning after the first paying client goes active. Permanent no-op
  // once setup is marked complete via automation_log row of kind
  // 'serpapi_setup_complete'. Inbox body contains the full PR-12 spec.
  try {
    const { maybeRemindSerpApiSetup } = await import("./serpapi-readiness");
    await maybeRemindSerpApiSetup(env);
  } catch (e) {
    console.log(`[cron] serpapi-readiness check failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Sentiment scoring: process oldest 100 unscored client_cited=1 runs
  // per cron pass. Catches new ingest within ~24h, also drains historical
  // backlog. Negative mentions write admin_inbox rows visible in cockpit
  // + 7am email. Cost capped by batchSize at ~$0.10/day max per client.
  try {
    const { backfillUnscoredSentiment } = await import("./sentiment-scorer");
    const scored = await backfillUnscoredSentiment(env, 100);
    if (scored > 0) console.log(`[cron] sentiment: scored ${scored} runs`);
  } catch (e) {
    console.log(`[cron] sentiment backfill failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Audit credit expiry sweep. Audit customers get a -$750 entry on
  // their Stripe balance when they pay; that credit is promised "if
  // you upgrade within 30 days" but Stripe doesn't auto-expire
  // customer balance entries. This sweep finds users whose 30-day
  // window has lapsed without upgrading, posts a +$750 transaction
  // to zero out the credit, and marks audit_credit_applied_at on
  // our side so we don't re-process them.
  //
  // Honest framing: we honor the promise (30 days), but we don't
  // leave dangling credits forever. If they upgrade on day 31+, they
  // pay the full first month -- as the marketing copy stated.
  try {
    const now = Math.floor(Date.now() / 1000);
    const expired = (await env.DB.prepare(
      `SELECT id, stripe_customer_id, audit_credit_amount, audit_credit_expires_at, plan
         FROM users
        WHERE audit_credit_amount IS NOT NULL
          AND audit_credit_applied_at IS NULL
          AND audit_credit_expires_at < ?
          AND stripe_customer_id IS NOT NULL`,
    ).bind(now).all<{
      id: number; stripe_customer_id: string;
      audit_credit_amount: number; audit_credit_expires_at: number; plan: string;
    }>()).results;

    let revoked = 0;
    let skipped_used = 0;
    for (const u of expired) {
      // If the customer subscribed in time, plan moved off "audit"
      // and Stripe already auto-applied the credit. Mark applied,
      // skip the revoke transaction.
      if (u.plan && u.plan !== "audit" && u.plan !== "churned") {
        await env.DB.prepare(
          `UPDATE users SET audit_credit_applied_at = ? WHERE id = ?`,
        ).bind(now, u.id).run();
        skipped_used++;
        continue;
      }
      try {
        // M3 fix: query the customer's current Stripe balance and
        // only revoke whatever credit remains UNUSED. Previously we
        // posted +$750 unconditionally, which would overshoot if the
        // customer had already used part of the credit on a partial
        // invoice (e.g., Pulse $497 against $750 credit leaves $253
        // remaining; revoking $750 would leave them owed -$253 by us).
        const balResp = await fetch(
          `https://api.stripe.com/v1/customers/${encodeURIComponent(u.stripe_customer_id)}`,
          {
            headers: { "Authorization": `Bearer ${(env as any).STRIPE_SECRET_KEY}` },
          },
        );
        if (!balResp.ok) {
          console.log(`[audit-credit-expiry] balance lookup failed for ${u.id}: ${balResp.status}`);
          continue;
        }
        const customer = (await balResp.json()) as { balance?: number };
        // Stripe balance: negative = credit owed to customer (we owe them),
        // positive = customer owes us. We want to revoke any remaining
        // credit, so we add a positive transaction equal to abs(balance)
        // capped at the original credit amount (don't accidentally
        // revoke more than we gave). If balance is >= 0, nothing to revoke.
        const currentBalance = customer.balance ?? 0;
        if (currentBalance >= 0) {
          // No credit remaining (already fully consumed or never created).
          // Mark applied so we stop processing.
          await env.DB.prepare(
            `UPDATE users SET audit_credit_applied_at = ? WHERE id = ?`,
          ).bind(u.audit_credit_expires_at, u.id).run();
          skipped_used++;
          continue;
        }
        const remainingCredit = Math.min(Math.abs(currentBalance), u.audit_credit_amount);
        const resp = await fetch(
          `https://api.stripe.com/v1/customers/${encodeURIComponent(u.stripe_customer_id)}/balance_transactions`,
          {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${(env as any).STRIPE_SECRET_KEY}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              amount: String(remainingCredit), // positive = revoke remaining credit only
              currency: "usd",
              description: `Audit credit expired (30-day window lapsed). Revoking remaining unused balance of $${(remainingCredit / 100).toFixed(2)}.`,
              "metadata[reason]": "audit_credit_expired",
              "metadata[original_amount]": String(u.audit_credit_amount),
              "metadata[remaining_revoked]": String(remainingCredit),
            }).toString(),
          },
        );
        if (resp.ok) {
          await env.DB.prepare(
            `UPDATE users SET audit_credit_applied_at = ? WHERE id = ?`,
          ).bind(u.audit_credit_expires_at, u.id).run();
          revoked++;
          console.log(`[audit-credit-expiry] revoked $${(remainingCredit / 100).toFixed(2)} of $${(u.audit_credit_amount / 100).toFixed(2)} for user ${u.id}`);
        } else {
          console.log(`[audit-credit-expiry] revoke call failed for user ${u.id}: ${resp.status}`);
        }
      } catch (e) {
        console.log(`[audit-credit-expiry] failed for user ${u.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (revoked > 0 || skipped_used > 0) {
      console.log(`[cron] audit-credit-expiry: revoked ${revoked}, skipped ${skipped_used} already-used`);
    }
  } catch (e) {
    console.log(`[cron] audit-credit-expiry sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Readiness cross-map refresh. Runs on the 25th so the scan is fresh when
  // the monthly memo is drafted, and late enough that a month's measurement
  // is essentially complete.
  //
  // Every active customer with a cohort, not a hardcoded list: a
  // hand-maintained roster of who gets a deliverable is how prince_waikiki
  // went missing from orchestrate's D1_CUSTOMERS map while the registry
  // already knew the slug.
  //
  // Failure here must never abort the monthly memo work below it, so the
  // whole block is isolated and a per-client failure only skips that client.
  try {
    if (new Date().getUTCDate() === 25) {
      const cohorts = (await env.DB.prepare(
        `SELECT c.client_slug, c.category_label
           FROM customers c
          WHERE EXISTS (SELECT 1 FROM domains d WHERE d.client_slug = c.client_slug AND d.active = 1)`
      ).all<{ client_slug: string; category_label: string | null }>()).results;
      if (cohorts.length) {
        const { scanCohortReadiness } = await import("./lib/agent-readiness-scan");
        const { verticalForCategory } = await import("./lib/agent-readiness-scan");
        for (const c of cohorts) {
          try {
            const rows = await scanCohortReadiness(env, c.client_slug, verticalForCategory(c.category_label));
            const verified = rows.filter((r) => r.state !== "unverifiable").length;
            console.log(`[cron] readiness cross-map ${c.client_slug}: ${verified}/${rows.length} verified`);
          } catch (e) {
            console.log(`[cron] readiness scan failed for ${c.client_slug}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
    }
  } catch (e) {
    console.log(`[cron] readiness cross-map block failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // NVI monthly reports and the monthly/annual recaps used to run here. They
  // moved to runMonthStartWork() on its own 06:45 trigger on 2026-10-01. See
  // that function for why.

  // Monthly memo drafts. On the 24th (the day before the 25th delivery
  // cadence), draft a memo for every active/pilot customer and drop them
  // in the admin review queue. Drafts land with delivered_at NULL and are
  // INVISIBLE to the customer and to Atlas until Lance approves each one
  // at /admin/memos. Nothing is auto-delivered: the generator is the
  // blank-page work, the approval click is the judgment. One alert fires
  // summarizing the batch so Lance knows the queue is ready.
  try {
    // TWO passes: a PREVIEW on the 15th and the real draft on the 24th.
    //
    // The 24th alone meant the first paid deliverable's prose was written one
    // day before it shipped, with no window to read it. On 2026-09-07 a probe
    // of gatherMemoInputs found the draft would have named a paying client the
    // leader of their category when they were not, alongside per-engine
    // movement figures derived from a pre-engagement free scan. Every other defect in
    // that audit was found by looking early; the memo was the one artifact
    // with no early look built in.
    //
    // A preview is free of risk: drafts land with delivered_at NULL, invisible
    // to the customer and to Atlas, and the generator upserts on
    // (client_slug, month_key), so the 24th simply overwrites the preview with
    // fuller data. Cost is one LLM call per active customer per month.
    // CADENCE (decided 2026-10-05): each readout covers a FULL calendar month
    // and is drafted on the 2nd of the following month, which is what the
    // client was told at kickoff ("your first readout comes at the start of
    // October and covers September"). It used to draft on the 24th of the
    // month itself, so every readout missed the last week (September's
    // stopped at the 25th) and every comparison set a partial month against a
    // full one. The generator takes "now" as its clock and reports the month
    // that clock is in, so the full-month draft is given the last second of
    // the previous month. The 15th preview still drafts the current month to
    // date, and the 2nd's full draft overwrites it on (client_slug, month_key).
    //
    // THE FULL-MONTH DRAFT READS THE MONTH-END SNAPSHOT (2026-10-05). It is
    // built on the 1st at 06:45 over exactly the month just ended. The draft
    // checks it covers the whole month, builds it once if not, and otherwise
    // refuses that client and raises a needs-you item naming the client and
    // the month. It never drafts from a partial snapshot. The preview stays on
    // the current month to date.
    const dayOfMonth = new Date().getUTCDate();
    const isPreview = dayOfMonth === 15;
    if (isPreview || dayOfMonth === MEMO_DRAFT_DAY) {
      const { generateAllMemoDrafts, generateFullMonthDrafts, describeMemoFailure } = await import("./lib/memo-generator");
      const clock = isPreview ? new Date() : endOfPreviousMonthUTC(new Date());
      const results = isPreview
        ? await generateAllMemoDrafts(env, clock)
        : await generateFullMonthDrafts(env, clock);
      const ok = results.filter((r) => r.ok);
      // A skip (month already delivered, engagement not started) is not a failure.
      const failed = results.filter((r) => !r.ok && !r.skipped);
      const skipped = results.filter((r) => !r.ok && r.skipped);
      const flagged = ok.filter((r) => r.unverifiedNumbers || r.toneViolations);
      console.log(`[cron] memo-drafts${isPreview ? " (PREVIEW)" : ""}: ${ok.length} drafted, ${failed.length} failed, ${skipped.length} skipped, ${flagged.length} flagged`);
      if (results.length > 0) {
        const { createAlert } = await import("./admin-alerts");
        const lines = [
          isPreview
            ? `PREVIEW: ${ok.length} memo draft(s) at /admin/memos for this month to date, so the prose can be read while there is still time to fix it. These are regenerated on the ${MEMO_DRAFT_DAY}nd of next month with the full month, so edit the DATA or the code, not the draft text.`
            : `${ok.length} memo draft(s) ready for review at /admin/memos.`,
          flagged.length ? `${flagged.length} have figures or tone to double-check.` : ``,
          failed.length ? `${failed.length} could not be drafted: ${failed.map((f) => `${f.slug} (${describeMemoFailure(f)})`).join(", ")}` : ``,
          skipped.length ? `Skipped: ${skipped.map((f) => `${f.slug} (${f.skipped})`).join(", ")}` : ``,
        ].filter(Boolean);
        await createAlert(env, {
          clientSlug: "_all",
          type: "memo_drafts_ready",
          title: isPreview
            ? `PREVIEW: ${ok.length} monthly memo draft(s) ready to read early`
            : `${ok.length} monthly memo draft(s) ready for review`,
          detail: lines.join("\n"),
        });
      }
    }
  } catch (e) {
    console.log(`[cron] memo-drafts: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Monthly-refresh watchdog. The measurement fires on the 1st via a GitHub
  // scheduled cron, which is best-effort and can silently skip (verified
  // 2026-07-01: the workflow's first scheduled occurrence did not fire). For
  // every managed customer (a bridge-fed readout snapshot), if we are past the
  // grace day and this month's refresh has not landed, fire a needs-you alert
  // so a missed run shows up in the queue instead of the customer's cockpit /
  // memo / Atlas silently aging on last month's numbers. Deduped to ~monthly.
  try {
    const now = new Date();
    const nowSecs = Math.floor(now.getTime() / 1000);
    // Roster-driven, NOT snapshot-driven. Driving off citation_snapshots meant a
    // customer with ZERO snapshot rows was invisible here — and that is exactly
    // the dangerous state: the bridge does DELETE-before-INSERT, so a partial
    // failure can leave a paying customer with no snapshot at all, silently
    // aging their cockpit / memo / Atlas. `customers` is the managed-forensic
    // roster (self-serve scanner users are not in it), so every active/pilot row
    // is a customer who SHOULD have a readout snapshot.
    const customers = (await env.DB.prepare(
      "SELECT client_slug, created_at FROM customers WHERE status IN ('active','pilot')",
    ).all<{ client_slug: string; created_at: number | null }>()).results;
    const ONBOARDING_GRACE_SECS = 4 * 24 * 3600; // don't alarm a customer mid-onboarding
    // Remediation depends on WHO maintains the snapshot. This watchdog used to
    // tell every client's alert to "re-run the bridge" and blame "the
    // scheduled GitHub run", which is simply false for a sweep-measured
    // client: there is no bridge and no GitHub run, and the fix is the weekly
    // Worker cron. Wrong remediation on a paying customer's alert is its own
    // failure. See migration 0111.
    const sweepOwned = new Set(
      (await env.DB.prepare(
        `SELECT client_slug FROM measurement_registry WHERE snapshot_source = 'sweep'`
      ).all<{ client_slug: string }>()).results.map((r) => r.client_slug)
    );
    const remedy = (slug: string) =>
      sweepOwned.has(slug)
        ? `This client is measured by the Cloudflare sweep, not a bridge. Check that the weekly-extras workflow ran (it writes the readout snapshot Monday 06:00 UTC) and that citation_runs has rows for the window. Do NOT run the dryrun bridge for them: it deletes citation_runs before inserting.`
        : `Re-run the measurement + bridge for ${slug}, then confirm the cockpit shows the new date.`;
    for (const { client_slug, created_at } of customers) {
      const snap = await env.DB.prepare(
        `SELECT engines_breakdown, top_competitors, created_at, week_start
           FROM citation_snapshots WHERE client_slug = ? ORDER BY week_start DESC LIMIT 1`,
      ).bind(client_slug).first<{ engines_breakdown: string; top_competitors: string; created_at: number | null; week_start: number }>();

      if (!snap) {
        // No snapshot at all: either never bridged, or a bridge run zeroed the
        // rows (delete-before-insert data loss). Skip during the onboarding
        // window so a just-signed customer awaiting first bridge is not flagged.
        const ageSecs = nowSecs - (created_at || nowSecs);
        if (ageSecs >= ONBOARDING_GRACE_SECS) {
          await createAlertIfFresh(env, {
            clientSlug: client_slug,
            type: "monthly_refresh_overdue",
            title: `No measurement snapshot for ${client_slug}`,
            detail: `A signed customer (${client_slug}) has ZERO citation_snapshots rows — their cockpit / memo / Atlas cannot render. ${remedy(client_slug)}`,
            windowHours: 24 * 25,
          });
        }
        continue;
      }
      // Only bridge-fed customers are on the monthly cadence. Daily-measured
      // dogfood slugs (neverranked / and-scene) write legacy-shape snapshots,
      // so isReadoutShapeSnapshot skips them — no false "overdue" for those.
      if (!isReadoutShapeSnapshot(snap.engines_breakdown, snap.top_competitors)) continue;
      const ts = snap.created_at || snap.week_start; // epoch secs; created_at = bridge write time
      // Sweep clients refresh weekly, bridge clients monthly. Asking a weekly
      // client "anything since the 1st?" alarms every month whose first
      // Monday falls after the grace day (2026-10-04, both paying clients).
      const overdue = snapshotOverdue(sweepOwned.has(client_slug), nowSecs, ts);
      if (overdue) {
        const last = ts ? new Date(ts * 1000).toISOString().slice(0, 10) : "never";
        await createAlertIfFresh(env, {
          clientSlug: client_slug,
          type: "monthly_refresh_overdue",
          title: sweepOwned.has(client_slug)
            ? `Weekly readout snapshot overdue for ${client_slug}`
            : `Monthly measurement overdue for ${client_slug}`,
          detail: sweepOwned.has(client_slug)
            ? `No readout snapshot in over ${WEEKLY_SNAPSHOT_MAX_AGE_DAYS} days (latest ${last}), so at least one Monday was missed. ${remedy(client_slug)}`
            : `This month's refresh has not landed (latest snapshot ${last}). ${remedy(client_slug)}`,
          windowHours: 24 * 25, // at most ~once per customer per month
        });
      }
    }
  } catch (e) {
    console.log(`[cron] monthly-refresh-watchdog: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Memo-drafts watchdog. The monthly memo drafts on the 24th (date-gated to
  // getUTCDate()===24 above). If daily_tasks misses SPECIFICALLY on the 24th,
  // the cron heartbeat stays green from adjacent days yet no memo lands; a
  // generation failure only reaches the buried activity feed. Outcome check:
  // for every customer with an established memo cadence (>=1 prior memo), if we
  // are past the grace day and no memo landed this month, fire a needs-you
  // alert. Gating on a prior memo means a brand-new customer whose first memo
  // is not yet due is correctly skipped (no false alarm at onboarding).
  try {
    const now = new Date();
    const customers = (await env.DB.prepare(
      "SELECT client_slug FROM customers WHERE status IN ('active','pilot')",
    ).all<{ client_slug: string }>()).results;
    for (const { client_slug } of customers) {
      // WRITTEN, not row-created.
      //
      // This read created_at, which the generator's upsert deliberately
      // preserves: a memo regenerated ten times keeps the timestamp of its
      // first insert. On 2026-09-26 it alerted "Monthly memo not drafted for
      // hawaii-theatre (latest 2026-08-24)" about a memo that exists, is for
      // the current month, and had been regenerated the previous evening. The
      // row was created on 2026-08-24 and written on 2026-09-25, and the guard
      // could only see the first of those.
      //
      // updated_at is when the memo was last WRITTEN, which is the thing this
      // guard exists to confirm. A row that exists but has not been rewritten
      // this month is still correctly overdue, so nothing is weakened.
      const memo = await env.DB.prepare(
        "SELECT MAX(updated_at) AS written FROM monthly_memos WHERE client_slug = ?",
      ).bind(client_slug).first<{ written: number | null }>();
      if (!memo?.written) continue; // no memo cadence yet -> not overdue
      // graceDay 26: memos draft on the 24th and deliver ~25th, so a missing
      // memo is genuinely overdue by the 26th. Reuses the same "latest monthly
      // outcome predates this month, past grace" logic as the measurement check.
      // Drafted on the 2nd now (see MEMO_DRAFT_DAY), so a month with nothing
      // written by the 4th has missed it. This was 26 for the old 24th draft.
      if (monthlyRefreshOverdue(now, memo.written, MEMO_DRAFT_DAY + 2)) {
        const last = new Date(memo.written * 1000).toISOString().slice(0, 10);
        await createAlertIfFresh(env, {
          clientSlug: client_slug,
          type: "memo_generation_missed",
          title: `Monthly memo not drafted for ${client_slug}`,
          detail: `No memo draft has been WRITTEN this month (last written ${last}). The 24th draft cron may have missed the 24th specifically, or generation failed. Open /admin/memos and use "Generate drafts now" for ${client_slug}.`,
          windowHours: 24 * 20, // at most ~once per customer per month
        });
      }
    }
  } catch (e) {
    console.log(`[cron] memo-drafts-watchdog: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Alert age-out — keeps the Needs-you queue honest. Concerns are all
  // monitor-driven and re-fire while a problem is live, so an unread alert past
  // its window has either been resolved or will re-surface on its own; keeping
  // it only buries the current signal (the queue IS the scoreboard). Two
  // windows: point-in-time engine anomalies are noise after a few days (a
  // resolved blip is not actionable), everything else gets two weeks. One-time
  // customer signals (atlas flags) never age out. Without this, weeks of
  // resolved concerns pile up (120 unread / 73 "Needs you", ~90% stale, as of
  // the 2026-07-01 cleanup) and a real alert hides in the backlog.
  try {
    const transient = await env.DB.prepare(
      `UPDATE admin_alerts SET read_at = unixepoch()
         WHERE read_at IS NULL AND created_at < unixepoch() - 3 * 86400
           AND type IN ('anomaly_engine_row_drop','anomaly_engine_empty_spike','engine_degraded','engine_recovered')`,
    ).run();
    const rest = await env.DB.prepare(
      `UPDATE admin_alerts SET read_at = unixepoch()
         WHERE read_at IS NULL AND created_at < unixepoch() - 14 * 86400
           AND type NOT IN ('atlas_flag')`,
    ).run();
    const cleared = (transient.meta?.changes ?? 0) + (rest.meta?.changes ?? 0);
    if (cleared > 0) console.log(`[cron] alert-age-out: marked ${cleared} stale alert(s) read`);
  } catch (e) {
    console.log(`[cron] alert-age-out: ${e instanceof Error ? e.message : String(e)}`);
  }

  // NOTE: the Hawaii Theatre Center event-schema refresh used to run here.
  // It was moved to its own cron invocation ("45 6 * * *", see scheduled()
  // in index.ts) on 2026-06-01 because it was failing every day with "Too
  // many subrequests by single Worker invocation": by the time it ran at
  // the tail of this heavy batch, the budget was exhausted and its fetch
  // threw. Its own invocation gives it a fresh budget. Same fix as the
  // weekly-summary-email split. Do not re-add it here.

  // Roadmap reconciler: mark schema-category roadmap items done
  // when the corresponding schema_type is in approved
  // schema_injections. This is the structural fix for the
  // "we shipped it but the customer roadmap shows 0 progress"
  // gap -- the scanner can't see client-side-injected schemas, so
  // the reconciler reads from schema_injections (truth source)
  // and patches the customer view directly.
  try {
    const { reconcileAllRoadmaps } = await import("./roadmap-reconciler");
    const r = await reconcileAllRoadmaps(env);
    console.log(
      `[cron] roadmap-reconciler: scanned=${r.scanned} done=${r.markedDone} in_progress=${r.markedInProgress} ` +
      `byClient=${JSON.stringify(r.byClient)}`
    );
  } catch (e) {
    console.log(`[cron] roadmap-reconciler failed: ${e}`);
  }
  // QA cross-system consistency audit. Verifies marketing claims on
  // public surfaces still match the underlying production data
  // ("homepage says 7 engines, do we actually run 7 engines?"). Runs
  // daily, never blocks anything, writes red verdicts to admin_alerts.
  // Cheap: ~3 HTTP fetches + a few D1 queries.
  try {
    const { runCrossSystemAudit } = await import("./lib/qa-cross-system");
    const r = await runCrossSystemAudit(env);
    console.log(`[cron] qa cross-system: verdict=${r.verdict} reasoning="${r.reasoning.slice(0, 200)}"`);
  } catch (e) {
    console.log(`[cron] qa cross-system audit failed: ${e instanceof Error ? e.message : String(e)}`);
  }


  // Phase 1.5 Session 2 LLM-graded audits. Three sweeps:
  //   - content_voice: grade unaudited content_drafts (rules + GPT-4o-mini)
  //   - citation_sanity: grade 2 random citation_runs per engine (GPT-4o-mini)
  //   - nvi_drift: grade NVI reports with significant deltas (GPT-4o for high-stakes)
  // Different LLM than production (Claude) on purpose -- independence
  // principle prevents the grader from sharing the generator's blindspots.
  // Total LLM cost: ~$3-5/month at current scale.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { sweepContentVoiceAudits } = await import("./lib/qa-content-voice");
    const started = Date.now();
    const r = await sweepContentVoiceAudits(env);
    await logCronRun(env, "qa_content_voice_sweep", "success", Date.now() - started, `audited=${r.audited}`);
    console.log(`[cron] qa_content_voice_sweep: ${r.audited} drafts audited`);
  } catch (e) {
    console.log(`[cron] qa_content_voice_sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { sweepCitationSanityAudits } = await import("./lib/qa-citation-sanity");
    const started = Date.now();
    const r = await sweepCitationSanityAudits(env);
    await logCronRun(env, "qa_citation_sanity_sweep", "success", Date.now() - started, `audited=${r.audited}`);
    console.log(`[cron] qa_citation_sanity_sweep: ${r.audited} citation runs audited`);
  } catch (e) {
    console.log(`[cron] qa_citation_sanity_sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Invoice watch. Two questions nobody was asking: has this month's invoice
  // been issued, and has an issued one been paid. NR-PW-002 sat 13 days past
  // due with no record of receipt anywhere, while its SEND was documented in
  // forensic detail.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { watchInvoices } = await import("./lib/invoice-watch");
    const started = Date.now();
    const r = await watchInvoices(env);
    await logCronRun(
      env,
      "invoice_watch",
      "success",
      Date.now() - started,
      `missing=${r.missing.length} overdue=${r.overdue.length} raised=${r.raised} resolved=${r.resolved}`,
    );
    console.log(`[cron] invoice_watch: missing=${r.missing.join(",") || "none"} overdue=${r.overdue.join(",") || "none"}`);
  } catch (e) {
    const { logCronRun } = await import("./lib/cron-log");
    await logCronRun(env, "invoice_watch", "failure", 0, e instanceof Error ? e.message : String(e));
    console.log(`[cron] invoice_watch failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Readout-seen watch. A released readout nobody opened is not delivered:
  // 2026-09's sat unseen for ten days. See lib/readout-seen-watch.ts.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { watchReadoutsSeen } = await import("./lib/readout-seen-watch");
    const started = Date.now();
    const r = await watchReadoutsSeen(env);
    await logCronRun(env, "readout_seen_watch", "success", Date.now() - started,
      `checked=${r.checked} seen=${r.seen} unseen=${r.unseen.length} resolved=${r.resolved}`);
  } catch (e) {
    console.log(`[cron] readout_seen_watch failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Memo-unsent watch. Last month's memo is finished, but is it marked sent?
  // In 2026-11 one readout went out as a PDF and was never marked delivered,
  // and another sat in Gmail Drafts for twelve days. See lib/memo-unsent-watch.ts.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { watchMemosUnsent } = await import("./lib/memo-unsent-watch");
    const started = Date.now();
    const r = await watchMemosUnsent(env);
    await logCronRun(env, "memo_unsent_watch", "success", Date.now() - started,
      `month=${r.month ?? "before-day"} checked=${r.checked} unsent=${r.unsent.length} raised=${r.raised} resolved=${r.resolved}`);
  } catch (e) {
    const { logCronRun } = await import("./lib/cron-log");
    await logCronRun(env, "memo_unsent_watch", "failure", 0, e instanceof Error ? e.message : String(e));
    console.log(`[cron] memo_unsent_watch failed: ${e instanceof Error ? e.message : String(e)}`);
  }


  // Step detector. Writes instrument_events, which is the ONLY thing
  // comparePeriods() reads when deciding whether a comparison may be stated.
  // The log it feeds depends on somebody remembering to record the day they
  // changed an engine adapter, and the day you change an adapter is the day
  // you are thinking about the adapter. This is the backstop: Perplexity moved
  // to the Agent API on 2026-08-23 and was found by eye 35 days later, one day
  // before the wrong number reached a client.
  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { sweepStepChanges } = await import("./lib/step-change-sweep");
    const started = Date.now();
    const r = await sweepStepChanges(env);
    await logCronRun(
      env,
      "instrument_step_sweep",
      "success",
      Date.now() - started,
      `checked=${r.checked} found=${r.found} written=${r.written} suppressed=${r.suppressed}`,
    );
    console.log(`[cron] instrument_step_sweep: ${r.written} written of ${r.found} found across ${r.checked} pairs`);
  } catch (e) {
    const { logCronRun } = await import("./lib/cron-log");
    await logCronRun(env, "instrument_step_sweep", "failure", 0, e instanceof Error ? e.message : String(e));
    console.log(`[cron] instrument_step_sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  try {
    const { logCronRun } = await import("./lib/cron-log");
    const { sweepNviDriftAudits } = await import("./lib/qa-nvi-drift");
    const started = Date.now();
    const r = await sweepNviDriftAudits(env);
    await logCronRun(env, "qa_nvi_drift_sweep", "success", Date.now() - started, `audited=${r.audited}`);
    console.log(`[cron] qa_nvi_drift_sweep: ${r.audited} NVI reports audited`);
  } catch (e) {
    console.log(`[cron] qa_nvi_drift_sweep failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Weekly summary email: RELOCATED 2026-05-18 to dispatchWeeklyDeliveries()
  // (the dedicated 06:15 delivery cron). It used to run here inside
  // runDailyTasks on the shared 06:00 invocation, where the citation
  // sweep exhausted the subrequest budget and the send died with
  // "Too many subrequests". Keeping it on its own invocation is the fix.

  // Weekly drift sweep: only probes domains due (>7d since last check)
  // so running it daily is fine -- the query self-throttles.
  await runSchemaDriftSweep(env);
  // Quarterly roadmap refresh: per CMU GEO research, AEO strategies
  // need re-evaluation every 60-90 days as AI models retrain. The
  // sweep self-throttles (only runs the expensive drift detection
  // on clients past the 90-day threshold).
  await runQuarterlyRoadmapRefreshSweep(env);
  // Citation-gap roadmap sync: auto-create roadmap items from sources
  // AI engines cite for the client's category but don't name the
  // client in. Closes those items when the gap closes (client appears
  // in subsequent citation_runs). Fires daily because it's idempotent
  // and picks up gap-closures faster than weekly. Cheap query --
  // only fires the analyzer when citation_runs has fresh data.
  try {
    const { runCitationGapRoadmapSync } = await import("./cron-citation-gap");
    const r = await runCitationGapRoadmapSync(env);
    console.log(`[cron] citation-gap roadmap sync: ${r.inserted} new items, ${r.resolved} resolved across ${r.clients} clients`);
  } catch (e) {
    console.log(`[cron] citation-gap roadmap sync failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Phase 6A: Recompute industry benchmark percentiles from latest
  // scan + citation_snapshot per tagged client. Industries with n<5
  // are skipped (their stale rows are deleted to avoid the dashboard
  // showing rollups computed against a smaller pool).
  try {
    const { recomputeIndustryBenchmarks } = await import("./industry-benchmarks");
    const r = await recomputeIndustryBenchmarks(env);
    console.log(`[cron] industry-benchmarks: ${r.industriesComputed} computed, ${r.industriesSkipped} skipped (n<5)`);
  } catch (e) {
    console.log(`[cron] industry-benchmarks failed: ${e}`);
  }

  // Onboarding drift check: any real client (slug exists in domains)
  // that does NOT have an injection_configs row. Caught us off guard
  // when hawaii-theatre installed the snippet on their site but our
  // backend was never activated, so their site loaded our JS for
  // weeks and got a 35-byte no-op back. The Stripe webhook now
  // auto-creates the config, the inject endpoint now lazy-creates
  // on first hit, but this drift check is the third belt-and-
  // suspenders layer in case both miss for any reason. Fires an
  // admin alert (one per affected slug per day max) so any drift is
  // visible in the inbox within 24 hours.
  //
  // 2026-08-24: EXCLUDES clients with a measurement_registry row. Hosted
  // injection was retired 2026-07-24, so a measurement client correctly has
  // no injection_configs row and never should. Before this exclusion the
  // check fired nightly on Prince Waikiki and told ops to "heal" him by
  // creating one -- which would have registered a measurement-only client in
  // the retired injection system. A drift alert whose remediation is wrong is
  // worse than no alert.
  try {
    const drift = (await env.DB.prepare(
      `SELECT DISTINCT d.client_slug FROM domains d
         LEFT JOIN injection_configs ic ON ic.client_slug = d.client_slug
         LEFT JOIN measurement_registry mr ON mr.client_slug = d.client_slug
         WHERE d.client_slug IS NOT NULL AND d.is_competitor = 0 AND d.active = 1
           AND ic.client_slug IS NULL
           AND mr.client_slug IS NULL
           AND d.client_slug NOT LIKE '%-test-%'
           AND d.client_slug NOT LIKE 'e2e-%'`
    ).all<{ client_slug: string }>()).results;
    if (drift.length > 0) {
      const now = Math.floor(Date.now() / 1000);
      for (const row of drift) {
        // De-dupe: skip if we already alerted on this slug in the last
        // 24h, so the cron doesn't spam every morning until ops fixes it.
        const recent = await env.DB.prepare(
          `SELECT id FROM admin_alerts
             WHERE client_slug = ? AND type = 'config_drift_missing'
               AND created_at > ?`
        ).bind(row.client_slug, now - 86400).first<{ id: number }>();
        if (recent) continue;
        await env.DB.prepare(
          `INSERT INTO admin_alerts (client_slug, type, title, detail, created_at)
             VALUES (?, 'config_drift_missing', ?, ?, ?)`
        ).bind(
          row.client_slug,
          `Missing injection_configs row: ${row.client_slug}`,
          `Client "${row.client_slug}" has domain rows but no injection_configs entry. If they have the snippet on their site, it's currently returning the not-configured no-op. Run /admin/onboarding/heal/${row.client_slug} or insert the row manually. The Stripe webhook auto-creates configs; this drift means either the client was provisioned before that fix landed, or via a non-checkout path.`,
          now,
        ).run();
      }
      console.log(`[cron] onboarding drift: ${drift.length} client(s) missing injection_configs (alerts fired)`);
    }
  } catch (e) {
    console.log(`[cron] onboarding drift check failed: ${e}`);
  }
  // Expiring card check: warns customers 30 days before their card on
  // file expires. Self-guards via email_delivery_log so it only nags
  // each customer once per (card, month).
  await runExpiringCardCheck(env);
  // Recompute the score benchmark for the free check tool's "where
  // you fall" comparison. Median + grade distribution from real scans.
  await runBenchmarkCalc(env);
  // Dormancy check-in: paying user hasn't logged in in 21+ days. Send
  // a "what changed while you were away" email to re-engage.
  await runDormancyCheckIn(env);
  // Safety sweeps: the content-pipeline auto-pause pattern extended
  // to scans and roadmap. Each fires at most one admin_alert per
  // (client, type) per 7 days, so repeated failures don't spam.
  await runScanStreakCheck(env);
  await runRoadmapStallCheck(env);
  // Flag agency applications that have been pending for more than 24h
  // so they surface in /admin/inbox as a nudge to review.
  await runStaleAgencyAppCheck(env);
  // Flag content-enabled clients whose scheduled_drafts queue is running
  // dry so we know to refill titles before the pipeline stalls.
  await runLowQueueCheck(env);
  // Trial dormancy: nudge at day 14 and 30, deactivate at day 60.
  await runTrialDormancyCheck(env);
  // Comp'd subscription expiry warnings: fire fresh alerts at T-30,
  // T-7, and on the expiry date so they don't get buried in /admin/inbox.
  await runCompExpiryCheck(env);
  // Content pipeline: generate drafts for scheduled topics approaching
  // their ship date, auto-publish approved drafts whose scheduled date
  // has arrived (trust-window gated). Self-guards via scheduled_drafts
  // status so re-running is idempotent.
  await runContentPipeline(env);
  // Outcome scan: sweep recently-published content for earned
  // citations. Throttled per-item to every ~6 days.
  await runContentOutcomeScan(env);
  // The briefing no longer sends from here. Since 2026-10-04 it is the ONE
  // daily email and goes out from the 17:00 UTC run (7am Honolulu), after the
  // 06:30 post-sweep evaluation has judged the night, with the admin inbox
  // folded in. See the 17:00 handler in index.ts.

  // Free-tier score-drop alert check (Phase 4 of /free).
  // Compares each free user's two most recent scans; fires an alert
  // if score dropped 5+ pts or crossed a band boundary. One alert
  // per week per free user via free_users.last_alert_at.
  try {
    const { runFreeScoreDropAlertsCheck } = await import("./free-cron");
    await runFreeScoreDropAlertsCheck(env);
  } catch (e) {
    console.log(`[cron daily] free score-drop alert sweep failed: ${e}`);
  }
}

// ---------------------------------------------------------------------------
// Stale agency-application nudge
// ---------------------------------------------------------------------------
//
// Partner applications land in agency_applications with status='pending'
// and an admin_alert fires immediately via /agency/apply. If the alert
// sits unreviewed for more than 24h this sweep drops a second alert to
// re-surface it in /admin/inbox. One alert per application via the type
// string -- re-running the sweep is idempotent.

export async function runStaleAgencyAppCheck(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - 86400;

  const stale = (await env.DB.prepare(
    `SELECT id, agency_name, contact_name, contact_email, created_at
       FROM agency_applications
      WHERE status = 'pending' AND created_at < ?`
  ).bind(cutoff).all<{
    id: number; agency_name: string; contact_name: string;
    contact_email: string; created_at: number;
  }>()).results;

  if (stale.length === 0) return;

  for (const app of stale) {
    const hoursOld = Math.floor((now - app.created_at) / 3600);
    await createAlertIfFresh(env, {
      clientSlug: "_system",
      type: `agency_app_stale_${app.id}`,
      title: `Agency application pending ${hoursOld}h: ${app.agency_name}`,
      detail: `${app.contact_name} (${app.contact_email}) applied ${hoursOld}h ago and is still pending review in /admin/inbox.`,
      windowHours: 72, // one re-nudge every 3 days per application
    });
  }
  console.log(`[stale-app-check] reviewed ${stale.length} pending application(s)`);
}

// ---------------------------------------------------------------------------
// Low content queue check
// ---------------------------------------------------------------------------
//
// The content pipeline only ships what a human has queued in the calendar
// UI -- there is no auto-seeder. If a client's queue runs dry the pipeline
// quietly stops producing, which is easy to miss. This sweep flags any
// client that looks content-enabled (has shipped or queued anything in
// the last 60 days) but has fewer than 2 upcoming planned/drafted rows in
// the next 30 days. windowHours=168 caps noise to one alert per client
// per week.

export async function runLowQueueCheck(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const sixtyDaysAgo = now - 60 * 86400;
  const thirtyDaysOut = now + 30 * 86400;
  const MIN_UPCOMING = 2;

  const lowClients = (await env.DB.prepare(
    `SELECT sd.client_slug AS slug,
            COUNT(CASE WHEN sd.status IN ('planned','drafted')
                        AND sd.scheduled_date BETWEEN ? AND ?
                       THEN 1 END) AS upcoming,
            MAX(sd.updated_at) AS last_activity
       FROM scheduled_drafts sd
       GROUP BY sd.client_slug
       HAVING last_activity >= ? AND upcoming < ?`
  ).bind(now, thirtyDaysOut, sixtyDaysAgo, MIN_UPCOMING).all<{
    slug: string; upcoming: number; last_activity: number;
  }>()).results;

  if (lowClients.length === 0) return;

  for (const row of lowClients) {
    await createAlertIfFresh(env, {
      clientSlug: row.slug,
      type: "content_queue_low",
      title: `Content queue low for ${row.slug}: ${row.upcoming} upcoming in next 30 days`,
      detail: `Add titles in /calendar/${row.slug} to keep the pipeline shipping. Threshold is ${MIN_UPCOMING} planned/drafted in the next 30 days.`,
      windowHours: 168,
    });
  }
  console.log(`[low-queue-check] flagged ${lowClients.length} client(s) with low content queue`);
}

// ---------------------------------------------------------------------------
// Trial dormancy
// ---------------------------------------------------------------------------
//
// Agencies that added a trial client but never activated billing get
// nudged at day 14 and day 30, then their trial client is deactivated
// (active=0, not deleted) at day 60. Each stage fires at most one
// admin_alert per agency via the type string so re-running is
// idempotent. Data is preserved for re-activation later.

export async function runTrialDormancyCheck(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const day14 = now - 14 * 86400;
  const day30 = now - 30 * 86400;
  const day60 = now - 60 * 86400;

  // Pull all agencies with at least one trial=1, active=1 client and no
  // Stripe sub. Use MIN(domains.created_at) as the trial anchor -- if
  // they somehow have multiple trial rows, the oldest governs.
  const rows = (await env.DB.prepare(
    `SELECT a.id AS agency_id, a.slug, a.name, a.contact_email,
            MIN(d.created_at) AS trial_started_at
       FROM agencies a
       JOIN domains d ON d.agency_id = a.id AND d.trial = 1 AND d.active = 1
      WHERE a.stripe_subscription_id IS NULL
      GROUP BY a.id`
  ).all<{
    agency_id: number; slug: string; name: string;
    contact_email: string | null; trial_started_at: number;
  }>()).results;

  let nudged14 = 0, nudged30 = 0, expired = 0;

  for (const r of rows) {
    const age = r.trial_started_at;
    if (age < day60) {
      // Deactivate. Keep the data -- re-activation is just UPDATE
      // active=1 + trial=0 after they hit Stripe checkout.
      await env.DB.prepare(
        "UPDATE domains SET active = 0, updated_at = ? WHERE agency_id = ? AND trial = 1"
      ).bind(now, r.agency_id).run();
      await createAlertIfFresh(env, {
        clientSlug: "_system",
        type: `trial_expired_${r.agency_id}`,
        title: `Trial expired: ${r.name} (60d, no activation)`,
        detail: `Agency ${r.slug} started a trial 60+ days ago and never activated billing. Trial client deactivated. Data preserved -- restore with UPDATE domains SET active=1, trial=0 WHERE agency_id=${r.agency_id}.`,
        windowHours: 24 * 30,
      });
      expired++;
    } else if (age < day30) {
      await createAlertIfFresh(env, {
        clientSlug: "_system",
        type: `trial_day30_${r.agency_id}`,
        title: `Trial day 30: ${r.name}`,
        detail: `${r.name} (${r.contact_email || "no email"}) has had a trial client for 30+ days without activating. One more nudge, then day 60 deactivates.`,
        windowHours: 24 * 14,
      });
      nudged30++;
    } else if (age < day14) {
      await createAlertIfFresh(env, {
        clientSlug: "_system",
        type: `trial_day14_${r.agency_id}`,
        title: `Trial day 14: ${r.name}`,
        detail: `${r.name} (${r.contact_email || "no email"}) has had a trial client for 14+ days without activating.`,
        windowHours: 24 * 14,
      });
      nudged14++;
    }
  }

  if (rows.length > 0) {
    console.log(`[trial-dormancy] reviewed ${rows.length} trial agenc${rows.length === 1 ? "y" : "ies"}: day14=${nudged14} day30=${nudged30} expired=${expired}`);
  }
}

// ---------------------------------------------------------------------------
// Comp'd subscription expiry sweep
// ---------------------------------------------------------------------------
//
// Records inserted as admin_alerts.type='comp_expiry_marker' are the
// seed: they carry the expiry date embedded in the detail field as
// "expires_at=<unix_ts>". This sweep parses that ts and fires fresh
// alerts at T-30, T-7, and on/after the expiry date. Each stage
// dedupes via a unique type string so re-runs are idempotent and the
// alert resurfaces in /admin/inbox instead of staying buried under a
// months-old marker.

export async function runCompExpiryCheck(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const markers = (await env.DB.prepare(
    "SELECT client_slug, detail FROM admin_alerts WHERE type = 'comp_expiry_marker'"
  ).all<{ client_slug: string; detail: string }>()).results;

  for (const m of markers) {
    const match = m.detail.match(/expires_at=(\d+)/);
    if (!match) continue;
    const expiryTs = Number(match[1]);
    if (!Number.isFinite(expiryTs)) continue;

    const daysUntil = Math.ceil((expiryTs - now) / 86400);

    // WHO THE DECISION BELONGS TO, which is not whoever provisioned the comp.
    //
    // The marker's detail carries the address the trial was set up under, and
    // the alert used to echo only that under "Contact:". For hawaii-theatre
    // that is Carl, the marketing director, who is an advocate inside the
    // account rather than the person who decides. The CEO is on file as the
    // primary contact and reads the monthly memo. Pitching the champion feels
    // like progress and does not move a renewal.
    const decisionMaker = await env.DB.prepare(
      "SELECT primary_contact_name AS name, primary_contact_email AS email FROM customers WHERE client_slug = ?",
    ).bind(m.client_slug).first<{ name: string | null; email: string | null }>().catch(() => null);
    const who = decisionMaker?.name
      ? `Decision-maker on file: ${decisionMaker.name}${decisionMaker.email ? ` <${decisionMaker.email}>` : " (no email on file)"}. `
      : `No primary contact on file for ${m.client_slug}, so there is no recorded decision-maker to approach. `;
    const marker = `Provisioning record (who set the trial up, NOT necessarily who decides): ${m.detail}`;

    if (daysUntil <= 0) {
      // On or past expiry day. One alert per marker; the 30d window
      // caps re-firing but keeps it visible if you miss the first one.
      await createAlertIfFresh(env, {
        clientSlug: m.client_slug,
        type: `comp_expired_${m.client_slug}`,
        title: `Comp subscription expired: ${m.client_slug}`,
        detail: `Complimentary plan ended ${Math.abs(daysUntil)} day(s) ago. Decide whether to convert to paid or deactivate. ${who}${marker}`,
        windowHours: 24 * 30,
      });
    } else if (daysUntil <= 7) {
      await createAlertIfFresh(env, {
        clientSlug: m.client_slug,
        type: `comp_expires_7d_${m.client_slug}`,
        title: `Comp subscription expires in ${daysUntil} day(s): ${m.client_slug}`,
        detail: `Comp ends soon. ${who}${marker}`,
        windowHours: 24 * 7,
      });
    } else if (daysUntil <= 30) {
      await createAlertIfFresh(env, {
        clientSlug: m.client_slug,
        type: `comp_expires_30d_${m.client_slug}`,
        title: `Comp subscription expires in ${daysUntil} day(s): ${m.client_slug}`,
        detail: `Comp ends within 30 days. Good time to book a conversion conversation. ${who}${marker}`,
        windowHours: 24 * 14,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Annual recap (calendar year in review)
// ---------------------------------------------------------------------------
//
// Fires in the first three days of January, summarizing the previous
// calendar year. Same email_delivery_log dedupe pattern as the monthly
// recap so a Jan 1 + Jan 2 double-firing won't duplicate.
//
// Why January 1st: clean calendar boundary that customers ALSO experience
// elsewhere (year in reviews from Spotify, banks, etc.) so the format is
// familiar. Reinforces that this is annual reflection, not just another
// monthly digest.

export async function maybeSendAnnualRecaps(env: Env): Promise<void> {
  const today = new Date();
  if (today.getUTCMonth() !== 0) return;            // January only
  if (today.getUTCDate() > 3) return;               // first 3 days only

  const now = Math.floor(Date.now() / 1000);
  const prevYear = today.getUTCFullYear() - 1;
  const yearLabel = String(prevYear);
  const yearStartTs = Math.floor(Date.UTC(prevYear, 0, 1) / 1000);
  const yearEndTs = Math.floor(Date.UTC(prevYear + 1, 0, 1) / 1000);
  const yearAgoCutoff = yearStartTs;

  const domains = (await env.DB.prepare(
    `SELECT * FROM domains WHERE active = 1 AND is_competitor = 0`
  ).all<Domain>()).results;
  if (domains.length === 0) return;

  const { resolveAgencyForEmail } = await import("./agency");
  const { sendAnnualRecapEmail } = await import("./email");

  let sent = 0;
  let skipped = 0;

  for (const d of domains) {
    try {
      // Score: latest scan AND ~1 year ago.
      const latest = await env.DB.prepare(
        "SELECT aeo_score FROM scan_results WHERE domain_id = ? AND error IS NULL ORDER BY scanned_at DESC LIMIT 1"
      ).bind(d.id).first<{ aeo_score: number }>();
      const yearAgo = await env.DB.prepare(
        "SELECT aeo_score FROM scan_results WHERE domain_id = ? AND error IS NULL AND scanned_at < ? ORDER BY scanned_at DESC LIMIT 1"
      ).bind(d.id, yearAgoCutoff).first<{ aeo_score: number }>();

      // Citation share: latest snapshot AND ~1 year ago.
      const csLatest = await env.DB.prepare(
        "SELECT citation_share FROM citation_snapshots WHERE client_slug = ? ORDER BY week_start DESC LIMIT 1"
      ).bind(d.client_slug).first<{ citation_share: number }>();
      const csYearAgo = await env.DB.prepare(
        "SELECT citation_share FROM citation_snapshots WHERE client_slug = ? AND week_start < ? ORDER BY week_start DESC LIMIT 1"
      ).bind(d.client_slug, yearAgoCutoff).first<{ citation_share: number }>();

      // Roadmap items completed in the previous year.
      const rmDone = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM roadmap_items WHERE client_slug = ? AND status = 'done' AND completed_at >= ? AND completed_at < ?"
      ).bind(d.client_slug, yearStartTs, yearEndTs).first<{ cnt: number }>();

      // Schema fixes shipped in the previous year.
      const fixes = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM schema_injections WHERE client_slug = ? AND status = 'approved' AND updated_at >= ? AND updated_at < ?"
      ).bind(d.client_slug, yearStartTs, yearEndTs).first<{ cnt: number }>();

      // Total scans in the year.
      const scanCount = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM scan_results WHERE domain_id = ? AND error IS NULL AND scanned_at >= ? AND scanned_at < ?"
      ).bind(d.id, yearStartTs, yearEndTs).first<{ cnt: number }>();

      // Best month: month with biggest score gain.
      const monthlyScans = (await env.DB.prepare(
        `SELECT scanned_at, aeo_score FROM scan_results
           WHERE domain_id = ? AND error IS NULL AND scanned_at >= ? AND scanned_at < ?
           ORDER BY scanned_at`
      ).bind(d.id, yearStartTs, yearEndTs).all<{ scanned_at: number; aeo_score: number }>()).results;
      let bestMonth: string | null = null;
      let bestMonthGain: number | null = null;
      if (monthlyScans.length > 1) {
        const byMonth = new Map<number, { first: number; last: number }>();
        for (const s of monthlyScans) {
          const m = new Date(s.scanned_at * 1000).getUTCMonth();
          const cur = byMonth.get(m);
          if (!cur) byMonth.set(m, { first: s.aeo_score, last: s.aeo_score });
          else cur.last = s.aeo_score;
        }
        let best = -Infinity;
        let bestM = -1;
        for (const [m, { first, last }] of byMonth) {
          const gain = last - first;
          if (gain > best) { best = gain; bestM = m; }
        }
        if (bestM >= 0 && best > 0) {
          bestMonth = new Date(Date.UTC(prevYear, bestM, 1)).toLocaleDateString("en-US", { month: "long" });
          bestMonthGain = best;
        }
      }

      // Skip clients with NO real signal (didn't have any scans in
      // the previous year). No point sending a "0/0" recap.
      if ((scanCount?.cnt || 0) === 0) { skipped++; continue; }

      const recipients = (await env.DB.prepare(
        `SELECT email, name FROM users
          WHERE email_digest = 1
            AND (role = 'admin' OR client_slug = ?)`
      ).bind(d.client_slug).all<{ email: string; name: string | null }>()).results;
      const agency = await resolveAgencyForEmail(env, { domainId: d.id });
      if (agency?.contact_email && !recipients.some((r) => r.email === agency.contact_email)) {
        recipients.push({ email: agency.contact_email, name: null });
      }
      if (recipients.length === 0) { skipped++; continue; }

      const data = {
        domain: d.domain,
        clientSlug: d.client_slug,
        yearLabel,
        scoreNow: latest?.aeo_score ?? null,
        scoreYearAgo: yearAgo?.aeo_score ?? null,
        scoreDelta: latest && yearAgo ? latest.aeo_score - yearAgo.aeo_score : null,
        citationShareNow: csLatest?.citation_share ?? null,
        citationShareYearAgo: csYearAgo?.citation_share ?? null,
        roadmapCompleted: rmDone?.cnt || 0,
        schemaFixesShipped: fixes?.cnt || 0,
        bestMonth,
        bestMonthGain,
        totalScans: scanCount?.cnt || 0,
      };

      for (const r of recipients) {
        const recent = await env.DB.prepare(
          `SELECT id FROM email_delivery_log
            WHERE email = ? AND type = 'annual_recap' AND created_at > ?
            LIMIT 1`
        ).bind(r.email, now - 60 * 86400).first<{ id: number }>();
        if (recent) { skipped++; continue; }
        const ok = await sendAnnualRecapEmail(r.email, r.name, data, env, agency);
        if (ok) sent++;
        await new Promise((res) => setTimeout(res, 200));
      }
    } catch (e) {
      console.log(`[annual-recap] failed for ${d.client_slug}: ${e}`);
    }
  }

  console.log(`[annual-recap] ${sent} sent, ${skipped} skipped (no signal or already sent)`);
}

// ---------------------------------------------------------------------------
// Dormancy check-in (engagement-decline churn defense)
// ---------------------------------------------------------------------------
//
// Paying user (or agency_admin) hasn't logged in for 21-35 days. Send a
// friendly "here's what changed while you were away" email with a real
// recap (score delta, work shipped). The 21-35 window means we catch
// them at the inflection point before disengagement hardens into churn.
// Self-guards via email_delivery_log so each user gets at most one
// dormancy email per ~30-day window.

export async function runDormancyCheckIn(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const DAY = 86400;

  // Paying users (or agency_admins) who logged in 21-35 days ago.
  // The window prevents us nagging brand-new users who haven't gotten
  // started yet AND prevents nagging users who already churned silently.
  const users = (await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.client_slug, u.last_login_at, u.agency_id
       FROM users u
      WHERE u.last_login_at IS NOT NULL
        AND u.last_login_at < ?
        AND u.last_login_at > ?
        AND (u.role = 'agency_admin'
             OR (u.role = 'client' AND u.plan IS NOT NULL AND u.plan != 'churned' AND u.plan != 'none'))`
  ).bind(now - 21 * DAY, now - 35 * DAY).all<{
    id: number; email: string; name: string | null; role: string;
    client_slug: string | null; last_login_at: number; agency_id: number | null;
  }>()).results;

  if (users.length === 0) return;

  const { resolveAgencyForEmail } = await import("./agency");
  const { sendDormancyCheckInEmail } = await import("./email");

  let sent = 0;
  let skipped = 0;

  for (const u of users) {
    try {
      // Skip if we already sent a dormancy email in the last 30 days.
      const recent = await env.DB.prepare(
        "SELECT id FROM email_delivery_log WHERE email = ? AND type = 'dormancy_check_in' AND created_at > ? LIMIT 1"
      ).bind(u.email, now - 30 * DAY).first<{ id: number }>();
      if (recent) { skipped++; continue; }

      // Pick a domain to recap: their own client_slug for clients,
      // first active client for agency_admins.
      let domain;
      if (u.role === "client" && u.client_slug) {
        domain = await env.DB.prepare(
          "SELECT * FROM domains WHERE client_slug = ? AND is_competitor = 0 AND active = 1 LIMIT 1"
        ).bind(u.client_slug).first<Domain>();
      } else if (u.role === "agency_admin" && u.agency_id) {
        domain = await env.DB.prepare(
          "SELECT * FROM domains WHERE agency_id = ? AND is_competitor = 0 AND active = 1 ORDER BY created_at DESC LIMIT 1"
        ).bind(u.agency_id).first<Domain>();
      }
      if (!domain) { skipped++; continue; }

      // Score now vs. score at last login.
      const scoreNow = await env.DB.prepare(
        "SELECT aeo_score FROM scan_results WHERE domain_id = ? AND error IS NULL ORDER BY scanned_at DESC LIMIT 1"
      ).bind(domain.id).first<{ aeo_score: number }>();
      const scoreThen = await env.DB.prepare(
        "SELECT aeo_score FROM scan_results WHERE domain_id = ? AND error IS NULL AND scanned_at <= ? ORDER BY scanned_at DESC LIMIT 1"
      ).bind(domain.id, u.last_login_at).first<{ aeo_score: number }>();

      // Roadmap items completed since last login.
      const roadmapDone = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM roadmap_items WHERE client_slug = ? AND status = 'done' AND completed_at > ?"
      ).bind(domain.client_slug, u.last_login_at).first<{ cnt: number }>();

      // Schema fixes pushed via injection since last login.
      const fixes = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM schema_injections WHERE client_slug = ? AND status = 'approved' AND updated_at > ?"
      ).bind(domain.client_slug, u.last_login_at).first<{ cnt: number }>();

      const daysSinceLogin = Math.floor((now - u.last_login_at) / DAY);
      const agency = await resolveAgencyForEmail(env, { domainId: domain.id });

      const ok = await sendDormancyCheckInEmail(u.email, u.name, {
        domain: domain.domain,
        clientSlug: domain.client_slug,
        daysSinceLogin,
        scoreNow: scoreNow?.aeo_score ?? null,
        scoreThen: scoreThen?.aeo_score ?? null,
        roadmapDoneSinceLogin: roadmapDone?.cnt || 0,
        fixesShippedSinceLogin: fixes?.cnt || 0,
      }, env, agency);
      if (ok) sent++;
      await new Promise((r) => setTimeout(r, 200));
    } catch (e) {
      console.log(`[dormancy] failed for user ${u.id}: ${e}`);
      skipped++;
    }
  }

  console.log(`[dormancy] ${sent} sent, ${skipped} skipped (already sent or no signal)`);
}

// ---------------------------------------------------------------------------
// Score benchmark recompute (powers the free check tool comparison)
// ---------------------------------------------------------------------------
//
// The free check tool at check.neverranked.com shows a "Where you fall"
// section comparing the visitor's score to "AI-cited sites" + a grade
// distribution. Previously both were hardcoded fake numbers ("78%",
// "8/18/38/28/8"). This computes them from REAL scan_results so the
// comparison is honest. Stored in the shared LEADS KV so the
// schema-check Worker can read it without a D1 binding.
//
// Sample window: last 90 days, error IS NULL, primary domains only
// (not competitors -- those skew the distribution because they're
// often higher-quality sites by definition).
//
// Updated daily; LEADS KV TTL set generously so the check tool always
// has SOMETHING to render even if a recompute fails.

export async function runBenchmarkCalc(env: Env): Promise<void> {
  const LEADS = (env as { LEADS?: KVNamespace }).LEADS;
  if (!LEADS) return;

  const now = Math.floor(Date.now() / 1000);
  const ninetyDaysAgo = now - 90 * 86400;

  // Pull scores in one shot. At small scale this is cheap; at large
  // scale we'd subsample, but D1 row counts for our scan history
  // remain trivial for years.
  const scans = (await env.DB.prepare(
    `SELECT s.aeo_score, s.grade
       FROM scan_results s
       JOIN domains d ON d.id = s.domain_id
      WHERE s.error IS NULL
        AND s.scanned_at > ?
        AND d.is_competitor = 0
        AND d.active = 1`
  ).bind(ninetyDaysAgo).all<{ aeo_score: number; grade: string }>()).results;

  if (scans.length < 10) {
    // Not enough data to publish honest benchmarks. Don't overwrite
    // whatever's in KV; let it age until we have real signal.
    console.log(`[benchmark] only ${scans.length} eligible scans, skipping recompute`);
    return;
  }

  // Score percentiles.
  const scores = scans.map((s) => s.aeo_score).sort((a, b) => a - b);
  const pct = (p: number) => scores[Math.min(scores.length - 1, Math.floor(scores.length * p))];

  // Grade distribution.
  const gradeCounts: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
  for (const s of scans) {
    if (gradeCounts[s.grade] !== undefined) gradeCounts[s.grade]++;
  }
  const gradeDist = (["A", "B", "C", "D", "F"] as const).map((g) => ({
    label: g,
    pct: Math.round((gradeCounts[g] / scans.length) * 100),
  }));

  const benchmark = {
    median: pct(0.5),
    p75: pct(0.75),
    p90: pct(0.9),
    gradeDistribution: gradeDist,
    sampleSize: scans.length,
    computedAt: now,
  };

  await LEADS.put("benchmark:aeo_score", JSON.stringify(benchmark), {
    // Long TTL is safe -- daily recompute keeps it fresh; if cron
    // fails for a week the data is just slightly stale.
    expirationTtl: 60 * 86400,
  });

  console.log(`[benchmark] recomputed from ${scans.length} scans: median=${benchmark.median}, p75=${benchmark.p75}`);
}

// ---------------------------------------------------------------------------
// Expiring card warning (30 days out)
// ---------------------------------------------------------------------------
//
// Stripe doesn't proactively notify customers their card is about to
// expire. Without this, the next renewal silently fails (we DO catch
// that via the payment_failed webhook, but at that point the customer
// is already mid-decline). 30 days of warning gives them time to
// update without urgency.
//
// Strategy: walk every user with a stripe_customer_id, ask Stripe for
// their default payment method, check the card expiry. If it expires
// within 30 days AND we haven't warned them in the last 25 days, fire.

export async function runExpiringCardCheck(env: Env): Promise<void> {
  if (!env.STRIPE_SECRET_KEY) return;

  const now = Math.floor(Date.now() / 1000);
  // Two attribution paths: direct customers (users.stripe_customer_id)
  // and agency subscriptions (agencies.stripe_customer_id). Walk both
  // and tag each entry with which kind so the email + portal link are
  // routed correctly.
  const userCustomers = (await env.DB.prepare(
    `SELECT id, email, name, stripe_customer_id FROM users
       WHERE stripe_customer_id IS NOT NULL AND stripe_customer_id != ''`
  ).all<{ id: number; email: string; name: string | null; stripe_customer_id: string }>()).results;
  const agencyCustomers = (await env.DB.prepare(
    `SELECT id, contact_email AS email, name, stripe_customer_id FROM agencies
       WHERE stripe_customer_id IS NOT NULL AND stripe_customer_id != ''
         AND contact_email IS NOT NULL`
  ).all<{ id: number; email: string; name: string; stripe_customer_id: string }>()).results;
  type CustomerEntry = {
    id: number; email: string; name: string | null;
    stripe_customer_id: string; isAgency: boolean;
  };
  const customers: CustomerEntry[] = [
    ...userCustomers.map((c) => ({ ...c, isAgency: false })),
    ...agencyCustomers.map((c) => ({ ...c, isAgency: true })),
  ];
  if (customers.length === 0) return;

  // 30 days from now: anything expiring before this date gets warned.
  const cutoffDate = new Date();
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() + 30);
  const cutoffMonth = cutoffDate.getUTCMonth() + 1; // 1-12
  const cutoffYear = cutoffDate.getUTCFullYear();

  let warned = 0;
  let skipped = 0;

  for (const c of customers) {
    try {
      // Fetch the customer to get the default payment method id.
      const custRes = await fetch(`https://api.stripe.com/v1/customers/${c.stripe_customer_id}`, {
        headers: { "Authorization": `Bearer ${env.STRIPE_SECRET_KEY}` },
      });
      if (!custRes.ok) { skipped++; continue; }
      const cust = await custRes.json() as { invoice_settings?: { default_payment_method?: string } };
      const pmId = cust.invoice_settings?.default_payment_method;
      if (!pmId) { skipped++; continue; }

      // Fetch the payment method to get the card expiry.
      const pmRes = await fetch(`https://api.stripe.com/v1/payment_methods/${pmId}`, {
        headers: { "Authorization": `Bearer ${env.STRIPE_SECRET_KEY}` },
      });
      if (!pmRes.ok) { skipped++; continue; }
      const pm = await pmRes.json() as {
        card?: { exp_month: number; exp_year: number; last4: string };
      };
      if (!pm.card) { skipped++; continue; }

      const { exp_month, exp_year, last4 } = pm.card;
      // Card "expires at end of exp_month/exp_year." Compare to cutoff.
      const expiresBeforeCutoff =
        exp_year < cutoffYear ||
        (exp_year === cutoffYear && exp_month <= cutoffMonth);
      if (!expiresBeforeCutoff) { skipped++; continue; }

      // Already warned in the last 25 days? Skip.
      const recentWarn = await env.DB.prepare(
        `SELECT id FROM email_delivery_log
          WHERE email = ? AND type = 'card_expiring' AND created_at > ?
          LIMIT 1`
      ).bind(c.email, now - 25 * 86400).first<{ id: number }>();
      if (recentWarn) { skipped++; continue; }

      const { sendCardExpiringEmail } = await import("./email");
      const origin = env.DASHBOARD_ORIGIN || "https://app.neverranked.com";
      // Agency-scoped sends go to the agency-side billing portal AND
      // get branded as the agency. Direct sends go to the user portal.
      let agencyForBrand = null;
      let portalUrl = `${origin}/billing/portal`;
      if (c.isAgency) {
        const { getAgency } = await import("./agency");
        agencyForBrand = await getAgency(env, c.id);
        portalUrl = `${origin}/agency/billing`;
      }
      const ok = await sendCardExpiringEmail(c.email, c.name, {
        last4, expMonth: exp_month, expYear: exp_year,
        portalUrl,
      }, env, agencyForBrand);
      if (ok) warned++;

      await new Promise((r) => setTimeout(r, 200));
    } catch (e) {
      console.log(`[expiring-card] failed for user ${c.id}: ${e}`);
      skipped++;
    }
  }

  console.log(`[expiring-card] checked ${customers.length}: ${warned} warned, ${skipped} skipped`);
}

// ---------------------------------------------------------------------------
// Monthly recap email
// ---------------------------------------------------------------------------
//
// Counters retention by manufacturing a regular "look how far you've
// come" moment that's separate from the weekly digest. Sent on the
// 1st of each month, summarizing the previous month: score change,
// citation share change, roadmap items completed, schema fixes
// shipped via the snippet. Forwardable to stakeholders.
//
// Self-guards via email_delivery_log: skip any (email, slug) pair we
// already sent a monthly_recap to in the last 25 days. Lets us safely
// run daily without duplicates and tolerates the cron firing on the
// 2nd if the 1st was missed for any reason.

export async function maybeSendMonthlyRecaps(env: Env): Promise<void> {
  const today = new Date();
  // Only run on day 1 (or day 2 as a forgiveness window for missed runs).
  if (today.getUTCDate() > 2) return;

  const now = Math.floor(Date.now() / 1000);
  const monthAgo = now - 30 * 86400;
  const sixtyDaysAgo = now - 60 * 86400;
  const monthLabel = new Date(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)
    .toLocaleDateString("en-US", { month: "long", year: "numeric" });

  // Active primary domains that have at least one scan.
  const domains = (await env.DB.prepare(
    `SELECT * FROM domains WHERE active = 1 AND is_competitor = 0`
  ).all<Domain>()).results;
  if (domains.length === 0) return;

  const { resolveAgencyForEmail } = await import("./agency");
  const { sendMonthlyRecapEmail } = await import("./email");

  let sent = 0;
  let skipped = 0;

  for (const d of domains) {
    try {
      // Score: latest scan AND scan from ~30 days ago.
      const latest = await env.DB.prepare(
        "SELECT aeo_score FROM scan_results WHERE domain_id = ? AND error IS NULL ORDER BY scanned_at DESC LIMIT 1"
      ).bind(d.id).first<{ aeo_score: number }>();
      const prior = await env.DB.prepare(
        "SELECT aeo_score FROM scan_results WHERE domain_id = ? AND error IS NULL AND scanned_at < ? ORDER BY scanned_at DESC LIMIT 1"
      ).bind(d.id, monthAgo).first<{ aeo_score: number }>();

      // Citation share: latest snapshot AND prior snapshot ~30d ago.
      const csLatest = await env.DB.prepare(
        "SELECT citation_share FROM citation_snapshots WHERE client_slug = ? ORDER BY week_start DESC LIMIT 1"
      ).bind(d.client_slug).first<{ citation_share: number }>();
      const csPrior = await env.DB.prepare(
        "SELECT citation_share FROM citation_snapshots WHERE client_slug = ? AND week_start < ? ORDER BY week_start DESC LIMIT 1"
      ).bind(d.client_slug, monthAgo).first<{ citation_share: number }>();

      // Roadmap items completed in the last 30 days.
      const rmDone = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM roadmap_items WHERE client_slug = ? AND status = 'done' AND completed_at > ?"
      ).bind(d.client_slug, monthAgo).first<{ cnt: number }>();

      // Schema fixes shipped via injection in the last 30 days.
      const fixes = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM schema_injections WHERE client_slug = ? AND status = 'approved' AND updated_at > ?"
      ).bind(d.client_slug, monthAgo).first<{ cnt: number }>();

      // If literally nothing happened (no scan, no roadmap done, no
      // fixes), skip the recap -- silence is better than a "0/0/0"
      // email that signals dead account.
      const hasSignal = (latest && latest.aeo_score !== null)
        || (rmDone && rmDone.cnt > 0)
        || (fixes && fixes.cnt > 0);
      if (!hasSignal) {
        skipped++;
        continue;
      }

      const recipients = (await env.DB.prepare(
        `SELECT email, name FROM users
          WHERE email_digest = 1
            AND (role = 'admin' OR client_slug = ?)`
      ).bind(d.client_slug).all<{ email: string; name: string | null }>()).results;
      const agency = await resolveAgencyForEmail(env, { domainId: d.id });
      if (agency?.contact_email && !recipients.some((r) => r.email === agency.contact_email)) {
        recipients.push({ email: agency.contact_email, name: null });
      }
      if (recipients.length === 0) {
        skipped++;
        continue;
      }

      const data = {
        domain: d.domain,
        clientSlug: d.client_slug,
        monthLabel,
        scoreNow: latest?.aeo_score ?? null,
        scoreThen: prior?.aeo_score ?? null,
        scoreDelta: latest && prior ? latest.aeo_score - prior.aeo_score : null,
        citationShareNow: csLatest?.citation_share ?? null,
        citationShareThen: csPrior?.citation_share ?? null,
        citationsGainedThisMonth: 0,  // reserved for future expansion
        roadmapCompleted: rmDone?.cnt || 0,
        schemaFixesShipped: fixes?.cnt || 0,
        newCitationKeywordsCount: 0,
      };

      for (const r of recipients) {
        // Per-recipient guard: skip if we already sent this month
        // (within the last 25 days).
        const alreadySent = await env.DB.prepare(
          `SELECT id FROM email_delivery_log
            WHERE email = ? AND type = 'monthly_recap' AND created_at > ?
            LIMIT 1`
        ).bind(r.email, sixtyDaysAgo + 5 * 86400).first<{ id: number }>();
        if (alreadySent) {
          skipped++;
          continue;
        }
        const ok = await sendMonthlyRecapEmail(r.email, r.name, data, env, agency);
        if (ok) sent++;
        await new Promise((res) => setTimeout(res, 200));
      }
    } catch (e) {
      console.log(`[monthly-recap] failed for ${d.client_slug}: ${e}`);
    }
  }

  console.log(`[monthly-recap] ${sent} sent, ${skipped} skipped (already sent or no signal)`);
}

// ---------------------------------------------------------------------------
// Auto-provision missing roadmaps (Day 11 first automation rule)
// ---------------------------------------------------------------------------
//
// Bug we hit in testing: a client (neverranked.com itself) had a valid
// scan but zero roadmap items because it was added manually, bypassing
// the Stripe-checkout provision path that normally generates the
// initial roadmap. Finding this required a manual "Regenerate" click --
// the kind of thing the automation philosophy says the system should
// handle itself.
//
// This sweep runs daily and finds every active primary client that has
// at least one successful scan AND zero roadmap items. For each, it
// generates the roadmap via the existing autoGenerateRoadmap() path and
// logs the decision to automation_log. Idempotent: once the client has
// any items, the query filter excludes them and the sweep skips.
//
// Each decision goes through runAutomation() so the global pause switch
// controls it and every action leaves an audit row.

/**
 * Quarterly roadmap refresh sweep.
 *
 * Per CMU GEO research, AEO strategies need re-evaluation every 60-90
 * days as AI models retrain and competitor citation patterns shift.
 * For each active client past the 90-day threshold (since their last
 * refresh OR their engagement start), run drift detection and add
 * any new roadmap items the data justifies.
 *
 * Self-throttling: isRefreshDue() returns false for any client refreshed
 * less than 90 days ago, so this is safe to call daily.
 *
 * Logs every refresh to automation_log. Doesn't email -- the customer
 * sees the new items on their next /roadmap visit.
 */
export async function runQuarterlyRoadmapRefreshSweep(env: Env): Promise<void> {
  const clients = (await env.DB.prepare(
    `SELECT DISTINCT client_slug FROM domains WHERE active = 1 AND is_competitor = 0`
  ).all<{ client_slug: string }>()).results;

  let refreshed = 0;
  let skipped = 0;
  let errors = 0;

  for (const c of clients) {
    try {
      const due = await isRefreshDue(c.client_slug, env);
      if (!due) { skipped++; continue; }

      const result = await runRoadmapRefresh(c.client_slug, env);
      refreshed++;

      // Audit row + admin alert when items were added so they show
      // up in the inbox.
      const now = Math.floor(Date.now() / 1000);
      try {
        await env.DB.prepare(
          `INSERT INTO automation_log (kind, target_type, target_slug, reason, detail, created_at)
           VALUES ('quarterly_roadmap_refresh', 'roadmap', ?, ?, ?, ?)`
        ).bind(
          c.client_slug,
          result.reason,
          JSON.stringify({ itemsAdded: result.itemsAdded, drift: result.drift }),
          now,
        ).run();
      } catch { /* non-fatal */ }

      if (result.itemsAdded > 0) {
        try {
          await env.DB.prepare(
            `INSERT INTO admin_alerts (client_slug, type, title, detail, created_at)
             VALUES (?, 'roadmap_refreshed', ?, ?, ?)`
          ).bind(
            c.client_slug,
            `${result.itemsAdded} new roadmap item${result.itemsAdded === 1 ? "" : "s"} from quarterly refresh`,
            result.reason,
            now,
          ).run();
        } catch { /* non-fatal */ }
      }
    } catch (e) {
      console.log(`[quarterly-refresh] failed for ${c.client_slug}: ${e}`);
      errors++;
    }
  }

  console.log(`[quarterly-refresh] sweep: ${refreshed} refreshed, ${skipped} not yet due, ${errors} errors`);
}

export async function runMissingRoadmapSweep(env: Env): Promise<void> {
  // Find active primary clients with >= 1 successful scan and 0 roadmap items.
  // We use the client_slug as the grouping key (matches the roadmap schema).
  const candidates = (await env.DB.prepare(`
    SELECT DISTINCT d.client_slug
      FROM domains d
     WHERE d.active = 1
       AND d.is_competitor = 0
       AND EXISTS (
         SELECT 1 FROM scan_results s
          WHERE s.domain_id = d.id AND s.error IS NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM roadmap_items r
          WHERE r.client_slug = d.client_slug
       )
  `).all<{ client_slug: string }>()).results;

  if (candidates.length === 0) return;

  let provisioned = 0;
  let skipped = 0;

  for (const { client_slug } of candidates) {
    const result = await runAutomation(env, {
      kind: "auto_roadmap_provision",
      targetType: "client",
      targetSlug: client_slug,
      reason: `Client ${client_slug} had scan data but zero roadmap items. Auto-provisioned the initial roadmap.`,
      pausedAlertTitle: `Automation paused: skipped roadmap provision for ${client_slug}`,
      action: async () => {
        // autoGenerateRoadmap takes (clientSlug, scan, env). This passed
        // (client_slug, env), so env landed in the scan slot and the real env
        // was undefined: the automation threw instead of provisioning, every
        // time, silently inside runAutomation. Nothing typechecked this
        // project until 2026-09-09, so the arity mismatch was invisible.
        //
        // Inert today (no client currently matches the candidate query), but
        // it would have failed the first time one did.
        const scan = await env.DB.prepare(
          `SELECT s.* FROM scan_results s
             JOIN domains d ON d.id = s.domain_id
            WHERE d.client_slug = ? AND d.is_competitor = 0 AND d.active = 1
              AND s.error IS NULL
            ORDER BY s.scanned_at DESC LIMIT 1`,
        ).bind(client_slug).first<ScanResult>();
        if (!scan) {
          // The candidate query requires a clean scan to exist, so this means
          // it vanished between the two queries. Refuse rather than invent.
          throw new Error(`no clean scan for ${client_slug}; refusing to provision a roadmap without one`);
        }
        await autoGenerateRoadmap(client_slug, scan, env);
        return { client_slug };
      },
    });
    if (result) provisioned++;
    else skipped++;
  }

  console.log(
    `[missing-roadmap-sweep] ${candidates.length} candidate(s): ${provisioned} provisioned, ${skipped} skipped (paused)`
  );
}

// ---------------------------------------------------------------------------
// Snippet-not-detected sweep (Day 9 Part 2)
// ---------------------------------------------------------------------------
//
// Walks every active, agency-owned primary domain that has received
// the initial snippet delivery email, probes the homepage for our
// injector tag, and escalates through three tiers:
//
//   day 7  not detected  -> first nudge to the agency contact
//   day 14 not detected  -> second nudge (concierge offer)
//   day 30 not detected  -> admin_alerts row for ops to intervene
//
// Detection state is stamped on the domain row so we never re-nudge
// after a tier has already fired. If a snippet is detected for the
// first time, snippet_last_detected_at gets set and we stop probing
// (well, we still probe weekly to catch regressions, but we never
// send the "please install it" emails again).
//
// The checks run serially with small pauses so a batch of 20 domains
// doesn't hammer our own Workers edge or the targets' servers.

export async function runSnippetSweep(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const DAY = 86400;

  // Candidates: active, primary (non-competitor), and either (a) snippet
  // has never been detected OR (b) it's been >= 24h since the last check.
  // We scan at most once per 24h per domain so repeated cron invocations
  // are idempotent.
  //
  // Originally this query gated on agency_id IS NOT NULL, which silently
  // excluded every direct (non-agency) client from snippet detection,
  // celebration emails, nudges, and drift alerts. Hawaii Theatre installed
  // their snippet, our backend was detected as silent, and no celebration
  // email ever fired -- because the cron didn't even consider them as
  // candidates. The agency_id filter was a coverage gap, not a feature.
  // Removed. Direct clients now go through the same lifecycle.
  //
  // We also relaxed the snippet_email_sent_at requirement -- some legacy
  // direct clients were onboarded before that column existed. If they
  // have a snippet detected in the wild, we should celebrate it.
  const yesterday = now - DAY;
  // ONLY where the snippet would actually do something.
  //
  // Hosted schema injection was retired 2026-07-24 when the product became
  // measurement-only. Every injection_configs row is enabled = 0 and
  // /inject/<slug>.js serves "NeverRanked: not configured". This sweep kept
  // chasing installation anyway: on 2026-09-18 the morning briefing listed
  // "Snippet still not installed on montaic.com after 154 days" and the same
  // for neverranked.com, two of the four alerts it said needed a human.
  //
  // Nudging someone to install a snippet that would do nothing if installed
  // is the same failure as the HTC event cron fixed 2026-09-17: work reported
  // against a capability that no longer exists. An alert nobody can action is
  // an alert that teaches people to skim the list.
  //
  // Joined rather than filtered in code so a client with injection genuinely
  // switched on is swept exactly as before.
  const candidates = (await env.DB.prepare(`
    SELECT d.* FROM domains d
      JOIN injection_configs ic ON ic.client_slug = d.client_slug AND ic.enabled = 1
      WHERE d.active = 1
        AND d.is_competitor = 0
        AND (d.snippet_last_checked_at IS NULL OR d.snippet_last_checked_at < ?)
      ORDER BY COALESCE(d.snippet_email_sent_at, d.created_at)
      LIMIT 200
  `).bind(yesterday).all<Domain>()).results;

  if (candidates.length === 0) return;

  let detected = 0;
  let missing = 0;
  let nudgesSent = 0;
  let alertsCreated = 0;

  for (const d of candidates) {
    const agedAt = d.snippet_email_sent_at || d.activated_at || d.created_at || now;
    const daysSinceDelivery = Math.floor((now - agedAt) / DAY);

    const isDetected = await detectSnippet(d.domain);

    // Always stamp the check timestamp, and record detection if found.
    // First-time detection -> celebration email + admin alert (the
    // milestone the user has been working toward).
    const wasNeverDetectedBefore = !d.snippet_last_detected_at;
    try {
      if (isDetected) {
        await env.DB.prepare(
          "UPDATE domains SET snippet_last_checked_at = ?, snippet_last_detected_at = COALESCE(snippet_last_detected_at, ?) WHERE id = ?"
        ).bind(now, now, d.id).run();
        detected++;
        if (wasNeverDetectedBefore) {
          try {
            // Was: per-event snippet-detected email. Now: log event;
            // Monday digest renders.
            const daysSinceDelivery = d.snippet_email_sent_at
              ? Math.floor((now - d.snippet_email_sent_at) / 86400) : 0;
            const { logClientEvent } = await import("./client-events");
            await logClientEvent(env, {
              client_slug: d.client_slug,
              kind: "snippet_detected",
              title: `NeverRanked snippet went live on ${d.domain}`,
              body: daysSinceDelivery > 0 ? `Took ${daysSinceDelivery} days from delivery.` : undefined,
              payload: { domain: d.domain, daysSinceDelivery },
            });
            await env.DB.prepare(
              "INSERT INTO admin_alerts (client_slug, type, title, detail, created_at) VALUES (?, 'snippet_detected', ?, ?, ?)"
            ).bind(d.client_slug, `Snippet went live on ${d.domain}`, `Took ${daysSinceDelivery} days from delivery. Event logged for next digest.`, now).run();
          } catch (e) {
            console.log(`[snippet-sweep] event log failed for ${d.id}: ${e}`);
          }
        }
      } else {
        await env.DB.prepare(
          "UPDATE domains SET snippet_last_checked_at = ? WHERE id = ?"
        ).bind(now, d.id).run();
        missing++;
      }
    } catch (e) {
      console.log(`[snippet-sweep] stamp failed for domain ${d.id}: ${e}`);
      continue;
    }

    // If it's detected now, we're done for this domain. No nudges ever
    // again even if it disappears later (snippet_last_detected_at stays
    // set). Regression tracking is a separate future feature.
    if (isDetected || d.snippet_last_detected_at) continue;

    // Tiered escalation. Each tier guards on its own timestamp column
    // so we never fire the same tier twice. Order is highest threshold
    // first because a domain crossing 90+ days could in theory be hitting
    // every guard for the first time on this scan; we want the most
    // important message to land. The lower-tier guards prevent re-fire.
    try {
      // Day 90+: pause check-in. Honest reset.
      if (daysSinceDelivery >= 90 && !d.snippet_pause_check_at) {
        const agency = await getAgency(env, d.agency_id!);
        if (agency) {
          const sent = await sendSnippetPauseCheckIn(env, { agency, domain: d, daysSinceDelivery });
          if (sent) {
            await env.DB.prepare(
              "UPDATE domains SET snippet_pause_check_at = ? WHERE id = ?"
            ).bind(now, d.id).run();
            nudgesSent++;
          }
        }
      }
      if (daysSinceDelivery >= 30) {
        // Day 30+: escalate to admin. Only insert if we haven't
        // already alerted for this domain in the last 30 days.
        const existing = await env.DB.prepare(
          "SELECT id FROM admin_alerts WHERE client_slug = ? AND type = 'snippet_stalled' AND created_at > ? LIMIT 1"
        ).bind(d.client_slug, now - 30 * DAY).first<{ id: number }>();
        if (!existing) {
          await env.DB.prepare(
            "INSERT INTO admin_alerts (client_slug, type, title, detail, created_at) VALUES (?, 'snippet_stalled', ?, ?, ?)"
          ).bind(
            d.client_slug,
            `Snippet still not installed on ${d.domain} after ${daysSinceDelivery} days`,
            `Agency has been nudged twice + day-21 reframed. Manual intervention likely needed. Domain id ${d.id}, agency id ${d.agency_id}.`,
            now,
          ).run();
          alertsCreated++;
        }
      }
      // Day 21: reframe email. Different angle from the install nudges.
      if (daysSinceDelivery >= 21 && !d.snippet_nudge_day21_at) {
        const agency = await getAgency(env, d.agency_id!);
        if (agency) {
          // Count pending roadmap items so the reframe can name a specific
          // number ("the 12 schema items in the roadmap that we'd push").
          const pending = await env.DB.prepare(
            "SELECT COUNT(*) AS cnt FROM roadmap_items WHERE client_slug = ? AND category = 'schema' AND status NOT IN ('done', 'cancelled')"
          ).bind(d.client_slug).first<{ cnt: number }>();
          const sent = await sendSnippetDay21Reframe(env, {
            agency, domain: d, daysSinceDelivery,
            pendingRoadmapCount: pending?.cnt || 0,
          });
          if (sent) {
            await env.DB.prepare(
              "UPDATE domains SET snippet_nudge_day21_at = ? WHERE id = ?"
            ).bind(now, d.id).run();
            nudgesSent++;
          }
        }
      }
      if (daysSinceDelivery >= 14 && !d.snippet_nudge_day14_at) {
        const agency = await getAgency(env, d.agency_id!);
        if (agency) {
          const sent = await sendSnippetNudgeDay14(env, { agency, domain: d, daysSinceDelivery });
          if (sent) {
            await env.DB.prepare(
              "UPDATE domains SET snippet_nudge_day14_at = ? WHERE id = ?"
            ).bind(now, d.id).run();
            nudgesSent++;
          }
        }
      }
      if (daysSinceDelivery >= 7 && !d.snippet_nudge_day7_at) {
        const agency = await getAgency(env, d.agency_id!);
        if (agency) {
          const sent = await sendSnippetNudgeDay7(env, { agency, domain: d, daysSinceDelivery });
          if (sent) {
            await env.DB.prepare(
              "UPDATE domains SET snippet_nudge_day7_at = ? WHERE id = ?"
            ).bind(now, d.id).run();
            nudgesSent++;
          }
        }
      }
    } catch (e) {
      console.log(`[snippet-sweep] nudge failed for domain ${d.id}: ${e}`);
    }

    // Courtesy pause between fetches so we're not hammering anyone.
    await new Promise((r) => setTimeout(r, 250));
  }

  console.log(
    `[snippet-sweep] checked ${candidates.length} domain(s): ` +
    `${detected} detected, ${missing} missing, ${nudgesSent} nudge(s) sent, ${alertsCreated} admin alert(s)`
  );
}

// ---------------------------------------------------------------------------
// Schema drift detection (M)
// ---------------------------------------------------------------------------
//
// Pairs with the Day 9 snippet sweep. The sweep handles "snippet was
// never installed" — this handles "snippet WAS installed but has now
// disappeared" (webmaster deleted the tag, template regenerated, CDN
// rewrote it out, CMS migration). Runs weekly (no need for daily since
// drift is rare and we don't want to hammer client sites unnecessarily).
//
// Candidate: active agency-owned primary domain with snippet_last_detected_at
// set AND last drift check older than 7 days. If the probe now returns
// "not detected," that's drift — email the agency + create admin alert.
//
// We reuse snippet_last_checked_at as the "last drift check" timestamp.
// This is the same column the install-sweep uses, so both operations
// respect each other's probe cadence.

export async function runSchemaDriftSweep(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const DAY = 86400;
  const sevenDaysAgo = now - 7 * DAY;

  // Same gate as runSnippetSweep: only where injection is switched on. Hosted
  // injection was retired 2026-07-24, so without this an agency client who
  // removed our inert snippet would be EMAILED to reinstall a script that does
  // nothing. No domain was exposed on 2026-10-04; the next agency client would
  // have been.
  const candidates = (await env.DB.prepare(`
    SELECT d.* FROM domains d
      JOIN injection_configs ic ON ic.client_slug = d.client_slug AND ic.enabled = 1
      WHERE d.agency_id IS NOT NULL
        AND d.active = 1
        AND d.is_competitor = 0
        AND d.snippet_last_detected_at IS NOT NULL
        AND (d.snippet_last_checked_at IS NULL OR d.snippet_last_checked_at < ?)
      ORDER BY d.snippet_last_checked_at NULLS FIRST
      LIMIT 100
  `).bind(sevenDaysAgo).all<Domain>()).results;

  if (candidates.length === 0) return;

  let stillLive = 0;
  let drifted = 0;

  for (const d of candidates) {
    const isDetected = await detectSnippet(d.domain);

    try {
      await env.DB.prepare(
        "UPDATE domains SET snippet_last_checked_at = ? WHERE id = ?"
      ).bind(now, d.id).run();
    } catch (e) {
      console.log(`[drift-sweep] stamp failed for ${d.id}: ${e}`);
      continue;
    }

    if (isDetected) {
      stillLive++;
      continue;
    }

    // Drift. Notify the agency + admin alert. Dedup at 7 days so we
    // don't spam an agency whose client is actively sorting it out.
    drifted++;
    try {
      const agency = await getAgency(env, d.agency_id!);
      if (agency) {
        await sendSnippetDriftAlert(env, { agency, domain: d });
      }
    } catch (e) {
      console.log(`[drift-sweep] email failed for ${d.id}: ${e}`);
    }
    await createAlertIfFresh(env, {
      clientSlug: d.client_slug,
      type: "snippet_drift",
      title: `Snippet disappeared from ${d.domain}`,
      detail: `Was previously live (first detected ${d.snippet_last_detected_at ? new Date(d.snippet_last_detected_at * 1000).toISOString().slice(0, 10) : "unknown"}). Agency has been notified by email.`,
      windowHours: 24 * 7,
    });

    await new Promise((r) => setTimeout(r, 250));
  }

  console.log(
    `[drift-sweep] checked ${candidates.length} previously-live domain(s): ${stillLive} still live, ${drifted} drifted`
  );
}

/** Current month as 'YYYY-MM' in UTC for NVI report periods. */
function nviCurrentPeriod(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Flag roadmap items stuck in "in_progress" for 14+ days */
async function checkStaleRoadmapItems(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const fourteenDaysAgo = now - 14 * 86400;

  // Find stale items grouped by client, excluding clients already flagged in the last 14 days
  const staleItems = (await env.DB.prepare(`
    SELECT ri.id, ri.client_slug, ri.title, ri.updated_at
    FROM roadmap_items ri
    WHERE ri.status = 'in_progress'
      AND ri.updated_at < ?
  `).bind(fourteenDaysAgo).all<{
    id: number;
    client_slug: string;
    title: string;
    updated_at: number;
  }>()).results;

  if (staleItems.length === 0) return;

  // Group by client_slug
  const byClient = new Map<string, typeof staleItems>();
  for (const item of staleItems) {
    const arr = byClient.get(item.client_slug) || [];
    arr.push(item);
    byClient.set(item.client_slug, arr);
  }

  // Check which clients were already flagged recently (avoid spamming)
  const recentlyFlagged = (await env.DB.prepare(
    "SELECT DISTINCT client_slug FROM admin_alerts WHERE type = 'stale_item' AND created_at > ?"
  ).bind(fourteenDaysAgo).all<{ client_slug: string }>()).results;
  const flaggedSlugs = new Set(recentlyFlagged.map(r => r.client_slug));

  // Only alert about a slug there is a customer to nudge. Same definition the
  // roadmap-stall sweep uses; see lib/live-clients.ts for what was firing.
  const live = await liveClientSlugs(env);
  if (live === null) {
    console.log("[stale-item] customer list unreadable; no alerts raised this run");
    return;
  }

  let flagged = 0;
  let agencyNudged = 0;
  for (const [slug, items] of byClient) {
    if (!live.has(slug)) continue;
    if (flaggedSlugs.has(slug)) continue; // Already alerted recently

    const titles = items.map(i => i.title).slice(0, 5).join(", ");
    const daysStale = Math.floor((now - Math.min(...items.map(i => i.updated_at))) / 86400);
    try {
      await env.DB.prepare(
        "INSERT INTO admin_alerts (client_slug, type, title, detail, created_at) VALUES (?, 'stale_item', ?, ?, ?)"
      ).bind(
        slug,
        `${items.length} roadmap item${items.length > 1 ? 's' : ''} stale for ${daysStale}+ days`,
        titles,
        now
      ).run();
      flagged++;
    } catch (e) {
      console.log(`Failed to create stale alert for ${slug}: ${e}`);
    }

    // L: if the client belongs to an agency, loop the agency in too.
    // The admin alert still fires for our visibility, but the agency
    // is the right party to actually unblock client-side work.
    try {
      const primary = await env.DB.prepare(
        "SELECT agency_id FROM domains WHERE client_slug = ? AND is_competitor = 0 AND active = 1 AND agency_id IS NOT NULL LIMIT 1"
      ).bind(slug).first<{ agency_id: number }>();
      if (primary?.agency_id) {
        const agency = await getAgency(env, primary.agency_id);
        if (agency) {
          await sendRoadmapStallNudge(env, {
            agency,
            clientSlug: slug,
            stalledCount: items.length,
            daysStale,
            sampleTitles: items.map(i => i.title),
          });
          agencyNudged++;
        }
      }
    } catch (e) {
      console.log(`[stale-roadmap] agency nudge failed for ${slug}: ${e}`);
    }
  }

  if (flagged > 0) console.log(`Stale roadmap check: flagged ${flagged} client(s), nudged ${agencyNudged} agency contact(s)`);
}
