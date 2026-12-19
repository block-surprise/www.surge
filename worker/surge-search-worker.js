// SURGE 検索用中継 Worker（v14：遅延詳細）
// 全タブとも Yahoo!検索の取得を第一候補にする（ウェブ/動画/画像/ニュース/リアルタイム）。
// ウェブは初回に2ページ分まとめて返す。失敗時は Jina経由DDG → Scrappa。
// 成功レスポンスは1時間キャッシュ。レスポンスには next_start を含める。
// 必要なシークレット: SCRAPPA_API_KEY（Scrappa の API キー）
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&middot;/g, '·')
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(parseInt(n, 10)))
    .trim();
}

function displayedLink(u) {
  try {
    const p = new URL(u);
    const path = p.pathname === '/' ? '' : p.pathname.replace(/\//g, ' › ');
    return p.hostname + (path ? ' ' + path : '');
  } catch { return u; }
}

async function fetchNextData(url, pick) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('http ' + res.status);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('no next data');
  return pick(JSON.parse(m[1]));
}

function webAlgos(data) {
  return data?.props?.pageProps?.initialProps?.pageData?.algos || [];
}
function verticalAlgos(data) {
  return data?.props?.initialProps?.pageProps?.algos || [];
}

async function yahooWebPage(q, b) {
  const api = 'https://search.yahoo.co.jp/search?p=' + encodeURIComponent(q) + '&b=' + b + '&ei=UTF-8';
  const algos = await fetchNextData(api, webAlgos);
  const out = [];
  for (const a of algos) {
    if (a.type !== 'Algo' || !a.url || !a.title) continue;
    out.push({
      position: 0,
      title: stripTags(a.title),
      link: a.url,
      displayed_link: a.citeString ? stripTags(a.citeString).replace(/^https?:\/\//, '').replace(/\//g, ' › ') : displayedLink(a.url),
      snippet: stripTags(a.description || ''),
    });
  }
  return out;
}

async function fetchYahooWeb(q, start) {
  if (start === 0) {
    const pages = await Promise.allSettled([yahooWebPage(q, 1), yahooWebPage(q, 11)]);
    let items = [];
    for (const p of pages) if (p.status === 'fulfilled') items = items.concat(p.value);
    if (!items.length) throw new Error('yahoo web: 0 results');
    items.forEach((r, i) => { r.position = i + 1; });
    return { items, nextStart: items.length >= 15 ? 20 : null };
  }
  const items = await yahooWebPage(q, start + 1);
  if (!items.length) throw new Error('yahoo web: 0 results');
  items.forEach((r, i) => { r.position = start + i + 1; });
  return { items, nextStart: items.length >= 8 ? start + 10 : null };
}

async function fetchYahooVideo(q, start) {
  const api = 'https://search.yahoo.co.jp/video/search?p=' + encodeURIComponent(q) + '&b=' + (start + 1);
  const algos = await fetchNextData(api, verticalAlgos);
  const out = [];
  for (const a of algos) {
    if (!a.refererUrl || !a.title) continue;
    out.push({
      position: start + out.length + 1,
      title: stripTags(a.title),
      link: a.refererUrl,
      displayed_link: a.siteName || displayedLink(a.refererUrl),
      snippet: stripTags(a.summary || (a.uploader ? '投稿者: ' + a.uploader : '')),
      duration: a.duration || '',
      source: a.source || a.siteName || '',
    });
  }
  if (!out.length) throw new Error('yahoo video: 0 results');
  return { items: out, nextStart: out.length >= 20 ? start + 20 : null };
}

async function fetchYahooImage(q, start) {
  const api = 'https://search.yahoo.co.jp/image/search?p=' + encodeURIComponent(q) + '&b=' + (start + 1);
  const algos = await fetchNextData(api, verticalAlgos);
  const out = [];
  for (const a of algos) {
    if (!a.title) continue;
    const original = typeof a.original === 'string' ? a.original
      : (a.original && a.original.url) || (a.main && a.main.url) || a.imageSrc || '';
    const thumb = (a.thumbnail && a.thumbnail.url) || a.imageSrc || original;
    if (!thumb && !original) continue;
    out.push({
      title: stripTags(a.title),
      link: a.refererUrl || original,
      source: a.refererName || a.domain || '',
      original,
      thumbnail: thumb,
    });
  }
  if (!out.length) throw new Error('yahoo image: 0 results');
  return { items: out, nextStart: out.length >= 20 ? start + 20 : null };
}

async function fetchYahooNews(q) {
  const api = 'https://news.yahoo.co.jp/search?p=' + encodeURIComponent(q);
  const res = await fetch(api, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('http ' + res.status);
  const html = await res.text();
  const m = html.match(/__PRELOADED_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (!m) throw new Error('no preloaded state');
  const contents = JSON.parse(m[1])?.search?.contents || [];
  const clean = (s) => stripTags(String(s || '').replace(/[\u0002\u0003]/g, ''));
  const out = [];
  for (const it of contents) {
    const title = clean(it.highlightSearchText?.headline);
    if (!title || !it.permalink) continue;
    out.push({
      title,
      link: it.permalink,
      source: it.media?.name || '',
      date: [it.publishTime?.date, it.publishTime?.time].filter(Boolean).join(' '),
      snippet: clean(it.highlightSearchText?.body).slice(0, 160),
      thumbnail: it.thumbnail?.url || '',
    });
    if (out.length >= 30) break;
  }
  if (!out.length) throw new Error('yahoo news: 0 results');
  return { items: out, nextStart: null };
}

async function fetchYahooRealtime(q, start) {
  const page = Math.floor(start / 10) + 1;
  const api = 'https://search.yahoo.co.jp/realtime/search?p=' + encodeURIComponent(q) + (page > 1 ? '&page=' + page : '');
  const entries = await fetchNextData(api, (d) => d?.props?.pageProps?.pageData?.timeline?.entry || []);
  const out = [];
  for (const e of entries) {
    const text = String(e.displayText || '').replace(/\tSTART\t/g, '').replace(/\tEND\t/g, '').trim();
    if (!text) continue;
    const img = (e.media || []).find(mm => mm.type === 'image')?.item?.mediaUrl || '';
    out.push({
      id: e.id || '',
      name: e.name || '',
      screen_name: e.screenName || '',
      profile_image: e.profileImage || '',
      text,
      link: e.url || '',
      created_at: e.createdAt || 0,
      reply_count: e.replyCount || 0,
      rt_count: e.rtCount || 0,
      likes_count: e.likesCount || 0,
      image: img,
    });
  }
  if (!out.length) throw new Error('yahoo realtime: 0 results');
  return { items: out, nextStart: out.length >= 10 ? start + 10 : null };
}

async function fetchDdgViaJina(q, start) {
  const target = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(q)
    + '&kl=jp-jp' + (start > 0 ? '&s=' + start : '');
  const res = await fetch('https://r.jina.ai/' + target, {
    headers: { 'Accept': 'text/plain' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('jina http ' + res.status);
  const md = await res.text();
  const out = [];
  const re = /## \[([^\]]+)\]\(https:\/\/duckduckgo\.com\/l\/\?uddg=([^&)\s]+)[^)]*\)/g;
  let m;
  while ((m = re.exec(md)) !== null && out.length < 12) {
    let link;
    try { link = decodeURIComponent(m[2]); } catch { continue; }
    const rest = md.slice(re.lastIndex, re.lastIndex + 400);
    const snip = rest.split(/\n## /)[0].replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
    out.push({
      position: start + out.length + 1,
      title: stripTags(m[1]),
      link,
      displayed_link: displayedLink(link),
      snippet: snip,
    });
  }
  if (!out.length) throw new Error('jina-ddg: 0 results');
  return { items: out, nextStart: null };
}

// ---- 記事本文の取得（SURGEニュースの記事表示用） ----
function metaContent(html, prop) {
  const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
  const re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i');
  const m = html.match(re) || html.match(re2);
  return m ? stripTags(m[1]) : '';
}
function extractParagraphs(html) {
  let region = html;
  const i = html.indexOf('article_body');
  if (i >= 0) {
    const tagEnd = html.indexOf('>', i);
    region = html.slice(tagEnd + 1, tagEnd + 120000);
    const end = region.search(/関連リンク|関連記事|あわせて読みたい/);
    if (end > 0) region = region.slice(0, end);
  }
  const text = region
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '\n');
  const seen = new Set();
  return text.split(/\n+/)
    .map(t => stripTags(t).replace(/^[\s　]+/, '').trim())
    .filter(t => t.length >= 25 && !seen.has(t) && seen.add(t))
    .filter(t => !/JavaScript|コメント|スレッドを投稿|フォローする|ログイン/.test(t))
    .slice(0, 120);
}
async function fetchArticle(target) {
  const u = new URL(target);
  if (u.protocol !== 'https:') throw new Error('https only');
  const res = await fetch(u.toString(), {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('http ' + res.status);
  const html = await res.text();
  let paragraphs = extractParagraphs(html);
  if (!paragraphs.length) throw new Error('no paragraphs');
  const pages = [paragraphs];
  // 2ページ以上ある記事は続きも取得してつなげる
  const pageNums = [...html.matchAll(/[?&]page=(\d+)/g)].map(m => parseInt(m[1], 10));
  const maxPage = Math.min(5, Math.max(1, ...pageNums));
  for (let pg = 2; pg <= maxPage; pg++) {
    try {
      const pu = new URL(u.toString());
      pu.searchParams.set('page', String(pg));
      const pres = await fetch(pu.toString(), {
        headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
        signal: AbortSignal.timeout(15000),
      });
      if (!pres.ok) break;
      const more = extractParagraphs(await pres.text());
      const seen = new Set(paragraphs);
      const fresh = more.filter(t => !seen.has(t));
      if (!fresh.length) break;
      pages.push(fresh);
      paragraphs = paragraphs.concat(fresh);
    } catch (e) { break; }
  }
  return {
    title: metaContent(html, 'og:title'),
    image: metaContent(html, 'og:image'),
    description: metaContent(html, 'og:description'),
    paragraphs,
    pages,
    url: u.toString(),
  };
}

// ---- 翻訳・英単語辞書（SURGE翻訳用） ----
async function translateText(q, sl, tl) {
  // 1) Google翻訳の公開エンドポイント
  try {
    const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + sl + '&tl=' + tl + '&dt=t&dt=bd&q=' + encodeURIComponent(q);
    const res = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const data = await res.json();
      const text = (data[0] || []).map(x => x[0]).join('');
      if (text) return { text, detected: data[2] || sl, engine: 'google' };
    }
  } catch (e) {}
  // 2) MyMemory
  try {
    const pair = (sl === 'auto' ? 'ja' : sl) + '|' + tl;
    const res = await fetch('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q) + '&langpair=' + encodeURIComponent(pair),
      { signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const data = await res.json();
      const text = data?.responseData?.translatedText || '';
      if (text && !/MYMEMORY WARNING/.test(text)) return { text, detected: sl, engine: 'mymemory' };
    }
  } catch (e) {}
  throw new Error('translate unavailable');
}
async function lookupDict(word) {
  const out = { word, entries: [], jisho: [] };
  try {
    const res = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word),
      { signal: AbortSignal.timeout(12000) });
    if (res.ok) out.entries = await res.json();
  } catch (e) {}
  try {
    const res = await fetch('https://jisho.org/api/v1/search/words?keyword=' + encodeURIComponent(word),
      { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
    if (res.ok) {
      const data = await res.json();
      out.jisho = (data.data || []).slice(0, 8);
    }
  } catch (e) {}
  if (!out.entries.length && !out.jisho.length) throw new Error('dict unavailable');
  return out;
}

// ---- 乗り換え案内（SURGE路線情報用、Yahoo!路線情報） ----
function stripTagsRoute(html) {
  return html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}
async function fetchRoute(from, to, dt, type) {
  const u = new URL('https://transit.yahoo.co.jp/search/result');
  u.searchParams.set('from', from);
  u.searchParams.set('to', to);
  u.searchParams.set('y', String(dt.getUTCFullYear()));
  u.searchParams.set('m', String(dt.getUTCMonth() + 1));
  u.searchParams.set('d', String(dt.getUTCDate()));
  u.searchParams.set('hh', String(dt.getUTCHours()));
  const mm = dt.getUTCMinutes();
  u.searchParams.set('m1', String(Math.floor(mm / 10)));
  u.searchParams.set('m2', String(mm % 10));
  u.searchParams.set('type', String(type)); // 1=出発 4=到着 3=始発 2=終電
  u.searchParams.set('s', '0');
  const res = await fetch(u.toString(), {
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('route fetch ' + res.status);
  const html = await res.text();
  const routes = [];
  const sections = html.split(/<section id="route\d+">/).slice(1, 7);
  for (const sec of sections) {
    const clean = sec.replace(/<!-- -->/g, '');
    const timeM = clean.match(/<li class="time">([\d:]+)<span class="small">→<\/span>(?:<em>)?([\d:]+)(?:<\/em>)?<span class="small">（([^）]+)）<\/span>/);
    const fareM = clean.match(/<li class="fare">([\s\S]*?)<\/li>/);
    const transferM = clean.match(/乗換:<em>(\d+)回<\/em>/);
    const distM = clean.match(/<li class="distance"[^>]*>([^<]+)<\/li>/);
    const badges = [];
    if (clean.includes('icnPriTime')) badges.push('早い');
    if (clean.includes('icnPriTrans')) badges.push('楽');
    if (clean.includes('icnPriFare')) badges.push('安い');
    // 駅と区間を順番に拾う
    const steps = [];
    const tokenRe = /<div class="station">([\s\S]*?)<\/dl><\/div>|<li class="transport">([\s\S]*?)<\/li>|<li class="platform">([\s\S]*?)<\/li>/g;
    let m;
    while ((m = tokenRe.exec(clean)) !== null) {
      if (m[1] !== undefined) {
        const times = [...m[1].matchAll(/<li>([\d:]+)<\/li>/g)].map(x => x[1]);
        const nameM = m[1].match(/<dt><a[^>]*>([^<]+)<\/a>/);
        const kind = m[1].includes('icnStaDep') ? '発' : m[1].includes('icnStaArr') ? '着' : '乗換';
        if (nameM) steps.push({ type: 'station', name: stripTagsRoute(nameM[1]), times, kind });
      } else if (m[2] !== undefined) {
        const colorM = m[2].match(/border-color:(#[0-9a-fA-F]+)/);
        const destM = m[2].match(/<span class="destination">([\s\S]*?)<\/span><\/div>/);
        let line = stripTagsRoute(m[2].replace(/<span class="destination">[\s\S]*$/, ''));
        steps.push({ type: 'line', name: line, dest: destM ? stripTagsRoute(destM[1]) : '', color: colorM ? colorM[1] : '' });
      } else if (m[3] !== undefined) {
        const plat = stripTagsRoute(m[3]);
        const last = steps[steps.length - 1];
        if (last && last.type === 'line') last['platform'] = plat;
      }
    }
    if (timeM && steps.length) {
      routes.push({
        depart: timeM[1], arrive: timeM[2], duration: timeM[3],
        fare: fareM ? stripTagsRoute(fareM[1]) : '',
        transfers: transferM ? Number(transferM[1]) : 0,
        distance: distM ? distM[1].trim() : '',
        badges, steps
      });
    }
  }
  if (!routes.length) throw new Error('route not found');
  return { from, to, routes, source: u.toString() };
}

// ---- 遅延情報（Yahoo!路線情報 運行情報） ----
async function fetchDelay(area) {
  const res = await fetch('https://transit.yahoo.co.jp/diainfo/area/' + area, {
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('delay fetch ' + res.status);
  const html = (await res.text()).replace(/<!-- -->/g, '');
  const lines = [];
  const seen = new Set();
  const re = /<a href="\/diainfo\/(\d+)\/0"><dl><dt class="title">([^<]+)<\/dt><dd class="subText colTrouble">(?:<span class="icnAlert"><\/span>)?([^<]+)<\/dd>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const name = stripTagsRoute(m[2]);
    if (seen.has(name)) continue;
    seen.add(name);
    lines.push({ id: m[1], name, status: stripTagsRoute(m[3]) });
  }
  return { area, lines };
}

// ---- 遅延の詳細（路線ごとの運行情報） ----
async function fetchDelayDetail(id) {
  const res = await fetch('https://transit.yahoo.co.jp/diainfo/' + id + '/0', {
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error('delay detail ' + res.status);
  const html = (await res.text()).replace(/<!-- -->/g, '');
  const main = html.slice(html.indexOf('id="main"'));
  const text = stripTagsRoute(main.replace(/<script[\s\S]*?<\/script>/g, ''));
  // 「路線名 路線を登録 状態 詳細 （掲載時刻）」の形を切り出す
  const m = text.match(/路線を登録\s*(\S+)\s+([\s\S]*?)（([^）]*掲載)）/);
  if (m) return { id, status: m[1], detail: m[2].trim(), updated: m[3] };
  if (/平常運転/.test(text)) return { id, status: '平常運転', detail: '現在、平常通り運転しています。', updated: '' };
  throw new Error('delay detail parse');
}

export default {
  async fetch(request, env, ctx) {
    const cors = {
      'Access-Control-Allow-Origin': 'https://www.surge.f5.si',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors });
    }
    const url = new URL(request.url);
    const delayDetail = url.searchParams.get('delay_detail') || '';
    if (delayDetail) {
      try {
        if (!/^\d+$/.test(delayDetail)) throw new Error('bad id');
        const r = await fetchDelayDetail(delayDetail);
        return Response.json(r, { headers: cors });
      } catch (e) {
        return Response.json({ error: 'delay detail unavailable' }, { status: 502, headers: cors });
      }
    }
    const delayArea = url.searchParams.get('delay_area') || '';
    if (delayArea) {
      try {
        const area = ['2','3','4','5','6','7','8','9'].includes(delayArea) ? delayArea : '4';
        const r = await fetchDelay(area);
        return Response.json(r, { headers: cors });
      } catch (e) {
        return Response.json({ error: 'delay unavailable' }, { status: 502, headers: cors });
      }
    }
    const routeFrom = url.searchParams.get('route_from') || '';
    if (routeFrom) {
      try {
        const routeTo = url.searchParams.get('route_to') || '';
        const when = url.searchParams.get('route_when') || '';
        const type = Number(url.searchParams.get('route_type') || '1');
        const dt = when ? new Date(new Date(when).getTime() + 9 * 60 * 60 * 1000) : new Date(Date.now() + 9 * 60 * 60 * 1000);
        const r = await fetchRoute(routeFrom.slice(0, 60), routeTo.slice(0, 60), dt, type);
        return Response.json(r, { headers: cors });
      } catch (e) {
        return Response.json({ error: 'route unavailable' }, { status: 502, headers: cors });
      }
    }
    const translateQ = url.searchParams.get('translate') || '';
    if (translateQ) {
      try {
        const sl = url.searchParams.get('sl') || 'auto';
        const tl = url.searchParams.get('tl') || 'en';
        const r = await translateText(translateQ.slice(0, 2000), sl, tl);
        return Response.json(r, { headers: cors });
      } catch (e) {
        return Response.json({ error: 'translate unavailable' }, { status: 502, headers: cors });
      }
    }
    const dictWord = url.searchParams.get('dict') || '';
    if (dictWord) {
      try {
        const r = await lookupDict(dictWord.slice(0, 60));
        return Response.json(r, { headers: { ...cors, 'Cache-Control': 'public, max-age=86400' } });
      } catch (e) {
        return Response.json({ error: 'dict unavailable' }, { status: 502, headers: cors });
      }
    }
    const articleUrl = url.searchParams.get('article') || '';
    if (articleUrl) {
      try {
        const article = await fetchArticle(articleUrl);
        return Response.json({ article }, { headers: { ...cors, 'Cache-Control': 'public, max-age=3600' } });
      } catch (e) {
        return Response.json({ error: 'article unavailable' }, { status: 502, headers: cors });
      }
    }
    const q = url.searchParams.get('q') || '';
    if (!q) {
      return Response.json({ error: 'q is required' }, { status: 400, headers: cors });
    }
    const tbm = url.searchParams.get('tbm') || '';
    const start = parseInt(url.searchParams.get('start') || '0', 10) || 0;

    const cache = caches.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    const cached = await cache.match(cacheKey);
    if (cached) {
      const body = await cached.text();
      return new Response(body, {
        headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'X-Cache': 'HIT' },
      });
    }

    const finish = (payload, engine) => {
      const body = JSON.stringify(payload);
      const response = new Response(body, {
        headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'X-Cache': 'MISS', 'X-Engine': engine },
      });
      const toCache = new Response(body, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      });
      ctx.waitUntil(cache.put(cacheKey, toCache));
      return response;
    };

    try {
      if (tbm === 'vid') {
        const r = await fetchYahooVideo(q, start);
        return finish({ search_information: { query_displayed: q, organic_results_count: r.items.length, next_start: r.nextStart }, organic_results: r.items }, 'yahoo-video');
      }
      if (tbm === 'isch') {
        const r = await fetchYahooImage(q, start);
        return finish({ search_information: { query_displayed: q, organic_results_count: r.items.length, next_start: r.nextStart }, images_results: r.items }, 'yahoo-image');
      }
      if (tbm === 'nws') {
        const r = await fetchYahooNews(q);
        return finish({ search_information: { query_displayed: q, organic_results_count: r.items.length, next_start: r.nextStart }, news_results: r.items }, 'yahoo-news');
      }
      if (tbm === 'rt') {
        const r = await fetchYahooRealtime(q, start);
        return finish({ search_information: { query_displayed: q, organic_results_count: r.items.length, next_start: r.nextStart }, realtime_results: r.items }, 'yahoo-realtime');
      }
      const r = await fetchYahooWeb(q, start);
      return finish({ search_information: { query_displayed: q, organic_results_count: r.items.length, next_start: r.nextStart }, organic_results: r.items }, 'yahoo-web');
    } catch (e) { /* fall through to fallbacks */ }

    if (!tbm) {
      try {
        const r = await fetchDdgViaJina(q, start);
        return finish({ search_information: { query_displayed: q, organic_results_count: r.items.length, next_start: r.nextStart }, organic_results: r.items }, 'ddg-jina');
      } catch (e) { /* fall through */ }
    }

    if (tbm === 'rt') {
      return Response.json({ error: 'realtime unavailable', realtime_results: [] }, { status: 502, headers: cors });
    }

    // 最終フォールバック: Scrappa
    const params = new URLSearchParams({ query: q, hl: 'ja', gl: 'jp' });
    if (tbm) params.set('tbm', tbm);
    if (start > 0) params.set('start', String(start));
    const res = await fetch('https://scrappa.co/api/search?' + params.toString(), {
      headers: { 'X-API-KEY': env.SCRAPPA_API_KEY, 'Accept': 'application/json' },
    });
    const body = await res.text();
    const response = new Response(body, {
      status: res.status,
      headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'X-Cache': 'MISS', 'X-Engine': 'scrappa' },
    });
    if (res.ok) {
      const toCache = new Response(body, {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
      });
      ctx.waitUntil(cache.put(cacheKey, toCache));
    }
    return response;
  },
};
