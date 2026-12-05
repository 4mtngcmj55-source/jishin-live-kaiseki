// 地震ライブと解析：通知を出すための小さな補助ファイル（スマホ用）。
// Android の Chrome などは、ページから直接は通知を出せないため、これを通して出す。
// 通信の横取り・保存（キャッシュ）はしない。外部の通知サービス（プッシュ通知）も使わない。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
// 通知を押したら、開いているアプリの画面を前に出す
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow ? self.clients.openWindow('./index.html') : null;
  }));
});
