// Live dashboard data: pulls Rework on request (about 10–20 s) and lets Vercel's CDN keep the answer.
//   GET /api/data          cached up to 10 minutes (Rework allows ~200 calls / 10 min per key; a pull uses ~170),
//                          then served stale while a fresh copy is pulled
//   GET /api/data?fresh=1  always pulls now (the Sync button)
// The middleware's password gate runs before the cache, so only signed-in viewers get the data.
// Vercel environment variables: REWORK_API_KEY, REWORK_API_PASSWORD (same values as the GitHub secrets).
import { diagnose, pull, settings } from '../lib/rework.js';

export const config = { maxDuration: 60 };

export async function GET(request) {
  const cfg = settings(process.env);
  if (!cfg.key || !cfg.password) {
    // Names only (never values), so a misnamed or wrongly scoped variable is easy to spot.
    const seen = Object.keys(process.env).filter((k) => /REWORK|API_KEY|PASSWORD/i.test(k)).sort();
    return Response.json({
      error: 'REWORK_API_KEY / REWORK_API_PASSWORD are not set (Vercel env vars, or .env locally)',
      has_key: Boolean(cfg.key), has_password: Boolean(cfg.password), variables_seen: seen,
      environment: process.env.VERCEL_ENV || 'local', commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7),
    }, { status: 503, headers: { 'cache-control': 'no-store' } });
  }
  const params = new URL(request.url).searchParams;
  if (params.has('debug')) {
    // Quick reachability check: one call each, 8 s cap, so it always answers inside the function limit.
    const probe = async (url, init) => {
      const t0 = Date.now();
      try { const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) }); const text = await r.text(); return { status: r.status, ms: Date.now() - t0, body: text.slice(0, 120) }; }
      catch (e) { return { error: String(e.name === 'TimeoutError' ? 'timed out after 8s' : e.cause?.code || e.message || e), ms: Date.now() - t0 }; }
    };
    const headers = { 'content-type': 'application/json', 'x-api-token': cfg.key, 'x-api-password': cfg.password };
    const [rework, github] = await Promise.all([
      probe(cfg.base + '/v1/ping', { method: 'POST', headers, body: JSON.stringify({ user_id: cfg.userId }) }),
      probe('https://api.github.com/zen'),
    ]);
    // Shape of the stored values only (never the values): catches a pasted Secret, a swapped pair or stray spaces.
    const shape = (name) => { const v = process.env[name] || ''; return { length: v.length, trimmed_length: v.trim().length, has_space_inside: /\s/.test(v.trim()) }; };
    return Response.json({ commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7), region: process.env.VERCEL_REGION, rework, github,
      key_shape: shape('REWORK_API_KEY'), password_shape: shape('REWORK_API_PASSWORD'), token_fallback_set: Boolean(process.env.REWORK_API_TOKEN),
      steps: params.get('debug') === 'full' ? await diagnose(cfg) : undefined }, { headers: { 'cache-control': 'no-store' } });
  }
  const fresh = params.has('fresh');
  try {
    const data = await pull(cfg);
    return Response.json(data, {
      headers: { 'cache-control': fresh ? 'no-store' : 'public, max-age=0, s-maxage=600, stale-while-revalidate=86400' },
    });
  } catch (e) {
    if (e.rateLimited) {
      // Let the CDN hand this answer to everyone until Rework's window reopens, so page loads
      // don't each start another pull that burns what is left of the limit.
      const cache = fresh ? 'no-store' : `public, max-age=0, s-maxage=${Math.max(30, Math.min(600, e.retryAfter))}`;
      return Response.json({ error: e.message, retry_after: e.retryAfter }, { status: 429, headers: { 'cache-control': cache, 'retry-after': String(e.retryAfter) } });
    }
    return Response.json({ error: String(e.message || e) }, { status: 502, headers: { 'cache-control': 'no-store' } });
  }
}
