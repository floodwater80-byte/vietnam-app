const C='vn-v118',LIB='vn-lib';const FILES=['./','index.html','manifest.webmanifest','icon-192.png','icon-512.png','firebase-config.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(FILES)));self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C&&k!==LIB).map(k=>caches.delete(k)))));self.clients.claim()});
/* 앱 파일은 새것 먼저. 인터넷이 약해서 3초 안에 안 오면 저장해 둔 것으로 열고, 새것은 뒤에서 받아 다음에 써요.
   Firebase 파일은 주소에 버전이 있어서 안 바뀌므로 저장해 둔 것 먼저 써요. */
let slowAt=0;/* 한 번 늦었으면 30초 동안은 다른 파일도 오래 안 기다려요 */
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET')return;
  if(u.origin==='https://www.gstatic.com'&&u.pathname.startsWith('/firebasejs/')){e.respondWith(caches.open(LIB).then(async c=>{const h=await c.match(u.href);if(h)return h;try{const r=await fetch(u.href,{mode:'cors',credentials:'omit'});if(r.ok){e.waitUntil(c.put(u.href,r.clone()));return r}}catch(x){}return fetch(e.request)}));return}
  if(u.origin!==location.origin)return;
  const net=fetch(e.request).then(async r=>{if(r.ok){const k=r.clone();const c=await caches.open(C);await c.put(e.request,k)}return r});
  e.waitUntil(net.catch(()=>{}));
  e.respondWith((async()=>{const wait=new Promise(r=>setTimeout(r,Date.now()-slowAt<30000?300:3000,null));let r=null;try{r=await Promise.race([net,wait])}catch(x){}
    if(r)return r;slowAt=Date.now();return (await caches.match(e.request))||net})())});
/* 출퇴근 휴대폰 알림 (FCM 웹 푸시, 구글 시트 Apps Script Push.gs가 보냄) */
self.addEventListener('push',e=>{let j={};try{j=e.data?e.data.json():{}}catch(x){j={}}const n=j.notification||{},d=j.data||{};
  e.waitUntil(self.registration.showNotification(n.title||d.title||'비엣남 본점',{body:n.body||d.body||'',icon:'icon-192.png',badge:'icon-192.png',tag:d.tag||undefined,data:{url:d.url||'./'}}))});
self.addEventListener('notificationclick',e=>{e.notification.close();const url=(e.notification.data||{}).url||'./';
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{for(const c of cs)if('focus' in c)return c.focus();return self.clients.openWindow(url)}))});
