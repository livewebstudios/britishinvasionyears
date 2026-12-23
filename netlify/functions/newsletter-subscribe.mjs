/* ============================================================
   NEWSLETTER SUBSCRIBE
   ------------------------------------------------------------
   Takes a first name, last name and email from the mailing-list
   form (js/newsletter3.js) and adds the person to the Mailchimp
   audience, server side.

   This replaces the old approach of loading a <script> straight
   from list-manage.com from the visitor's browser (JSONP). That
   call is exactly the shape ad blockers and privacy extensions
   flag as "email marketing tracker," so for some visitors the
   button did nothing and Mailchimp never even saw the request.
   Routing it through this function means the browser only ever
   talks to britishinvasionyears.com.

   BOT DEFENCE (added 26_12_22 after bots started filling the
   audience). Checks run cheapest first:

     1. Rate limit per IP, kept in Netlify Blobs. Every POST
        counts, good or bad.
     2. Honeypot. js/newsletter3.js sends the hidden hp_check
        field. Filled in = bot.
     3. First name identical to last name = bot (the usual
        "xKjqPz xKjqPz" pattern).
     4. Cloudflare Turnstile token, checked with Cloudflare.
     5. New contacts go in as "pending", so Mailchimp emails them
        a confirmation link and nobody is on the list until they
        click it. A bot that gets this far still never becomes a
        subscriber.

   Steps 2 and 3 answer with a normal-looking success so a bot
   learns nothing. Steps 1 and 4 answer with a real error,
   because a real person can trip them.

   Existing contacts are never touched: this POSTs to create a
   member, and Mailchimp refuses that for an address already in
   the audience. Their status and their name fields stay as they
   are, so a bot cannot rename or resubscribe anyone.

   ENVIRONMENT VARIABLES, set in the Netlify dashboard, not in
   this repo:

     MAILCHIMP_API_KEY     looks like 32hexcharacters-us6. The
                           -us6 (or whatever it says) is the data
                           center and this function reads it
                           straight off the end of the key, so
                           nothing else needs to change if the
                           key is ever regenerated on a different
                           data center.

     TURNSTILE_SECRET_KEY  the Secret Key from the Turnstile
                           widget in the Cloudflare dashboard.
                           Its public partner, the Site Key,
                           lives in js/newsletter3.js. Without
                           this variable every signup is refused.

   The audience (list) ID below is not a secret, Mailchimp shows
   it in the embed code it hands out, so it is fine sitting in
   the repo same as it was in the old client-side version.
   ============================================================ */

import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

const LIST_ID = '97b9016c59';

/* Rate limit: at most RATE_MAX attempts per IP in any
   RATE_WINDOW_MS window. A real person signs up once, maybe
   twice after a typo. */
const RATE_STORE = 'newsletter-rate';
const RATE_MAX = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const MAX_TRIES = 8;

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

function looksLikeEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

/* What a bot is told when it trips the honeypot or the name check. */
function decoy() {
  return json({ ok: true, state: 'pending' }, 200);
}

function clientIp(req, context) {
  return (context && context.ip) ||
    req.headers.get('x-nf-client-connection-ip') ||
    (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    '';
}

/* Returns true when this IP is over the limit. Stores a hash of
   the IP, never the address itself. If Blobs is unreachable the
   check is skipped rather than locking every real fan out:
   Turnstile and double opt-in still stand behind it. */
async function overLimit(ip) {
  if (!ip) return false;
  const key = createHash('sha256').update('biy-newsletter:' + ip).digest('hex');
  let store;
  try {
    store = getStore({ name: RATE_STORE, consistency: 'strong' });
  } catch (err) {
    console.error('rate limit store unavailable', err.message);
    return false;
  }

  try {
    for (let i = 0; i < MAX_TRIES; i++) {
      const now = Date.now();
      const found = await store.getWithMetadata(key, { type: 'json' });
      const prev = found && found.data;
      const fresh = !prev || (now - Number(prev.start)) > RATE_WINDOW_MS;
      const next = fresh ? { start: now, count: 1 } : { start: prev.start, count: Number(prev.count) + 1 };

      const res = found
        ? await store.setJSON(key, next, { onlyIfMatch: found.etag })
        : await store.setJSON(key, next, { onlyIfNew: true });
      if (res.modified) return next.count > RATE_MAX;
      // Another request from the same IP wrote first. Go again.
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 40 * (i + 1)));
    }
  } catch (err) {
    console.error('rate limit check failed', err.message);
    return false;
  }
  // Lost the race eight times in a row: that IP is hammering us.
  return true;
}

async function turnstileOk(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    console.error('TURNSTILE_SECRET_KEY is not set, refusing signup');
    return false;
  }
  if (!token || typeof token !== 'string' || token.length > 2048) return false;

  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);

  try {
    const res = await fetch(SITEVERIFY, { method: 'POST', body: form });
    const out = await res.json();
    if (!out.success) {
      console.warn('turnstile rejected', JSON.stringify(out['error-codes'] || []));
    }
    return out.success === true;
  } catch (err) {
    console.error('turnstile verify failed', err.message);
    return false;
  }
}

export default async (req, context) => {
  if (req.method !== 'POST') {
    return json({ ok: false, state: 'fail' }, 405);
  }

  const apiKey = process.env.MAILCHIMP_API_KEY;
  const dc = apiKey && apiKey.includes('-') ? apiKey.split('-').pop() : null;

  if (!apiKey || !dc) {
    return json({ ok: false, state: 'fail' }, 500);
  }

  const ip = clientIp(req, context);

  // 1. Rate limit, before reading anything else.
  if (await overLimit(ip)) {
    return json({ ok: false, state: 'slow' }, 429);
  }

  let payload;
  try {
    payload = await req.json();
  } catch (err) {
    return json({ ok: false, state: 'fail' }, 400);
  }
  payload = payload || {};

  const fname = String(payload.fname || '').trim();
  const lname = String(payload.lname || '').trim();
  const email = String(payload.email || '').trim();

  // 2. Honeypot. "hp" is the field name the older form script used.
  if (String(payload.hp_check || payload.hp || '').trim()) {
    return decoy();
  }

  if (!fname || !email) {
    return json({ ok: false, state: 'missing' }, 400);
  }
  if (!looksLikeEmail(email)) {
    return json({ ok: false, state: 'bademail' }, 400);
  }

  // 3. Same first and last name.
  if (lname && fname.toLowerCase() === lname.toLowerCase()) {
    return decoy();
  }

  // 4. Turnstile.
  if (!(await turnstileOk(payload.turnstile, ip))) {
    return json({ ok: false, state: 'verify' }, 403);
  }

  // 5. Create as pending. POST only creates: an existing member
  //    comes back as "Member Exists" and is left exactly as is.
  const url = 'https://' + dc + '.api.mailchimp.com/3.0/lists/' + LIST_ID + '/members';

  const mergeFields = { FNAME: fname };
  if (lname) { mergeFields.LNAME = lname; }

  let mcRes;
  try {
    mcRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Mailchimp ignores the "username" half of basic auth, any
        // string works, only the API key half is checked.
        'Authorization': 'Basic ' + Buffer.from('anystring:' + apiKey).toString('base64')
      },
      body: JSON.stringify({
        email_address: email,
        status: 'pending',
        merge_fields: mergeFields
      })
    });
  } catch (err) {
    return json({ ok: false, state: 'fail' }, 502);
  }

  if (mcRes.ok) {
    return json({ ok: true, state: 'pending' }, 200);
  }

  let detail = null;
  try {
    detail = await mcRes.json();
  } catch (err) {
    // ignore, fall through to generic failure
  }

  const title = detail && detail.title ? String(detail.title) : '';

  if (/member exists/i.test(title)) {
    return json({ ok: true, state: 'exists' }, 200);
  }
  if (/invalid resource|forgotten email/i.test(title)) {
    return json({ ok: false, state: 'bademail' }, 200);
  }

  console.error('mailchimp refused signup', mcRes.status, title);
  return json({ ok: false, state: 'fail' }, 200);
};
