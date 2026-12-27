/* Sirius Cafe - Yılbaşı çarkı sunucu kısmı (Vercel Serverless Function)
   Çark ücretsiz ve kodsuzdur. Sunucu: 3 günde 1 çevirme/cihaz, IP başına günlük üst sınır,
   oranları belirleme ve sürpriz hediyenin yalnızca 1 kişiye çıkmasını garanti eder.
   Gerekli: Vercel projesine Upstash Redis (KV) bağlı olmalı (ortam değişkenleri otomatik gelir). */
const crypto = require('crypto');

const GECERLILIK_GUN = 7;      /* kazanılan kupon kaç gün geçerli */
const CIHAZ_BEKLEME_SN = 259200; /* aynı cihaz en erken 3 gün sonra tekrar çevirebilir */
const IZ_LIMIT = 2;               /* aynı ağ + aynı telefon izi: 3 günlük üst sınır (aynı model iki müşteri engellenmesin diye 2) */
const IP_GUNLUK_LIMIT = 40;     /* aynı IP'den günde en fazla bu kadar çevirme (kafe Wi-Fi'ı için geniş tutuldu) */

/* SIRA, index.html içindeki dilimlerle AYNI olmalı. olasilik toplamı 100.
   tekSefer:true -> bu ödül toplamda yalnızca 1 kez verilir. */
const DILIMLER = [
  /* min: kuponun geçerli olduğu en düşük hesap (₺).  max: en fazla indirim tutarı (₺). */
  { ad: '🍵 Çay', tur: 'hediye', simge: '🍵', metin: 'Çay', min: 200, olasilik: 44.1 },
  { ad: '🍶 Salep', tur: 'hediye', simge: '🍶', metin: 'Salep', min: 700, olasilik: 0.1 },
  { ad: '%3',  tur: 'indirim', oran: 3,  min: 300, max: 10,  olasilik: 16 },
  { ad: '🍋 Limonata', tur: 'hediye', simge: '🍋', metin: 'Limonata', min: 700, olasilik: 0.1 },
  { ad: '☕ Kahve', tur: 'hediye', simge: '☕', metin: 'Türk Kahvesi', min: 400, olasilik: 5 },
  { ad: '☕ Latte', tur: 'hediye', simge: '☕', metin: 'Latte', min: 700, olasilik: 0.1 },
  { ad: '%5',  tur: 'indirim', oran: 5,  min: 500, max: 25,  olasilik: 6 },
  { ad: '🍮 Sütlaç', tur: 'hediye', simge: '🍮', metin: 'Fırında Sütlaç', min: 500, olasilik: 0.1 },
  { ad: '🍵 Duble Çay', tur: 'hediye', simge: '🍵', metin: 'Duble Çay', min: 250, olasilik: 16 },
  { ad: '🧅 Soğan Halkası', tur: 'hediye', simge: '🧅', metin: 'Soğan Halkası', min: 400, olasilik: 0.1 },
  { ad: '🎁 Sürpriz', tur: 'hediye', havuz: ['Türk Kahvesi', 'Ağaç Kurabiye'], min: 400, olasilik: 0.1, tekSefer: true },
  { ad: '🥪 Tost', tur: 'hediye', simge: '🥪', metin: 'Kaşarlı Tost', min: 600, olasilik: 0.1 },
  { ad: '🍪 Kurabiye', tur: 'hediye', simge: '🍪', metin: 'Kurabiye', min: 300, olasilik: 5 },
  { ad: '🍨 Magnolya', tur: 'hediye', simge: '🍨', metin: 'Magnolya', min: 700, olasilik: 0.1 },
  { ad: '%7',  tur: 'indirim', oran: 7,  min: 700, max: 50,  olasilik: 1.5 },
  { ad: '🍰 San Sebastian', tur: 'hediye', simge: '🍰', metin: 'San Sebastian', min: 1000, olasilik: 0.1 },
  { ad: '%10', tur: 'indirim', oran: 10, min: 1000, max: 100, olasilik: 0.4 },
  { ad: '🥔 Kroket', tur: 'hediye', simge: '🥔', metin: 'Patates Kroket', min: 450, olasilik: 0.1 },
  { ad: '🎁 Sürpriz', tur: 'hediye', simge: '🐰', metin: 'Tavşan Kulaklık', min: 400, olasilik: 5 },
];

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

async function redis(cmd) {
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

function sec(haric) {
  let t = 0;
  const w = DILIMLER.map((d, i) => { const x = haric.has(i) ? 0 : d.olasilik; t += x; return x; });
  let r = (crypto.randomInt(0, 1e9) / 1e9) * t;
  for (let i = 0; i < w.length; i++) { r -= w[i]; if (r < 0 && w[i] > 0) return i; }
  return w.findIndex(x => x > 0);
}

function kuponKodu() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = 'SRS-';
  for (let i = 0; i < 5; i++) s += c[crypto.randomInt(0, c.length)];
  return s;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ hata: 'yontem' });
  if (!URL_ || !TOKEN) return res.status(503).json({ hata: 'depolama' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const id = String((body && body.id) || '');
  if (!/^[a-z0-9]{16,40}$/.test(id)) return res.status(400).json({ hata: 'cihaz' });

  /* bu tarayıcı son 3 günde çevirdiyse (sunucu çerezi) */
  if (/(^|;\s*)cark3=1/.test(req.headers.cookie || '')) return res.status(409).json({ hata: 'bugun-cevirdin' });

  let anahtar = null, izAnahtar = null;
  try {
    const ip = String(req.headers['x-forwarded-for'] || 'x').split(',')[0].trim();
    const n = await redis(['INCR', 'ip:' + ip]);
    if (n === 1) await redis(['EXPIRE', 'ip:' + ip, 86400]);
    if (n > IP_GUNLUK_LIMIT) return res.status(429).json({ hata: 'cok-deneme' });

    /* cihaz başına 3 günde 1 çevirme */
    anahtar = 'dev3:' + id;
    const ok = await redis(['SET', anahtar, String(Date.now()), 'NX', 'EX', CIHAZ_BEKLEME_SN]);
    if (ok !== 'OK') { anahtar = null; return res.status(409).json({ hata: 'bugun-cevirdin' }); }

    /* gizli sekme / veri silmeye karşı: ağ + tarayıcı + ekran izi */
    const iz = crypto.createHash('sha256').update([ip, req.headers['user-agent'] || '', String((body && body.ekran) || '').slice(0, 60)].join('|')).digest('hex');
    const m = await redis(['INCR', 'iz3:' + iz]);
    izAnahtar = 'iz3:' + iz;
    if (m === 1) await redis(['EXPIRE', izAnahtar, CIHAZ_BEKLEME_SN]);
    if (m > IZ_LIMIT) return res.status(409).json({ hata: 'bugun-cevirdin' });

    const haric = new Set();
    let i;
    for (;;) {
      i = sec(haric);
      if (DILIMLER[i].tekSefer) {
        const w = await redis(['SET', 'surpriz:kazandi', id, 'NX']);
        if (w !== 'OK') { haric.add(i); continue; }
      }
      break;
    }
    const d = DILIMLER[i];
    const k = {
      i, ad: d.ad, tur: d.tur, oran: d.oran || 0,
      kod: kuponKodu(),
      bitis: Date.now() + GECERLILIK_GUN * 864e5,
    };
    k.min = d.min;
    if (d.max) k.max = d.max;
    if (d.simge) k.simge = d.simge;
    if (d.tur === 'hediye') k.metin = d.havuz ? d.havuz[crypto.randomInt(0, d.havuz.length)] : d.metin;

    await redis(['SET', 'kupon:' + k.kod, JSON.stringify({ ad: d.ad, metin: k.metin || null, oran: k.oran, min: d.min, max: d.max || null, bitis: k.bitis }), 'EX', 60 * 60 * 24 * 30]);
    res.setHeader('Set-Cookie', 'cark3=1; Max-Age=' + CIHAZ_BEKLEME_SN + '; Path=/; HttpOnly; Secure; SameSite=Lax');
    return res.status(200).json(k);
  } catch (e) {
    if (anahtar) { try { await redis(['DEL', anahtar]); } catch (_) {} } /* hata olduysa hak yanmasın */
    if (izAnahtar) { try { await redis(['DECR', izAnahtar]); } catch (_) {} }
    return res.status(500).json({ hata: 'sunucu' });
  }
};
