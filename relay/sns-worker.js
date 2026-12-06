// SNSの話題（Cloudflare Workers 用）
// Bluesky で「地震」「揺れ」を含む日本語の投稿（直近10分）を検索し、
//  ① 投稿に出てくる都道府県を、書いた人の数で数える
//  ② 地震が起きた直後だけ、AI（Claude）で要約する。3人以上が別々に同じことを書いているものだけを残す
// を返す。投稿の本文やアカウント名は保存しない（メモリに最長2分だけ持つ）。
// Cloudflare のダッシュボードに貼り付けて使うため、追加のパッケージは使わず fetch で呼ぶ。
//
// 設定（Workers の Settings → Variables and Secrets に「Secret」で入れる）：
//   BSKY_HANDLE        … Bluesky のアカウント（例：example.bsky.social）
//   BSKY_APP_PASSWORD  … Bluesky の「アプリパスワード」（ふだんのパスワードではない）
//   ANTHROPIC_API_KEY  … Claude の API キー（入れなければ要約はせず、地名の数だけ返す）
//   AI_PER_DAY         … 1日に要約する回数の上限（入れなければ 100）

const APP = 'https://4mtngcmj55-source.github.io';
const BSKY = 'https://bsky.social';
const WINDOW_MIN = 10;            // 何分前までの投稿を見るか
const CACHE_MS = 60e3;            // 地名の数え直しは1分に1回まで
const AI_CACHE_MS = 120e3;        // 要約は2分に1回まで
const AI_MIN_POSTS = 15;          // これより投稿が少ないときは要約しない
const MIN_AUTHORS = 3;            // 要約の1項目に必要な、別々の人の数

// 都道府県。別の言葉と紛れやすいもの（大分＝だいぶ、三重、山口・石川＝名字）は「県・市」付きのときだけ数える
const PREFS = [
  ['北海道', ['北海道', '札幌', '旭川', '函館', '釧路', '帯広']], ['青森', ['青森', '八戸']], ['岩手', ['岩手', '盛岡']],
  ['宮城', ['宮城', '仙台']], ['秋田', ['秋田']], ['山形', ['山形']], ['福島', ['福島', 'いわき', '郡山', '会津']],
  ['茨城', ['茨城', '水戸', 'つくば']], ['栃木', ['栃木', '宇都宮']], ['群馬', ['群馬', '前橋', '高崎']],
  ['埼玉', ['埼玉', 'さいたま', '川越']], ['千葉', ['千葉', '船橋', '柏市', '銚子']], ['東京', ['東京', '都内', '23区', '八王子']],
  ['神奈川', ['神奈川', '横浜', '川崎', '相模原', '横須賀', '湘南']], ['新潟', ['新潟']], ['富山', ['富山']],
  ['石川', ['石川県', '金沢', '能登', '輪島']], ['福井', ['福井']], ['山梨', ['山梨', '甲府']], ['長野', ['長野', '松本市', '諏訪']],
  ['岐阜', ['岐阜', '飛騨']], ['静岡', ['静岡', '浜松', '沼津', '伊豆']], ['愛知', ['愛知', '名古屋', '豊橋', '豊田市']],
  ['三重', ['三重県', '津市', '四日市', '伊勢']], ['滋賀', ['滋賀', '大津']], ['京都', ['京都']], ['大阪', ['大阪', '堺市']],
  ['兵庫', ['兵庫', '神戸', '姫路', '淡路']], ['奈良', ['奈良']], ['和歌山', ['和歌山', '白浜']], ['鳥取', ['鳥取']],
  ['島根', ['島根', '松江', '出雲']], ['岡山', ['岡山', '倉敷']], ['広島', ['広島', '福山']], ['山口', ['山口県', '山口市', '下関']],
  ['徳島', ['徳島']], ['香川', ['香川', '高松']], ['愛媛', ['愛媛', '松山']], ['高知', ['高知']],
  ['福岡', ['福岡', '北九州', '博多', '久留米']], ['佐賀', ['佐賀']], ['長崎', ['長崎', '佐世保', '対馬', '五島']],
  ['熊本', ['熊本', '阿蘇']], ['大分', ['大分県', '大分市', '別府']], ['宮崎', ['宮崎', '日向', '都城']],
  ['鹿児島', ['鹿児島', '奄美', '屋久島', '種子島']], ['沖縄', ['沖縄', '那覇', '石垣', '宮古島']]
];

let session = null;               // Bluesky のログイン（このサーバーの中だけで使い回す）
let cache = null, aiCache = null; // {at, data}
let aiDay = '', aiCount = 0;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {
  'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': APP, 'Vary': 'Origin', 'Cache-Control': 'no-store'}});

async function login(env){
  const r = await fetch(BSKY + '/xrpc/com.atproto.server.createSession', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({identifier: env.BSKY_HANDLE, password: env.BSKY_APP_PASSWORD})});
  if (!r.ok) throw new Error('bluesky login ' + r.status);
  const s = await r.json();
  const svc = (s.didDoc && s.didDoc.service || []).find(x => x.id === '#atproto_pds');
  session = {jwt: s.accessJwt, pds: svc ? svc.serviceEndpoint : BSKY};
}

async function search(env, q, since){
  if (!session) await login(env);
  const u = session.pds + '/xrpc/app.bsky.feed.searchPosts?' + new URLSearchParams({q, lang: 'ja', sort: 'latest', since, limit: '100'});
  const get = () => fetch(u, {headers: {Authorization: 'Bearer ' + session.jwt, 'atproto-proxy': 'did:web:api.bsky.app#bsky_appview'}});
  let r = await get();
  if (r.status === 400 || r.status === 401){ await login(env); r = await get(); } // ログインの期限切れ
  if (!r.ok) throw new Error('bluesky search ' + r.status);
  return (await r.json()).posts || [];
}

// 投稿の中の地名から都道府県を出す（1つの投稿で同じ都道府県は1回）
function prefsOf(text){
  const t = text.replace(/東京都/g, '東京');
  const out = new Set();
  for (const [name, words] of PREFS) for (const w of words){
    let i = t.indexOf(w);
    while (i >= 0){
      if (!(w === '京都' && t[i - 1] === '東')){ out.add(name); break; }
      i = t.indexOf(w, i + 1);
    }
    if (out.has(name)) break;
  }
  return [...out];
}

async function collect(env){
  const since = new Date(Date.now() - WINDOW_MIN * 60e3).toISOString();
  const lists = await Promise.all(['地震', '揺れ'].map(q => search(env, q, since)));
  const seen = new Map();
  for (const p of lists.flat()){
    if (!p || !p.uri || seen.has(p.uri)) continue;
    const a = p.author || {};
    // ログインしていない人には見せないで、と設定している人の投稿は使わない。ラベル（注意表示）付きの投稿も使わない
    if ((a.labels || []).some(l => l.val === '!no-unauthenticated')) continue;
    if ((p.labels || []).length) continue;
    const text = String((p.record && p.record.text) || '').slice(0, 300);
    if (!text) continue;
    const rkey = p.uri.split('/').pop();
    seen.set(p.uri, {author: a.did || a.handle, text, url: 'https://bsky.app/profile/' + (a.handle || a.did) + '/post/' + rkey,
      t: (p.record && p.record.createdAt) || p.indexedAt || ''});
  }
  const posts = [...seen.values()].sort((x, y) => String(y.t).localeCompare(String(x.t)));
  // 都道府県ごとに、書いた人の数を数える（同じ人の何回もの投稿は1人）
  const by = new Map();
  for (const p of posts) for (const name of prefsOf(p.text)){
    const e = by.get(name) || {name, authors: new Set(), urls: []};
    if (!e.authors.has(p.author)){ e.authors.add(p.author); if (e.urls.length < 3) e.urls.push(p.url); }
    by.set(name, e);
  }
  const places = [...by.values()].map(e => ({name: e.name, people: e.authors.size, urls: e.urls}))
    .filter(e => e.people >= 2).sort((a, b) => b.people - a.people).slice(0, 10);
  return {posts, places};
}

// AIの要約。根拠の投稿が3人以上そろわない項目は、AIが出してもここで捨てる
async function summarize(env, posts){
  const list = posts.slice(0, 120);
  const ids = new Map(), authorNo = new Map();
  const lines = list.map((p, i) => {
    const id = 'P' + (i + 1); ids.set(id, p);
    if (!authorNo.has(p.author)) authorNo.set(p.author, 'A' + (authorNo.size + 1));
    return id + '（' + authorNo.get(p.author) + '）：' + p.text.replace(/\s+/g, ' ');
  });
  const r = await fetch('https://api.anthropic.com/v1/messages', {method: 'POST', headers: {
    'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2026-10-21',
    'anthropic-beta': 'server-side-fallback-2026-07-01'},
    body: JSON.stringify({
      model: 'claude-opus-5-5', max_tokens: 4000, fallbacks: 'default',
      output_config: {effort: 'low', format: {type: 'json_schema', schema: {
        type: 'object', additionalProperties: false, required: ['items'],
        properties: {items: {type: 'array', items: {type: 'object', additionalProperties: false, required: ['text', 'place', 'post_ids'],
          properties: {text: {type: 'string'}, place: {type: 'string'}, post_ids: {type: 'array', items: {type: 'string'}}}}}}}}},
      system: 'あなたは地震直後のSNS投稿を、防災アプリの利用者向けに短くまとめる担当です。' +
        '投稿は（P番号）と（書いた人の番号 A番号）付きで渡されます。' +
        '別々の3人以上（A番号が3つ以上）が、それぞれ自分で見た・感じたこととして同じ内容を書いているものだけを項目にしてください。' +
        '1人や2人しか書いていないこと、うわさ・伝聞（〜らしい、〜と聞いた）、推測、ほかの投稿の引用や拡散は、項目にしないでください。' +
        '人の死傷、建物の倒壊、火事、津波の到達などの被害は、3人以上が自分で見たと書いていて、内容が食い違っていないときだけ書いてください。' +
        '震度・震源・規模・津波の予想を、自分で推定して書かないでください。' +
        '各項目は「〜という投稿が複数あります」のような、事実を言い切らない40字以内の日本語にし、place には都道府県名（分からなければ空）、' +
        'post_ids には根拠の投稿の P番号を入れてください。項目は多くても5つ。当てはまるものがなければ items を空にしてください。',
      messages: [{role: 'user', content: '直近' + WINDOW_MIN + '分の投稿：\n' + lines.join('\n')}]
    })});
  if (!r.ok) throw new Error('claude ' + r.status);
  const m = await r.json();
  if (m.stop_reason === 'refusal' || m.stop_reason === 'max_tokens') return [];
  const txt = (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  let out; try { out = JSON.parse(txt); } catch (_) { return []; }
  return (out.items || []).map(it => {
    const src = [...new Set(it.post_ids || [])].map(id => ids.get(id)).filter(Boolean);
    const people = new Set(src.map(p => p.author)).size;
    return {text: String(it.text || '').slice(0, 80), place: String(it.place || '').slice(0, 10), people, urls: src.slice(0, 5).map(p => p.url)};
  }).filter(it => it.text && it.people >= MIN_AUTHORS).slice(0, 5);
}

export default {
  async fetch(req, env){
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, {headers: {'Access-Control-Allow-Origin': APP, 'Access-Control-Allow-Methods': 'GET'}});
    if (req.method !== 'GET' || url.pathname !== '/sns') return json({error: 'not found'}, 404);
    const now = Date.now();
    try {
      if (!cache || now - cache.at > CACHE_MS) cache = {at: now, data: await collect(env)};
      const {posts, places} = cache.data;
      // 要約は、アプリが「地震が起きた直後」と知らせてきたとき（ai=1）で、投稿が十分あるときだけ
      let summary = null;
      if (url.searchParams.get('ai') === '1' && env.ANTHROPIC_API_KEY && posts.length >= AI_MIN_POSTS){
        const day = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
        if (day !== aiDay){ aiDay = day; aiCount = 0; }
        if (!aiCache || now - aiCache.at > AI_CACHE_MS){
          if (aiCount < (+env.AI_PER_DAY || 100)){ aiCount++; aiCache = {at: now, data: await summarize(env, posts)}; }
        }
        if (aiCache && now - aiCache.at < 10 * 60e3) summary = {at: aiCache.at, items: aiCache.data};
      }
      return json({at: cache.at, minutes: WINDOW_MIN, total: posts.length, places, summary});
    } catch (e) {
      return json({error: String(e.message || e)}, 502);
    }
  }
};
