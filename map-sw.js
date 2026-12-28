const CACHE="surge-map-v1";
self.addEventListener("install",e=>{self.skipWaiting()});
self.addEventListener("activate",e=>{e.waitUntil((async()=>{
 const keys=await caches.keys();
 await Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)));
 await self.clients.claim();
})())});
self.addEventListener("fetch",e=>{
 const url=new URL(e.request.url);
 if(e.request.method!=="GET"||url.origin!==location.origin)return;
 if(url.pathname.endsWith("/map.html")||url.pathname.endsWith("/map-icon.svg")||url.pathname.endsWith("/map.webmanifest")){
  e.respondWith((async()=>{
   try{
    const res=await fetch(e.request,{cache:"no-store"});
    const cache=await caches.open(CACHE);
    cache.put(e.request,res.clone());
    return res;
   }catch(err){
    const cached=await caches.match(e.request);
    if(cached)return cached;
    throw err;
   }
  })());
 }
});
