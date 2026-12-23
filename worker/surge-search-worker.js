// SURGE 検索用中継 Worker（v19：夜間PTS価格 fin_pts 追加）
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

// ---- ファイナンス（SURGEファイナンス用、Yahoo!ファイナンス） ----
async function fetchFinanceQuote(symbol, range) {
  const intervals = { '1d': '5m', '5d': '15m', '1mo': '1d', '6mo': '1d', '1y': '1d' };
  const interval = intervals[range] || '5m';
  const u = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol)
    + '?interval=' + interval + '&range=' + range;
  const res = await fetch(u, {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept-Language': 'ja-JP,ja;q=0.9' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('finance http ' + res.status);
  const data = await res.json();
  const r = data?.chart?.result?.[0];
  if (!r || !r.meta) throw new Error('finance empty');
  const m = r.meta;
  const ts = r.timestamp || [];
  const closes = r.indicators?.quote?.[0]?.close || [];
  let points = [];
  for (let i = 0; i < ts.length; i++) {
    if (closes[i] != null && isFinite(closes[i])) points.push([ts[i], closes[i]]);
  }
  if (points.length > 180) {
    const step = Math.ceil(points.length / 180);
    const sampled = points.filter((_, i) => i % step === 0);
    if (sampled[sampled.length - 1] !== points[points.length - 1]) sampled.push(points[points.length - 1]);
    points = sampled;
  }
  const price = m.regularMarketPrice;
  // chartPreviousCloseは表示期間の直前終値なので、1日以外では前日終値を前日比%から逆算する
  let prev = (range === '1d') ? (m.chartPreviousClose ?? m.previousClose ?? null) : null;
  if (prev == null && price != null && m.regularMarketChangePercent != null) {
    prev = price / (1 + m.regularMarketChangePercent / 100);
  }
  return {
    symbol: m.symbol || symbol,
    name: m.longName || m.shortName || symbol,
    price,
    prevClose: prev,
    change: (price != null && prev != null) ? price - prev : (m.regularMarketChange ?? null),
    changePercent: m.regularMarketChangePercent ?? ((price != null && prev) ? (price - prev) / prev * 100 : null),
    currency: m.currency || '',
    time: m.regularMarketTime || null,
    open: m.regularMarketOpen ?? null,
    high: m.regularMarketDayHigh ?? null,
    low: m.regularMarketDayLow ?? null,
    volume: m.regularMarketVolume ?? null,
    points,
  };
}
async function fetchFinance(symbols, range) {
  const settled = await Promise.allSettled(symbols.map(s => fetchFinanceQuote(s, range)));
  const items = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') items.push(r.value);
    else items.push({ symbol: symbols[i], error: true });
  });
  return { items, range, fetchedAt: Math.floor(Date.now() / 1000) };
}
// 夜間PTS価格（株探モバイル版の銘柄ページから抽出。15分ディレイ）
async function fetchPtsOne(code) {
  const res = await fetch('https://s.kabutan.jp/stocks/' + code, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('pts http ' + res.status);
  const html = await res.text();
  const m = html.match(/>PTS<\/div>[\s\S]{0,300}?<p class="text-slate-700 leading-6">([\d,.]+)<\/p>[\s\S]{0,400}?\((\d{1,2}:\d{2})\)/);
  if (!m) throw new Error('pts not found');
  const price = parseFloat(m[1].replace(/,/g, ''));
  if (!isFinite(price) || price <= 0) throw new Error('pts bad price');
  return { price, time: m[2] };
}
async function fetchPts(codes) {
  const settled = await Promise.allSettled(codes.map(c => fetchPtsOne(c)));
  const items = {};
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') items[codes[i]] = r.value;
  });
  return { items, fetchedAt: Math.floor(Date.now() / 1000) };
}
async function searchFinance(q) {
  const items = [];
  const seen = new Set();
  const push = (symbol, name, market) => {
    if (!symbol || seen.has(symbol) || items.length >= 12) return;
    seen.add(symbol);
    items.push({ symbol, name: name || symbol, market: market || '' });
  };
  if (/^[0-9]{4}[A-Za-z]?$/.test(q)) push(q.toUpperCase() + '.T', '証券コード ' + q.toUpperCase(), '東証');
  // 日本語名はYahoo!ファイナンスの検索結果から拾う
  try {
    const res = await fetch('https://finance.yahoo.co.jp/search/?query=' + encodeURIComponent(q), {
      headers: { 'User-Agent': UA, 'Accept-Language': 'ja-JP,ja;q=0.9' },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const html = await res.text();
      const re = /href="\/quote\/([0-9A-Z]{4})\.T"[^>]*>[\s\S]*?<span>([^<]+)<\/span>[\s\S]*?<li class="MultipurposeName__supplement__[^"]*">[0-9A-Z]{4}<\/li><li class="MultipurposeName__supplement__[^"]*">([^<]+)<\/li>/g;
      let m;
      while ((m = re.exec(html)) !== null) push(m[1] + '.T', stripTags(m[2]), stripTags(m[3]));
    }
  } catch (e) {}
  // 英字・コードはYahoo Financeの検索APIでも補う
  if (/^[\x20-\x7e]+$/.test(q)) {
    try {
      const res = await fetch('https://query2.finance.yahoo.com/v1/finance/search?q=' + encodeURIComponent(q) + '&quotesCount=8&newsCount=0', {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const data = await res.json();
        for (const x of (data.quotes || [])) {
          if (x.symbol && (x.quoteType === 'EQUITY' || x.quoteType === 'ETF' || x.quoteType === 'INDEX')) {
            push(x.symbol, x.longname || x.shortname || x.symbol, x.exchDisp || x.exchange || '');
          }
        }
      }
    } catch (e) {}
  }
  return { items };
}

// ---- ファイナンス専用ログイン・保有（SURGEファイナンス個人エリア、複数ユーザー対応） ----
// 保有データは公開コードに置かず、KV（FIN_KV、キー接頭辞 fin:）にだけ保存する。
// アカウント fin:account:<id小文字>、ポートフォリオ fin:portfolio:<id小文字>、失敗ロック fin:fail:<id小文字>。
// 引き継ぎコード（旧セットアップコード）は任意。正しいコードで登録した人だけ、未引き継ぎの
// 旧シード fin:portfolio を自分のポートフォリオへ引き継げる（fin:claimed で二重引き継ぎ防止）。
const FIN_SETUP_HASH = '6d2be92c9a43a7420c5489c13d49fc14bb6f52c7d933452c18dc00345c816ad1';
const FIN_ITERATIONS = 100000;
const FIN_SESSION_TTL = 7 * 24 * 60 * 60;

function bytesToB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
function bytesToB64Url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function pbkdf2B64(password, saltB64, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64ToBytes(saltB64), iterations }, key, 256);
  return bytesToB64(new Uint8Array(bits));
}
function timingSafeEqual(a, b) {
  const x = String(a || ''), y = String(b || '');
  let diff = x.length ^ y.length;
  const len = Math.max(x.length, y.length);
  for (let i = 0; i < len; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}
async function finIssueSession(env, id) {
  const token = bytesToB64Url(crypto.getRandomValues(new Uint8Array(32)));
  const exp = Math.floor(Date.now() / 1000) + FIN_SESSION_TTL;
  await env.FIN_KV.put('fin:session:' + await sha256Hex(token),
    JSON.stringify({ id, exp }), { expirationTtl: FIN_SESSION_TTL });
  return { token, exp };
}
async function finAuthSession(request, env) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const key = 'fin:session:' + await sha256Hex(m[1].trim());
  const raw = await env.FIN_KV.get(key);
  if (!raw) return null;
  let session;
  try { session = JSON.parse(raw); } catch (e) { return null; }
  if (!session || !session.exp || session.exp < Math.floor(Date.now() / 1000)) {
    await env.FIN_KV.delete(key);
    return null;
  }
  return { ...session, key };
}
function finValidatePortfolio(body) {
  if (!body || typeof body !== 'object') return null;
  const cash = Number(body.cash);
  if (!isFinite(cash) || cash < 0 || cash > 1e12) return null;
  if (!Array.isArray(body.holdings) || body.holdings.length > 50) return null;
  const holdings = [];
  for (const h of body.holdings) {
    if (!h || typeof h !== 'object') return null;
    const symbol = String(h.symbol || '').trim();
    const name = String(h.name || '').trim().slice(0, 80);
    const shares = Number(h.shares);
    const buyPrice = Number(h.buyPrice);
    if (!/^[A-Za-z0-9^.\-=]{1,15}$/.test(symbol)) return null;
    if (!name) return null;
    if (!isFinite(shares) || shares <= 0 || shares > 1e9) return null;
    if (!isFinite(buyPrice) || buyPrice < 0 || buyPrice > 1e9) return null;
    holdings.push({ symbol, name, shares, buyPrice });
  }
  // 設定: 保有を追加したら現金から購入額を引くか（既定ON。設定がない旧データもONとして扱う）
  const deductCashOnAdd = !(body.settings && body.settings.deductCashOnAdd === false);
  return { cash, holdings, settings: { deductCashOnAdd } };
}

export default {
  async fetch(request, env, ctx) {
    const cors = {
      'Access-Control-Allow-Origin': 'https://www.surge.f5.si',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors });
    }
    const url = new URL(request.url);
    // ファイナンス専用ログイン・保有（fin_register 等。fin_search / finance とは別）
    const finAuthParam = ['fin_register', 'fin_login', 'fin_logout', 'fin_status', 'fin_portfolio', 'fin_password']
      .find(k => url.searchParams.has(k));
    if (finAuthParam) {
      const finHeaders = { ...cors, 'Cache-Control': 'no-store' };
      const finErr = (status, error) => Response.json({ error }, { status, headers: finHeaders });
      if (!env || !env.FIN_KV) return finErr(503, 'not configured');
      let body = null;
      if (request.method === 'POST') {
        try { body = await request.json(); } catch (e) { body = null; }
      }
      try {
        if (finAuthParam === 'fin_status') {
          if (request.method !== 'GET') return finErr(405, 'method not allowed');
          return Response.json({ ok: true, multi: true }, { headers: finHeaders });
        }
        if (finAuthParam === 'fin_register') {
          if (request.method !== 'POST') return finErr(405, 'method not allowed');
          const id = String(body?.id || '');
          const password = String(body?.password || '');
          const setupCode = String(body?.setupCode || '');
          if (!/^[A-Za-z0-9_-]{3,32}$/.test(id)) return finErr(400, 'invalid id');
          if (password.length < 8 || password.length > 200) return finErr(400, 'invalid password');
          const idKey = id.toLowerCase();
          if (await env.FIN_KV.get('fin:account:' + idKey)) return finErr(409, 'id taken');
          // 引き継ぎコードは任意。入力があって違う場合だけ拒否する
          const hasCode = setupCode.length > 0;
          if (hasCode && !timingSafeEqual(await sha256Hex(setupCode), FIN_SETUP_HASH)) {
            return finErr(403, 'invalid setup code');
          }
          const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
          const hash = await pbkdf2B64(password, salt, FIN_ITERATIONS);
          await env.FIN_KV.put('fin:account:' + idKey, JSON.stringify({
            id, salt, hash, iterations: FIN_ITERATIONS, createdAt: Math.floor(Date.now() / 1000),
          }));
          // 正しい引き継ぎコードの登録者だけ、未引き継ぎの旧シードを引き継ぐ
          let portfolio = { cash: 0, holdings: [], settings: { deductCashOnAdd: true } };
          if (hasCode && !(await env.FIN_KV.get('fin:claimed'))) {
            const seedRaw = await env.FIN_KV.get('fin:portfolio');
            if (seedRaw) {
              try {
                const parsed = finValidatePortfolio(JSON.parse(seedRaw));
                if (parsed) portfolio = parsed;
              } catch (e) { /* 壊れたシードは空として引き継ぐ */ }
              await env.FIN_KV.delete('fin:portfolio');
            }
            await env.FIN_KV.put('fin:claimed', JSON.stringify({
              id, claimedAt: Math.floor(Date.now() / 1000),
            }));
          }
          await env.FIN_KV.put('fin:portfolio:' + idKey, JSON.stringify(portfolio));
          await env.FIN_KV.delete('fin:fail:' + idKey);
          const session = await finIssueSession(env, id);
          return Response.json({ ok: true, id, ...session }, { headers: finHeaders });
        }
        if (finAuthParam === 'fin_login') {
          if (request.method !== 'POST') return finErr(405, 'method not allowed');
          const now = Math.floor(Date.now() / 1000);
          const id = String(body?.id || '');
          const password = String(body?.password || '');
          const idKey = id.toLowerCase();
          // 失敗ロックはIDごと（他人の失敗で全体がロックされない）
          const failKey = 'fin:fail:' + idKey;
          let fail = null;
          try { fail = JSON.parse(await env.FIN_KV.get(failKey) || 'null'); } catch (e) { fail = null; }
          if (fail && fail.lockedUntil && fail.lockedUntil > now) return finErr(429, 'locked');
          if (fail && fail.lockedUntil && fail.lockedUntil <= now) {
            fail = null;
            await env.FIN_KV.delete(failKey);
          }
          let account = null;
          try { account = JSON.parse(await env.FIN_KV.get('fin:account:' + idKey) || 'null'); } catch (e) { account = null; }
          let ok = false;
          if (account && account.salt && account.hash) {
            const hash = await pbkdf2B64(password, account.salt, account.iterations || FIN_ITERATIONS);
            ok = timingSafeEqual(hash, account.hash);
          }
          if (!ok) {
            const count = ((fail && fail.count) || 0) + 1;
            const record = { count, updatedAt: now };
            if (count >= 5) record.lockedUntil = now + 15 * 60;
            await env.FIN_KV.put(failKey, JSON.stringify(record), { expirationTtl: 3600 });
            return finErr(count >= 5 ? 429 : 401, count >= 5 ? 'locked' : 'invalid credentials');
          }
          await env.FIN_KV.delete(failKey);
          const session = await finIssueSession(env, account.id);
          return Response.json({ ok: true, id: account.id, ...session }, { headers: finHeaders });
        }
        // 以降はログイン必須
        const session = await finAuthSession(request, env);
        if (!session) return finErr(401, 'unauthorized');
        if (finAuthParam === 'fin_logout') {
          if (request.method !== 'POST') return finErr(405, 'method not allowed');
          await env.FIN_KV.delete(session.key);
          return Response.json({ ok: true }, { headers: finHeaders });
        }
        if (finAuthParam === 'fin_portfolio' && request.method === 'GET') {
          const raw = await env.FIN_KV.get('fin:portfolio:' + String(session.id || '').toLowerCase());
          let portfolio = { cash: 0, holdings: [], settings: { deductCashOnAdd: true } };
          if (raw) {
            try {
              const parsed = finValidatePortfolio(JSON.parse(raw));
              if (parsed) portfolio = parsed;
            } catch (e) { /* 壊れた値は空として返す */ }
          }
          return Response.json(portfolio, { headers: finHeaders });
        }
        if (finAuthParam === 'fin_portfolio' && request.method === 'POST') {
          const portfolio = finValidatePortfolio(body);
          if (!portfolio) return finErr(400, 'invalid portfolio');
          await env.FIN_KV.put('fin:portfolio:' + String(session.id || '').toLowerCase(), JSON.stringify(portfolio));
          return Response.json({ ok: true, ...portfolio }, { headers: finHeaders });
        }
        if (finAuthParam === 'fin_password') {
          if (request.method !== 'POST') return finErr(405, 'method not allowed');
          const currentPassword = String(body?.currentPassword || '');
          const newPassword = String(body?.newPassword || '');
          if (newPassword.length < 8 || newPassword.length > 200) return finErr(400, 'invalid password');
          const idKey = String(session.id || '').toLowerCase();
          let account = null;
          try { account = JSON.parse(await env.FIN_KV.get('fin:account:' + idKey) || 'null'); } catch (e) { account = null; }
          if (!account) return finErr(401, 'unauthorized');
          const currentHash = await pbkdf2B64(currentPassword, account.salt, account.iterations || FIN_ITERATIONS);
          if (!timingSafeEqual(currentHash, account.hash)) return finErr(401, 'invalid credentials');
          const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
          account.salt = salt;
          account.hash = await pbkdf2B64(newPassword, salt, FIN_ITERATIONS);
          account.iterations = FIN_ITERATIONS;
          await env.FIN_KV.put('fin:account:' + idKey, JSON.stringify(account));
          // 同じIDの他のセッションだけ無効化する（今のセッションと他ユーザーは残す）
          try {
            if (env.FIN_KV.list) {
              const listed = await env.FIN_KV.list({ prefix: 'fin:session:' });
              for (const k of (listed.keys || [])) {
                if (k.name === session.key) continue;
                let other = null;
                try { other = JSON.parse(await env.FIN_KV.get(k.name) || 'null'); } catch (e) { other = null; }
                if (other && String(other.id || '').toLowerCase() === idKey) {
                  await env.FIN_KV.delete(k.name);
                }
              }
            }
          } catch (e) { /* 一覧が取れなくても変更自体は完了 */ }
          return Response.json({ ok: true }, { headers: finHeaders });
        }
        return finErr(405, 'method not allowed');
      } catch (e) {
        return finErr(500, 'error');
      }
    }
    // 企業アイコンのプロキシ（?fin_icon=<ドメイン>）
    // DuckDuckGoのアイコン取得は、アイコンが無いドメインに404を返すが本文が
    // グレーの矢印PNGのため、img直接だと読み込み成功扱いになってしまう。
    // ここでステータスを確認し、無い時は画像でない404を返し直す。
    if (url.searchParams.has('fin_icon')) {
      if (request.method !== 'GET') {
        return new Response('method not allowed', { status: 405, headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8' } });
      }
      const domain = (url.searchParams.get('fin_icon') || '').toLowerCase();
      const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
      const valid = domain.length >= 4 && domain.length <= 253
        && new RegExp('^' + label + '(?:\\.' + label + ')*\\.[a-z]{2,63}$').test(domain);
      if (!valid) {
        return new Response('bad domain', { status: 400, headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
      }
      try {
        const res = await fetch('https://icons.duckduckgo.com/ip3/' + domain + '.ico', {
          headers: { 'User-Agent': UA },
          signal: AbortSignal.timeout(8000),
        });
        const type = res.headers.get('content-type') || '';
        const len = Number(res.headers.get('content-length') || 0);
        if (res.status !== 200 || !type.startsWith('image/') || len > 524288) {
          return new Response('icon not found', {
            status: 404,
            headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
          });
        }
        return new Response(res.body, {
          status: 200,
          headers: { ...cors, 'Content-Type': type, 'Cache-Control': 'public, max-age=604800' },
        });
      } catch (e) {
        return new Response('icon unavailable', {
          status: 502,
          headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
        });
      }
    }
    const finance = url.searchParams.get('finance') || '';
    if (finance) {
      try {
        const symbols = [...new Set(finance.split(',').map(s => s.trim()).filter(s => /^[A-Za-z0-9^.\-=]{1,15}$/.test(s)))].slice(0, 24);
        if (!symbols.length) throw new Error('bad symbols');
        const rangeParam = url.searchParams.get('range') || '1d';
        const range = ['1d', '5d', '1mo', '6mo', '1y'].includes(rangeParam) ? rangeParam : '1d';
        const r = await fetchFinance(symbols, range);
        return Response.json(r, { headers: { ...cors, 'Cache-Control': 'public, max-age=60' } });
      } catch (e) {
        return Response.json({ error: 'finance unavailable' }, { status: 502, headers: cors });
      }
    }
    const finSearch = url.searchParams.get('fin_search') || '';
    if (finSearch) {
      try {
        const r = await searchFinance(finSearch.slice(0, 60));
        return Response.json(r, { headers: { ...cors, 'Cache-Control': 'public, max-age=3600' } });
      } catch (e) {
        return Response.json({ error: 'fin search unavailable', items: [] }, { status: 502, headers: cors });
      }
    }
    const finPts = url.searchParams.get('fin_pts') || '';
    if (finPts) {
      const codes = [...new Set(finPts.split(',').map(s => s.trim().toUpperCase()).filter(s => /^[0-9A-Z]{4}$/.test(s)))].slice(0, 24);
      try {
        const r = codes.length ? await fetchPts(codes) : { items: {} };
        return Response.json(r, { headers: { ...cors, 'Cache-Control': 'public, max-age=60' } });
      } catch (e) {
        return Response.json({ items: {} }, { headers: { ...cors, 'Cache-Control': 'public, max-age=60' } });
      }
    }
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
