// SNSの話題：AIのまとめ（Cloudflare Workers 用）
// Bluesky の公開の検索（api.bsky.app、ログイン不要）で「地震」「揺れ」を含む直近10分の日本語の投稿を集め、
// AI（Claude）で要約する。別々の3人以上が書いていることだけを残す（AIの答えも、ここで数え直して確かめる）。
// 地名の人数は、アプリ（見ている人のブラウザ）が自分で数えるので、ここでは要約だけを作る。
// 投稿の本文やアカウント名は保存しない（メモリに最長2分だけ持つ）。AIにはアカウント名を渡さない。
// Cloudflare のダッシュボードに貼り付けて使うため、追加のパッケージは使わず fetch で呼ぶ。
//
// 設定（Workers の Settings → Variables and Secrets）：
//   ANTHROPIC_API_KEY … Claude の API キー（「Secret」で入れる）
//   AI_PER_DAY        … 1日に要約する回数の上限（入れなければ 100）

const APP = 'https://4mtngcmj55-source.github.io';
const WINDOW_MIN = 10;            // 何分前までの投稿を見るか
const AI_CACHE_MS = 120e3;        // 要約は2分に1回まで（見ている人が何人いても同じ）
const AI_MIN_POSTS = 15;          // これより投稿が少ないときは要約しない
const MIN_AUTHORS = 3;            // 要約の1項目に必要な、別々の人の数
const BLOCK = [];                 // 報告を受けて使わないことにしたアカウント（did:plc:…）。アプリの SNS_BLOCK と同じにする
// 気象庁の発表を書き写した投稿（地震情報のボットなど）は、揺れを感じた人の投稿ではないので使わない
const BULLETIN = ['最大震度', 'マグニチュード', '震源', '深さ', '地震情報', '緊急地震速報', '津波の心配', '発生時刻'];
const isBulletin = t => BULLETIN.filter(w => t.includes(w)).length >= 2 || /[MＭ]\s?\d+(\.\d)?/.test(t) && t.includes('震度');

let aiCache = null, aiDay = '', aiCount = 0;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {
  'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': APP, 'Vary': 'Origin', 'Cache-Control': 'no-store'}});

async function collect(){
  const since = new Date(Date.now() - WINDOW_MIN * 60e3).toISOString();
  const lists = await Promise.all(['地震', '揺れ'].map(async q => {
    const r = await fetch('https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?' + new URLSearchParams({q, lang: 'ja', sort: 'latest', since, limit: '100'}));
    if (!r.ok) throw new Error('bluesky search ' + r.status);
    return (await r.json()).posts || [];
  }));
  const seen = new Map();
  for (const p of lists.flat()){
    if (!p || !p.uri || seen.has(p.uri)) continue;
    const a = p.author || {};
    // ログインしていない人には見せないで、と設定している人・注意表示（ボットなど）の付いた投稿やアカウントは使わない
    if ((a.labels || []).some(l => l.val === '!no-unauthenticated')) continue;
    if ((p.labels || []).length || (a.labels || []).some(l => l.val && l.val[0] !== '!')) continue;
    if (BLOCK.includes(a.did)) continue;
    const text = String((p.record && p.record.text) || '').slice(0, 300);
    if (!text || isBulletin(text)) continue;
    seen.set(p.uri, {author: a.did, text, url: 'https://bsky.app/profile/' + (a.handle || a.did) + '/post/' + p.uri.split('/').pop()});
  }
  return [...seen.values()];
}

// AIの要約。根拠の投稿が3人以上そろわない項目は、AIが出してもここで捨てる
async function summarize(env, posts){
  const ids = new Map(), authorNo = new Map();
  const lines = posts.slice(0, 150).map((p, i) => {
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
        '1人や2人しか書いていないこと、うわさ・伝聞（〜らしい、〜と聞いた）、推測、ほかの投稿の引用や拡散、地震と関係のない投稿は、項目にしないでください。' +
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
    if (!env.ANTHROPIC_API_KEY) return json({summary: null});
    const now = Date.now();
    try {
      const day = new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
      if (day !== aiDay){ aiDay = day; aiCount = 0; }
      if ((!aiCache || now - aiCache.at > AI_CACHE_MS) && aiCount < (+env.AI_PER_DAY || 100)){
        const posts = await collect();
        // 投稿が少ないときは、AIを呼ばない（お金がかからない）
        aiCache = {at: now, items: posts.length >= AI_MIN_POSTS ? (aiCount++, await summarize(env, posts)) : []};
      }
      return json({summary: aiCache && now - aiCache.at < 10 * 60e3 ? aiCache : null});
    } catch (e) {
      return json({error: String(e.message || e)}, 502);
    }
  }
};
