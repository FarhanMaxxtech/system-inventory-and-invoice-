// Keeps the app from falling asleep on Render's free plan.
//
// Render's free plan stops the app after about 15 minutes with no visits, and the next
// visit then waits 30-60 seconds while it starts again. To avoid that, the database
// (Supabase) visits the app's /api/health every 10 minutes, using Supabase's free
// built-in scheduler (pg_cron) and web request (pg_net) extensions. The visit comes
// from outside, so Render counts it as traffic, and it also keeps Supabase active.
//
// GitHub Actions is not used for this: the repository is private, its free plan gives
// 2,000 minutes a month, and a run every 10 minutes would need about 4,300.
//
// Settings (all optional):
//   KEEP_AWAKE_URL   address to visit; defaults to Render's RENDER_EXTERNAL_URL
//   KEEP_AWAKE=off   removes the scheduled visit (for example when moving to a paid plan)
//
// Runs at start-up, never blocks it, and only logs if anything is missing.

const JOB = "keep-app-awake";
const SCHEDULE = "*/10 * * * *";

async function setupKeepAwake(pool, { log = console.log, env = process.env } = {}) {
  const base = (env.KEEP_AWAKE_URL || env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  const off = /^(off|false|0|no)$/i.test(String(env.KEEP_AWAKE || "").trim());
  if (!base && !off) return "skipped"; // running locally: nothing to keep awake
  if (base && !/^https:\/\/[^\s'"\\]+$/.test(base)) {
    log(`Keep-awake: ignoring invalid address ${base}`);
    return "invalid";
  }
  const client = await pool.connect();
  try {
    if (off) {
      const { rows } = await client.query(
        "SELECT 1 FROM pg_extension WHERE extname = 'pg_cron'"
      );
      if (rows.length) {
        await client.query("SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname IN ($1, $2)", [JOB, `${JOB}-tidy`]);
      }
      log("Keep-awake: turned off");
      return "off";
    }
    await client.query("CREATE EXTENSION IF NOT EXISTS pg_cron");
    await client.query("CREATE EXTENSION IF NOT EXISTS pg_net");
    const url = `${base}/api/health`;
    const command = `SELECT net.http_get(url := '${url}', timeout_milliseconds := 60000)`;
    // Same job name each time, so a restart updates the job rather than adding another.
    await client.query("SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = $1", [JOB]);
    await client.query("SELECT cron.schedule($1, $2, $3)", [JOB, SCHEDULE, command]);
    // pg_net keeps a log of every response; keep only the last day of it.
    await client.query("SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = $1", [`${JOB}-tidy`]);
    await client.query("SELECT cron.schedule($1, $2, $3)", [
      `${JOB}-tidy`,
      "17 3 * * *",
      "DELETE FROM net._http_response WHERE created < now() - interval '1 day'",
    ]);
    log(`Keep-awake: database will visit ${url} every 10 minutes`);
    return "on";
  } catch (err) {
    log(`Keep-awake could not be set up: ${err.message}`);
    return "failed";
  } finally {
    client.release();
  }
}

module.exports = { setupKeepAwake, JOB };
