/* ============================================================
   UNDER THE TREE VOTE
   ------------------------------------------------------------
   Live tallies for the "What was under the tree?" quiz on
   under-the-tree.html (December 2026 newsletter). Same design
   as parents-vote.mjs, its own Blobs store, so either campaign
   can be deleted without touching the other.

     GET   returns { total, counts: { record-player, radio, ... } }
     POST  body { picks: ["radio", "socks"] }. Adds 1 to each
           valid pick and 1 to total, then returns the new
           tallies in the same shape as GET.

   The optional "what year" answer is not counted here. It goes
   to Netlify Forms only, with the rest of the submission.

   The January newsletter quotes these numbers ("[NUMBER] of you
   got socks"), so GET this endpoint for them:
     /.netlify/functions/under-the-tree-vote

   Anything that isn't one of the six slugs is ignored. A POST
   with no valid picks changes nothing. Writes are conditional
   on the etag that was read and retry on a lost race, exactly
   as in parents-vote.mjs.
   ============================================================ */

import { getStore } from '@netlify/blobs';

const SLUGS = ['record-player', 'radio', 'guitar', 'beatles', 'bike', 'socks'];
const STORE = 'under-the-tree-quiz';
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
  const keys = ['total'].concat(SLUGS);
  const vals = await Promise.all(keys.map((k) => store.get(k, { type: 'json' })));
  const counts = {};
  SLUGS.forEach((s, i) => { counts[s] = Number(vals[i + 1]) || 0; });
  return { total: Number(vals[0]) || 0, counts: counts };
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

  const raw = Array.isArray(payload && payload.picks) ? payload.picks : [];
  const picks = SLUGS.filter((s) => raw.includes(s));

  try {
    if (picks.length) {
      await Promise.all(picks.concat('total').map((k) => increment(store, k)));
    }
    return json(await tallies(store), 200);
  } catch (err) {
    return json({ ok: false }, 500);
  }
};
