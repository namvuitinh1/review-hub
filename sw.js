/* tinhayOD – service worker phát video trong lúc đang tải.
   Vì sao: Google Drive chặn khi bị gọi tải từng đoạn nhiều lần (lúc tua qua lại).
   Nên vẫn tải MỘT lượt duy nhất cả file, nhưng trình phát xem được ngay phần đã về.
   - Trang mở video bằng địa chỉ ảo  <scope>__stream/<id>?src=<link Drive>&size=<byte>
   - Worker tải file 1 lần, trả cho thẻ <video> từng đoạn (Range) từ phần đã tải.
   - Tua tới chỗ chưa tải: chờ tới khi tải tới đó (không gọi thêm Drive).
     Ngoại lệ: phần cuối file (mục lục "moov" của file chưa tối ưu) được lấy riêng 1 lần.
   - Tải xong: cất vào bộ nhớ đệm của trình duyệt, lần sau mở lại không phải tải. Giữ tối đa 6 bản gần nhất. */
const CACHE = 'rh-video-v1', KEEP = 6, CHUNK = 256 * 1024;
// phần cuối lấy riêng: 10% file, trong khoảng 1–16 MB (mục lục thường chỉ vài trăm KB)
const tailSize = (total) => Math.min(16 << 20, Math.max(1 << 20, Math.floor(total * 0.1)));
const S = new Map();                 // id -> trạng thái đang tải
const bc = new BroadcastChannel('rh-stream');

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  const m = u.pathname.match(/\/__stream\/([^/]+)$/);
  if (!m) return;
  e.respondWith(handle(e, decodeURIComponent(m[1]), u).catch((err) => new Response(String(err), { status: 502 })));
});

const keyOf = (id) => new Request(self.registration.scope + '__cache/' + encodeURIComponent(id));

async function handle(e, id, u) {
  const range = parseRange(e.request.headers.get('range'));
  const wantFull = u.searchParams.has('full');
  // 1) đã có trong bộ nhớ đệm
  let st = S.get(id);
  if (!st || st.err) {
    const hit = await (await caches.open(CACHE)).match(keyOf(id));
    if (hit) {
      const blob = await hit.blob();
      st = { id, done: true, blob, total: blob.size, type: blob.type || 'video/mp4', got: blob.size, ready: Promise.resolve(), finished: Promise.resolve() };
      S.set(id, st); touch(id);
      bc.postMessage({ id, got: blob.size, total: blob.size, done: true, cached: true });
    }
  }
  // 2) chưa có thì bắt đầu tải (một lần)
  else if (st.done) bc.postMessage({ id, got: st.total, total: st.total, done: true });
  if (!st || st.err) st = start(e, id, u.searchParams.get('src'), Number(u.searchParams.get('size')) || 0);
  await st.ready;                                    // có tổng dung lượng + loại file
  const total = st.total;
  if (wantFull || !range) {                          // xin cả file (tải về máy / đọc fps): chờ xong
    await st.finished;
    return new Response(st.blob, { headers: { 'Content-Type': st.type, 'Content-Length': String(st.blob.size), 'Accept-Ranges': 'bytes' } });
  }
  let a = range.start, b = range.end == null ? total - 1 : Math.min(range.end, total - 1);
  if (range.suffix != null) { a = Math.max(0, total - range.suffix); b = total - 1; }
  if (a >= total) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
  // phần cuối file mà tải chính còn xa: lấy riêng đúng 1 lần
  if (!st.done && a >= total - tailSize(total) && a > st.got + 4 * CHUNK) await tail(st);
  const body = new ReadableStream({
    pos: a,
    async pull(c) {
      const p = this.pos; if (p > b) { c.close(); return; }
      const bytes = await read(st, p, Math.min(b, p + CHUNK - 1));
      if (!bytes) { c.error(new Error('download failed')); return; }
      c.enqueue(bytes); this.pos = p + bytes.length;
      if (this.pos > b) c.close();
    }
  });
  return new Response(body, { status: 206, headers: {
    'Content-Type': st.type, 'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${a}-${b}/${total}`, 'Content-Length': String(b - a + 1) } });
}

function parseRange(h) {
  if (!h) return null;
  let m = h.match(/bytes=(\d+)-(\d*)/);
  if (m) return { start: Number(m[1]), end: m[2] === '' ? null : Number(m[2]) };
  m = h.match(/bytes=-(\d+)/);
  return m ? { start: 0, end: null, suffix: Number(m[1]) } : null;
}

function start(e, id, src, size) {
  const st = { id, src, chunks: [], offs: [], got: 0, total: size, type: 'video/mp4', done: false, err: null, wait: [] };
  let okReady, okFin, noFin;
  st.ready = new Promise((r) => (okReady = r));
  st.finished = new Promise((r, j) => { okFin = r; noFin = j; });
  st.finished.catch(() => { });
  S.set(id, st);
  const run = (async () => {
    try {
      const res = await fetch(src);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      st.total = Number(res.headers.get('content-length')) || st.total;
      st.type = (res.headers.get('content-type') || 'video/mp4').split(';')[0];
      okReady();
      const rd = res.body.getReader(); let last = 0;
      for (; ;) {
        const { done, value } = await rd.read();
        if (done) break;
        st.offs.push(st.got); st.chunks.push(value); st.got += value.length;
        wake(st);
        const now = Date.now();
        if (now - last > 250) { last = now; bc.postMessage({ id, got: st.got, total: st.total }); }
      }
      if (!st.total) st.total = st.got;
      st.blob = new Blob(st.chunks, { type: st.type });
      st.chunks = st.offs = null; st.done = true; wake(st);
      bc.postMessage({ id, got: st.total, total: st.total, done: true });
      okFin();
      try {
        const c = await caches.open(CACHE);
        await c.put(keyOf(id), new Response(st.blob, { headers: { 'Content-Type': st.type, 'Content-Length': String(st.blob.size) } }));
        await touch(id);
      } catch { /* hết chỗ lưu thì thôi, lần sau tải lại */ }
    } catch (err) {
      st.err = err; okReady(); noFin(err); wake(st);
      bc.postMessage({ id, error: String(err) });
    }
  })();
  e.waitUntil(run);
  return st;
}

function wake(st) { const w = st.wait; st.wait = []; w.forEach((f) => f()); }

// đọc đoạn [a, b] — chờ nếu chưa tải tới
async function read(st, a, b) {
  for (; ;) {
    if (st.err) return null;
    if (st.done) return new Uint8Array(await st.blob.slice(a, b + 1).arrayBuffer());
    if (st.tailBuf && a >= st.tailStart) return st.tailBuf.subarray(a - st.tailStart, Math.min(b, st.tailStart + st.tailBuf.length - 1) - st.tailStart + 1);
    if (st.got > a) {
      const end = Math.min(b, st.got - 1), out = new Uint8Array(end - a + 1);
      let i = upper(st.offs, a) - 1;
      for (let w = 0; w < out.length; i++) {
        const c = st.chunks[i], from = a + w - st.offs[i], n = Math.min(c.length - from, out.length - w);
        out.set(c.subarray(from, from + n), w); w += n;
      }
      return out;
    }
    await new Promise((r) => st.wait.push(r));
  }
}
function upper(arr, x) { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= x) lo = m + 1; else hi = m; } return lo; }

async function tail(st) {
  if (st.tailP) return st.tailP;
  st.tailP = (async () => {
    try {
      const s0 = Math.max(0, st.total - tailSize(st.total));
      const r = await fetch(st.src, { headers: { Range: `bytes=${s0}-${st.total - 1}` } });
      if (r.status !== 206) return;
      st.tailStart = s0; st.tailBuf = new Uint8Array(await r.arrayBuffer()); wake(st);
    } catch { }
  })();
  return st.tailP;
}

// giữ 6 bản mở gần nhất trong bộ nhớ đệm
async function touch(id) {
  const c = await caches.open(CACHE);
  const r = await c.match('__order');
  const order = r ? await r.json().catch(() => []) : [];
  const next = [id, ...order.filter((x) => x !== id)];
  for (const old of next.slice(KEEP)) { await c.delete(keyOf(old)); S.delete(old); }
  await c.put('__order', new Response(JSON.stringify(next.slice(0, KEEP)), { headers: { 'Content-Type': 'application/json' } }));
}
