import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleApiRequest, resetRelayState, setOriginalTitleLookup } from "../functions/_lib/relay.js";
import { onRequest as pagesRoute } from "../functions/api/[[path]].js";
import worker from "../dist/_worker.js";

const SITE = "https://cloude-test.pages.dev";
const realFetch = globalThis.fetch;
beforeEach(() => { resetRelayState(); setOriginalTitleLookup(false); globalThis.fetch = realFetch; });

const get = (path, headers = {}) => handleApiRequest(new Request(SITE + path, { headers: { "Sec-Fetch-Site": "same-origin", ...headers } }));
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

function video(id, title, author, length = "10:00", published = "2 days ago") {
  return { videoRenderer: { videoId: id, title: { runs: [{ text: title }] }, longBylineText: { runs: [{ text: author }] },
    lengthText: { simpleText: length }, viewCountText: { simpleText: "1,234 views" }, publishedTimeText: { simpleText: published } } };
}
function lockup(id, title, author, clock, published) {
  return { lockupViewModel: { contentId: id, contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
    contentImage: { thumbnailViewModel: { overlays: [{ thumbnailBottomOverlayViewModel: { badges: [{ thumbnailBadgeViewModel: { text: clock } }] } }] } },
    metadata: { lockupMetadataViewModel: { title: { content: title }, metadata: { contentMetadataViewModel: { metadataRows: [
      { metadataParts: [{ text: { content: author } }] },
      { metadataParts: [{ text: { content: "1.2M views" } }, { text: { content: published } }] }] } } } } } };
}
const id = (n) => ("v" + String(n).padStart(10, "0"));

test("health answers with the relay version, through every entry point", async () => {
  const direct = await get("/api/health");
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).function, "ok");
  const viaPages = await pagesRoute({ request: new Request(SITE + "/api/health"), env: {} });
  assert.equal(viaPages.status, 200);
  const viaWorker = await worker.fetch(new Request(SITE + "/api/health"), { ASSETS: { fetch: () => new Response("asset") } });
  assert.equal(viaWorker.status, 200);
  const asset = await worker.fetch(new Request(SITE + "/index.html"), { ASSETS: { fetch: () => new Response("asset") } });
  assert.equal(await asset.text(), "asset");
});

test("requests from other sites, other hosts and other methods are refused", async () => {
  assert.equal((await get("/api/health", { Origin: "https://evil.example" })).status, 403);
  assert.equal((await get("/api/health", { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await handleApiRequest(new Request("https://evil.example/api/health"))).status, 404);
  assert.equal((await handleApiRequest(new Request(SITE + "/api/health", { method: "POST" }))).status, 405);
  assert.equal((await get("/api/search?q=a&x=1")).status, 404);
  assert.equal((await get("/api/related/short")).status, 404);
});

test("search returns English first, then Arabic, drops other languages and live streams", async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url));
    sent.push({ host: u.hostname, path: u.pathname, body: JSON.parse(init.body), headers: new Headers(init.headers) });
    return ok({ contents: { twoColumnSearchResultsRenderer: { primaryContents: { sectionListRenderer: { contents: [
      { itemSectionRenderer: { contents: [
        video(id(1), "مراجعة كرت RTX 5090", "عربي"),
        video(id(2), "RTX 5090 Review: the fastest card", "Tech"),
        video(id(3), "RTX 5090 im Test: lohnt sich die Grafikkarte?", "German"),
        { videoRenderer: { videoId: id(4), title: { runs: [{ text: "LIVE RTX stream" }] }, longBylineText: { runs: [{ text: "x" }] }, badges: [{ metadataBadgeRenderer: { style: "BADGE_STYLE_TYPE_LIVE_NOW" } }] } }
      ] } },
      { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "NEXT123" } } } }
    ] } } } } });
  };
  const response = await get("/api/search?q=" + encodeURIComponent("rtx 5090"));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data.items.map((v) => v.id), [id(2), id(1)]);
  assert.equal(data.items[0].seconds, 600);
  assert.equal(data.items[0].views, 1234);
  assert.equal(data.next, "NEXT123");
  assert.equal(sent[0].host, "www.youtube.com");
  assert.equal(sent[0].path, "/youtubei/v1/search");
  assert.equal(sent[0].body.query, "rtx 5090");
  assert.equal(sent[0].headers.get("Cookie"), null);
  assert.equal(sent[0].headers.get("CF-Connecting-IP"), null);
});

test("an Arabic search keeps Arabic titles only", async () => {
  globalThis.fetch = async () => ok({ contents: [video(id(1), "تلاوة سورة الكهف", "قارئ"), video(id(2), "Surah Kahf recitation", "Reciter")] });
  const data = await (await get("/api/search?q=" + encodeURIComponent("سورة الكهف"))).json();
  assert.deepEqual(data.items.map((v) => v.id), [id(1)]);
});

test("the next search page is fetched with the continuation token", async () => {
  let body;
  globalThis.fetch = async (url, init) => { body = JSON.parse(init.body); return ok({ onResponseReceivedCommands: [{ appendContinuationItemsAction: { continuationItems: [video(id(5), "More results here", "A")] } }] }); };
  const data = await (await get("/api/search?q=test&next=TOKEN")).json();
  assert.equal(body.continuation, "TOKEN");
  assert.deepEqual(data.items.map((v) => v.id), [id(5)]);
  assert.equal(data.next, null);
});

test("up next keeps what relates to the video and drops what YouTube shows everyone", async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(String(url)).pathname, "/youtubei/v1/next");
    assert.equal(JSON.parse(init.body).videoId, "dI_MVjoctJM");
    return ok({ contents: { twoColumnWatchNextResults: {
      results: { results: { contents: [
        { videoPrimaryInfoRenderer: { title: { runs: [{ text: "This Might Be The Best Christmas Horror Game…" }] } } },
        { videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: { title: { runs: [{ text: "CaseOh" }] } } } } }] } },
      secondaryResults: { secondaryResults: { results: [
        lockup(id(1), "No More Seats…", "CaseOh", "1:23:10", "1 day ago"),
        lockup(id(2), "Politics Chat, December 17", "News Channel", "43:00", "Streamed 8 hours ago"),
        lockup(id(3), "These Idiots Will Not Stop Driving", "MoreCaseOh", "34:51", "1 day ago"),
        lockup(id(4), "CaseOh Plays A Pizza Horror Game", "MoreCaseOh", "54:57", "6 hours ago"),
        lockup(id(5), "MAX RETURNS TO FFXIV?!", "Some Streamer", "", "3.7K watching"),
        lockup(id(6), "The Creepiest Cooking Game I've Ever Played", "SMii7Yplays", "1:08:17", "7 hours ago"),
        lockup(id(7), "Trump Vetoes Bill", "Late Show", "15:11", "1 hour ago"),
        lockup(id(8), "I Was In Another Horror Game…", "CaseOh", "2:06:39", "1 year ago"),
        lockup(id(9), "CHAPELET - NDML Jeudi 17 Décembre", "NDML", "45:12", "11 hours ago")
      ] } } } } });
  };
  const response = await get("/api/related/dI_MVjoctJM");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.author, "CaseOh");
  const ids = data.items.map((v) => v.id);
  for (const keep of [id(1), id(3), id(4), id(6), id(8)]) assert.ok(ids.includes(keep), "keeps " + keep);
  for (const drop of [id(2), id(5), id(7), id(9)]) assert.ok(!ids.includes(drop), "drops " + drop);
  assert.ok(ids.indexOf(id(8)) < ids.indexOf(id(6)), "the same creator's horror games come before other creators");
});

test("original titles replace translated ones, and videos that cannot be embedded are left out", async () => {
  setOriginalTitleLookup(true);
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/oembed") {
      const v = new URL(u.searchParams.get("url")).searchParams.get("v");
      if (v === id(1)) return ok({ title: "مراجعة كاملة للكرت" });
      if (v === id(2)) return new Response("Unauthorized", { status: 401 });
      return ok({ title: "Original English title" });
    }
    return ok({ contents: [video(id(1), "Full review of the card", "A"), video(id(2), "Blocked from embedding", "B"), video(id(3), "Some title", "C")] });
  };
  const data = await (await get("/api/search?q=card")).json();
  assert.deepEqual(data.items.map((v) => [v.id, v.title]), [[id(3), "Original English title"], [id(1), "مراجعة كاملة للكرت"]]);
});

test("suggestions come from YouTube's suggest service", async () => {
  globalThis.fetch = async (url) => {
    assert.equal(new URL(String(url)).hostname, "suggestqueries-clients6.youtube.com");
    return new Response(JSON.stringify(["rtx", ["rtx 5090", "rtx 5080 review", "rtx 5090 test deutsch"]]));
  };
  const data = await (await get("/api/suggest?q=rtx")).json();
  assert.ok(data.items.includes("rtx 5090"));
});

test("timeline sheets are read from the player's storyboard spec and stay on YouTube's image host", async () => {
  const spec = "https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L$L/$N.jpg?sqp=abc|48#27#100#10#10#0#default#rs$A|80#45#100#10#10#2000#M$M#rs$B|160#90#100#5#5#2000#M$M#rs$C";
  globalThis.fetch = async () => ok({ storyboards: { playerStoryboardSpecRenderer: { spec } }, videoDetails: { lengthSeconds: "200" } });
  const data = await (await get("/api/storyboard/dQw4w9WgXcQ")).json();
  assert.equal(data.boards.length, 2);
  const best = data.boards[data.boards.length - 1];
  assert.equal(best.width, 160);
  assert.equal(best.cols, 5);
  assert.equal(best.interval, 2000);
  assert.equal(best.url, "https://i.ytimg.com/sb/dQw4w9WgXcQ/storyboard3_L2/M$M.jpg?sqp=abc&sigh=rs%24C");

  globalThis.fetch = async () => ok({ storyboards: { playerStoryboardSpecRenderer: { spec: "https://evil.example/sb/dQw4w9WgXcQ/x/$N.jpg|160#90#100#5#5#2000#M$M#s" } } });
  const evil = await (await get("/api/storyboard/dQw4w9WgXcQ")).json();
  assert.deepEqual(evil.boards, []);
});

test("when YouTube fails the relay says so instead of returning an empty list", async () => {
  globalThis.fetch = async () => new Response("no", { status: 500 });
  assert.equal((await get("/api/related/dQw4w9WgXcQ")).status, 502);
  assert.equal((await get("/api/search?q=test")).status, 502);
});

test("each visitor is rate limited", async () => {
  globalThis.fetch = async () => ok({ contents: [] });
  let last;
  for (let i = 0; i < 60; i++) last = await get("/api/search?q=a" + i, { "CF-Connecting-IP": "203.0.113.9" });
  assert.equal(last.status, 429);
  assert.equal((await get("/api/health", { "CF-Connecting-IP": "203.0.113.10" })).status, 200);
});
