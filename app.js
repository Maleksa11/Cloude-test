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
    autoplay: ls('autoplay') !== '0'
  };
  var TOPICS = [['Sports', 'Sports'], ['Gaming', 'Gaming'], ['Cooking', 'Cooking'], ['Quran', 'Quran recitation']];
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
  // opts: r (a refresh number: skip every cache), deep (YouTube's longer list)
  function related(id, opts) {
    if (opts) return api('/api/related/' + id + '?' + (opts.deep ? 'deep=1&' : '') + 'r=' + (opts.r || 1), 18000);
    var hit = relatedCache[id];
    if (hit && Date.now() - hit.at < 20 * 60000) return hit.p;
    var p = api('/api/related/' + id, 15000);
    relatedCache[id] = { at: Date.now(), p: p };
    p.catch(function () { delete relatedCache[id]; });
    return p;
  }

  // ---------------------------------------------------------------------------
  // Watch history (this device only, 90 days)
  // ---------------------------------------------------------------------------
  var titles = Object.create(null); // id -> {t,a,l} learned from lists, used for history
  function learn(items) { (items || []).forEach(function (v) { if (!v || !validId(v.id)) return; var k = titles[v.id] || {}; titles[v.id] = { t: v.title || k.t || '', a: v.author || k.a || '', l: v.seconds || k.l || 0 }; }); }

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
      b.addEventListener('click', function () { openPlayer([{ id: e.i, title: e.t, author: e.a, seconds: e.l }], { resumeAt: e.p > 5 && (!e.l || e.p < e.l - 20) ? e.p : 0 }); });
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
      openPlayer(list.slice(Math.max(0, i), Math.max(0, i) + 10));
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
  //
  // Each recent video is a lane: the videos YouTube shows next to it. The page takes turns
  // between the lanes, the newest video first and most often. Every page that was shown is
  // remembered, so a refresh (or opening the app again) brings videos you have not seen.
  // ---------------------------------------------------------------------------
  var SHOWN_LIMIT = 240;
  var feed = { seq: 0, items: [], lanes: [], used: Object.create(null), old: Object.create(null), held: [],
    hist: [], next: 0, hop: 0, loading: false, done: false, personal: false, stale: false };

  function feedHistory() { return (settings.privacy || !settings.personalize) ? [] : getHist(); }
  // Videos closed within a few seconds were opened by mistake; they shape the page only
  // when there is nothing better.
  function seedHistory() {
    var h = feedHistory(), real = h.filter(function (e) { return e.p >= 8 || !e.l || e.n > 1; });
    return real.length >= 2 ? real : h;
  }
  function shownBefore() { var a = lsJson('feedShown', []); return Array.isArray(a) ? a.filter(validId) : []; }
  function rememberShown(items) {
    var ids = items.map(function (v) { return v.id; }), now = Object.create(null);
    ids.forEach(function (id) { now[id] = 1; });
    ls('feedShown', JSON.stringify(ids.concat(shownBefore().filter(function (id) { return !now[id]; })).slice(0, SHOWN_LIMIT)));
  }
  function refreshNumber() { return 1 + Math.floor(Math.random() * 999998); }

  function addLane(lane, list) {
    var watched = Object.create(null);
    getHist().forEach(function (e) { watched[e.i] = 1; });
    var fresh = 0;
    (list || []).forEach(function (v) {
      if (!v || !validId(v.id) || watched[v.id] || feed.used[v.id]) return;
      feed.used[v.id] = 1;
      var item = Object.assign({}, v); item.why = lane.why;
      if (feed.old[v.id]) { feed.held.push(item); return; }
      lane.items.push(item); fresh++;
    });
    if (feed.lanes.indexOf(lane) < 0) feed.lanes.push(lane);
    return fresh;
  }
  function waiting() { return feed.lanes.reduce(function (n, l) { return n + l.items.length; }, 0); }
  function takePage(n) {
    var out = [], per = Object.create(null), cap = 4;
    function pick(lane) {
      for (var i = 0; i < lane.items.length; i++) if ((per[lane.items[i].author] || 0) < cap) return i;
      return -1;
    }
    while (out.length < n) {
      var best = null, at = -1, total = 0;
      feed.lanes.forEach(function (l) {
        var i = pick(l); if (i < 0) return;
        l.credit += l.w; total += l.w;
        if (!best || l.credit > best.credit) { best = l; at = i; }
      });
      if (!best) {
        if (cap > 90 || !waiting()) break;
        cap = 99; continue; // only a few creators left: better than a short page
      }
      best.credit -= total;
      var v = best.items.splice(at, 1)[0];
      per[v.author] = (per[v.author] || 0) + 1; out.push(v);
    }
    return out;
  }
  function appendFeed(items) {
    var box = $('feed');
    items.forEach(function (v) { feed.items.push(v); box.appendChild(makeCard(v, feed.items)); });
    rememberShown(items);
  }

  function historyLane(e, turn) {
    var age = Math.max(0, Date.now() - e.ts) / 36e5, watched = e.l > 0 ? Math.min(1, Math.max(e.p / e.l, e.p / 1200)) : 0.6;
    return { id: e.i, credit: 0, items: [], why: 'Because you watched: ' + String(e.t || '').slice(0, 70),
      w: [1, 0.8, 0.66, 0.55, 0.47, 0.4][Math.min(5, turn)] * (0.75 + 0.25 * watched) * Math.pow(0.5, age / 240) };
  }
  // Which videos of your history lead the page. Opening the app: the six latest. A refresh
  // keeps the two latest and draws the others from the last twenty.
  function chooseSeeds(refresh) {
    var h = feed.hist;
    if (!refresh || h.length <= 6) return h.slice(0, 6);
    var rest = h.slice(2, 20), out = h.slice(0, 2);
    while (out.length < 6 && rest.length) out.push(rest.splice(Math.floor(Math.random() * rest.length), 1)[0]);
    return out;
  }
  function loadLanes(lanes, seq, opts) {
    return Promise.all(lanes.map(function (lane) {
      return related(lane.id, opts).then(function (d) {
        if (seq !== feed.seq) return 0;
        learn(d.items); lane.first = lane.first || d.items; return addLane(lane, d.items);
      }, function () { return 0; });
    }));
  }
  // Videos one step further: what YouTube shows next to the videos of a lane.
  function hopLanes(n) {
    var out = [], sources = feed.lanes.filter(function (l) { return l.first && l.first.length && !l.isHop; });
    for (var i = 0; sources.length && i < n; i++) {
      var from = sources[(feed.hop + i) % sources.length], v = from.first[Math.floor(Math.random() * Math.min(10, from.first.length))];
      if (v) out.push({ id: v.id, credit: 0, items: [], isHop: true, w: from.w * 0.7, why: from.why });
    }
    feed.hop += n;
    return out;
  }

  // refresh: the person asked for new videos, so YouTube is asked again (no cached answers).
  // quiet: keep the current page on screen until the new one is ready.
  function buildFeed(refresh, quiet) {
    quiet = quiet === true && feed.items.length > 0;
    var seq = ++feed.seq, box = $('feed');
    feed.items = []; feed.lanes = []; feed.used = Object.create(null); feed.old = Object.create(null); feed.held = [];
    feed.hop = 0; feed.done = false; feed.loading = true; feed.stale = false;
    shownBefore().forEach(function (id) { feed.old[id] = 1; });
    feed.hist = seedHistory(); feed.personal = feed.hist.length > 0;
    if (!quiet) skeleton(box, 6);
    $('feedLoadingText').textContent = refresh ? 'Finding fresh videos…' : 'Loading videos…';
    setLoading('feed', !quiet);
    $('feedRefresh').disabled = true; $('feedRefresh').setAttribute('aria-busy', 'true');
    var hint = $('feedHint');
    $('feedTitle').textContent = feed.personal ? 'For you' : 'Popular picks';
    hint.hidden = feed.personal;
    hint.textContent = settings.personalize ? 'Watch a few videos and this page will learn what you like.'
      : 'Personalized feed is off, so these are general picks. Switch it on in More options to get videos based on what you watch.';

    var job;
    if (feed.personal) {
      var seeds = chooseSeeds(refresh), lanes = seeds.map(historyLane);
      feed.next = refresh ? 0 : seeds.length;
      job = loadLanes(lanes, seq, refresh ? { r: refreshNumber() } : null).then(function () {
        if (seq !== feed.seq || waiting() >= FEED_PAGE) return;
        // Not enough that is new: YouTube's longer list for the latest videos, and what
        // it shows next to the videos of this page.
        var r = refreshNumber();
        return Promise.all([loadLanes(lanes.slice(0, 3), seq, { deep: 1, r: r }), loadLanes(hopLanes(3), seq, { r: r })]);
      });
    } else {
      job = Promise.all(TOPICS.map(function (t) { return topicPage({ q: t[1], w: 1, credit: 0, items: [], why: '' }, seq, 0); }));
    }
    job.then(function () {
      if (seq !== feed.seq) return;
      feed.loading = false; setLoading('feed', false);
      $('feedRefresh').disabled = false; $('feedRefresh').setAttribute('aria-busy', 'false');
      var page = takePage(FEED_PAGE);
      // Everything new is used up: the ones shown longest ago come back.
      if (page.length < 12) page = page.concat(feed.held.splice(Math.max(0, feed.held.length - (FEED_PAGE - page.length))));
      if (!page.length) {
        if (!quiet) message(box, 'Could not load videos right now.', function () { buildFeed(true); });
        return;
      }
      box.textContent = '';
      appendFeed(page);
      watchSentinel();
    });
  }
  // General picks: the topics' search results, further pages when the first were shown before.
  function topicPage(lane, seq, turn) {
    return api('/api/search?q=' + encodeURIComponent(lane.q) + (lane.token ? '&next=' + encodeURIComponent(lane.token) : '')).then(function (d) {
      if (seq !== feed.seq) return;
      learn(d.items); lane.token = d.next || '';
      addLane(lane, d.items);
      if (lane.items.length < 6 && lane.token && turn < 3) return topicPage(lane, seq, turn + 1);
    }, function () {});
  }

  function loadMoreFeed() {
    if (feed.loading || feed.done || !feed.items.length || !$('resultsWrap').hidden) return;
    if (waiting() >= 12) { appendFeed(takePage(FEED_PAGE)); return; }
    var seq = feed.seq, job;
    if (feed.personal) {
      // Older history first, then one step further from what is on the page.
      var have = Object.create(null);
      feed.lanes.forEach(function (l) { have[l.id] = 1; });
      var older = feed.hist.filter(function (e) { return !have[e.i]; }).slice(0, 4).map(function (e) { return historyLane(e, 5); });
      job = Promise.all([loadLanes(older, seq, null), loadLanes(hopLanes(older.length ? 2 : 5), seq, { r: refreshNumber() })]);
    } else {
      job = Promise.all(feed.lanes.filter(function (l) { return l.token; }).map(function (l) { return topicPage(l, seq, 2); }));
    }
    feed.loading = true; $('feedLoadingText').textContent = 'Loading more videos…'; setLoading('feed', true);
    job.then(function () {
      if (seq !== feed.seq) return;
      feed.loading = false; setLoading('feed', false);
      var page = takePage(FEED_PAGE);
      feed.dry = page.length ? 0 : (feed.dry || 0) + 1;
      if (page.length) appendFeed(page); else if (feed.dry > 2) feed.done = true;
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
    $('resTitle').textContent = q; $('results').textContent = ''; $('searchStatus').textContent = 'Searching…';
    api('/api/search?q=' + encodeURIComponent(q)).then(function (d) {
      if (seq !== srch.seq) return;
      srch.loading = false; $('results').textContent = ''; $('searchStatus').textContent = '';
      srch.next = d.next || null;
      addResults(d.items || []);
      if (!srch.items.length) $('searchStatus').textContent = 'No videos found.';
      watchSentinel();
    }, function (err) {
      if (seq !== srch.seq) return;
      srch.loading = false;
      $('searchStatus').textContent = 'Search is temporarily unavailable. Try again or paste a link. (' + err.message + ')';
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
    if (feed.stale && window.scrollY < 300 && stage.hidden && $('resultsWrap').hidden) buildFeed(false, true);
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
    if (p.list) openPlaylist(p.list);
    else openPlayer(p.vids.map(function (id) { return { id: id }; }));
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
  // Player. Taps, swipes, buttons and endings behave exactly as in the original app:
  //  - a tap on the screen only shows or hides the buttons; the round button pauses
  //  - double tap on the left or right third skips 10 seconds
  //  - swipe up / down: next / previous, going round the list
  //  - Auto on: the next video of the list follows; Auto off: the same video repeats
  // ===========================================================================
  var yt = $('yt'), stage = $('stage'), slide = $('slide'), flash = $('flash'), trk = $('trk');
  var pipWindow = null, pipToggle = null, pipTitle = null;
  var HINT = 'Swipe up for next • Double-tap left or right to skip';
  var P = {
    queue: [], index: 0, list: [], playlist: '', id: '', title: '',
    playing: false, wantsPlay: false, started: false, t: 0, dur: 0, clockAt: 0, remoteAt: 0, resumeAt: 0,
    ready: false, token: 0, recorded: 0, lastSave: 0, rec: [], recFor: '',
    dragging: false, busy: false, fill: false, tab: 'playlist', lastTap: 0,
    hideTimer: 0, startTimer: 0, endTimer: 0, scrollY: 0
  };

  function cmd(func, args) {
    try { yt.contentWindow.postMessage(JSON.stringify({ event: 'command', func: func, args: args || [] }), 'https://www.youtube.com'); } catch (e) {}
  }
  // Subtitles are always off. YouTube switches them on by itself, again for every video.
  var lastCaptionsOff = 0;
  function captionsOff() {
    lastCaptionsOff = Date.now();
    cmd('setOption', ['captions', 'track', {}]);
    cmd('unloadModule', ['captions']); cmd('unloadModule', ['cc']);
  }
  function embedUrl(id, start, list) {
    var q = 'autoplay=1&controls=0&playsinline=1&rel=0&modestbranding=1&iv_load_policy=3&disablekb=1&fs=0&enablejsapi=1';
    // The player's language is the video's own, so YouTube does not translate its title.
    if (id) q += '&hl=' + (/[\u0600-\u06FF]/.test((titles[id] || {}).t || '') ? 'ar' : 'en');
    try { if (/^https?:/.test(location.href)) q += '&origin=' + encodeURIComponent(location.origin); } catch (e) {}
    if (start > 1) q += '&start=' + Math.floor(start);
    return list ? 'https://www.youtube.com/embed/videoseries?list=' + encodeURIComponent(list) + '&' + q
      : 'https://www.youtube.com/embed/' + id + '?' + q;
  }
  // A new frame per player. Pointing an existing frame at a new address adds an entry to the
  // browser's history, and the back gesture would then only undo that entry.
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
    [0, 350, 800, 1400, 2200].forEach(function (d) {
      setTimeout(function () {
        if (token !== P.token || stage.hidden) return;
        try { yt.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 1, channel: 'widget' }), 'https://www.youtube.com'); } catch (e) {}
        ['onStateChange', 'onError', 'onAutoplayBlocked'].forEach(function (n) { cmd('addEventListener', [n]); });
        if (P.wantsPlay && !P.started) setTimeout(function () { if (token === P.token && P.wantsPlay && !P.started) cmd('playVideo'); }, 120);
      }, d);
    });
  }

  function setStatus(mode, code) {
    var box = $('playerStatus'), text = $('playerStatusText'), open = $('playerOpenYoutube');
    if (!mode) { box.hidden = true; open.hidden = true; return; }
    box.hidden = false;
    box.querySelector('.load-spinner').hidden = mode !== 'loading';
    if (mode === 'loading') text.textContent = 'Loading video…';
    else if (code === 101 || code === 150) text.textContent = 'This video cannot be played inside an embedded player.';
    else if (code === 100) text.textContent = 'This video may be private, removed, or unavailable.';
    else if (code === 153) text.textContent = 'YouTube did not receive this site’s Referer identity (error 153).';
    else if (code === 5) text.textContent = 'YouTube could not play this video in the current HTML5 player (error 5).';
    else text.textContent = code ? 'YouTube playback error code: ' + code + '.' : 'YouTube could not play this video. Try another video.';
    open.href = 'https://www.youtube.com/watch?v=' + encodeURIComponent(P.id);
    open.hidden = mode === 'loading' || !P.id;
  }
  function playButton() {
    var b = $('b-toggle');
    b.setAttribute('aria-label', P.playing ? 'Pause' : 'Play');
    icon(b, P.playing ? 'pause' : 'play');
    updatePipControls();
    try { if (navigator.mediaSession) navigator.mediaSession.playbackState = P.playing ? 'playing' : 'paused'; } catch (e) {}
  }
  function updatePipTitle() {
    if (!pipTitle) return;
    var known = titles[P.id] || {};
    pipTitle.textContent = P.title || known.t || 'MTube';
  }
  function updatePipControls() {
    if (pipToggle) pipToggle.textContent = P.playing ? 'Pause' : 'Play';
    updatePipTitle();
  }
  function registerMediaSession() {
    var ms = navigator.mediaSession;
    if (!ms) return;
    try {
      if (typeof window.MediaMetadata === 'function') {
        ms.metadata = new window.MediaMetadata({
          title: P.title || (titles[P.id] || {}).t || 'MTube',
          artist: (titles[P.id] || {}).a || 'MTube',
          artwork: P.id ? [{ src: thumb(P.id), sizes: '320x180', type: 'image/jpeg' }] : []
        });
      }
    } catch (e) {}
    var actions = {
      play: function () { P.wantsPlay = true; P.playing = true; cmd('playVideo'); playButton(); },
      pause: function () { P.wantsPlay = false; P.playing = false; cmd('pauseVideo'); playButton(); },
      nexttrack: function () { step(1); },
      previoustrack: function () { step(-1); },
      seekbackward: function (d) { cmd('seekTo', [Math.max(0, P.t - ((d && d.seekOffset) || 10)), true]); },
      seekforward: function (d) { cmd('seekTo', [Math.min(P.dur || Infinity, P.t + ((d && d.seekOffset) || 10)), true]); },
      seekto: function (d) { if (d && typeof d.seekTime === 'number') cmd('seekTo', [Math.max(0, d.seekTime), true]); }
    };
    Object.keys(actions).forEach(function (name) {
      try { ms.setActionHandler(name, actions[name]); } catch (e) {}
    });
    try { ms.playbackState = P.playing ? 'playing' : 'paused'; } catch (e) {}
  }
  function clearMediaSession() {
    var ms = navigator.mediaSession;
    if (!ms) return;
    ['play','pause','nexttrack','previoustrack','seekbackward','seekforward','seekto'].forEach(function (name) {
      try { ms.setActionHandler(name, null); } catch (e) {}
    });
    try { ms.metadata = null; ms.playbackState = 'none'; } catch (e) {}
  }
  function showFloatingFallback() {
    var link = $('playerOpenYoutube');
    link.href = 'https://www.youtube.com/watch?v=' + encodeURIComponent(P.id);
    link.textContent = 'Open on YouTube for its floating/background player';
    link.hidden = false;
    $('playerStatusText').textContent = 'This browser cannot create a floating window from MTube.';
    $('playerStatus').hidden = false;
    $('playerStatus').querySelector('.load-spinner').hidden = true;
    hint('Use the YouTube link for this browser.', 5000);
  }
  function restoreFloatingPlayer(w) {
    if (!w || pipWindow !== w) return;
    try { w.removeEventListener('message', handlePlayerMessage); } catch (e) {}
    if (slide.parentNode !== stage) stage.insertBefore(slide, stage.firstChild);
    slide.classList.remove('pip-window');
    stage.classList.remove('pip-active');
    pipWindow = null; pipToggle = null; pipTitle = null;
    updateModeButtons();
  }
  function closeFloatingPlayer() {
    var w = pipWindow;
    if (!w) return;
    restoreFloatingPlayer(w);
    try { w.close(); } catch (e) {}
  }
  async function openFloatingPlayer() {
    if (stage.hidden || !P.id) return;
    if (pipWindow && !pipWindow.closed) { try { pipWindow.focus(); } catch (e) {} return; }
    var api = window.documentPictureInPicture;
    if (!api || typeof api.requestWindow !== 'function') { showFloatingFallback(); return; }
    var w;
    try {
      w = await api.requestWindow({ width: 480, height: 320, preferInitialWindowPlacement: true });
    } catch (e) {
      showFloatingFallback();
      return;
    }
    pipWindow = w;
    var d = w.document;
    d.title = P.title || (titles[P.id] || {}).t || 'MTube';
    d.body.className = 'mtube-pip-document';
    var sheet = d.createElement('link');
    sheet.rel = 'stylesheet';
    sheet.href = new URL('./style.css?v=89', location.href).href;
    var sheetReady = new Promise(function (resolve) {
      sheet.onload = resolve; sheet.onerror = resolve;
    });
    d.head.appendChild(sheet);
    await Promise.race([sheetReady, new Promise(function (resolve) { setTimeout(resolve, 1200); })]);

    var bar = d.createElement('div');
    bar.id = 'pipBar';
    pipTitle = d.createElement('span');
    pipTitle.id = 'pipTitle';
    pipToggle = d.createElement('button');
    pipToggle.id = 'pipPlay';
    pipToggle.type = 'button';
    pipToggle.addEventListener('click', toggle);
    var back = d.createElement('button');
    back.id = 'pipReturn';
    back.type = 'button';
    back.textContent = 'Back to MTube';
    back.addEventListener('click', closeFloatingPlayer);
    bar.appendChild(pipTitle);
    bar.appendChild(pipToggle);
    bar.appendChild(back);

    slide.classList.add('pip-window');
    d.body.appendChild(slide);
    d.body.appendChild(bar);
    stage.classList.add('pip-active');
    closeList();
    w.addEventListener('message', handlePlayerMessage);
    w.addEventListener('pagehide', function () { restoreFloatingPlayer(w); }, { once: true });
    updatePipControls();
    registerMediaSession();
    try { w.focus(); } catch (e) {}
  }
  function paint(t) {
    var d = P.dur;
    $('pf').style.transform = 'scaleX(' + (d > 0 ? Math.max(0, Math.min(1, t / d)) : 0) + ')';
    $('tmCurrent').textContent = fmt(t);
    $('tmDuration').textContent = fmt(d);
  }
  function hint(t, ms) { var h = $('hint'); h.textContent = t; h.style.opacity = 1; clearTimeout(hint.t); hint.t = setTimeout(function () { h.style.opacity = 0; }, ms || 2600); }

  // ---- Opening and closing
  // opts.keepList: "My list" stays as it is (a recommended video was chosen).
  // opts.resumeAt: second to continue from (a video of "Recently watched").
  function openPlayer(items, opts) {
    opts = opts || {};
    items = (items || []).filter(function (v) { return v && validId(v.id); });
    if (!items.length) return;
    learn(items);
    if (stage.hidden) P.scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    closeFloatingPlayer();
    flushProgress();
    P.queue = items; P.index = 0; P.playlist = '';
    if (!opts.keepList || !P.list.length) P.list = items.slice();
    showStage();
    loadVideo(items[0], opts.resumeAt || 0, true);
  }
  function openPlaylist(list) {
    if (stage.hidden) P.scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    closeFloatingPlayer();
    flushProgress();
    P.queue = []; P.list = []; P.index = -1; P.playlist = list;
    showStage();
    resetVideo('', 0);
    var token = ++P.token;
    P.ready = false;
    newFrame(embedUrl('', 0, list), function () { if (token === P.token) { P.ready = true; listen(token); } });
    armStartTimer(token);
  }
  function showStage() {
    $('setup').hidden = true; stage.hidden = false;
    stage.classList.remove('controls-hidden', 'pip-active');
    updateModeButtons(); updateAutoplay();
    hint(HINT, 3500);
  }
  function resetVideo(v, start) {
    clearTimeout(P.endTimer); stopKeeping(); P.target = null; P.state = -1;
    P.id = v ? v.id : ''; P.title = ''; P.t = start || 0; P.dur = (v && v.seconds) || (titles[P.id] || {}).l || 0;
    P.started = false; P.playing = false; P.wantsPlay = true; P.rec = []; P.recFor = ''; P.clockAt = 0;
    paint(P.t); playButton(); setStatus('loading'); hideSeekPreview();
  }
  // The first video gets a new embedded player; the next ones load into the same player,
  // which is faster and keeps the permission to play with sound.
  function loadVideo(v, start, fresh) {
    resetVideo(v, start);
    if (P.ready && !fresh) cmd('loadVideoById', [{ videoId: v.id, startSeconds: start || 0 }]);
    var token = ++P.token;
    if (!P.ready || fresh) {
      P.ready = false;
      newFrame(embedUrl(v.id, start, ''), function () { if (token === P.token) { P.ready = true; listen(token); } });
    }
    armStartTimer(token);
    videoChanged();
  }
  function armStartTimer(token) {
    clearTimeout(P.startTimer);
    P.startTimer = setTimeout(function () {
      if (token !== P.token || P.started || stage.hidden) return;
      P.wantsPlay = false; P.playing = false; setStatus(''); playButton(); // the round button starts it
    }, 14000);
  }
  function videoChanged() {
    var id = P.id;
    if (!id) return;
    registerMediaSession();
    updatePipTitle();
    if ($('list').classList.contains('open')) renderList();
    loadPictures(id);
    related(id).then(function (d) {
      learn(d.items);
      if (P.id !== id) return;
      P.rec = d.items; P.recFor = id;
      if ($('list').classList.contains('open') && P.tab === 'recommendations') renderList();
    }, function () {});
  }
  function closePlayer() {
    if (stage.hidden) return;
    closeFloatingPlayer();
    clearMediaSession();
    flushProgress();
    P.token++; P.ready = false; P.id = ''; P.playing = false; P.started = false; P.wantsPlay = false; P.dragging = false;
    clearTimeout(P.startTimer); clearTimeout(P.hideTimer); clearTimeout(P.endTimer); stopKeeping();
    newFrame('');
    stage.hidden = true; stage.classList.remove('controls-hidden', 'scrubbing'); $('setup').hidden = false;
    setStatus(''); closeList(); hideSeekPreview();
    land(false, true); setZoom(false);
    drawHistory();
    window.scrollTo(0, P.scrollY || 0);
    // "For you" counts what you just watched. Near the top it changes at once; further
    // down your place is kept and it changes when you come back up.
    if (P.watchedNew) {
      P.watchedNew = false;
      if (P.scrollY < 1400 || !$('resultsWrap').hidden) buildFeed(false, true); else feed.stale = true;
    }
  }
  function flushProgress() { if (P.id && P.started && P.t > 0) saveProgress(P.id, P.t, P.dur); }

  // ---- Next and previous
  function step(dir) {
    if (P.playlist) { cmd(dir > 0 ? 'nextVideo' : 'previousVideo'); return; }
    var n = P.queue.length; if (!n) return;
    flushProgress();
    P.index = (P.index + dir + n) % n;
    loadVideo(P.queue[P.index], 0, false);
  }
  function go(dir) {
    if (P.busy) return; P.busy = true;
    slide.style.transition = 'transform .2s ease,opacity .2s ease';
    slide.style.transform = 'translateY(' + (dir > 0 ? -18 : 18) + '%)'; slide.style.opacity = '0';
    setTimeout(function () {
      if (!stage.hidden) step(dir);
      slide.style.transition = 'none';
      slide.style.transform = 'translateY(' + (dir > 0 ? 18 : -18) + '%)';
      void slide.offsetWidth;
      slide.style.transition = 'transform .22s ease,opacity .22s ease';
      slide.style.transform = 'translateY(0)'; slide.style.opacity = '1';
      revealControls();
      setTimeout(function () { P.busy = false; }, 230);
    }, 200);
  }

  function toggle() {
    stopKeeping();
    if (P.playing) { P.playing = false; P.wantsPlay = false; cmd('pauseVideo'); icon(flash, 'pause'); }
    else { P.playing = true; P.wantsPlay = true; if (!P.started) setStatus('loading'); cmd('playVideo'); icon(flash, 'play'); }
    playButton();
    if (P.playing) revealControls(); else keepControls();
    flash.classList.add('show'); setTimeout(function () { flash.classList.remove('show'); }, 450);
  }
  function seek(t, wasHeld) {
    t = Math.max(0, +t || 0);
    if (P.dur) t = Math.min(t, Math.max(0, P.dur - 0.25));
    cmd('seekTo', [t, true]); P.t = t; P.clockAt = P.remoteAt = Date.now(); paint(t);
    P.target = { t: t, until: Date.now() + 1800 };
    if (P.playing && P.started) keepPlaying(wasHeld === true);
  }
  // After a jump the video goes on by itself. Phones often drop the first "play" while the
  // player is still loading the new place, so it is repeated until the player really plays.
  var keep = { token: -1, timers: [], saw: 0 };
  function stopKeeping() { keep.token = -1; keep.timers.forEach(clearTimeout); keep.timers = []; }
  function keepPlaying(wasHeld) {
    stopKeeping();
    keep.token = P.token; keep.saw = 0; P.state = 0;
    cmd('playVideo');
    keep.timers = [150, 400, 800, 1400, 2200, 3200, 4500].map(function (ms) {
      return setTimeout(function () {
        if (keep.token !== P.token || P.dragging || stage.hidden || P.state === 1) return;
        var stuck = keep.saw === 2 || (wasHeld && keep.saw !== 3); // still paused, no sign that it is loading
        if (ms === 3200 && stuck && !P.playlist) cmd('loadVideoById', [{ videoId: P.id, startSeconds: P.t }]);
        else if (ms < 4500) cmd('playVideo');
        else { stopKeeping(); if (stuck) { P.playing = false; keepControls(); playButton(); } }
      }, ms);
    });
  }

  // ---- Messages from the YouTube player
  function handlePlayerMessage(e) {
    if (e.source !== yt.contentWindow || e.origin !== 'https://www.youtube.com' || stage.hidden) return;
    var d; try { d = JSON.parse(e.data); } catch (x) { return; }
    if (!d || typeof d !== 'object') return;
    if (d.event === 'apiInfoDelivery') {
      var cc = d.info && d.info.captions;
      if (cc && cc.track && cc.track.languageCode && Date.now() - lastCaptionsOff > 400) captionsOff();
      return;
    }
    if (d.event === 'onAutoplayBlocked') { clearTimeout(P.startTimer); P.wantsPlay = false; P.playing = false; setStatus(''); playButton(); return; }
    if (d.event === 'onError') {
      var code = Number(d.info && typeof d.info === 'object' ? (d.info.errorCode || d.info.code) : d.info);
      clearTimeout(P.startTimer); P.wantsPlay = false; P.playing = false;
      setStatus('error', code); playButton();
      return;
    }
    var info = d.info && typeof d.info === 'object' ? d.info : {};
    var state = d.event === 'onStateChange' ? d.info : info.playerState;
    var vd = info.videoData;
    if (vd && validId(vd.video_id) && vd.video_id !== P.id) {
      if (!P.playlist) return; // a late message of the previous video
      flushProgress();
      resetVideo({ id: vd.video_id }, 0); P.token++; P.wantsPlay = true;
      P.title = vd.title || '';
      videoChanged();
    }
    if (vd && vd.title) { P.title = vd.title; updatePipTitle(); registerMediaSession(); }
    if (P.playlist && Array.isArray(info.playlist) && info.playlist.length) {
      var idsNow = info.playlist.filter(validId);
      if (idsNow.length !== P.list.length || idsNow[0] !== P.list[0].id) {
        P.queue = idsNow.map(function (id) { var k = titles[id] || {}; return { id: id, title: k.t, author: k.a, seconds: k.l }; });
        P.list = P.queue.slice();
        if ($('list').classList.contains('open')) renderList();
      }
      if (typeof info.playlistIndex === 'number') P.index = info.playlistIndex;
    }
    if (typeof info.duration === 'number' && info.duration > 0) { P.dur = info.duration; if (!P.dragging) paint(P.t); }
    // Just after a jump the player still reports the old place for a moment.
    var stale = P.target && Date.now() < P.target.until && Math.abs(info.currentTime - P.target.t) > 4;
    if (typeof info.currentTime === 'number' && info.currentTime >= 0 && !P.dragging && !stale) {
      P.t = info.currentTime; P.clockAt = P.remoteAt = Date.now(); paint(P.t);
      if (keep.token === P.token && P.target && P.t - P.target.t > 0.5 && P.t - P.target.t < 4) { P.state = 1; stopKeeping(); } // it moves: it plays
      if (P.started && P.t > 0 && Date.now() - P.lastSave > 10000) { P.lastSave = Date.now(); saveProgress(P.id, P.t, P.dur); }
    }
    if (typeof state !== 'number' || P.dragging) return; // a drag pauses the video and resumes it
    P.state = keep.saw = state;
    if (state === 1) {
      stopKeeping();
      clearTimeout(P.startTimer); setStatus('');
      P.playing = true; P.wantsPlay = false; P.started = true;
      captionsOff();
      if (P.recorded !== P.token) {
        P.recorded = P.token; P.watchedNew = true;
        var known = titles[P.id] || {};
        recordWatch(P.id, { t: known.t || P.title, a: known.a, l: P.dur || known.l, p: Math.floor(P.t) });
        cmd('getDuration');
        if (stage.classList.contains('aud')) cmd('setPlaybackQuality', ['tiny']);
      }
      revealControls();
    } else if (state === 2 && keep.token === P.token) {
      return; // the pause of the drag, reported late: the video is about to go on
    } else if (state === 2) {
      P.playing = false; keepControls();
      if (!P.started && P.wantsPlay) setStatus('');
    } else if (state === 0) {
      P.playing = false; keepControls();
      if (P.started) videoEnded();
    }
    playButton();
  }
  window.addEventListener('message', handlePlayerMessage);
  function videoEnded() {
    flushProgress();
    var token = P.token;
    clearTimeout(P.endTimer);
    if (!settings.autoplay || (!P.playlist && P.queue.length < 2)) { cmd('seekTo', [0, true]); cmd('playVideo'); return; }
    if (P.playlist) return; // YouTube goes on with its playlist
    P.endTimer = setTimeout(function () { if (token === P.token && !P.playing && !stage.hidden) go(1); }, 320);
  }
  // Smooth clock between the player's reports
  setInterval(function () {
    if (stage.hidden || !P.playing || P.dragging || !P.dur || !P.started) return;
    var now = Date.now(), dt = (now - (P.clockAt || now)) / 1000;
    P.clockAt = now;
    if (now - P.remoteAt > 1800 && dt > 0 && dt < 2) { P.t = Math.min(P.dur, P.t + dt); paint(P.t); }
    if (now - P.remoteAt > 1000) cmd('getCurrentTime');
  }, 500);

  // ---- Showing and hiding the buttons
  function keepControls() { clearTimeout(P.hideTimer); stage.classList.remove('controls-hidden'); }
  function scheduleHide() {
    clearTimeout(P.hideTimer);
    if (stage.hidden || !P.playing || $('list').classList.contains('open')) return;
    P.hideTimer = setTimeout(function () {
      if (stage.hidden || !P.playing || $('list').classList.contains('open')) return;
      if (P.dragging) { scheduleHide(); return; }
      stage.classList.add('controls-hidden');
    }, 2800);
  }
  function revealControls() { if (stage.hidden) return; stage.classList.remove('controls-hidden'); scheduleHide(); }

  // ---- Touch
  function rot() { return stage.classList.contains('land') && window.innerHeight > window.innerWidth; }
  function tap(x) {
    var wasHidden = stage.classList.contains('controls-hidden');
    var now = Date.now(), w = rot() ? window.innerHeight : window.innerWidth, side = x < w / 3 ? -1 : (x > w * 2 / 3 ? 1 : 0);
    if (side && P.lastTap && now - P.lastTap < 320) {
      P.lastTap = 0; seek(P.t + side * 10);
      flash.textContent = side > 0 ? '+10' : '−10';
      flash.classList.add('show'); setTimeout(function () { flash.classList.remove('show'); }, 450);
      if (!wasHidden) scheduleHide();
      return;
    }
    P.lastTap = side ? now : 0;
    if (wasHidden) { revealControls(); return; }
    clearTimeout(P.hideTimer); stage.classList.add('controls-hidden');
  }
  (function () {
    var t = $('touch'), start = null;
    t.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.pointerType !== 'mouse' && e.cancelable) e.preventDefault();
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, at: Date.now() };
      try { t.setPointerCapture(e.pointerId); } catch (x) {}
    }, { passive: false });
    t.addEventListener('pointerup', function (e) {
      var g = start; if (!g || g.id !== e.pointerId) return; start = null;
      var dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (rot()) { var tx = dx; dx = dy; dy = -tx; }
      if (Math.abs(dy) > 50 && Math.abs(dy) > Math.abs(dx)) go(dy < 0 ? 1 : -1);
      else if (Math.abs(dy) < 12 && Math.abs(dx) < 12 && Date.now() - g.at < 500) tap(rot() ? e.clientY : e.clientX);
    });
    t.addEventListener('pointercancel', function () { start = null; });
  })();
  // While the player is open a long press is a player gesture, never text selection.
  ['selectstart', 'contextmenu', 'dragstart'].forEach(function (n) {
    document.addEventListener(n, function (e) { if (!stage.hidden && e.cancelable) e.preventDefault(); }, true);
  });
  document.addEventListener('selectionchange', function () {
    if (stage.hidden) return;
    var s = window.getSelection(); if (s && s.rangeCount) s.removeAllRanges();
  });

  // ---- Timeline. The small picture is YouTube's own picture of that very second and is
  // shown only when YouTube gives it: a picture of another place would mislead. While you
  // hold the timeline the video itself waits at the exact second, and goes on when you let go.
  var pics = { id: '', sheet: null }, picsCache = Object.create(null), sheets = Object.create(null);
  function sheetImage(url) {
    var im = sheets[url];
    if (!im) {
      im = sheets[url] = new Image();
      im.onload = function () { if (lastRatio >= 0) showSeekPreview(lastRatio); };
      im.src = url;
    }
    return im.complete && im.naturalWidth ? im : null;
  }
  function loadPictures(id) {
    pics = { id: id, sheet: null };
    picsCache[id] = picsCache[id] || api('/api/frames/' + id, 10000);
    picsCache[id].then(function (d) {
      if (!d.sheets || !d.sheets.length) delete picsCache[id]; // asked again next time
      if (P.id !== id) return;
      var s = (d.sheets || []).slice().sort(function (a, b) { return a.width - b.width; })[0];
      if (!s) return;
      pics.sheet = s;
      for (var i = 0; i < Math.min(6, Math.ceil(s.count / (s.cols * s.rows))); i++) sheetImage(s.url.replace('$M', String(i)));
      if (lastRatio >= 0) showSeekPreview(lastRatio);
    }, function () { delete picsCache[id]; });
  }
  function drawPicture(t) {
    var box = $('seekThumb'), s = pics.id === P.id ? pics.sheet : null;
    if (!s) return false;
    var i = Math.round(s.interval > 0 ? t * 1000 / s.interval : t / P.dur * (s.count - 1));
    i = Math.max(0, Math.min(s.count - 1, i));
    var per = s.cols * s.rows, im = sheetImage(s.url.replace('$M', String(Math.floor(i / per)))), k = i % per;
    if (!im) return false;
    // The last sheet can hold fewer rows, so its real size counts, not the usual one.
    var W = 160, H = Math.round(W * s.height / s.width), z = W / s.width;
    box.style.width = W + 'px'; box.style.height = H + 'px';
    box.style.backgroundImage = 'url("' + im.src + '")';
    box.style.backgroundSize = (im.naturalWidth * z) + 'px ' + (im.naturalHeight * z) + 'px';
    box.style.backgroundPosition = (-(k % s.cols) * W) + 'px ' + (-Math.floor(k / s.cols) * s.height * z) + 'px';
    return true;
  }
  var lastRatio = -1, scrub = { at: 0, timer: 0, want: 0, resume: false, hold: 0, held: false };
  function trackRatio(e) {
    var r = trk.getBoundingClientRect();
    return Math.max(0, Math.min(1, rot() ? (e.clientY - r.top) / Math.max(1, r.height) : (e.clientX - r.left) / Math.max(1, r.width)));
  }
  function showSeekPreview(ratio) {
    if (!P.dur) return;
    lastRatio = ratio;
    var box = $('seekPreview');
    box.style.display = 'flex';
    box.classList.toggle('no-thumb', !drawPicture(ratio * P.dur));
    $('previewTime').textContent = fmt(ratio * P.dur);
    var half = Math.min(box.offsetWidth / 2, Math.max(24, trk.clientWidth / 2));
    box.style.left = Math.max(half, Math.min(trk.clientWidth - half, ratio * trk.clientWidth)) + 'px';
  }
  function hideSeekPreview() { $('seekPreview').style.display = 'none'; lastRatio = -1; }
  function scrubTo(t) {
    scrub.want = Math.max(0, Math.min(t, Math.max(0, P.dur - 1)));
    if (scrub.timer) return;
    scrub.timer = setTimeout(function () {
      scrub.timer = 0;
      if (P.dragging) { scrub.at = Date.now(); cmd('seekTo', [scrub.want, true]); }
    }, Math.max(0, 220 - (Date.now() - scrub.at)));
  }
  function moveDrag(e) { var r = trackRatio(e); P.t = r * P.dur; paint(P.t); showSeekPreview(r); if (scrub.held) scrubTo(P.t); }
  // Holding or sliding stops the video; a quick tap on the timeline only jumps.
  function holdVideo() {
    clearTimeout(scrub.hold);
    if (scrub.held || !P.dragging) return;
    scrub.held = true;
    if (scrub.resume) cmd('pauseVideo');
    scrubTo(P.t);
  }
  // The video starts from the place that was on screen, not from where the finger slipped to
  // while lifting: on a long video one pixel is half a minute.
  function stopDrag() {
    if (!P.dragging) return;
    P.dragging = false; clearTimeout(scrub.timer); scrub.timer = 0; clearTimeout(scrub.hold);
    trk.classList.remove('dragging'); stage.classList.remove('scrubbing'); hideSeekPreview();
    P.playing = scrub.resume;
    seek(P.t, scrub.held);
    playButton(); scheduleHide();
  }
  trk.addEventListener('pointerdown', function (e) {
    e.preventDefault();
    if (!P.dur) return;
    scrub.resume = P.playing; scrub.at = 0; scrub.held = false; scrub.x = e.clientX; scrub.y = e.clientY;
    stopKeeping();
    P.dragging = true; trk.classList.add('dragging'); stage.classList.add('scrubbing'); keepControls();
    try { trk.setPointerCapture(e.pointerId); } catch (x) {}
    moveDrag(e);
    clearTimeout(scrub.hold); scrub.hold = setTimeout(holdVideo, 180);
  }, { passive: false });
  trk.addEventListener('pointerenter', function (e) { if (e.pointerType === 'mouse') showSeekPreview(trackRatio(e)); });
  trk.addEventListener('pointermove', function (e) {
    if (P.dragging) {
      if (!scrub.held && Math.abs(e.clientX - scrub.x) + Math.abs(e.clientY - scrub.y) < 3) return;
      moveDrag(e); holdVideo();
    } else if (e.pointerType === 'mouse') showSeekPreview(trackRatio(e));
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (n) { trk.addEventListener(n, stopDrag); });
  // iPhone counts lifting the finger as the person's own action only here; play needs that.
  trk.addEventListener('touchend', function () { stopDrag(); if (keep.token === P.token) cmd('playVideo'); });
  trk.addEventListener('pointerleave', function () { if (!P.dragging) hideSeekPreview(); });

  // ---- Buttons
  function fullscreen(on) {
    try {
      var d = document, root = d.documentElement;
      if (on && !d.fullscreenElement && root.requestFullscreen) return root.requestFullscreen({ navigationUI: 'hide' }).catch(function () {});
      if (!on && d.fullscreenElement && d.exitFullscreen) d.exitFullscreen().catch(function () {});
    } catch (e) {}
    return null;
  }
  function land(on, silent) {
    var was = stage.classList.contains('land');
    if (typeof on !== 'boolean') on = !was;
    if (was === on) return;
    stage.classList.toggle('land', on); updateModeButtons();
    if (on) {
      var lock = function () { try { var r = screen.orientation.lock('landscape'); if (r && r.catch) r.catch(function () {}); } catch (e) {} };
      var r = fullscreen(true); if (r && r.then) r.then(lock, lock); else lock();
      setTimeout(function () { if (rot()) hint('Turn your phone sideways'); }, 400);
    } else {
      fullscreen(false); try { screen.orientation.unlock(); } catch (e) {}
      if (!silent) hint('Back to normal');
    }
  }
  function setZoom(on) { P.fill = !!on; slide.className = P.fill ? 'fill' : 'fit'; updateModeButtons(); }
  function updateModeButtons() {
    var z = $('b-zoom'), r = $('b-rotate'), rotated = stage.classList.contains('land');
    var zl = P.fill ? 'Return to normal video size' : 'Shorts-style zoom', rl = rotated ? 'Return to normal orientation' : 'Rotate screen to landscape';
    z.classList.toggle('on', P.fill); z.setAttribute('aria-pressed', P.fill ? 'true' : 'false'); z.setAttribute('aria-label', zl); z.title = zl;
    r.classList.toggle('on', rotated); r.setAttribute('aria-pressed', rotated ? 'true' : 'false'); r.setAttribute('aria-label', rl); r.title = rl;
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
    var rows = $('rows'), recs = P.tab === 'recommendations', id = P.id; rows.textContent = '';
    if (recs && !id) { rows.appendChild(el('p', 'list-message', 'Play a video first to see recommendations.')); return; }
    if (recs && P.recFor !== id) {
      rows.appendChild(el('p', 'list-message', 'Loading recommendations for this video…'));
      related(id).then(function (d) { if (P.id === id) { P.rec = d.items; P.recFor = id; if (P.tab === 'recommendations') renderList(); } },
        function () { if (P.id === id && P.tab === 'recommendations') { rows.textContent = ''; rows.appendChild(el('p', 'list-message', 'Could not load recommendations right now.')); } });
      return;
    }
    var items = recs ? P.rec : P.list;
    if (!items.length) { rows.appendChild(el('p', 'list-message', recs ? 'No recommendations found for this video.' : 'The list has not arrived yet. Let the video play a moment, then open it again.')); return; }
    items.forEach(function (v, i) {
      var known = titles[v.id] || {};
      var r = el('div', 'row' + (recs ? ' rec-row' : '') + (!recs && v.id === id ? ' cur' : ''));
      r.appendChild(el('i', '', String(i + 1)));
      var im = el('img'); im.loading = 'lazy'; im.decoding = 'async'; im.alt = ''; im.src = thumb(v.id); r.appendChild(im);
      if (recs) {
        var copy = el('span', 'rec-copy');
        copy.appendChild(el('span', 'rec-title', v.title || 'Video'));
        copy.appendChild(el('small', 'rec-meta', [v.author, viewsText(v.views), v.published].filter(Boolean).join(' • ')));
        r.appendChild(copy);
      } else r.appendChild(el('span', '', v.title || known.t || 'Video ' + (i + 1)));
      r.addEventListener('click', function () {
        closeList();
        if (recs) { openPlayer([v], { keepList: true }); return; }
        if (P.playlist) { cmd('playVideoAt', [i]); return; }
        flushProgress(); P.queue = P.list.slice(); P.index = i; loadVideo(P.queue[i], 0, false);
      });
      rows.appendChild(r);
    });
  }

  // ===========================================================================
  // Wiring
  // ===========================================================================
  $('ui').addEventListener('click', function (e) { if (e.target.closest('button') && !e.target.closest('#b-back')) revealControls(); });
  $('controlsDock').addEventListener('click', function (e) {
    if (e.target.closest('button')) revealControls();
    else if (!e.target.closest('#trk')) tap(rot() ? e.clientY : e.clientX);
  });
  $('b-toggle').addEventListener('click', toggle);
  $('b-back').addEventListener('click', closePlayer);
  $('b-rotate').addEventListener('click', function () { land(); });
  $('b-zoom').addEventListener('click', function () { setZoom(!P.fill); });
  function setAudioOnly(on) { stage.classList.toggle('aud', on); $('b-aud').classList.toggle('on', on); ls('aud', on ? '1' : '0'); if (on) cmd('setPlaybackQuality', ['tiny']); }
  $('b-aud').addEventListener('click', function () { setAudioOnly(!stage.classList.contains('aud')); });
  $('b-pip').addEventListener('click', openFloatingPlayer);
  $('b-autoplay').addEventListener('click', function () {
    settings.autoplay = !settings.autoplay; ls('autoplay', settings.autoplay ? '1' : '0');
    updateAutoplay(); hint(settings.autoplay ? 'Autoplay on' : 'Autoplay off');
  });
  $('b-list').addEventListener('click', function () {
    $('list').classList.add('open'); setTab('playlist');
    var c = $('rows').querySelector('.cur'); if (c) c.scrollIntoView({ block: 'center' });
  });
  $('lclose').addEventListener('click', function () { closeList(); scheduleHide(); });
  $('tabPlaylist').addEventListener('click', function () { setTab('playlist'); });
  $('tabRecommendations').addEventListener('click', function () { setTab('recommendations'); });
  document.addEventListener('visibilitychange', function () { if (document.hidden) flushProgress(); });
  window.addEventListener('pagehide', flushProgress);

  // Search box
  var input = $('searchInput');
  input.addEventListener('input', function () { if (!input.value.trim()) showResults(false); loadSuggestions(input.value); });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); activeChip = 'search'; search(input.value); }
    else if (e.key === 'Escape') hideSuggestions();
  });
  document.addEventListener('click', function (e) { if (!$('searchArea').contains(e.target)) hideSuggestions(); });
  $('searchBtn').addEventListener('click', function () { if (linkMode) playLink($('url').value); else { activeChip = 'search'; search(input.value); } });
  $('url').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); playLink($('url').value); }
    else if (e.key === 'Escape') $('err').textContent = '';
  });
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
  $('feedRefresh').addEventListener('click', function () { drawHistory(); buildFeed(true); });
  $('historyToggle').addEventListener('click', function () { historyExpanded = !historyExpanded; drawHistory(); });
  $('histClear').addEventListener('click', function () {
    if (!confirm('Clear your watch history on this device?')) return;
    historyExpanded = false;
    ls('hist', null); ls('feedShown', null);
    drawHistory(); buildFeed(true);
  });

  // Privacy menu
  function updatePrivacyButtons() {
    var p = $('privacyToggle'), z = $('personalizeToggle');
    p.textContent = 'Private mode: ' + (settings.privacy ? 'On' : 'Off'); p.setAttribute('aria-pressed', settings.privacy ? 'true' : 'false');
    z.textContent = 'Personalized feed: ' + (settings.personalize ? 'On' : 'Off'); z.setAttribute('aria-pressed', settings.personalize ? 'true' : 'false');
  }
  function setPrivacyMenu(open) { $('privacyMenu').hidden = !open; $('privacyMenuButton').setAttribute('aria-expanded', open ? 'true' : 'false'); }
  $('privacyMenuButton').addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); setPrivacyMenu($('privacyMenu').hidden); });
  document.addEventListener('click', function (e) { if (!$('homeTools').contains(e.target)) setPrivacyMenu(false); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('privacyMenu').hidden) { setPrivacyMenu(false); $('privacyMenuButton').focus(); } });
  $('privacyToggle').addEventListener('click', function () {
    settings.privacy = !settings.privacy; ls('privacyMode', settings.privacy ? '1' : '0');
    updatePrivacyButtons(); drawHistory(); buildFeed(true);
  });
  $('personalizeToggle').addEventListener('click', function () {
    settings.personalize = !settings.personalize; ls('personalize', settings.personalize ? '1' : '0');
    updatePrivacyButtons(); buildFeed(true);
  });

  // Start
  (function purgeOld() { var h = getHist(), raw = lsJson('hist', []); if (Array.isArray(raw) && raw.length !== h.length) saveHist(h); })();
  ['bgAudio', 'fill'].forEach(function (k) { ls(k, null); });
  setZoom(false);
  if (ls('aud') === '1') setAudioOnly(true);
  setLinkMode(false);
  renderChips(); updatePrivacyButtons(); drawHistory(); buildFeed(false);
  // A link handed over in the address (?u=...) plays at once.
  (function launch() {
    var here = new URL(location.href), link = here.searchParams.get('u');
    if (link === null) return;
    here.searchParams.delete('u');
    history.replaceState(null, '', here.pathname + here.search + here.hash);
    $('url').value = link.slice(0, 2048); playLink(link.slice(0, 2048));
  })();

  // Offline shell
  (function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    var swUrl='sw.js?v=89';
    if (window.trustedTypes && window.trustedTypes.createPolicy) {
      try {
        swUrl = window.trustedTypes.createPolicy('mtube-sw', { createScriptURL: function (value) {
          if (value !== 'sw.js?v=89') throw new Error('Blocked service worker URL');
          return value;
        } }).createScriptURL(swUrl);
      } catch (e) { return; }
    }
    navigator.serviceWorker.register(swUrl, { updateViaCache: 'none' }).catch(function () {});
  })();
})();
