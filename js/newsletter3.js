/*!
 * British Invasion Years newsletter signup
 * Sends signups to Mailchimp through our own Netlify function
 * (netlify/functions/newsletter-subscribe.mjs), which forwards
 * to Mailchimp's API server side. No jQuery, no dependencies,
 * no page reload.
 *
 * Wires up EVERY <form class="news-form"> found on the page.
 * Input names must be FNAME, LNAME, EMAIL.
 * The bot-trap field and the Cloudflare Turnstile widget are
 * injected automatically, do not add either to the HTML.
 *
 * Bot defence (26_12_22): the hidden hp_check value and a
 * Turnstile token go to the server with every signup, and the
 * server is the one that decides. Turnstile runs only when the
 * button is pressed and stays invisible unless Cloudflare wants
 * the visitor to tick a box.
 *
 * Renamed from newsletter2.js so no visitor runs a cached copy
 * that sends no Turnstile token.
 *
 * Previously this posted straight from the browser to
 * list-manage.com via a JSONP <script> tag. That is exactly the
 * shape ad blockers and privacy extensions flag as an email
 * marketing tracker, so for some visitors clicking the button
 * did nothing at all: no error, no confirmation, nothing.
 * Routing the request through our own domain fixes that,
 * because the browser never talks to list-manage.com directly.
 */
(function () {
  'use strict';

  var ENDPOINT = '/.netlify/functions/newsletter-subscribe';
  var TIMEOUT_MS = 12000;
  var TURNSTILE_WAIT_MS = 60000;

  /* Turnstile Site Key, public by design. Its secret partner is
     TURNSTILE_SECRET_KEY in the Netlify dashboard. On localhost
     Cloudflare's always-pass test key is used instead, so the
     form can be tried locally against the matching test secret. */
  var TURNSTILE_SITE_KEY = '0x4AAAAAAG9MFmn9XUMtdE35';
  var TURNSTILE_TEST_KEY = '1x00000000000000000000AA';
  var TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=biyTurnstileReady';

  var COPY = {
    idle:     'We respect your privacy.',
    working:  'One second…',
    pending:  'Almost there. Check your email and click the confirmation link.',
    subscribed: "You're on the list. See you at a show.",
    exists:   "You're already on the list. See you at a show.",
    verify:   "We couldn't check that you're human. Give it another try.",
    slow:     'Too many tries from here. Give it an hour and try again.',
    missing:  'Need a first name and an email.',
    bademail: 'That email address does not look right. Try it again?',
    fail:     'Something went wrong on our end. Try again in a minute.'
  };

  /* ---------- helpers --------------------------------------------------- */
  function looksLikeEmail(v) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
  }

  function setNote(form, text, state) {
    var note = form.querySelector('.news-note');
    if (!note) return;
    note.textContent = text;
    note.classList.remove('is-ok', 'is-err', 'is-busy');
    if (state) note.classList.add(state);
  }

  function busy(form, on) {
    form.classList.toggle('is-busy', !!on);
    var btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = !!on;
  }

  /* ---------- Turnstile ------------------------------------------------- */
  var tsReady = null;   // promise, resolves with window.turnstile

  function siteKey() {
    var h = location.hostname;
    var local = h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || /\.(localhost|test)$/.test(h);
    return local ? TURNSTILE_TEST_KEY : TURNSTILE_SITE_KEY;
  }

  function loadTurnstile() {
    if (tsReady) return tsReady;
    tsReady = new Promise(function (resolve, reject) {
      if (window.turnstile) { resolve(window.turnstile); return; }
      window.biyTurnstileReady = function () { resolve(window.turnstile); };
      var s = document.createElement('script');
      s.src = TURNSTILE_SRC;
      s.async = true;
      s.defer = true;
      s.onerror = function () { reject(new Error('turnstile blocked')); };
      document.head.appendChild(s);
    });
    // A failed load must not stop a later retry.
    tsReady.catch(function () { tsReady = null; });
    return tsReady;
  }

  /* Renders the widget into this form once, then runs it and hands
     back a fresh single-use token. */
  function getToken(form) {
    return loadTurnstile().then(function (ts) {
      return new Promise(function (resolve, reject) {
        var box = form.querySelector('.news-turnstile');
        var timer = setTimeout(function () { reject(new Error('turnstile timeout')); }, TURNSTILE_WAIT_MS);
        var done = function (fn, v) { clearTimeout(timer); form._tsWait = null; fn(v); };

        form._tsWait = {
          ok:  function (t) { done(resolve, t); },
          bad: function () { done(reject, new Error('turnstile error')); }
        };

        if (form._tsId == null) {
          form._tsId = ts.render(box, {
            sitekey: siteKey(),
            execution: 'execute',
            appearance: 'interaction-only',
            size: 'flexible',
            callback: function (t) { if (form._tsWait) form._tsWait.ok(t); },
            'error-callback': function () { if (form._tsWait) form._tsWait.bad(); return true; },
            'expired-callback': function () { ts.reset(form._tsId); }
          });
        } else {
          ts.reset(form._tsId);
        }
        ts.execute(box);
      });
    });
  }

  function track(name) {
    if (typeof window.gtag === 'function') {
      window.gtag('event', name, { method: 'mailchimp' });
    }
  }

  /* ---------- the submit handler ---------------------------------------- */
  function handle(form, e) {
    e.preventDefault();

    var get = function (n) {
      var el = form.querySelector('[name="' + n + '"]');
      return el ? el.value.trim() : '';
    };

    var fname = get('FNAME');
    var lname = get('LNAME');
    var email = get('EMAIL');
    // Sent as-is. The server decides what a filled trap means.
    var hp = get('hp_check');

    // Last name is deliberately optional. Mailchimp does not require it, and
    // the HTML dropped `required` from that input, so the guard must not ask
    // for it either.
    if (!fname || !email) {
      setNote(form, COPY.missing, 'is-err');
      return;
    }
    if (!looksLikeEmail(email)) {
      setNote(form, COPY.bademail, 'is-err');
      return;
    }

    busy(form, true);
    setNote(form, COPY.working, 'is-busy');

    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;

    // No token (script blocked, challenge failed) still goes to the
    // server, which answers "verify" and the visitor sees why.
    getToken(form).catch(function () { return ''; }).then(function (token) {
      timer = setTimeout(function () { if (controller) controller.abort(); }, TIMEOUT_MS);
      return fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fname: fname, lname: lname, email: email, hp_check: hp, turnstile: token }),
        signal: controller ? controller.signal : undefined
      });
    }).then(function (res) {
      return res.json().then(function (data) { return { res: res, data: data }; });
    }).then(function (result) {
      clearTimeout(timer);
      busy(form, false);

      var state = result.data && result.data.state;

      if (state === 'subscribed' || state === 'pending' || state === 'exists') {
        setNote(form, COPY[state] || COPY.subscribed, 'is-ok');
        form.reset();
        track('newsletter_signup');
        // Tell the popup gate in index.html to stand down. Mailchimp's popup
        // has no idea this form exists, so without this it keeps asking
        // someone who just signed up right here. Set on a confirmed server
        // response only, never on click, so a failed submit does not kill the
        // popup for someone who never actually joined.
        try { localStorage.setItem('biy_mc_done', Date.now()); } catch (e) {}
        return;
      }
      if (state === 'bademail') {
        setNote(form, COPY.bademail, 'is-err');
        return;
      }
      if (state === 'missing' || state === 'verify' || state === 'slow') {
        setNote(form, COPY[state], 'is-err');
        return;
      }
      setNote(form, COPY.fail, 'is-err');
    }).catch(function () {
      clearTimeout(timer);
      busy(form, false);
      setNote(form, COPY.fail, 'is-err');
    });
  }

  /* ---------- wire everything up ---------------------------------------- */
  function init() {
    var forms = document.querySelectorAll('form.news-form');
    if (!forms.length) return;

    Array.prototype.forEach.call(forms, function (form) {
      form.setAttribute('novalidate', 'novalidate');
      form.removeAttribute('action');
      form.removeAttribute('method');

      // Bot trap, hidden off-screen with an inline style so it is hidden
      // even for a visitor holding an old cached stylesheet without the
      // .mc-trap rule in it.
      if (!form.querySelector('.mc-trap')) {
        var wrap = document.createElement('div');
        wrap.className = 'mc-trap';
        wrap.setAttribute('aria-hidden', 'true');
        wrap.style.cssText = 'position:absolute;left:-5000px;width:1px;height:1px;overflow:hidden;';
        wrap.innerHTML = '<input type="text" tabindex="-1" autocomplete="off" value="" name="hp_check">';
        form.appendChild(wrap);
      }

      // Turnstile lives just above the button. Empty and zero height
      // unless Cloudflare asks this visitor to tick the box.
      // pointer-events:auto because .news-form.is-busy turns clicks off
      // for the whole form while it waits, and the box only ever shows
      // up during that wait.
      if (!form.querySelector('.news-turnstile')) {
        var ts = document.createElement('div');
        ts.className = 'news-turnstile';
        ts.style.cssText = 'width:100%;display:flex;justify-content:center;pointer-events:auto;opacity:1;';
        var btn = form.querySelector('button[type="submit"]');
        form.insertBefore(ts, btn || null);
      }

      setNote(form, COPY.idle, null);
      form.addEventListener('submit', function (e) { handle(form, e); });
    });

    // Fetch the Turnstile script early, once the page is idle, so the
    // first press of the button is not kept waiting on the download.
    var warm = function () { loadTurnstile().catch(function () {}); };
    if ('requestIdleCallback' in window) { requestIdleCallback(warm, { timeout: 4000 }); }
    else { setTimeout(warm, 2000); }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
