/* ============================================================
   HOW FAR VOTE
   ------------------------------------------------------------
   Live tallies for the "How far would you drive to see us?"
   quiz on how-far.html (January 2027 newsletter). Same design
   as under-the-tree-vote.mjs, its own Blobs store, so either
   campaign can be deleted without touching the other.

     GET   returns { total, counts: { across-town, one-hour, ... } }
     POST  body { pick: "half-day" }. Adds 1 to that answer, then
           returns the new tallies in the same shape as GET.

   One answer per person, so total is the sum of the counts and
   is not stored on its own. The two can never disagree.

   The town is never sent here. It goes to Netlify Forms only.

   Anything that isn't exactly one of the six codes gets a 400
   and changes nothing. Writes are conditional on the etag that
   was read and retry on a lost race, as in under-the-tree-vote.
   ============================================================ */

import { getStore } from '@netlify/blobs';

const SLUGS = ['across-town', 'one-hour', 'two-hours', 'half-day', 'plane', 'come-to-me'];
const STORE = 'how-far-quiz';
const MAX_TRIES = 8;

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

async function increment(store, key) {
  for (let i = 0; i < MAX_TRIES; i++) {
    const found = await store.getWithMetadata(key, { type: 'json' });
    const next = ((found && Number(found.data)) || 0) + 1;
    const res = found
      ? await store.setJSON(key, next, { onlyIfMatch: found.etag })
      : await store.setJSON(key, next, { onlyIfNew: true });
    if (res.modified) return next;
    // Somebody else wrote first. Back off a few ms and go again.
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 40 * (i + 1)));
  }
  throw new Error('increment gave up on ' + key);
}

async function tallies(store) {
  const vals = await Promise.all(SLUGS.map((k) => store.get(k, { type: 'json' })));
  const counts = {};
  let total = 0;
  SLUGS.forEach((s, i) => { counts[s] = Number(vals[i]) || 0; total += counts[s]; });
  return { total: total, counts: counts };
}

export default async (req) => {
  const store = getStore({ name: STORE, consistency: 'strong' });

  if (req.method === 'GET') {
    try {
      return json(await tallies(store), 200);
    } catch (err) {
      return json({ ok: false }, 500);
    }
  }

  if (req.method !== 'POST') {
    return json({ ok: false }, 405);
  }

  let payload;
  try {
    payload = await req.json();
  } catch (err) {
    return json({ ok: false }, 400);
  }

  const pick = payload && payload.pick;
  if (!SLUGS.includes(pick)) {
    return json({ ok: false }, 400);
  }

  try {
    await increment(store, pick);
    return json(await tallies(store), 200);
  } catch (err) {
    return json({ ok: false }, 500);
  }
};
