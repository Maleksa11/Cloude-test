// MTube: a calm YouTube player. Same look as before, rewritten from scratch.
//
// How it works, in short:
//  - Every list of videos (search, "For you", "Recommended") comes from this site's own
//    relay (/api/...), which asks YouTube's web API. The browser talks only to this site,
//    to YouTube's image host for thumbnails, and to YouTube's embedded player.
//  - "For you" is built the way YouTube's own home page works: it takes what YouTube
//    shows as "up next" for the videos you watched lately, keeps what fits, and ranks
//    videos higher when several of your videos lead to them.
//  - The YouTube player is the only thing that plays sound.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------------------
  // Storage (keys kept from the first version, so history and settings survive)
  // ---------------------------------------------------------------------------
  function ls(k, v) {
    var key = 'malektube:v2:' + k;
    try {
      if (v === undefined) return localStorage.getItem(key);
      if (v === null) localStorage.removeItem(key); else localStorage.setItem(key, String(v));
    } catch (e) {}
    return null;
  }
  function lsJson(k, fallback) {
    try { var raw = ls(k); if (!raw || raw.length > 2000000) return fallback; var v = JSON.parse(raw); return v == null ? fallback : v; }
    catch (e) { return fallback; }
  }

  var settings = {
    privacy: ls('privacyMode') === '1',
    personalize: ls('personalize') !== '0',
    autoplay: ls('autoplay') !== '0',
    fill: ls('fill') === '1'
  };
  var TOPICS = [['Sports', 'Sports highlights'], ['Gaming', 'Gaming'], ['Cooking', 'Cooking'], ['Quran', 'Quran recitation']];
  var FEED_PAGE = 24, HISTORY_LIMIT = 500, HISTORY_PREVIEW = 3, HISTORY_MAX_AGE = 90 * 864e5;

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  function validId(id) { return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id); }
  function thumb(id) { return 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg'; }
  function fmt(s) {
    s = Math.max(0, Math.floor(+s || 0));
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), r = s % 60;
    return (h ? h + ':' + ('0' + m).slice(-2) : m) + ':' + ('0' + r).slice(-2);
  }
  function viewsText(n) {
    n = +n; if (!n) return '';
    try { return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n) + ' views'; }
    catch (e) { return n + ' views'; }
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function icon(target, kind) {
    var ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    if (kind === 'pause') path.setAttribute('d', 'M9 5v14M15 5v14');
    else if (kind === 'remove') path.setAttribute('d', 'M4 7h16M10 11v6M14 11v6M6 7l1 14h10l1-14M9 7V4h6v3');
    else { path.setAttribute('d', 'M8 5.5v13l11-6.5z'); path.setAttribute('fill', '#fff'); }
    svg.appendChild(path); target.textContent = ''; target.appendChild(svg);
  }
  function shuffleSeed() { return Math.floor(Date.now() / 60000); }

  // Same-origin JSON API with a timeout and one retry for server hiccups.
  function api(path, timeoutMs) {
    function once() {
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 15000) : 0;
      return fetch(path, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined })
        .then(function (r) {
          return r.json().catch(function () { return {}; }).then(function (body) {
            if (!r.ok) { var err = new Error(body && body.error ? body.error : 'HTTP ' + r.status); err.status = r.status; throw err; }
            return body;
          });
        })
        .finally(function () { clearTimeout(timer); });
    }
    return once().catch(function (err) {
      if (err && (err.status === 400 || err.status === 404 || err.status === 429)) throw err;
      return new Promise(function (res) { setTimeout(res, 700); }).then(once);
    });
  }
  var relatedCache = Object.create(null);
  function related(id) {
    var hit = relatedCache[id];
    if (hit && Date.now() - hit.at < 20 * 60000) return hit.p;
    var p = api('/api/related/' + id, 15000).then(function (d) { return d; });
    relatedCache[id] = { at: Date.now(), p: p };
    p.catch(function () { delete relatedCache[id]; });
    return p;
  }

  // ---------------------------------------------------------------------------
  // Watch history (this device only, 90 days)
  // ---------------------------------------------------------------------------
  var titles = Object.create(null); // id -> {t,a,l} learned from lists, used for history
  function learn(items) { (items || []).forEach(function (v) { if (v && validId(v.id) && !titles[v.id]) titles[v.id] = { t: v.title, a: v.author, l: v.seconds }; }); }

  function getHist() {
    var raw = lsJson('hist', []), out = [], seen = Object.create(null), now = Date.now();
    if (!Array.isArray(raw)) return [];
    for (var i = 0; i < raw.length && out.length < HISTORY_LIMIT; i++) {
      var e = raw[i];
      if (!e || !validId(e.i) || seen[e.i] || !(+e.ts > 0) || now - e.ts > HISTORY_MAX_AGE) continue;
      seen[e.i] = 1;
      out.push({ i: e.i, t: String(e.t || '').slice(0, 300), a: String(e.a || '').slice(0, 120), ts: +e.ts, n: Math.max(1, +e.n || 1), p: Math.max(0, +e.p || 0), l: Math.max(0, +e.l || 0) });
    }
    return out;
  }
  function saveHist(h) { ls('hist', JSON.stringify(h.slice(0, HISTORY_LIMIT))); }
  function recordWatch(id, info) {
    if (settings.privacy || !validId(id)) return;
    var h = getHist(), old = null;
    h = h.filter(function (e) { if (e.i === id) { old = e; return false; } return true; });
    var known = titles[id] || {};
    h.unshift({ i: id, t: info.t || known.t || (old && old.t) || '', a: info.a || known.a || (old && old.a) || '',
      ts: Date.now(), n: (old ? old.n : 0) + 1, p: info.p != null ? info.p : (old ? old.p : 0), l: info.l || known.l || (old && old.l) || 0 });
    saveHist(h);
  }
  function saveProgress(id, p, l) {
    if (settings.privacy || !validId(id)) return;
    var h = getHist();
    for (var i = 0; i < h.length; i++) if (h[i].i === id) { h[i].p = Math.floor(p); if (l > 0) h[i].l = Math.floor(l); saveHist(h); return; }
  }
  var historyExpanded = false;
  function drawHistory() {
    var all = settings.privacy ? [] : getHist(), list = historyExpanded ? all : all.slice(0, HISTORY_PREVIEW);
    var wrap = $('historyWrap'), box = $('history'), toggle = $('historyToggle');
    box.textContent = '';
    wrap.hidden = !$('resultsWrap').hidden || !all.length;
    toggle.hidden = all.length <= HISTORY_PREVIEW;
    toggle.classList.toggle('expanded', historyExpanded);
    toggle.setAttribute('aria-expanded', historyExpanded ? 'true' : 'false');
    toggle.textContent = historyExpanded ? 'Show less' : 'Show more (' + all.length + ')';
    list.forEach(function (e) {
      var card = el('div', 'history-card'), b = el('button', 'history-play');
      b.type = 'button';
      var im = el('img'); im.loading = 'lazy'; im.decoding = 'async'; im.alt = ''; im.src = thumb(e.i);
      var copy = el('span', 'history-copy');
      copy.appendChild(el('b', '', e.t || 'Video'));
      copy.appendChild(el('small', '', [e.a, e.p ? fmt(e.p) : '', new Date(e.ts).toLocaleDateString()].filter(Boolean).join(' • ')));
      var bar = el('span', 'history-progress'), fill = el('span');
      fill.style.width = (e.l > 0 ? Math.min(100, e.p / e.l * 100) : 0) + '%';
      bar.appendChild(fill); copy.appendChild(bar);
      b.appendChild(im); b.appendChild(copy);
      b.addEventListener('click', function () { openPlayer([{ id: e.i, title: e.t, author: e.a, seconds: e.l }], 0); });
      var rm = el('button', 'history-remove'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove from watch history'); rm.title = 'Remove from watch history';
      icon(rm, 'remove');
      rm.addEventListener('click', function (ev) {
        ev.stopPropagation();
        saveHist(getHist().filter(function (x) { return x.i !== e.i; }));
        drawHistory();
      });
      card.appendChild(b); card.appendChild(rm); box.appendChild(card);
    });
  }

  // ---------------------------------------------------------------------------
  // Video cards
  // ---------------------------------------------------------------------------
  function makeCard(v, list) {
    var b = el('button', 'vcard'); b.type = 'button'; b.dataset.videoId = v.id;
    var th = el('span', 'thumb'), im = el('img');
    im.loading = 'lazy'; im.decoding = 'async'; im.alt = ''; im.src = thumb(v.id); th.appendChild(im);
    if (v.seconds) th.appendChild(el('em', '', fmt(v.seconds)));
    var meta = el('span', 'vmeta');
    meta.appendChild(el('b', '', v.title || 'Video'));
    meta.appendChild(el('small', '', [v.author, viewsText(v.views), v.published].filter(Boolean).join(' • ')));
    if (v.why) meta.appendChild(el('small', 'why', v.why));
    b.appendChild(th); b.appendChild(meta);
    b.addEventListener('click', function () {
      var i = list.indexOf(v);
      openPlayer(list.slice(Math.max(0, i), Math.max(0, i) + 25), 0);
    });
    return b;
  }
  function skeleton(box, n) {
    box.textContent = '';
    for (var i = 0; i < n; i++) {
      var c = el('div', 'vcard sk'), m = el('span', 'vmeta');
      m.appendChild(el('b')); m.appendChild(el('small'));
      c.appendChild(el('span', 'thumb')); c.appendChild(m); box.appendChild(c);
    }
  }
  function message(box, text, retry) {
    box.textContent = '';
    var w = el('div'); w.appendChild(el('p', 'note', text));
    if (retry) { var b = el('button', 'chip', 'Try again'); b.type = 'button'; b.addEventListener('click', retry); w.appendChild(b); }
    box.appendChild(w);
  }
  function setLoading(which, on) { $(which === 'feed' ? 'feedLoading' : 'resultsLoading').hidden = !on; }

  // ---------------------------------------------------------------------------
  // "For you"
  // ---------------------------------------------------------------------------
  var feed = { seq: 0, items: [], pool: [], shown: Object.create(null), seedsUsed: 0, loading: false, done: false, hist: [] };

  function feedHistory() { return (settings.privacy || !settings.personalize) ? [] : getHist(); }
  function recentlyShown() { return lsJson('feedShown', []); }

  // Scores what YouTube relates to your recent videos. Newer and more fully watched
  // videos count more; a video several of them lead to ranks higher; nothing you
  // watched comes back; what topped the page last time moves down so it feels new.
  function rankFeed(seeds, lists, startWeight) {
    var watched = Object.create(null), lastTop = Object.create(null), best = Object.create(null), hits = Object.create(null);
    getHist().forEach(function (e) { watched[e.i] = 1; });
    recentlyShown().forEach(function (id) { lastTop[id] = 1; });
    seeds.forEach(function (seed, s) {
      var list = lists[s]; if (!list) return;
      var age = (Date.now() - (seed.ts || Date.now())) / 36e5;
      var w = (startWeight || 1) * Math.pow(0.5, age / 72) * (0.5 + 0.5 * (seed.l > 0 ? Math.min(1, Math.max(seed.p / seed.l, seed.p / 1200)) : 0.6)) * (1 - 0.08 * s);
      list.forEach(function (v, r) {
        if (!v || watched[v.id] || feed.shown[v.id]) return;
        hits[v.id] = (hits[v.id] || 0) + 1;
        var score = w / (r + 3);
        if (!best[v.id] || best[v.id].score < score) best[v.id] = { v: v, score: score, why: seed.why };
      });
    });
    return Object.keys(best).map(function (id) {
      var x = best[id];
      x.score *= 1 + 0.3 * (hits[id] - 1);
      if (lastTop[id]) x.score *= 0.35;
      return x;
    }).sort(function (a, b) { return b.score - a.score; }).map(function (x) {
      var v = Object.assign({}, x.v); v.why = x.why; return v;
    });
  }
  function takePage(n) {
    var out = [], perAuthor = Object.create(null), rest = [];
    feed.items.forEach(function (v) { perAuthor[v.author] = (perAuthor[v.author] || 0) + 1; });
    while (feed.pool.length && out.length < n) {
      var v = feed.pool.shift();
      if (feed.shown[v.id]) continue;
      if ((perAuthor[v.author] || 0) >= 4 + Math.floor(feed.items.length / 24) * 2) { rest.push(v); continue; }
      perAuthor[v.author] = (perAuthor[v.author] || 0) + 1;
      feed.shown[v.id] = 1; out.push(v);
    }
    feed.pool = rest.concat(feed.pool);
    return out;
  }
  function appendFeed(items) {
    var box = $('feed');
    items.forEach(function (v) { feed.items.push(v); box.appendChild(makeCard(v, feed.items)); });
  }
  function seedOf(e, why) { return { i: e.i, ts: e.ts, p: e.p, l: e.l, why: why + ' ' + String(e.t || '').slice(0, 70) }; }

  function fetchSeeds(seeds, seq) {
    return Promise.all(seeds.map(function (s) {
      return related(s.i).then(function (d) { learn(d.items); return d.items; }, function () { return null; });
    })).then(function (lists) { return seq === feed.seq ? lists : null; });
  }

  // Videos closed within a few seconds were opened by mistake; they shape the page only
  // when there is nothing better.
  function seedHistory() {
    var h = feedHistory(), real = h.filter(function (e) { return e.p >= 8 || !e.l || e.n > 1; });
    return real.length >= 2 ? real : h;
  }
  // quiet: keep the current page on screen until the new one is ready.
  function buildFeed(quiet) {
    quiet = quiet === true && feed.items.length > 0;
    var seq = ++feed.seq, box = $('feed');
    feed.items = []; feed.pool = []; feed.shown = Object.create(null); feed.seedsUsed = 0; feed.done = false; feed.loading = true;
    feed.hist = seedHistory(); feed.stale = false;
    if (!quiet) skeleton(box, 6);
    setLoading('feed', false);
    $('feedRefresh').disabled = true;
    var personal = feed.hist.length > 0;
    $('feedTitle').textContent = personal ? 'For you' : 'Popular picks';
    var hint = $('feedHint');
    hint.hidden = personal;
    hint.textContent = settings.personalize ? 'Watch a few videos and this page will learn what you like.'
      : 'Personalized feed is off, so these are general picks. Switch it on in More options to get videos based on what you watch.';

    var job;
    if (personal) {
      var seeds = feed.hist.slice(0, 6).map(function (e) { return seedOf(e, 'Because you watched:'); });
      feed.seedsUsed = seeds.length;
      job = fetchSeeds(seeds, seq).then(function (lists) {
        if (!lists) return null;
        var ranked = rankFeed(seeds, lists, 1);
        if (ranked.length < 12) {
          // Too little to fill a page: follow YouTube's up-next one step further.
          var first = (lists[0] || [])[0];
          if (first) return related(first.id).then(function (d) {
            learn(d.items);
            var more = rankFeed([{ i: first.id, ts: Date.now(), p: 0, l: 0, why: 'More like: ' + first.title.slice(0, 70) }], [d.items], 0.5);
            return ranked.concat(more);
          }, function () { return ranked; });
        }
        return ranked;
      });
    } else {
      var rot = shuffleSeed() % TOPICS.length, topics = TOPICS.slice(rot).concat(TOPICS.slice(0, rot));
      job = Promise.all(topics.map(function (t) {
        return api('/api/search?q=' + encodeURIComponent(t[1])).then(function (d) { return d.items; }, function () { return []; });
      })).then(function (lists) {
        var out = [], seen = Object.create(null);
        for (var r = 0; r < 20; r++) lists.forEach(function (l) { var v = l[r]; if (v && !seen[v.id]) { seen[v.id] = 1; out.push(v); } });
        learn(out);
        return out;
      });
    }
    job.then(function (items) {
      if (seq !== feed.seq || items == null) return;
      feed.loading = false; $('feedRefresh').disabled = false;
      box.textContent = '';
      if (!items.length && quiet) return;
      if (!items.length) { message(box, 'Could not load videos right now.', function () { buildFeed(); }); return; }
      feed.pool = items;
      var page = takePage(FEED_PAGE);
      appendFeed(page);
      ls('feedShown', JSON.stringify(page.slice(0, 12).map(function (v) { return v.id; })));
      watchSentinel();
    }, function () {
      if (seq !== feed.seq) return;
      feed.loading = false; $('feedRefresh').disabled = false;
      if (quiet) return; // the page on screen stays
      message(box, 'Could not load videos right now.', function () { buildFeed(); });
    });
  }

  function loadMoreFeed() {
    if (feed.loading || feed.done || !feed.items.length || !$('resultsWrap').hidden) return;
    if (feed.pool.length >= 8) { appendFeed(takePage(FEED_PAGE)); return; }
    // Pool is low: ask for what YouTube relates to older history, then to videos on the page.
    var seq = feed.seq, seeds;
    var older = feed.hist.slice(feed.seedsUsed, feed.seedsUsed + 5);
    if (older.length) { feed.seedsUsed += older.length; seeds = older.map(function (e) { return seedOf(e, 'Because you watched:'); }); }
    else {
      var k = feed.seedsUsed - feed.hist.length;
      seeds = feed.items.slice(k, k + 4).map(function (v) { return { i: v.id, ts: Date.now(), p: 0, l: 0, why: 'More like: ' + v.title.slice(0, 70) }; });
      feed.seedsUsed += seeds.length;
      if (!seeds.length) { if (feed.pool.length) appendFeed(takePage(FEED_PAGE)); else feed.done = true; return; }
    }
    feed.loading = true; setLoading('feed', true);
    fetchSeeds(seeds, seq).then(function (lists) {
      if (!lists || seq !== feed.seq) return;
      feed.loading = false; setLoading('feed', false);
      feed.pool = feed.pool.concat(rankFeed(seeds, lists, 0.8));
      var page = takePage(FEED_PAGE);
      if (page.length) appendFeed(page);
      recheck();
    });
  }

  // ---------------------------------------------------------------------------
  // Search
  // ---------------------------------------------------------------------------
  var srch = { seq: 0, q: '', next: null, items: [], loading: false };
  function showResults(on) {
    $('resultsWrap').hidden = !on; $('feedWrap').hidden = on;
    if (!on) { $('results').textContent = ''; $('searchStatus').textContent = ''; activeChip = 'home'; }
    drawHistory(); markChips();
  }
  function search(q) {
    q = String(q || '').trim(); if (!q) return;
    hideSuggestions(); $('searchInput').blur();
    var seq = ++srch.seq;
    srch.q = q; srch.next = null; srch.items = []; srch.loading = true;
    showResults(true);
    $('resTitle').textContent = q; $('searchStatus').textContent = '';
    skeleton($('results'), 6);
    window.scrollTo(0, 0);
    api('/api/search?q=' + encodeURIComponent(q)).then(function (d) {
      if (seq !== srch.seq) return;
      srch.loading = false; $('results').textContent = '';
      srch.next = d.next || null;
      addResults(d.items || []);
      if (!srch.items.length) $('searchStatus').textContent = 'No videos found.';
      watchSentinel();
    }, function (err) {
      if (seq !== srch.seq) return;
      srch.loading = false;
      message($('results'), 'Search is not available right now (' + err.message + ').', function () { search(q); });
    });
  }
  function addResults(items) {
    var known = Object.create(null), box = $('results');
    srch.items.forEach(function (v) { known[v.id] = 1; });
    learn(items);
    items.forEach(function (v) { if (!known[v.id]) { known[v.id] = 1; srch.items.push(v); box.appendChild(makeCard(v, srch.items)); } });
  }
  function loadMoreResults() {
    if (srch.loading || !srch.next || $('resultsWrap').hidden) return;
    var seq = srch.seq; srch.loading = true; setLoading('results', true);
    api('/api/search?q=' + encodeURIComponent(srch.q) + '&next=' + encodeURIComponent(srch.next)).then(function (d) {
      if (seq !== srch.seq) return;
      srch.loading = false; setLoading('results', false);
      srch.next = d.next || null; addResults(d.items || []); recheck();
    }, function () { if (seq === srch.seq) { srch.loading = false; setLoading('results', false); } });
  }

  // Suggestions while typing
  var suggestSeq = 0, suggestTimer = 0;
  function hideSuggestions() { var b = $('suggestions'); b.hidden = true; b.textContent = ''; }
  function loadSuggestions(value) {
    var seq = ++suggestSeq;
    clearTimeout(suggestTimer);
    if (value.trim().length < 2) { hideSuggestions(); return; }
    suggestTimer = setTimeout(function () {
      api('/api/suggest?q=' + encodeURIComponent(value.trim()), 5000).then(function (d) {
        if (seq !== suggestSeq || document.activeElement !== $('searchInput')) return;
        var box = $('suggestions'); box.textContent = '';
        (d.items || []).slice(0, 7).forEach(function (s) {
          var b = el('button', 'suggestion', s); b.type = 'button'; b.setAttribute('role', 'option');
          b.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
          b.addEventListener('click', function () { $('searchInput').value = s; search(s); });
          box.appendChild(b);
        });
        box.hidden = !box.childNodes.length;
      }, function () { if (seq === suggestSeq) hideSuggestions(); });
    }, 160);
  }

  // Infinite scroll for both lists
  var observer = null;
  function recheck() {
    ['feedSentinel', 'resultsSentinel'].forEach(function (id) {
      var s = $(id), r = s.getBoundingClientRect();
      if (r.top < window.innerHeight + 900 && s.offsetParent) (id === 'feedSentinel' ? loadMoreFeed : loadMoreResults)();
    });
  }
  function watchSentinel() {
    if (!observer && 'IntersectionObserver' in window) {
      observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (e) { if (e.isIntersecting) (e.target.id === 'feedSentinel' ? loadMoreFeed : loadMoreResults)(); });
      }, { rootMargin: '900px 0px' });
      observer.observe($('feedSentinel')); observer.observe($('resultsSentinel'));
    }
    setTimeout(recheck, 50);
  }
  window.addEventListener('scroll', function () {
    if (!observer) recheck();
    if (feed.stale && window.scrollY < 300 && stage.hidden && $('resultsWrap').hidden) buildFeed(true);
  }, { passive: true });

  // ---------------------------------------------------------------------------
  // Links (URL mode)
  // ---------------------------------------------------------------------------
  var linkMode = false;
  function parseLink(s) {
    var vids = [], list = null;
    String(s || '').split(/[\s,]+/).forEach(function (part) {
      if (!part) return;
      var m = part.match(/[?&]list=([\w-]+)/), v = part.match(/(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/|\/live\/)([\w-]{11})/);
      if (m && !list) list = m[1];
      if (v) vids.push(v[1]);
      else if (validId(part)) vids.push(part);
      else if (/^(PL|UU|OL|RD|LL)[\w-]{10,}$/.test(part) && !list) list = part;
    });
    return { vids: vids, list: list };
  }
  function playLink(text) {
    var p = parseLink(text);
    if (!p.vids.length && !p.list) { $('err').textContent = 'No valid link found. Paste a video or playlist link.'; return; }
    $('err').textContent = '';
    if (p.list) openPlaylist(p.list, p.vids[0] || '');
    else openPlayer(p.vids.map(function (id) { return { id: id }; }), 0);
  }
  function setLinkMode(on) {
    linkMode = !!on;
    $('searchArea').classList.toggle('url-mode', linkMode);
    $('searchInput').hidden = linkMode; $('url').hidden = !linkMode; $('paste').hidden = !linkMode;
    $('searchModeLabel').textContent = linkMode ? 'VIDEO / PLAYLIST URL' : 'SEARCH VIDEOS';
    $('searchHint').textContent = linkMode ? 'PASTE A LINK AND PRESS PLAY' : 'PRESS ENTER TO EXPLORE';
    $('urlModeText').textContent = linkMode ? 'SEARCH' : 'URL';
    var t = $('urlModeToggle');
    t.setAttribute('aria-pressed', linkMode ? 'true' : 'false');
    t.setAttribute('aria-label', linkMode ? 'Switch to search mode' : 'Switch to URL mode');
    $('searchBtn').setAttribute('aria-label', linkMode ? 'Play URL' : 'Search');
    hideSuggestions(); $('err').textContent = '';
  }

  // ---------------------------------------------------------------------------
  // Topic chips
  // ---------------------------------------------------------------------------
  var activeChip = 'home';
  function renderChips() {
    var n = $('chips'); n.textContent = '';
    [['home', 'For you', '']].concat(TOPICS.map(function (t) { return [t[0], t[0], t[1]]; })).forEach(function (t) {
      var b = el('button', 'chip', t[1]); b.type = 'button'; b.dataset.k = t[0]; b.dataset.q = t[2]; n.appendChild(b);
    });
    markChips();
  }
  function markChips() {
    var on = $('resultsWrap').hidden ? 'home' : activeChip;
    Array.prototype.forEach.call($('chips').querySelectorAll('.chip'), function (c) { c.classList.toggle('on', c.dataset.k === on); });
  }

  // ===========================================================================
  // Player
  // ===========================================================================
  var yt = $('yt'), stage = $('stage'), slide = $('slide'), flash = $('flash');
  var P = {
    queue: [], index: 0, playlist: '', id: '', title: '',
    state: -1, playing: false, started: false, t: 0, dur: 0, clockAt: 0,
    ready: false, loadToken: 0, recorded: Object.create(null), lastSave: 0, rec: [], recFor: '',
    dragging: false, native: false, hideTimer: 0, tab: 'playlist'
  };

  function cmd(func, args) {
    try { yt.contentWindow.postMessage(JSON.stringify({ event: 'command', func: func, args: args || [] }), 'https://www.youtube.com'); } catch (e) {}
  }
  // The player opens in the video's own language. Otherwise YouTube translates the title it
  // shows, and may pick a dubbed sound track.
  function playerLang(id) {
    var known = titles[id] || {};
    return /[\u0600-\u06FF]/.test(known.t || '') ? 'ar' : 'en';
  }
  function embedUrl(id, start, list) {
    var q = P.native ? 'autoplay=1&controls=1&playsinline=0&fs=1&rel=0&iv_load_policy=3&enablejsapi=1'
      : 'autoplay=1&controls=0&playsinline=1&rel=0&modestbranding=1&iv_load_policy=3&disablekb=1&fs=0&cc_load_policy=0&enablejsapi=1';
    try { if (/^https?:/.test(location.href)) q += '&origin=' + encodeURIComponent(location.origin); } catch (e) {}
    if (start > 1) q += '&start=' + Math.floor(start);
    if (id) q += '&hl=' + playerLang(id);
    return list ? 'https://www.youtube.com/embed/videoseries?list=' + encodeURIComponent(list) + '&' + q
      : 'https://www.youtube.com/embed/' + id + '?' + q;
  }
  // A new frame per player. Pointing an existing frame at a new address adds an entry to the
  // browser's history, and then the close button only undid that entry.
  function newFrame(src, onload) {
    var f = yt.cloneNode(false);
    f.removeAttribute('src');
    if (src) f.src = src;
    if (onload) f.onload = onload;
    yt.onload = null;
    yt.parentNode.replaceChild(f, yt);
    yt = f;
  }
  function listen(token) {
    [0, 300, 800, 1500, 2500].forEach(function (d) {
      setTimeout(function () {
        if (token !== P.loadToken) return;
        try { yt.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), 'https://www.youtube.com'); } catch (e) {}
        cmd('addEventListener', ['onStateChange']); cmd('addEventListener', ['onError']);
      }, d);
    });
  }

  function setStatus(mode, code) {
    var box = $('playerStatus'), text = $('playerStatusText'), open = $('playerOpenYoutube');
    if (!mode) { box.hidden = true; open.hidden = true; return; }
    box.hidden = false;
    box.querySelector('.load-spinner').hidden = mode !== 'loading';
    if (mode === 'loading') text.textContent = 'Loading video…';
    else if (mode === 'tap') text.textContent = 'Video is ready. Tap Play if it does not start.';
    else if (code === 101 || code === 150) text.textContent = 'This video cannot be played inside an embedded player.';
    else if (code === 100) text.textContent = 'This video may be private, removed, or unavailable.';
    else text.textContent = 'YouTube could not play this video' + (code ? ' (error ' + code + ').' : '.');
    open.href = 'https://www.youtube.com/watch?v=' + encodeURIComponent(P.id);
    open.hidden = mode === 'loading' || !P.id;
  }
  function playButton() {
    var b = $('b-toggle');
    b.setAttribute('aria-label', P.playing ? 'Pause' : 'Play');
    icon(b, P.playing ? 'pause' : 'play');
  }
  function paint(t) {
    var d = P.dur;
    $('pf').style.transform = 'scaleX(' + (d > 0 ? Math.max(0, Math.min(1, t / d)) : 0) + ')';
    $('tmCurrent').textContent = fmt(t);
    $('tmDuration').textContent = fmt(d);
  }

  function openPlayer(items, index) {
    items = (items || []).filter(function (v) { return v && validId(v.id); });
    if (!items.length) return;
    learn(items.map(function (v) { return { id: v.id, title: v.title, author: v.author, seconds: v.seconds }; }));
    P.queue = items; P.index = Math.max(0, Math.min(index || 0, items.length - 1)); P.playlist = '';
    startStage();
    var first = P.queue[P.index];
    loadIntoFrame(first.id, resumeAt(first.id));
  }
  function openPlaylist(list, firstId) {
    P.queue = []; P.index = 0; P.playlist = list;
    startStage();
    P.loadToken++;
    var token = P.loadToken;
    P.id = firstId || ''; P.started = false;
    newFrame(embedUrl('', 0, list), function () { if (token === P.loadToken) listen(token); });
    setStatus('loading');
  }
  function startStage() {
    if (stage.hidden) {
      P.scrollY = window.scrollY;
      try { history.pushState({ mtubePlayer: 1 }, ''); } catch (e) {}
    }
    $('setup').hidden = true; stage.hidden = false;
    slide.className = settings.fill ? 'fill' : 'fit';
    updateModeButtons(); updateAutoplay();
    closeList();
    revealControls();
    var h = $('hint'); h.textContent = 'Swipe up for next • Double-tap left or right to skip'; h.style.opacity = 1;
    setTimeout(function () { h.style.opacity = 0; }, 3000);
  }
  function resumeAt(id) {
    var e = getHist().filter(function (x) { return x.i === id; })[0];
    return e && e.p > 15 && (!e.l || e.p < e.l - 25) ? e.p : 0;
  }
  // First video: a fresh embedded player. Every next video: the same player loads it,
  // which is much faster than building a new player.
  function loadIntoFrame(id, start) {
    flushProgress();
    P.id = id; P.t = start || 0; P.dur = (P.queue[P.index] && P.queue[P.index].seconds) || 0;
    P.started = false; P.playing = false; P.rec = []; P.recFor = '';
    paint(P.t); playButton(); setStatus('loading'); hideSeekPreview();
    if (P.ready && !P.playlist && P.lang === playerLang(id)) {
      cmd('loadVideoById', [{ videoId: id, startSeconds: start || 0 }]);
    } else {
      P.loadToken++;
      var token = P.loadToken;
      P.ready = false; P.lang = playerLang(id);
      newFrame(embedUrl(id, start, ''), function () { if (token === P.loadToken) { P.ready = true; listen(token); } });
    }
    clearTimeout(P.startTimer);
    P.startTimer = setTimeout(function () { if (!P.started && !stage.hidden) setStatus('tap'); }, 12000);
    if ($('list').classList.contains('open')) renderList();
    // Start fetching what comes next while the video loads.
    related(id).then(function (d) { learn(d.items); if (P.id === id) { P.rec = d.items; P.recFor = id; if (P.tab === 'recommendations') renderList(); } }, function () {});
  }

  function closePlayer() {
    if (stage.hidden) return;
    flushProgress();
    P.loadToken++; P.ready = false; P.id = ''; P.playing = false; P.started = false;
    clearTimeout(P.startTimer); clearTimeout(P.hideTimer);
    newFrame('');
    stage.hidden = true; $('setup').hidden = false;
    land(false); closeList(); setStatus(''); setNative(false, false);
    stage.classList.remove('scrubbing');
    drawHistory();
    // "For you" counts the video you just watched right away.
    // Near the top it changes at once; further down your place is kept and the page
    // refreshes when you come back up.
    window.scrollTo(0, P.scrollY || 0);
    if (feedNeedsRebuild) {
      feedNeedsRebuild = false;
      if ((P.scrollY || 0) < 1400 || !$('resultsWrap').hidden) buildFeed(true); else feed.stale = true;
    }
  }
  var feedNeedsRebuild = false;

  function flushProgress() {
    if (P.id && P.started && P.t > 0) saveProgress(P.id, P.t, P.dur);
  }

  function goTo(i) {
    if (P.playlist) { cmd(i > P.index ? 'nextVideo' : 'previousVideo'); return; }
    if (i < 0 || i >= P.queue.length) return;
    P.index = i;
    loadIntoFrame(P.queue[i].id, resumeAt(P.queue[i].id));
  }
  // Next: the next video in the list, or, at the end, what YouTube plays next.
  function next() {
    if (P.playlist) { cmd('nextVideo'); return; }
    if (P.index + 1 < P.queue.length) { goTo(P.index + 1); return; }
    var watched = Object.create(null);
    getHist().forEach(function (e) { watched[e.i] = 1; });
    P.queue.forEach(function (v) { watched[v.id] = 1; });
    var pick = function (list) { return (list || []).filter(function (v) { return !watched[v.id]; })[0]; };
    var p = P.recFor === P.id ? Promise.resolve({ items: P.rec }) : related(P.id);
    p.then(function (d) {
      var v = pick(d.items);
      if (!v) { hint('No more videos'); return; }
      P.queue.push(v); goTo(P.queue.length - 1);
    }, function () { hint('Could not load the next video'); });
  }
  function prev() {
    if (P.t > 5) { seek(0); return; }
    if (P.playlist) { cmd('previousVideo'); return; }
    if (P.index > 0) goTo(P.index - 1); else seek(0);
  }
  function hint(t) { var h = $('hint'); h.textContent = t; h.style.opacity = 1; clearTimeout(hint.t); hint.t = setTimeout(function () { h.style.opacity = 0; }, 2200); }

  function play() { cmd('playVideo'); P.playing = true; playButton(); }
  function pause() { cmd('pauseVideo'); P.playing = false; playButton(); }
  function toggle() {
    if (P.playing) pause(); else play();
    icon(flash, P.playing ? 'play' : 'pause');
    flash.classList.add('show'); setTimeout(function () { flash.classList.remove('show'); }, 420);
    revealControls();
  }
  function seek(t) {
    t = Math.max(0, +t || 0);
    if (P.dur) t = Math.min(t, Math.max(0, P.dur - 0.5));
    cmd('seekTo', [t, true]); P.t = t; P.clockAt = Date.now(); paint(t);
  }
  function skip(sec) {
    seek(P.t + sec);
    flash.textContent = (sec > 0 ? '+' : '−') + Math.abs(sec);
    flash.classList.add('show'); setTimeout(function () { flash.classList.remove('show'); }, 420);
  }

  // Messages from the YouTube player
  window.addEventListener('message', function (e) {
    if (e.source !== yt.contentWindow || e.origin !== 'https://www.youtube.com') return;
    var d; try { d = JSON.parse(e.data); } catch (x) { return; }
    if (!d || typeof d !== 'object') return;
    if (d.event === 'onError') {
      var code = Number(d.info && typeof d.info === 'object' ? d.info.errorCode : d.info);
      setStatus('error', code); P.playing = false; playButton();
      // Like YouTube: an unplayable video is skipped when autoplay is on.
      if (settings.autoplay && !P.playlist && P.index + 1 < P.queue.length) {
        var at = P.id; setTimeout(function () { if (P.id === at) next(); }, 1800);
      }
      return;
    }
    var state = d.event === 'onStateChange' ? d.info : (d.info && typeof d.info.playerState === 'number' ? d.info.playerState : null);
    var info = d.info && typeof d.info === 'object' ? d.info : {};
    if (info.videoData && validId(info.videoData.video_id) && info.videoData.video_id !== P.id) {
      // The player moved to another video by itself (playlist).
      flushProgress();
      P.id = info.videoData.video_id; P.started = false; P.t = 0; P.dur = 0; P.rec = []; P.recFor = '';
    }
    if (info.videoData && info.videoData.title) P.title = info.videoData.title;
    if (P.playlist && Array.isArray(info.playlist) && info.playlist.length) {
      P.queue = info.playlist.filter(validId).map(function (id) { return titles[id] ? { id: id, title: titles[id].t, author: titles[id].a, seconds: titles[id].l } : { id: id }; });
      if (typeof info.playlistIndex === 'number') P.index = info.playlistIndex;
    }
    if (typeof info.duration === 'number' && info.duration > 0) P.dur = info.duration;
    if (typeof info.currentTime === 'number' && info.currentTime >= 0 && !P.dragging) {
      P.t = info.currentTime; P.clockAt = Date.now(); paint(P.t);
      if (P.started && Date.now() - P.lastSave > 10000) { P.lastSave = Date.now(); saveProgress(P.id, P.t, P.dur); }
    }
    if (state === null || state === undefined) return;
    P.state = state;
    if (P.dragging) return; // the drag paused it and will resume it
    if (state === 1) {
      setStatus(''); P.playing = true;
      if (!P.started) {
        P.started = true;
        if (!P.recorded[P.id]) {
          P.recorded[P.id] = 1;
          var known = titles[P.id] || {};
          recordWatch(P.id, { t: known.t || P.title, a: known.a, l: P.dur || known.l, p: Math.floor(P.t) });
          feedNeedsRebuild = true;
        }
        cmd('unloadModule', ['captions']);
      }
      scheduleHide();
    } else if (state === 2) {
      P.playing = false; revealControls(true);
    } else if (state === 0) {
      P.playing = false; flushProgress();
      if (settings.autoplay) next(); else revealControls(true);
    }
    playButton();
  });
  // Smooth clock between player reports
  setInterval(function () {
    if (stage.hidden || !P.playing || P.dragging || !P.dur) return;
    var now = Date.now(), dt = (now - (P.clockAt || now)) / 1000;
    if (dt > 0 && dt < 2) { P.t = Math.min(P.dur, P.t + dt); paint(P.t); }
    P.clockAt = now;
  }, 250);

  // ---- Controls visibility
  function revealControls(stay) {
    stage.classList.remove('controls-hidden');
    clearTimeout(P.hideTimer);
    if (!stay) scheduleHide();
  }
  function scheduleHide() {
    clearTimeout(P.hideTimer);
    P.hideTimer = setTimeout(function () {
      if (P.playing && !P.dragging && !P.native && !$('list').classList.contains('open')) stage.classList.add('controls-hidden');
    }, 3000);
  }

  // ---- Gestures on the video: tap, double tap to skip, swipe for next / previous
  (function () {
    var touch = $('touch'), sx = 0, sy = 0, st = 0, lastTap = 0, tapTimer = 0, moved = false;
    function rotated() { return stage.classList.contains('land') && window.innerHeight > window.innerWidth; }
    touch.addEventListener('pointerdown', function (e) { sx = e.clientX; sy = e.clientY; st = Date.now(); moved = false; });
    touch.addEventListener('pointermove', function (e) { if (Math.abs(e.clientX - sx) > 12 || Math.abs(e.clientY - sy) > 12) moved = true; });
    touch.addEventListener('pointerup', function (e) {
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (rotated()) { var t = dx; dx = dy; dy = -t; }
      if (Math.abs(dy) > 70 && Math.abs(dy) > Math.abs(dx) * 1.4 && Date.now() - st < 700) {
        if (dy < 0) next(); else prev();
        return;
      }
      if (moved) return;
      var now = Date.now(), r = touch.getBoundingClientRect();
      var pos = rotated() ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
      if (now - lastTap < 300) {
        clearTimeout(tapTimer); lastTap = 0;
        if (pos < 0.4) skip(-10); else if (pos > 0.6) skip(10); else toggle();
        return;
      }
      lastTap = now;
      tapTimer = setTimeout(function () {
        if (stage.classList.contains('controls-hidden')) revealControls();
        else toggle();
      }, 260);
    });
  })();

  // ---- Seek bar. While you drag, the paused video itself jumps to that second, so you
  // see the real picture, on every video and without asking any server for previews.
  var scrub = { at: 0, timer: 0, want: 0, resume: false };
  function scrubTo(t) {
    scrub.want = Math.max(0, Math.min(t, Math.max(0, P.dur - 1)));
    if (scrub.timer) return;
    var wait = Math.max(0, 220 - (Date.now() - scrub.at));
    scrub.timer = setTimeout(function () {
      scrub.timer = 0;
      if (!P.dragging) return;
      scrub.at = Date.now(); cmd('seekTo', [scrub.want, true]);
    }, wait);
  }
  var trk = $('trk');
  function trackRatio(e) {
    var r = trk.getBoundingClientRect();
    var rotated = stage.classList.contains('land') && window.innerHeight > window.innerWidth;
    var ratio = rotated ? (e.clientY - r.top) / Math.max(1, r.height) : (e.clientX - r.left) / Math.max(1, r.width);
    return Math.max(0, Math.min(1, ratio));
  }
  function showSeekPreview(ratio) {
    var box = $('seekPreview');
    box.style.display = 'flex';
    $('previewTime').textContent = fmt(ratio * P.dur);
    var half = box.offsetWidth / 2;
    box.style.left = Math.max(half, Math.min(trk.clientWidth - half, ratio * trk.clientWidth)) + 'px';
  }
  function hideSeekPreview() { $('seekPreview').style.display = 'none'; }
  function moveDrag(e) { var r = trackRatio(e); P.t = r * P.dur; paint(P.t); showSeekPreview(r); scrubTo(P.t); }
  function stopDrag(t) {
    if (!P.dragging) return;
    P.dragging = false; clearTimeout(scrub.timer); scrub.timer = 0;
    trk.classList.remove('dragging'); stage.classList.remove('scrubbing'); hideSeekPreview();
    seek(t);
    if (scrub.resume) play();
    revealControls(!scrub.resume);
  }
  trk.addEventListener('pointerdown', function (e) {
    if (!P.dur) return;
    e.preventDefault();
    scrub.resume = P.playing; scrub.at = 0;
    P.dragging = true; trk.classList.add('dragging'); stage.classList.add('scrubbing'); revealControls(true);
    try { trk.setPointerCapture(e.pointerId); } catch (x) {}
    if (P.playing) cmd('pauseVideo');
    moveDrag(e);
  });
  trk.addEventListener('pointermove', function (e) { if (P.dragging) moveDrag(e); });
  trk.addEventListener('pointerup', function (e) { if (P.dragging) stopDrag(trackRatio(e) * P.dur); });
  trk.addEventListener('pointercancel', function () { stopDrag(P.t); });

  // ---- Player buttons
  function fullscreen(on) {
    try {
      var d = document, root = d.documentElement;
      if (on && !d.fullscreenElement && root.requestFullscreen) return root.requestFullscreen({ navigationUI: 'hide' }).catch(function () {});
      if (!on && d.fullscreenElement && d.exitFullscreen) d.exitFullscreen().catch(function () {});
    } catch (e) {}
    return null;
  }
  function land(on) {
    var was = stage.classList.contains('land');
    if (typeof on !== 'boolean') on = !was;
    if (was === on) return;
    stage.classList.toggle('land', on); updateModeButtons();
    if (on) {
      var lock = function () { try { screen.orientation.lock('landscape').catch(function () {}); } catch (e) {} };
      var r = fullscreen(true); if (r && r.then) r.then(lock, lock); else lock();
    } else {
      fullscreen(false); try { screen.orientation.unlock(); } catch (e) {}
    }
  }
  function updateModeButtons() {
    var z = $('b-zoom'), r = $('b-rotate'), rot = stage.classList.contains('land');
    z.classList.toggle('on', settings.fill); z.setAttribute('aria-pressed', settings.fill ? 'true' : 'false');
    z.setAttribute('aria-label', settings.fill ? 'Return to normal video size' : 'Shorts-style zoom');
    r.classList.toggle('on', rot); r.setAttribute('aria-pressed', rot ? 'true' : 'false');
    r.setAttribute('aria-label', rot ? 'Return to normal orientation' : 'Rotate screen to landscape');
  }
  function updateAutoplay() {
    var b = $('b-autoplay'), label = settings.autoplay ? 'Turn autoplay off' : 'Turn autoplay on';
    b.classList.toggle('on', settings.autoplay);
    b.setAttribute('aria-pressed', settings.autoplay ? 'true' : 'false');
    b.setAttribute('aria-label', label); b.title = label;
  }

  // ---- List panel: "My list" and "Recommended"
  function closeList() { $('list').classList.remove('open'); }
  function setTab(tab) {
    P.tab = tab;
    $('tabPlaylist').classList.toggle('on', tab === 'playlist');
    $('tabRecommendations').classList.toggle('on', tab === 'recommendations');
    $('tabPlaylist').setAttribute('aria-selected', tab === 'playlist' ? 'true' : 'false');
    $('tabRecommendations').setAttribute('aria-selected', tab === 'recommendations' ? 'true' : 'false');
    renderList();
  }
  function renderList() {
    var rows = $('rows'); rows.textContent = '';
    var recs = P.tab === 'recommendations';
    var items = recs ? (P.recFor === P.id ? P.rec : null) : P.queue;
    if (recs && !items) {
      rows.appendChild(el('p', 'list-message', 'Loading recommendations for this video…'));
      var id = P.id;
      related(id).then(function (d) { if (P.id === id) { P.rec = d.items; P.recFor = id; if (P.tab === 'recommendations') renderList(); } },
        function () { if (P.id === id && P.tab === 'recommendations') { rows.textContent = ''; rows.appendChild(el('p', 'list-message', 'Could not load recommendations right now.')); } });
      return;
    }
    if (!items.length) { rows.appendChild(el('p', 'list-message', recs ? 'No recommendations found for this video.' : 'The list has not arrived yet.')); return; }
    items.forEach(function (v, i) {
      var r = el('div', 'row' + (recs ? ' rec-row' : '') + (!recs && i === P.index ? ' cur' : ''));
      r.appendChild(el('i', '', String(i + 1)));
      var im = el('img'); im.loading = 'lazy'; im.decoding = 'async'; im.alt = ''; im.src = thumb(v.id); r.appendChild(im);
      var known = titles[v.id] || {};
      if (recs) {
        var copy = el('span', 'rec-copy');
        copy.appendChild(el('span', 'rec-title', v.title || 'Video'));
        copy.appendChild(el('small', 'rec-meta', [v.author, viewsText(v.views), v.published].filter(Boolean).join(' • ')));
        r.appendChild(copy);
      } else r.appendChild(el('span', '', v.title || known.t || 'Video'));
      r.addEventListener('click', function () {
        closeList();
        if (recs) { P.queue.splice(P.index + 1, 0, v); goTo(P.index + 1); }
        else goTo(i);
      });
      rows.appendChild(r);
    });
    var cur = rows.querySelector('.cur'); if (cur) cur.scrollIntoView({ block: 'center' });
  }

  // ===========================================================================
  // Wiring
  // ===========================================================================
  function requestClose() {
    if (!(history.state && history.state.mtubePlayer)) { closePlayer(); return; }
    history.back();
    setTimeout(closePlayer, 200); // does nothing when the back step already closed it
  }
  $('b-back').addEventListener('click', requestClose);
  window.addEventListener('popstate', function () { if (!stage.hidden) closePlayer(); });
  $('b-toggle').addEventListener('click', toggle);
  $('b-rotate').addEventListener('click', function () { land(); revealControls(); });
  $('b-aud').addEventListener('click', function () { $('b-aud').classList.toggle('on', stage.classList.toggle('aud')); revealControls(); });
  $('b-zoom').addEventListener('click', function () {
    settings.fill = !settings.fill; ls('fill', settings.fill ? '1' : '0');
    slide.className = settings.fill ? 'fill' : 'fit'; updateModeButtons(); revealControls();
  });
  // iPhone and iPad: switch to the phone's own full-screen player at the same second. It is
  // the only player there with a picture-in-picture button. YouTube decides per video
  // whether it may be used.
  var isApplePhone = /iPhone|iPod|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  function setNative(on, reload) {
    P.native = on;
    stage.classList.toggle('native', on);
    $('b-native').classList.toggle('on', on); $('b-native').setAttribute('aria-pressed', on ? 'true' : 'false');
    if (reload && P.id && !P.playlist) { P.ready = false; loadIntoFrame(P.id, P.t); }
  }
  $('b-native').hidden = !isApplePhone;
  $('b-native').addEventListener('click', function () { setNative(!P.native, true); revealControls(true); });
  $('b-autoplay').addEventListener('click', function () {
    settings.autoplay = !settings.autoplay; ls('autoplay', settings.autoplay ? '1' : '0');
    updateAutoplay(); hint(settings.autoplay ? 'Autoplay on' : 'Autoplay off'); revealControls();
  });
  $('b-list').addEventListener('click', function () { $('list').classList.add('open'); revealControls(true); setTab(P.tab); });
  $('lclose').addEventListener('click', function () { closeList(); scheduleHide(); });
  $('tabPlaylist').addEventListener('click', function () { setTab('playlist'); });
  $('tabRecommendations').addEventListener('click', function () { setTab('recommendations'); });
  document.addEventListener('keydown', function (e) {
    if (stage.hidden) return;
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); toggle(); }
    else if (e.key === 'ArrowRight') skip(10); else if (e.key === 'ArrowLeft') skip(-10);
    else if (e.key === 'Escape') requestClose();
  });
  document.addEventListener('visibilitychange', function () { if (document.hidden) flushProgress(); });
  window.addEventListener('pagehide', flushProgress);

  // Search box
  var input = $('searchInput');
  input.addEventListener('input', function () { loadSuggestions(input.value); });
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); activeChip = 'search'; search(input.value); } });
  input.addEventListener('blur', function () { setTimeout(hideSuggestions, 150); });
  $('searchBtn').addEventListener('click', function () { if (linkMode) playLink($('url').value); else { activeChip = 'search'; search(input.value); } });
  $('url').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); playLink($('url').value); } });
  $('urlModeToggle').addEventListener('click', function () { setLinkMode(!linkMode); (linkMode ? $('url') : input).focus(); });
  $('paste').addEventListener('click', function () {
    if (!navigator.clipboard || !navigator.clipboard.readText) { $('err').textContent = 'Clipboard unavailable. Paste the link into the box.'; return; }
    navigator.clipboard.readText().then(function (t) { $('url').value = t; playLink(t); },
      function () { $('err').textContent = 'Clipboard access denied. Paste the link manually.'; });
  });
  $('chips').addEventListener('click', function (e) {
    var b = e.target.closest('.chip'); if (!b) return;
    if (linkMode) setLinkMode(false);
    if (b.dataset.k === 'home') { input.value = ''; showResults(false); return; }
    activeChip = b.dataset.k; input.value = b.dataset.q; search(b.dataset.q);
  });
  $('resClose').addEventListener('click', function () { input.value = ''; showResults(false); });
  $('feedRefresh').addEventListener('click', function () { buildFeed(); });
  $('historyToggle').addEventListener('click', function () { historyExpanded = !historyExpanded; drawHistory(); });
  $('histClear').addEventListener('click', function () {
    if (!confirm('Clear your watch history on this device?')) return;
    ls('hist', null); ls('feedShown', null); drawHistory(); buildFeed();
  });

  // Privacy menu
  function updatePrivacyButtons() {
    var p = $('privacyToggle'), z = $('personalizeToggle');
    p.textContent = 'Private mode: ' + (settings.privacy ? 'On' : 'Off'); p.setAttribute('aria-pressed', settings.privacy ? 'true' : 'false');
    z.textContent = 'Personalized feed: ' + (settings.personalize ? 'On' : 'Off'); z.setAttribute('aria-pressed', settings.personalize ? 'true' : 'false');
  }
  $('privacyMenuButton').addEventListener('click', function (e) {
    e.stopPropagation();
    var m = $('privacyMenu'); m.hidden = !m.hidden;
    $('privacyMenuButton').setAttribute('aria-expanded', m.hidden ? 'false' : 'true');
  });
  document.addEventListener('click', function (e) {
    var m = $('privacyMenu');
    if (!m.hidden && !m.contains(e.target) && e.target !== $('privacyMenuButton')) { m.hidden = true; $('privacyMenuButton').setAttribute('aria-expanded', 'false'); }
  });
  $('privacyToggle').addEventListener('click', function () {
    settings.privacy = !settings.privacy; ls('privacyMode', settings.privacy ? '1' : '0');
    updatePrivacyButtons(); drawHistory(); buildFeed();
  });
  $('personalizeToggle').addEventListener('click', function () {
    settings.personalize = !settings.personalize; ls('personalize', settings.personalize ? '1' : '0');
    updatePrivacyButtons(); buildFeed();
  });

  // Start
  (function purgeOld() { var h = getHist(), raw = lsJson('hist', []); if (Array.isArray(raw) && raw.length !== h.length) saveHist(h); })();
  ['bgAudio'].forEach(function (k) { ls(k, null); });
  renderChips(); updatePrivacyButtons(); drawHistory(); buildFeed();

  // Offline shell
  (function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    var swUrl='sw.js?v=86';
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
      try {
        swUrl = window.trustedTypes.createPolicy('mtube-sw', { createScriptURL: function (value) {
          if (value !== 'sw.js?v=86') throw new Error('Blocked service worker URL');
          return value;
        } }).createScriptURL(swUrl);
      } catch (e) { return; }
    }
    navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' }).catch(function () {});
  })();
})();
