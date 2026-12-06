// 強震モニタ中継（Cloudflare Workers 用）
// 強震モニタ（防災科研）は http だけで、https のアプリからは読めないため、
// 決まった画像だけを https で受け渡しする。保存・加工はしない。
// 同じ画像は Cloudflare の中で使い回し、防災科研へのアクセスを増やさないようにする。

const ORIGIN = 'http://www.kmoni.bosai.go.jp';
const APP = 'https://4mtngcmj55-source.github.io';
// 中継してよい画像だけ（それ以外は断る）
const ALLOW = /^\/(data\/map_img\/(RealTimeImg\/(jma_s|acmap_s)\/\d{8}\/\d{14}\.(jma_s|acmap_s)\.gif|PSWaveImg\/eew\/\d{8}\/\d{14}\.eew\.gif|EstShindoImg\/eew\/\d{8}\/\d{14}\.eew\.gif|CommonImg\/base_map_w\.gif)|webservice\/server\/pros\/latest\.json)$/;

export default {
  async fetch(req) {
    const url = new URL(req.url);
    const cors = { 'Access-Control-Allow-Origin': APP, 'Vary': 'Origin' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET' } });
    if (req.method !== 'GET' || !ALLOW.test(url.pathname)) return new Response('Not found', { status: 404, headers: cors });
    const latest = url.pathname.endsWith('latest.json');
    const r = await fetch(ORIGIN + url.pathname, {
      // まだできていない画像（404）は覚えない。できた画像は1時間使い回す
      cf: { cacheEverything: true, cacheTtlByStatus: latest ? { '200-299': 1, '404': 0 } : { '200-299': 3600, '404': 0, '500-599': 0 } }
    });
    const h = new Headers(r.headers);
    for (const [k, v] of Object.entries(cors)) h.set(k, v);
    h.set('Cache-Control', latest || !r.ok ? 'no-store' : 'public, max-age=3600');
    return new Response(r.body, { status: r.status, headers: h });
  }
};
