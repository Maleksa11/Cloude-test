// MTube relay: the only server code of the site. It runs as a Cloudflare Worker on the
// same origin as the app and answers four questions for the browser, using YouTube's
// own web API: search, "up next" (related videos), search suggestions and the timeline
// preview sheets of a video. No visitor IP, cookie or header is ever forwarded.

const SITE_HOST = "cloude-test.pages.dev";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const RELAY_VERSION = "mtube-relay-2";
const YT_ORIGIN = "https://www.youtube.com";
const WEB_CLIENT = { clientName: "WEB", clientVersion: "2.20251210.01.00" };
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function json(data, status = 200, cacheSeconds = 0) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheSeconds && status === 200 ? "public, max-age=" + cacheSeconds : "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "X-MTube-Relay": RELAY_VERSION
    }
  });
}
const fail = (message, status) => json({ error: message }, status);

async function timed(url, init, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

// Edge cache for whole answers, so repeated requests do not reach YouTube again.
async function cached(request, seconds, produce) {
  let cache = null;
  try { cache = typeof caches !== "undefined" ? caches.default : null; } catch {}
  const key = new Request(new URL(request.url).toString(), { method: "GET" });
  if (cache) {
    try { const hit = await cache.match(key); if (hit) return hit; } catch {}
  }
  const response = await produce();
  if (cache && response.status === 200) {
    try { await cache.put(key, response.clone()); } catch {}
  }
  return response;
}

// ---------------------------------------------------------------------------
// YouTube web API
// ---------------------------------------------------------------------------
async function innertube(endpoint, body, ms = 8000) {
  const response = await timed(YT_ORIGIN + "/youtubei/v1/" + endpoint + "?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "Accept-Language": "en-US,en;q=0.9",
      "User-Agent": BROWSER_UA,
      "X-YouTube-Client-Name": "1",
      "X-YouTube-Client-Version": WEB_CLIENT.clientVersion,
      "Origin": YT_ORIGIN
    },
    body: JSON.stringify({ context: { client: { ...WEB_CLIENT, hl: "en", gl: "US" } }, ...body }),
    redirect: "manual"
  }, ms);
  if (!response.ok) throw new Error("YouTube answered " + response.status);
  const text = await response.text();
  if (text.length > 8000000) throw new Error("YouTube answer too large");
  return JSON.parse(text);
}

function ytText(value) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value.simpleText === "string") return value.simpleText;
  if (typeof value.content === "string") return value.content;
  if (Array.isArray(value.runs)) return value.runs.map((run) => (run && run.text) || "").join("");
  return "";
}
function parseClock(text) {
  const m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(String(text || "").trim());
  if (!m) return 0;
  return m[3] !== undefined ? +m[1] * 3600 + +m[2] * 60 + +m[3] : +m[1] * 60 + +m[2];
}
function parseCount(text) {
  const m = /([\d.,]+)\s*([KMB])?\b/i.exec(String(text || ""));
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ""));
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[String(m[2] || "").toLowerCase()] || 1;
  return Number.isFinite(n) ? Math.round(n * mult) : 0;
}
function findClock(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 12) return "";
  if (typeof node.text === "string" && /^\d{1,3}:\d{2}(?::\d{2})?$/.test(node.text.trim())) return node.text.trim();
  for (const key of Object.keys(node)) { const found = findClock(node[key], depth + 1); if (found) return found; }
  return "";
}
const isLiveBadge = (node) => /"(?:BADGE_STYLE_TYPE_LIVE_NOW|LIVE|THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE)"/.test(JSON.stringify(node || {}).slice(0, 20000));

function fromRenderer(r) {
  if (!r || !VIDEO_ID.test(String(r.videoId || ""))) return null;
  const views = ytText(r.viewCountText) || ytText(r.shortViewCountText);
  return {
    id: r.videoId,
    title: ytText(r.title).slice(0, 300),
    author: (ytText(r.longBylineText) || ytText(r.ownerText) || ytText(r.shortBylineText)).slice(0, 120),
    seconds: parseClock(ytText(r.lengthText)) || parseClock(findClock(r.thumbnailOverlays)),
    views: parseCount(views),
    published: ytText(r.publishedTimeText).slice(0, 60),
    live: !ytText(r.lengthText) && isLiveBadge(r.badges || r.thumbnailOverlays)
  };
}
function fromLockup(r) {
  if (!r || String(r.contentType || "") !== "LOCKUP_CONTENT_TYPE_VIDEO" || !VIDEO_ID.test(String(r.contentId || ""))) return null;
  const meta = r.metadata && r.metadata.lockupMetadataViewModel;
  if (!meta) return null;
  const rows = (meta.metadata && meta.metadata.contentMetadataViewModel && meta.metadata.contentMetadataViewModel.metadataRows) || [];
  const parts = rows.map((row) => (Array.isArray(row && row.metadataParts) ? row.metadataParts : []).map((part) => ytText(part && part.text)));
  const rest = parts.slice(1).flat();
  const clock = findClock(r.contentImage);
  return {
    id: r.contentId,
    title: ytText(meta.title).slice(0, 300),
    author: String((parts[0] && parts[0][0]) || "").slice(0, 120),
    seconds: parseClock(clock),
    views: parseCount(rest.find((t) => /view/i.test(t)) || ""),
    published: String(rest.find((t) => /ago|streamed|premiered/i.test(t)) || "").slice(0, 60),
    live: !clock && rest.some((t) => /watching/i.test(t))
  };
}
function collectVideos(node, out, seen, depth = 0) {
  if (!node || typeof node !== "object" || depth > 40 || out.length >= 80) return;
  if (Array.isArray(node)) { for (const item of node) collectVideos(item, out, seen, depth + 1); return; }
  const video = node.videoRenderer ? fromRenderer(node.videoRenderer)
    : node.compactVideoRenderer ? fromRenderer(node.compactVideoRenderer)
    : node.lockupViewModel ? fromLockup(node.lockupViewModel) : null;
  if (video) {
    if (video.title && !seen.has(video.id)) { seen.add(video.id); out.push(video); }
    return;
  }
  for (const key of Object.keys(node)) collectVideos(node[key], out, seen, depth + 1);
}
function findContinuation(node, depth = 0) {
  if (!node || typeof node !== "object" || depth > 40) return "";
  if (node.continuationCommand && typeof node.continuationCommand.token === "string") return node.continuationCommand.token;
  for (const key of Object.keys(node)) { const t = findContinuation(node[key], depth + 1); if (t) return t; }
  return "";
}

// ---------------------------------------------------------------------------
// Language: English first, then Arabic, nothing else (kept from the first version).
// ---------------------------------------------------------------------------
const NON_ENGLISH_WORDS = [
  new Set("der die das den dem des ein eine einen einer einem eines und ist sind war waren geht nicht kein keine mit für auf sich lohnt grafikkarte anleitung von zum zur im am ich wir ihr wie warum was wer wo wenn aber auch noch mehr heute morgen gestern jetzt dieser diese dieses weil kann können wird werden wurde wurden muss müssen kannst hat haben habe bin bist seid sein waren folge teil neue besten beste über unter dir euch mich dich uns guten gute nacht ärzte arzte deutschland deutschlands herzlich willkommen schön schöne schöner wunderschön wunderschoen liebe lieber liebt leben welt zeit menschen immer wieder zusammen allein nichts alles einfach sehr morgen kinder leute musik lied lieder sänger saenger song songs nachrichten tagesschau bundesliga fußball fussball spiel spiele spielt spielen tor tore gewinnen verloren meister saison".split(" ")),
  new Set("le la les des du et est sont une un avec pour dans sur pas je tu vous nous que qui comment pourquoi aujourd français française nouvelle nouveau meilleur meilleure chanson paroles musique vidéo cette ces".split(" ")),
  new Set("el los las del y es son una uno un con para que por como hoy qué cómo español española nuevo nueva mejor mejores música canción canciones gracias porque también está están niños niñas esta este".split(" ")),
  new Set("il lo gli della delle del è un una che con per non sono cosa come oggi italiano italiana migliore migliori nuovo nuova canzone canzoni perché questa questo".split(" ")),
  new Set("o os as do da dos das um uma com para que por como não você vocês está estão hoje português brasileiro brasileira melhor novo nova música canção teste vale pena".split(" ")),
  new Set("het een van voor met niet zijn deze dit waarom ook naar hoe wat nederlands nederland".split(" ")),
  new Set("için değil nasıl neden çok bugün türkçe şarkı şarkıları yeni ve".split(" ")),
  new Set("jest nie jak dla się polski polska które który nowy nowa bardzo dlaczego recenzja testy grach gry najlepsza czy".split(" ")),
  new Set("och det är inte för med som på till svenska varför".split(" ")),
  new Set("og det er ikke for med som på til dansk norsk hvorfor".split(" ")),
  new Set("ja on ei että mitä miten miksi suomi".split(" ")),
  new Set("je se pro že jak český čeština nový nová".split(" ")),
  // Indonesian / Malay, Romanian, Hungarian, Tagalog, romanized Hindi/Urdu, Swahili, Vietnamese without marks.
  new Set("yang dan di ini itu dengan untuk dari tidak cara terbaru terbaik lagu lengkap pertandingan hari ada akan sudah bisa kenapa bagaimana apa saya kamu kita mereka banyak lebih sangat cuma hanya jangan".split(" ")),
  new Set("si sunt este pentru cu din care nu mai ce cum de la romania romanesc nou noua cel mai bun".split(" ")),
  new Set("és egy hogy nem van az ez meg magyar legjobb új mint vagy csak már még minden".split(" ")),
  new Set("ang ng mga sa na ay si ni kay ito iyon pinoy tagalog bagong ako ikaw kami tayo hindi kung paano bakit".split(" ")),
  new Set("ka ke ki hai hain nahi kya kaise kab kyun aur mein se ko ya ek hindi urdu bhai yaar wala wali sabse naya".split(" ")),
  new Set("na ya wa kwa ni la za katika hii huu hizo sana kuwa swahili".split(" ")),
  new Set("cua cac nhung mot khong duoc nhu cho trong voi nguoi viet nam moi hay nhat".split(" "))
];

// More function words per language: the more of a title's words a language claims, the
// surer the call. Added to the sets above, they make short titles decidable.
const MORE_MARKERS = [
  ["de", "aber alle als also bei bis dann doch durch eure euer fur gegen hier ihre kein mal man mehr mir nach noch nur oder ohne schon sein selbst sich sie sind so uber um unter viel vom vor wann was wenn wer wie wieder wir wird zu zum zur zwischen test grafikkarte erklart anleitung neues neue neuer unboxing vorgestellt echt endlich jetzt heute alles"],
  ["fr", "au aux avec ce cette ces dans de des du elle en est et il ils je la le les leur mais mon ma mes ne nous on ou par pas pour qu que qui sa se ses son sur tout tu un une vous y avis comment meilleur meilleurs enfin vraiment decouverte presentation ton tes notre votre chez avant jour jours ans sans encore quoi faire fait petit petite grand grande"],
  ["es", "al algo como con cual cuando de del donde el ella ellos en es esta este esto estos fue ha hay la las le lo los mas me mi muy no nos o para pero por que se si sin sobre su sus te tu un una uno y ya resena unboxing probando vale pena analisis"],
  ["it", "ad al alla alle anche che chi ci come con cosa da dal dei del della delle di dove e ed gli ha il in io la le lei lo loro ma mi nel nella non o per piu quando quello se si sono su tra tutto un una uno recensione prova vale pena"],
  ["pt", "ao aos as com como da das de dela dele do dos e ela ele em entre essa esse esta este eu foi ha isso la mais mas me meu minha na nas nao nem no nos nossa num numa o os ou para pela pelo por que se sem seu sua te tem um uma voce analise vale pena"],
  ["nl", "aan al als bij dat de den der die dit door een en er functie ge geen had heb het hij hoe in ik is je kan maar me met mijn naar niet nog nu of om ons ook op te tot uit van voor was wat we wel wij zal ze zich zij zijn zo"],
  ["tr", "acaba ama ancak bir bu da daha de en gibi hem her icin ile ise kadar ki mi mu nasil ne neden ve veya ya yeni cok en iyi inceleme kutu acilimi test ediyoruz aldik degil var yok"],
  ["id", "adalah akan anda apa atau bagaimana bisa dalam dan dari dengan di hanya harus ini itu jika juga kamu karena ke kita lebih lagi mereka oleh pada saya sudah tapi untuk yang cara terbaru terbaik review lengkap unboxing apakah worth"],
  ["vi", "bao cac cho co cua cung da dang de den di duoc gi hay khi khong la lam moi nao nay nhat nhieu nhung nguoi nhu phai rat sau se the theo thi trong tu va vao voi vi gia hon mua"],
  ["pl", "albo ale bardzo bez byl co czy dla do gdy go ich jak jako jest jego juz kiedy mi mnie moze na nad nas nie nic nowy od on po pod przez sie tak tego tym to tylko tu w we z za ze recenzja testy grach gry czy warto"],
  ["ro", "acest acesta ai are asta au ca care cu cum da de despre din e este fi fost in la mai mult ne nu pe pentru sa sau se si sunt un una va voi"],
  ["hu", "a az egy es hogy ide is itt meg mi mint nem nincs o ok pedig sem ez ezt van vagy volt"],
  ["cs", "a ale by co jak je jen jsem jsou ji kdyz ma na nebo ne nez pro se si to ty tak vsak za zda"],
  ["sv", "att av de den det en ett for ha han har hur i inte jag med men mig nar ni nu och om pa sig som till ar var vi"],
  ["da", "af at blev de den der det du en et for han har hende hun hvad hvor i jeg kan med men mig nu og om pa sig som til var vi"],
  ["fi", "ei en ja joka kun me mika mutta niin nyt on se sen ta tama ei tai ovat oli"],
  ["tl", "ako ang at ay hindi ito kami kay mga na ng pa po sa si siya tayo wala yung bakit paano ano"],
  ["hi", "aap aur bhi hai hain ka ke ki ko kya main mein nahi se tha thi to yeh ye hum kaise sabse naya kyun lekin phir wala wali"],
  ["sw", "kwa na ni ya wa za la katika hii huu sana kuwa pia lakini yake yao"]
];
for (const [, list] of MORE_MARKERS) {
  const words = list.split(" ").filter(Boolean);
  const target = NON_ENGLISH_WORDS.find((set) => words.some((word) => set.has(word) && word.length > 3));
  if (target) for (const word of words) target.add(word);
  else NON_ENGLISH_WORDS.push(new Set(words));
}

const ENGLISH_WORDS = new Set(
  "the a an and or of to in on at for with from by is are was were be been it its this that these those i you he she we they my your our their what why how when where who which not no yes can will would should could do does did have has had get got make made best top new full official review reviews unboxing vs versus gaming game games benchmark benchmarks test tested tests guide tutorial explained explain easy fast first look hands vlog live trailer episode part season music song songs video videos news today more about all one two three into out up down over under after before than then just only very most worth buy price update news release upgrade build setup install learn how-to your my me day days year years real world time life level model long range later every everyone any switching built ultimate truth thoughts honest after before between during while still ever never always really actually into onto through again against under above below across around near far home tour casa quran surah sura al recitation tafsir prime pro max plus mini ultra edition founders card cards graphics gpu cpu pc phone phones laptop camera battery windows linux mac apple android iphone nvidia amd intel highlights goals goal match vs real madrid barcelona premier league tesla video official trailer remastered feat ft lyrics audio cover reaction reacting funniest fails challenge vlog podcast interview speech address commencement stanford walkthrough boss shadow erdtree minecraft block random cooking chef pasta eggs scrambled perfect makes gordon ramsay messi ronaldo goat survive hours cave dies sun happens thing things nothing something everything anything".split(" ")
);
const NON_ENGLISH_STRONG_WORDS = new Set(
  "lundi mardi mercredi jeudi vendredi samedi dimanche janvier février fevrier avril juin juillet août aout septembre octobre novembre décembre decembre chapelet astuces améliorer ameliorer très tres après apres depuis voici lunes martes miércoles miercoles jueves viernes sábado sabado enero febrero marzo abril mayo junio agosto septiembre octubre noviembre diciembre montag dienstag mittwoch donnerstag freitag samstag sonntag januar februar märz maerz oktober dezember lunedì lunedi martedì martedi mercoledì mercoledi giovedì giovedi venerdì venerdi gennaio febbraio aprile maggio giugno luglio settembre ottobre dicembre segunda terça terca quarta quinta sexta janeiro fevereiro março marco junho julho setembro outubro novembro dezembro und nicht fußball fußballer straße deutsch deutsche deutschen deutschland deutschlands herzlich willkommen guten gute nacht ärzte arzte tagesschau nachrichten bundesliga schlager wunderschön wunderschoen französ français française aujourd español española música canción canciones gracias italiano italiana perché canzone português brasileiro brasileira não você vocês türkçe şarkı değil için polski polska się nederlands nederland svenska varför dansk norsk suomi".split(" ")
);
function isPreferredSearchText(value, language) {
  const text = String(value || "").normalize("NFKC").trim();
  const letters = Array.from(text).filter((character) => /\p{L}/u.test(character));
  if (!letters.length) return false;
  const arabicCount = letters.filter((character) => /\p{Script=Arabic}/u.test(character)).length;
  if (language === "ar") {
    // Persian, Urdu, Pashto and Kurdish share the script but use letters Arabic does not.
    if (/[\u067E\u0686\u0698\u06AF\u06A9\u06CC\u06BA\u0679\u0688\u0691\u06BE\u06C1\u06C3\u06D2\u06C0\u06D5\u06CE\u0695\u0693\u067C\u0681\u0685\u0689\u06A4\u06A6]/u.test(text)) return false;
    return arabicCount >= 2 && arabicCount / letters.length >= 0.2;
  }
  if (arabicCount || letters.some((character) => !/\p{Script=Latin}/u.test(character))) return false;
  const rawWords = text.toLowerCase().match(/\p{L}+/gu) || [];
  const normalizedWords = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().match(/\p{L}+/gu) || [];
  const words = new Set([...rawWords, ...normalizedWords]);
  if ([...words].some((word) => NON_ENGLISH_STRONG_WORDS.has(word))) return false;
  // A single foreign marker is enough when nothing in the title reads as English.
  const englishHits = [...words].filter((word) => ENGLISH_WORDS.has(word)).length;
  for (const markers of NON_ENGLISH_WORDS) {
    // A word that is also plain English ("is", "in", "real", "worth") is no evidence of
    // another language, so only words that are not English count here.
    let score = 0;
    for (const word of words) if (markers.has(word) && !ENGLISH_WORDS.has(word)) score++;
    if (score >= 2 || score > englishHits) return false;
    // One foreign function word plus an accented letter ("pour améliorer") is not English.
    if (score >= 1 && /\p{L}\p{M}/u.test(text.normalize("NFD"))) return false;
  }
  if (/[ßıİşğ]/u.test(text)) return false;
  // Endings that long words take in the big Latin-script languages but not in English.
  const FOREIGN_ENDING = /(?:ciones|siones|zioni|ções|coes|idades|dades|mente|keit|heit|schaft|ungen|lichen|ando|endo|aciones|eiras|eira|ência|encia|anças|ajes)/;
  const endings = [...words].filter((word) => word.length >= 7 && FOREIGN_ENDING.test(word) && !ENGLISH_WORDS.has(word));
  if (endings.some((word) => word.length >= 9) || endings.length >= 2 ||
      (endings.length === 1 && ![...words].some((w) => ENGLISH_WORDS.has(w)))) return false;
  // Vietnamese stacks tone marks on Latin letters (ạ ế ộ ư ơ đ ...). English never does.
  if (/[\u1EA0-\u1EF9ơưăđĐƠƯĂ]/u.test(text)) return false;
  // Other accented-Latin languages (Polish, Czech, Romanian, Hungarian, Turkish, ...)
  // put accents on several letters. English keeps at most one (Beyoncé, Pokémon).
  const accented = text.normalize("NFD").match(/\p{L}\p{M}/gu) || [];
  if (accented.length >= 2) return false;
  return true;
}

// English first, then Arabic, and nothing else. For an Arabic query it is Arabic first
// and Arabic only, matching what the person typed. Returns the sort rank, or -1 to drop.
function searchLanguageRank(value, language) {
  if (language === "ar") return isPreferredSearchText(value, "ar") ? 0 : -1;
  if (isPreferredSearchText(value, "en")) return 0;
  if (isPreferredSearchText(value, "ar")) return 1;
  return -1;
}

// Recommendations have no search-query language to infer from. Keep both requested
// languages, English and Arabic, while rejecting titles identified as other languages.
function isPreferredRecommendationText(value) {
  return isPreferredSearchText(value, "en") || isPreferredSearchText(value, "ar");
}


// ---------------------------------------------------------------------------
// Original titles. YouTube's API may hand back a title translated into English; its
// oEmbed answer carries the title as the uploader wrote it. It also says when a video
// may not be embedded (401/403/404): such a video cannot play here, so it is left out.
// ---------------------------------------------------------------------------
const titleCache = new Map();
let originalTitleLookup = true;
export function setOriginalTitleLookup(on) { originalTitleLookup = !!on; }

async function originalTitle(id) {
  if (titleCache.has(id)) return titleCache.get(id);
  let value = null; // null: unknown, "": not embeddable, otherwise the title
  try {
    const response = await timed(YT_ORIGIN + "/oembed?format=json&url=" + encodeURIComponent(YT_ORIGIN + "/watch?v=" + id),
      { headers: { "User-Agent": BROWSER_UA, "Accept": "application/json" }, redirect: "manual" }, 2500);
    if (response.status === 200) {
      const data = await response.json();
      if (data && typeof data.title === "string" && data.title.trim()) value = data.title.trim().slice(0, 300);
    } else if ([401, 403, 404].includes(response.status)) value = "";
  } catch {}
  if (value !== null) {
    if (titleCache.size > 5000) titleCache.delete(titleCache.keys().next().value);
    titleCache.set(id, value);
  }
  return value;
}

async function withOriginalTitles(videos) {
  if (!originalTitleLookup) return videos;
  const out = videos.slice();
  const deadline = Date.now() + 3000;
  let next = 0;
  async function worker() {
    while (next < out.length && Date.now() < deadline) {
      const i = next++;
      const title = await originalTitle(out[i].id);
      if (title === "") out[i] = null;
      else if (title) out[i] = { ...out[i], title };
    }
  }
  await Promise.all([1, 2, 3, 4, 5, 6].map(worker));
  return out.filter(Boolean);
}

function languageOf(text) { return /\p{Script=Arabic}/u.test(String(text || "")) ? "ar" : "en"; }

function byLanguage(videos, language) {
  return videos
    .map((v, i) => ({ v, i, rank: searchLanguageRank(v.title, language) }))
    .filter((x) => x.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.v);
}

// ---------------------------------------------------------------------------
// Relevance of an up-next list. For a signed-out visitor YouTube mixes in videos it
// shows everyone (live streams, streams from the last hours, unrelated channels). Each
// item is scored by how it relates to the video: same creator, a creator the list keeps
// returning to, or words shared with the video and with the rest of the list.
// ---------------------------------------------------------------------------
const TITLE_STOP = new Set("this that with from what when have will your they them their there about into just like more most very than then were been only over some time make made does done gets know want need these those really ever never after before first last part full video videos official live stream episode".split(" "));
function titleWords(title) {
  return (String(title || "").toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]{4,}/gu) || [])
    .map((w) => w.replace(/ies$/, "y").replace(/(?<=[a-z]{3})s$/, ""))
    .filter((w) => !TITLE_STOP.has(w));
}
const FRESH_STREAM = /^streamed\s+\d+\s*(?:s|m|min|h|d|second|minute|hour|day)/i;

function rankRelated(seed, list) {
  const seedAuthor = String(seed.author || "").toLowerCase();
  const authorCount = new Map();
  for (const v of list) { const a = v.author.toLowerCase(); authorCount.set(a, (authorCount.get(a) || 0) + 1); }
  const wordCount = new Map();
  for (const v of list) {
    const a = v.author.toLowerCase();
    if (a !== seedAuthor && (authorCount.get(a) || 0) < 2) continue;
    for (const w of new Set(titleWords(v.title))) wordCount.set(w, (wordCount.get(w) || 0) + 1);
  }
  const topic = new Set([...titleWords(seed.title), ...[...wordCount].filter(([, n]) => n >= 2).map(([w]) => w)]);
  const scored = list.map((v, index) => {
    const a = v.author.toLowerCase();
    let score = 0;
    if (seedAuthor && a === seedAuthor) score += 3;
    else if ((authorCount.get(a) || 0) >= 2) score += 2;
    let shared = 0;
    for (const w of new Set(titleWords(v.title))) if (topic.has(w)) shared++;
    score += Math.min(2, shared);
    const fresh = FRESH_STREAM.test(v.published);
    if (v.live || !(v.seconds > 0)) score -= 3;
    if (fresh) score -= 2;
    return { v, index, score, fresh };
  });
  const kept = scored.filter((x) => x.score > 0).sort((x, y) => (y.score - x.score) || (x.index - y.index));
  // A list with no clear cluster (music, mixed topics): YouTube's own order is the best
  // signal there, so it follows the clear matches, without live or fresh streams.
  if (kept.length < 4) {
    for (const x of scored) {
      if (kept.length >= 15) break;
      if (x.score === 0 && !x.fresh && x.v.seconds > 0 && !x.v.live) kept.push(x);
    }
  }
  return kept.map((x) => x.v);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
async function search(query, token) {
  const language = languageOf(query);
  const data = await innertube("search", token ? { continuation: token } : { query, params: "EgIQAQ%3D%3D" });
  const found = [];
  collectVideos(token ? data.onResponseReceivedCommands : data.contents, found, new Set());
  const next = findContinuation(token ? data.onResponseReceivedCommands : data.contents) || null;
  const playable = found.filter((v) => !v.live);
  const items = byLanguage(await withOriginalTitles(playable), language);
  return { items, next };
}

async function related(id) {
  const data = await innertube("next", { videoId: id, contentCheckOk: true, racyCheckOk: true });
  const watch = data && data.contents && data.contents.twoColumnWatchNextResults;
  const seed = { title: "", author: "" };
  const primary = watch && watch.results && watch.results.results && watch.results.results.contents;
  if (Array.isArray(primary)) {
    for (const item of primary) {
      if (item && item.videoPrimaryInfoRenderer) seed.title = ytText(item.videoPrimaryInfoRenderer.title);
      const owner = item && item.videoSecondaryInfoRenderer && item.videoSecondaryInfoRenderer.owner;
      if (owner && owner.videoOwnerRenderer) seed.author = ytText(owner.videoOwnerRenderer.title);
    }
  }
  const list = [];
  collectVideos(watch && watch.secondaryResults, list, new Set([id]));
  const ranked = rankRelated(seed, list);
  const items = (await withOriginalTitles(ranked)).filter((v) => isPreferredRecommendationText(v.title));
  return { title: seed.title.slice(0, 300), author: seed.author.slice(0, 120), items: items.slice(0, 30) };
}

async function suggest(query) {
  const response = await timed("https://suggestqueries-clients6.youtube.com/complete/search?client=firefox&ds=yt&hl=en&q=" +
    encodeURIComponent(query), { headers: { "User-Agent": BROWSER_UA }, redirect: "manual" }, 4000);
  if (!response.ok) throw new Error("suggest " + response.status);
  const data = JSON.parse(await response.text());
  const items = Array.isArray(data && data[1]) ? data[1].filter((s) => typeof s === "string").slice(0, 8) : [];
  return { items: items.filter((s) => searchLanguageRank(s, languageOf(query)) >= 0 || s.toLowerCase().startsWith(query.toLowerCase())) };
}

// Timeline preview sheets ("storyboards"). The spec looks like
// "https://i.ytimg.com/sb/ID/storyboard3_L$L/$N.jpg?sqp=...|48#27#100#10#10#0#default#rs$...|..."
function parseStoryboardSpec(spec, id) {
  const parts = String(spec || "").split("|");
  let base;
  try { base = new URL(parts[0]); } catch { return []; }
  if (base.protocol !== "https:" || !/^i\d?\.ytimg\.com$/.test(base.hostname) || !base.pathname.startsWith("/sb/" + id + "/")) return [];
  const boards = [];
  parts.slice(1).forEach((level, index) => {
    const f = level.split("#");
    if (f.length < 8) return;
    const [w, h, count, cols, rows, interval, name, sigh] = f;
    if (!/^M\$M$|^\$M$|^default$/.test(name) && !/^[A-Za-z0-9_$]+$/.test(name)) return;
    if (!(+w > 0 && +h > 0 && +count > 0 && +cols > 0 && +rows > 0)) return;
    const url = base.href.replace("$L", String(index)).replace("$N", name) + (sigh ? "&sigh=" + encodeURIComponent(sigh) : "");
    if (!url.includes("$M")) return;
    boards.push({ url, width: +w, height: +h, count: +count, cols: +cols, rows: +rows, interval: +interval || 0 });
  });
  return boards.filter((b) => b.width >= 60).slice(-2);
}
function extractPlayerResponse(html) {
  const m = /ytInitialPlayerResponse\s*=\s*\{/.exec(html);
  if (!m) return null;
  let i = m.index + m[0].length - 1, depth = 0, inString = false, escaped = false;
  for (let j = i; j < html.length; j++) {
    const c = html[j];
    if (inString) { if (escaped) escaped = false; else if (c === "\\") escaped = true; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) { try { return JSON.parse(html.slice(i, j + 1)); } catch { return null; } }
  }
  return null;
}
async function storyboard(id) {
  const clients = [
    { ...WEB_CLIENT },
    { clientName: "WEB_EMBEDDED_PLAYER", clientVersion: "1.20251210.01.00", thirdParty: { embedUrl: "https://www.google.com/" } },
    { clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER", clientVersion: "2.0", thirdParty: { embedUrl: "https://www.google.com/" } },
    { clientName: "MWEB", clientVersion: "2.20251210.01.00" },
    { clientName: "ANDROID_VR", clientVersion: "1.62.27", deviceMake: "Oculus", deviceModel: "Quest 3", androidSdkVersion: 32, osName: "Android", osVersion: "12L" }
  ];
  const tried = [];
  const fromPlayer = (data) => {
    const spec = data && data.storyboards && data.storyboards.playerStoryboardSpecRenderer && data.storyboards.playerStoryboardSpecRenderer.spec;
    const boards = parseStoryboardSpec(spec, id);
    return boards.length ? { boards, seconds: Number(data.videoDetails && data.videoDetails.lengthSeconds) || 0 } : null;
  };
  const attempts = clients.map((client) => (async () => {
    const { thirdParty, ...rest } = client;
    const response = await timed(YT_ORIGIN + "/youtubei/v1/player?prettyPrint=false", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": BROWSER_UA, "Origin": YT_ORIGIN },
      body: JSON.stringify({ context: { client: { ...rest, hl: "en", gl: "US" }, ...(thirdParty ? { thirdParty } : {}) }, videoId: id, contentCheckOk: true, racyCheckOk: true }),
      redirect: "manual"
    }, 5000);
    if (!response.ok) throw new Error(client.clientName + ":http-" + response.status);
    const data = await response.json();
    const got = fromPlayer(data);
    if (!got) throw new Error(client.clientName + ":" + String((data.playabilityStatus && data.playabilityStatus.status) || "none").slice(0, 20));
    return got;
  })());
  attempts.push((async () => {
    const response = await timed(YT_ORIGIN + "/watch?v=" + id + "&hl=en&bpctr=9999999999&has_verified=1", {
      headers: { "User-Agent": BROWSER_UA, "Accept": "text/html", "Accept-Language": "en-US,en;q=0.9", "Cookie": "CONSENT=YES+1; SOCS=CAI" }, redirect: "manual"
    }, 6000);
    if (!response.ok) throw new Error("watch:http-" + response.status);
    const got = fromPlayer(extractPlayerResponse(await response.text()));
    if (!got) throw new Error("watch:none");
    return got;
  })());
  try {
    return await Promise.any(attempts.map((p) => p.catch((e) => { tried.push(String(e && e.message || e).slice(0, 40)); throw e; })));
  } catch {
    return { boards: [], seconds: 0, tried };
  }
}

// ---------------------------------------------------------------------------
// Request gate: only this site may call the relay, with a per-visitor rate limit.
// ---------------------------------------------------------------------------
function allowedHost(hostname, env) {
  const site = (env && env.SITE_HOST) || SITE_HOST;
  return hostname === site || hostname.endsWith("." + site) || hostname === "localhost" || hostname === "127.0.0.1";
}
const buckets = new Map();
function rateLimited(request, cost) {
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  const now = Date.now();
  const b = buckets.get(ip) || { tokens: 120, at: now };
  b.tokens = Math.min(120, b.tokens + (now - b.at) / 1000 * 3);
  b.at = now;
  if (b.tokens < cost) { buckets.set(ip, b); return true; }
  b.tokens -= cost;
  buckets.delete(ip); buckets.set(ip, b);
  if (buckets.size > 5000) buckets.delete(buckets.keys().next().value);
  return false;
}
export function resetRelayState() { buckets.clear(); titleCache.clear(); originalTitleLookup = true; }

export async function handleApiRequest(request, env = {}) {
  if (request.method !== "GET") return fail("Method not allowed.", 405);
  const url = new URL(request.url);
  if (!allowedHost(url.hostname, env)) return fail("Not found.", 404);
  const origin = request.headers.get("Origin");
  if (origin) {
    try { if (new URL(origin).origin !== url.origin) return fail("Forbidden.", 403); }
    catch { return fail("Forbidden.", 403); }
  }
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return fail("Forbidden.", 403);

  const route = url.pathname.replace(/^\/api\//, "");
  const params = [...url.searchParams.keys()];
  const only = (...keys) => params.every((k) => keys.includes(k)) && new Set(params).size === params.length;
  const cost = route === "search" ? 3 : route.startsWith("related/") ? 3 : route.startsWith("storyboard/") ? 2 : 1;
  if (rateLimited(request, cost)) return fail("Too many requests. Please slow down.", 429);

  try {
    if (route === "health" && !params.length) return json({ function: "ok", version: RELAY_VERSION });

    if (route === "search" && only("q", "next")) {
      const q = (url.searchParams.get("q") || "").trim(), next = url.searchParams.get("next") || "";
      if (!q || q.length > 200 || next.length > 4000) return fail("Invalid search.", 400);
      return await cached(request, 600, async () => json(await search(q, next), 200, 600));
    }

    const rel = /^related\/([A-Za-z0-9_-]{11})$/.exec(route);
    if (rel && !params.length) {
      return await cached(request, 1800, async () => {
        const data = await related(rel[1]);
        return data.items.length ? json(data, 200, 1800) : fail("No related videos.", 503);
      });
    }

    if (route === "suggest" && only("q")) {
      const q = (url.searchParams.get("q") || "").trim();
      if (q.length < 2 || q.length > 100) return fail("Invalid query.", 400);
      return await cached(request, 86400, async () => json(await suggest(q), 200, 86400));
    }

    const sb = /^storyboard\/([A-Za-z0-9_-]{11})$/.exec(route);
    if (sb && !params.length) {
      return await cached(request, 21600, async () => {
        const data = await storyboard(sb[1]);
        return data.boards.length ? json(data, 200, 21600) : json(data, 200, 0);
      });
    }
  } catch (error) {
    return fail("YouTube did not answer. Try again.", 502);
  }
  return fail("Not found.", 404);
}
