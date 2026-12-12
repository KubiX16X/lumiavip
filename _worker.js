// Lumia VIP: backend sklepu (Cloudflare Pages, tryb _worker.js)
// Wymagane powiązania w ustawieniach projektu Pages:
//   KV namespace  -> nazwa zmiennej: DB
//   Workers AI    -> nazwa zmiennej: AI   (opcjonalne, do opisów ze zdjęć)
//   Zmienna/sekret -> ADMIN_PASSWORD     (hasło do panelu)

const DEFAULT_SETTINGS = {
  name: 'Lumia VIP',
  tagline: 'Ubrania, perfumy i akcesoria',
  telegram: '',
  categories: ['Ubrania', 'Perfumy', 'Akcesoria'],
  shipping: [
    { id: 'inpost', name: 'Paczkomat InPost', price: 16.99, needs: 'locker' },
    { id: 'kurier', name: 'Kurier', price: 19.99, needs: 'address' }
  ],
  freeFrom: 300,
  payBlik: true,
  payCod: true,
  codFee: 5,
  blikInfo: 'Po potwierdzeniu zamówienia na Telegramie podamy numer telefonu do przelewu BLIK.',
  about: 'Lumia VIP to sklep z ubraniami, perfumami i akcesoriami. Każdy produkt sprawdzamy przed wysyłką.',
  returns: 'Masz 14 dni na odstąpienie od umowy bez podawania przyczyny. Napisz do nas na Telegramie, podaj numer zamówienia, a prześlemy adres do zwrotu. Pieniądze oddajemy w ciągu 14 dni od otrzymania zwrotu.',
  contact: ''
};

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const err = (msg, status = 400) => json({ ok: false, msg }, status);
const rid = (n = 10) => { const a = 'abcdefghijkmnpqrstuvwxyz23456789'; let s = ''; const r = crypto.getRandomValues(new Uint8Array(n)); for (const x of r) s += a[x % a.length]; return s; };
const orderNr = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = 'LV'; const r = crypto.getRandomValues(new Uint8Array(6)); for (const x of r) s += a[x % a.length]; return s; };
const money = n => Math.round(Number(n || 0) * 100) / 100;
const zl = n => money(n).toFixed(2).replace('.', ',').replace(',00', '') + ' zł';
const clean = (s, max = 500) => String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const cleanML = (s, max = 2000) => String(s == null ? '' : s).replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').replace(/#\S*/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const digits = s => String(s || '').replace(/\D/g, '');

// ---------- stan magazynu ----------
// p.variants: [{ n: 'M', q: 2 }] (rozmiary) albo puste; p.qty: liczba sztuk bez rozmiarów. q/qty = null: nie liczymy sztuk.
const toQ = v => (v === null || v === undefined || v === '') ? null : Math.max(0, parseInt(v, 10) || 0);
function normVars(p) {
  return (Array.isArray(p.variants) ? p.variants : []).map(v => typeof v === 'string' ? { n: v, q: null } : { n: String(v && v.n || '').trim(), q: toQ(v && v.q) }).filter(v => v.n);
}
function avail(p, vn) {
  const vs = normVars(p);
  if (vs.length) { const v = vs.find(x => x.n === vn); return v ? (v.q == null ? 999 : v.q) : 0; }
  if (p.qty == null) return p.stock === 'out' ? 0 : 999;
  return p.qty;
}
function takeStock(products, items, sign) {
  for (const it of items) {
    const p = products.find(x => x.id === it.id); if (!p) continue;
    const vs = normVars(p);
    if (vs.length) { const v = vs.find(x => x.n === it.variant); if (v && v.q != null) v.q = Math.max(0, v.q - sign * it.qty); p.variants = vs; }
    else if (p.qty != null) p.qty = Math.max(0, p.qty - sign * it.qty);
  }
}

async function getJSON(env, key, def) {
  const v = await env.DB.get(key, 'json');
  return v == null ? structuredClone(def) : v;
}
const putJSON = (env, key, v) => env.DB.put(key, JSON.stringify(v));
async function settings(env) { return { ...DEFAULT_SETTINGS, ...(await getJSON(env, 'settings', {})) }; }

function sameText(a, b) {
  const x = new TextEncoder().encode(String(a)), y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
async function isAdmin(request, env) {
  const pass = request.headers.get('x-admin-pass') || '';
  if (!env.ADMIN_PASSWORD) return 'nopass';
  if (pass && sameText(pass, env.ADMIN_PASSWORD)) return true;
  await new Promise(r => setTimeout(r, 600));
  return false;
}

// ---------- koszyk i ceny liczone po stronie serwera ----------
async function priceCart(env, body) {
  const [products, codes, st] = await Promise.all([getJSON(env, 'products', []), getJSON(env, 'codes', []), settings(env)]);
  const items = [], problems = [];
  let sub = 0;
  for (const it of (Array.isArray(body.items) ? body.items.slice(0, 50) : [])) {
    const p = products.find(x => x.id === it.id && x.visible !== false);
    if (!p) continue;
    const vs = normVars(p);
    const variant = vs.length ? String(it.variant || '') : '';
    if (vs.length && !vs.some(v => v.n === variant)) { problems.push(`${p.title}: wybierz rozmiar`); continue; }
    const av = avail(p, variant);
    const want = Math.max(1, Math.min(20, parseInt(it.qty, 10) || 1));
    if (av <= 0) { problems.push(`${p.title}${variant ? ' (' + variant + ')' : ''}: już niedostępne`); continue; }
    const qty = Math.min(want, av);
    if (qty < want) problems.push(`${p.title}${variant ? ' (' + variant + ')' : ''}: dostępne tylko ${qty} szt.`);
    const line = money(p.price * qty);
    sub += line;
    items.push({ id: p.id, title: p.title, brand: p.brand || '', variant, qty, price: money(p.price), line });
  }
  sub = money(sub);
  let disc = 0, code = '';
  if (body.code) {
    const c = codes.find(x => x.active !== false && x.code.toUpperCase() === String(body.code).trim().toUpperCase());
    if (c && sub >= (c.min || 0)) {
      code = c.code;
      disc = c.type === 'amt' ? Math.min(sub, money(c.value)) : money(sub * Math.min(90, Math.max(0, c.value)) / 100);
    }
  }
  const ship = st.shipping.find(s => s.id === body.shipping) || st.shipping[0];
  const after = money(sub - disc);
  const free = st.freeFrom > 0 && after >= st.freeFrom;
  const shipCost = items.length ? (free ? 0 : money(ship ? ship.price : 0)) : 0;
  const pay = body.pay === 'cod' && st.payCod ? 'cod' : 'blik';
  const codFee = pay === 'cod' ? money(st.codFee || 0) : 0;
  const total = money(after + shipCost + codFee);
  return { items, problems, sub, disc, code, ship, shipCost, free, pay, codFee, total, st };
}

function telegramText(o, st, url) {
  const L = [];
  L.push(`Hej ${st.name}! Składam zamówienie nr ${o.nr}:`);
  L.push('');
  o.items.forEach(i => L.push(`• ${i.brand && !i.title.toLowerCase().includes(i.brand.toLowerCase()) ? i.brand + ' ' : ''}${i.title}${i.variant ? ' (' + i.variant + ')' : ''}: ${i.qty} szt. × ${zl(i.price)} = ${zl(i.line)}`));
  L.push('');
  L.push(`Produkty: ${zl(o.sub)}`);
  if (o.disc) L.push(`Rabat (${o.code}): −${zl(o.disc)}`);
  L.push(`Dostawa (${o.shipName}): ${o.shipCost ? zl(o.shipCost) : 'gratis'}`);
  if (o.codFee) L.push(`Opłata za pobranie: ${zl(o.codFee)}`);
  L.push(`Do zapłaty: ${zl(o.total)}`);
  L.push(`Płatność: ${o.pay === 'cod' ? 'za pobraniem' : 'BLIK na telefon'}`);
  L.push('');
  L.push(`Odbiorca: ${o.name}`);
  L.push(`Telefon: ${o.phone}`);
  if (o.locker) L.push(`Paczkomat: ${o.locker}`);
  if (o.address) L.push(`Adres: ${o.address}`);
  if (o.note) L.push(`Uwagi: ${o.note}`);
  L.push('');
  L.push(`Status zamówienia: ${url}#/sledz/${o.nr}`);
  return L.join('\n');
}

// ---------- opis produktu ze zdjęcia (Workers AI) ----------
const PROMPT = `Jesteś sprzedawcą, który wystawia ogłoszenia jak na Vinted: krótko, rzeczowo, po ludzku. Sklep sprzedaje ubrania, perfumy i akcesoria.
Na zdjęciu jest jeden produkt. Opisz WYŁĄCZNIE to, co faktycznie widać na zdjęciu. Niczego nie zgaduj i nie dopisuj.

Zasady:
- Marka tylko wtedy, gdy logo albo napis marki jest wyraźnie widoczny.
- Rozmiar (np. S, M, 42, 32/34), wymiary, pojemność, skład tylko wtedy, gdy da się je odczytać ze zdjęcia (metka, etykieta, napis, miarka). Jeśli ich nie widać, w ogóle o nich nie pisz.
- Stan: "nowa z metką" / "nowy z metką" tylko gdy metka jest widoczna. Jeśli nie widać metki, pomiń stan.
- Bez hashtagów (#), bez emoji, bez wykrzykników, bez słów typu "idealny", "must have", "luksusowy".

Zwróć:
- "tytul": jak tytuł na Vinted, maks. 60 znaków: rodzaj produktu, marka (jeśli widoczna), kolor i jedna cecha, np. "Czapka beanie Nike kremowa prążkowana". Bez wielkich liter w całych słowach.
- "marka": widoczna marka albo pusty tekst.
- "rozmiar": konkretny rozmiar odczytany z metki (np. "M", "42") albo pusty tekst. Gdy na metce jest rozmiar uniwersalny, one size albo OS, zwróć pusty tekst.
- "kategoria": jedna z: KATEGORIE.
- "opis": najpierw jedno krótkie zdanie, co to jest. Potem w osobnych liniach tylko te cechy, które widać, w formacie "Nazwa: wartość", np. "Kolor: kremowy", "Materiał: dzianina w prążek", "Detale: wyszywane logo z przodu, wywijany brzeg", "Stan: nowa z metką", "Rozmiar: M" (tylko gdy konkretny rozmiar jest widoczny na metce; rozmiaru uniwersalnego ani one size nie wpisuj). Linie oddziel znakiem nowej linii.

Odpowiedz wyłącznie obiektem JSON z kluczami tytul, marka, kategoria, rozmiar, opis.`;

function parseAI(txt, cats) {
  if (txt && typeof txt === 'object') {
    let r = txt.response !== undefined ? txt.response : txt.result !== undefined ? txt.result : txt;
    if (r && typeof r === 'object' && r.choices && r.choices[0]) r = r.choices[0].message && r.choices[0].message.content;
    if (r && typeof r === 'object' && (r.tytul || r.title)) txt = JSON.stringify(r);
    else txt = typeof r === 'string' ? r : JSON.stringify(r);
  }
  txt = String(txt || '');
  let o = null;
  const m = txt.match(/\{[\s\S]*\}/);
  if (m) { try { o = JSON.parse(m[0]); } catch (e) { try { o = JSON.parse(m[0].replace(/,\s*}/g, '}')); } catch (e2) {} } }
  if (!o) return null;
  const cat = cats.find(c => c.toLowerCase() === String(o.kategoria || '').toLowerCase()) || '';
  return { title: clean(o.tytul || o.title, 80).replace(/#\S*/g, '').trim(), brand: clean(o.marka || o.brand, 40), size: /^(uniwersaln|one ?size|os$|u$|tu$)/i.test(clean(o.rozmiar || o.size, 20)) ? '' : clean(o.rozmiar || o.size, 20), category: cat, description: cleanML(o.opis || o.description, 900) };
}
async function runAI(env, model, input) {
  try { return await env.AI.run(model, input); }
  catch (e) {
    const m = String(e && e.message || e);
    if (/agree|licen/i.test(m)) { await env.AI.run(model, { prompt: 'agree' }); return await env.AI.run(model, input); }
    throw e;
  }
}
async function describe(env, bytes, mime) {
  if (!env.AI) throw new Error('Brak powiązania Workers AI (AI) w ustawieniach Pages.');
  const st = await settings(env);
  const prompt = PROMPT.replace('KATEGORIE', st.categories.join(', '));
  const u8 = new Uint8Array(bytes);
  let b64 = ''; for (let i = 0; i < u8.length; i += 0x8000) b64 += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  b64 = btoa(b64);
  const dataUrl = `data:${mime || 'image/jpeg'};base64,${b64}`;
  const chat = { messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] }], max_tokens: 600 };
  const tries = [
    ['llama-4-scout', () => runAI(env, '@cf/meta/llama-4-scout-17b-16e-instruct', chat)],
    ['mistral-small-3.1', () => runAI(env, '@cf/mistralai/mistral-small-3.1-24b-instruct', chat)],
    ['llama-3.2-vision', () => runAI(env, '@cf/meta/llama-3.2-11b-vision-instruct', chat)],
    ['llama-3.2-vision (image)', () => runAI(env, '@cf/meta/llama-3.2-11b-vision-instruct', { messages: [{ role: 'user', content: prompt }], image: Array.from(u8), max_tokens: 600 })]
  ];
  const errs = [];
  for (const [name, t] of tries) {
    try { const r = parseAI(await t(), st.categories); if (r && r.title) return r; errs.push(name + ': brak opisu w odpowiedzi'); }
    catch (e) { errs.push(name + ': ' + String(e && e.message || e).slice(0, 120)); }
  }
  throw new Error(errs.join(' | '));
}

// ---------- router ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;
    if (!p.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (!env.DB) return err('Brak powiązania KV (DB) w ustawieniach Pages. Zajrzyj do instrukcji.', 500);
    const M = request.method;
    try {
      // --- publiczne ---
      if (p === '/api/shop' && M === 'GET') {
        const [products, st] = await Promise.all([getJSON(env, 'products', []), settings(env)]);
        return json({ ok: true, products: products.filter(x => x.visible !== false), settings: st });
      }
      if (p.startsWith('/api/img/') && M === 'GET') {
        const id = p.slice(9).replace(/[^a-z0-9]/gi, '');
        const { value, metadata } = await env.DB.getWithMetadata('img:' + id, 'arrayBuffer');
        if (!value) return new Response('Nie ma takiego zdjęcia', { status: 404 });
        return new Response(value, { headers: { 'content-type': (metadata && metadata.ct) || 'image/webp', 'cache-control': 'public, max-age=31536000, immutable' } });
      }
      if (p === '/api/quote' && M === 'POST') {
        const q = await priceCart(env, await request.json());
        return json({ ok: true, sub: q.sub, disc: q.disc, code: q.code, shipCost: q.shipCost, free: q.free, codFee: q.codFee, total: q.total, items: q.items, problems: q.problems });
      }
      if (p === '/api/order' && M === 'POST') {
        const b = await request.json();
        const q = await priceCart(env, b);
        if (q.problems.length) return err('Zmień koszyk: ' + q.problems.join('; ') + '.', 409);
        if (!q.items.length) return err('Koszyk jest pusty albo produkty są już niedostępne.');
        const name = clean(b.name, 80), phone = clean(b.phone, 30);
        if (name.length < 3) return err('Podaj imię i nazwisko.');
        if (digits(phone).length < 9) return err('Podaj poprawny numer telefonu.');
        const needs = q.ship && q.ship.needs;
        const locker = needs === 'locker' ? clean(b.locker, 20).toUpperCase() : '';
        const address = needs === 'address' ? clean(b.address, 200) : '';
        if (needs === 'locker' && locker.length < 4) return err('Podaj kod paczkomatu (np. JGO23M).');
        if (needs === 'address' && address.length < 8) return err('Podaj pełny adres dostawy.');
        const o = { nr: orderNr(), at: Date.now(), status: 'nowe', items: q.items, sub: q.sub, disc: q.disc, code: q.code, shipId: q.ship.id, shipName: q.ship.name, shipCost: q.shipCost, pay: q.pay, codFee: q.codFee, total: q.total, name, phone, locker, address, tg: clean(b.tg, 40), note: clean(b.note, 300), tracking: '' };
        const orders = await getJSON(env, 'orders', []);
        const products = await getJSON(env, 'products', []);
        takeStock(products, o.items, 1); o.stockTaken = true;
        await putJSON(env, 'products', products);
        orders.unshift(o);
        await putJSON(env, 'orders', orders.slice(0, 1000));
        const base = url.origin + '/';
        return json({ ok: true, nr: o.nr, total: o.total, text: telegramText(o, q.st, base), telegram: q.st.telegram });
      }
      if (p === '/api/track' && M === 'GET') {
        const nr = clean(url.searchParams.get('nr'), 12).toUpperCase(), tel = digits(url.searchParams.get('tel')).slice(-3);
        const orders = await getJSON(env, 'orders', []);
        const o = orders.find(x => x.nr === nr);
        if (!o || tel.length < 3 || digits(o.phone).slice(-3) !== tel) return err('Nie znaleźliśmy zamówienia. Sprawdź numer i 3 ostatnie cyfry telefonu.', 404);
        return json({ ok: true, order: { nr: o.nr, at: o.at, status: o.status, tracking: o.tracking, shipName: o.shipName, total: o.total, items: o.items.map(i => ({ title: i.title, variant: i.variant, qty: i.qty })) } });
      }

      // --- panel ---
      if (p.startsWith('/api/admin/')) {
        const a = await isAdmin(request, env);
        if (a === 'nopass') return err('Hasło do panelu nie jest ustawione. Dodaj zmienną ADMIN_PASSWORD w ustawieniach Pages.', 500);
        if (!a) return err('Złe hasło.', 401);
        if (p === '/api/admin/login') return json({ ok: true });
        if (p === '/api/admin/data' && M === 'GET') {
          const [products, orders, codes, st] = await Promise.all([getJSON(env, 'products', []), getJSON(env, 'orders', []), getJSON(env, 'codes', []), settings(env)]);
          return json({ ok: true, products, orders, codes, settings: st, ai: !!env.AI });
        }
        if (p === '/api/admin/upload' && M === 'POST') {
          const ct = request.headers.get('content-type') || 'image/webp';
          if (!/^image\/(webp|jpeg|png)$/.test(ct)) return err('Nieobsługiwany format zdjęcia.');
          const buf = await request.arrayBuffer();
          if (buf.byteLength > 6 * 1024 * 1024) return err('Zdjęcie jest za duże.');
          const id = rid(14);
          await env.DB.put('img:' + id, buf, { metadata: { ct } });
          return json({ ok: true, id });
        }
        if (p === '/api/admin/img' && M === 'DELETE') {
          const id = String(url.searchParams.get('id') || '').replace(/[^a-z0-9]/gi, '');
          const products = await getJSON(env, 'products', []);
          if (id && !products.some(x => (x.images || []).includes(id))) await env.DB.delete('img:' + id);
          return json({ ok: true });
        }
        if (p === '/api/admin/describe' && M === 'POST') {
          const ct = request.headers.get('content-type') || 'image/jpeg';
          const buf = await request.arrayBuffer();
          try { return json({ ok: true, ...(await describe(env, buf, ct)) }); }
          catch (e) { return err('AI nie opisało zdjęcia. Szczegóły: ' + String(e && e.message || e).slice(0, 600), 502); }
        }
        if (p === '/api/admin/product' && M === 'POST') {
          const b = await request.json();
          const st = await settings(env);
          const products = await getJSON(env, 'products', []);
          const seen = new Set();
          const variants = (b.hasSizes && Array.isArray(b.variants) ? b.variants : []).map(v => ({ n: clean(typeof v === 'string' ? v : v.n, 30), q: toQ(typeof v === 'string' ? 0 : v.q) ?? 0 })).filter(v => v.n && !seen.has(v.n.toLowerCase()) && seen.add(v.n.toLowerCase())).slice(0, 30);
          const prod = {
            id: b.id && products.some(x => x.id === b.id) ? b.id : rid(10),
            title: clean(b.title, 100), brand: clean(b.brand, 40), description: cleanML(b.description, 2000),
            category: st.categories.includes(b.category) ? b.category : (st.categories[0] || ''),
            price: money(b.price), oldPrice: b.oldPrice ? money(b.oldPrice) : 0,
            variants, variantLabel: clean(b.variantLabel || 'Rozmiar', 20),
            qty: variants.length ? null : (toQ(b.qty) ?? 1),
            badge: clean(b.badge, 16), visible: b.visible !== false,
            images: (Array.isArray(b.images) ? b.images : []).map(x => String(x).replace(/[^a-z0-9]/gi, '')).filter(Boolean).slice(0, 10),
            created: 0
          };
          if (!prod.title) return err('Produkt musi mieć nazwę.');
          if (!(prod.price > 0)) return err('Podaj cenę większą od zera.');
          if (!prod.images.length) return err('Dodaj co najmniej jedno zdjęcie.');
          const i = products.findIndex(x => x.id === prod.id);
          if (i >= 0) {
            prod.created = products[i].created || Date.now();
            const removed = (products[i].images || []).filter(x => !prod.images.includes(x));
            await Promise.all(removed.map(x => env.DB.delete('img:' + x)));
            products[i] = prod;
          } else { prod.created = Date.now(); products.unshift(prod); }
          await putJSON(env, 'products', products);
          return json({ ok: true, product: prod });
        }
        if (p === '/api/admin/product' && M === 'DELETE') {
          const id = url.searchParams.get('id');
          const products = await getJSON(env, 'products', []);
          const pr = products.find(x => x.id === id);
          if (!pr) return err('Nie ma takiego produktu.', 404);
          await Promise.all((pr.images || []).map(x => env.DB.delete('img:' + x)));
          await putJSON(env, 'products', products.filter(x => x.id !== id));
          return json({ ok: true });
        }
        if (p === '/api/admin/order' && M === 'POST') {
          const b = await request.json();
          const orders = await getJSON(env, 'orders', []);
          const o = orders.find(x => x.nr === b.nr);
          if (!o) return err('Nie ma takiego zamówienia.', 404);
          const products = await getJSON(env, 'products', []);
          let stockChanged = false;
          if (b.delete) {
            if (o.stockTaken && o.status === 'nowe') { takeStock(products, o.items, -1); stockChanged = true; }
            if (stockChanged) await putJSON(env, 'products', products);
            await putJSON(env, 'orders', orders.filter(x => x.nr !== b.nr)); return json({ ok: true, products: stockChanged ? products : undefined });
          }
          if (['nowe', 'oplacone', 'wyslane', 'dostarczone', 'anulowane'].includes(b.status)) {
            if (b.status === 'anulowane' && o.stockTaken) { takeStock(products, o.items, -1); o.stockTaken = false; stockChanged = true; }
            else if (b.status !== 'anulowane' && o.status === 'anulowane' && !o.stockTaken) { takeStock(products, o.items, 1); o.stockTaken = true; stockChanged = true; }
            o.status = b.status;
          }
          if (stockChanged) await putJSON(env, 'products', products);
          if (b.tracking != null) o.tracking = clean(b.tracking, 60);
          await putJSON(env, 'orders', orders);
          return json({ ok: true, order: o, products: stockChanged ? products : undefined });
        }
        if (p === '/api/admin/codes' && M === 'POST') {
          const b = await request.json();
          const codes = (Array.isArray(b) ? b : []).map(c => ({ code: clean(c.code, 20).toUpperCase().replace(/\s/g, ''), type: c.type === 'amt' ? 'amt' : 'pct', value: money(c.value), min: money(c.min || 0), active: c.active !== false })).filter(c => c.code && c.value > 0).slice(0, 100);
          await putJSON(env, 'codes', codes);
          return json({ ok: true, codes });
        }
        if (p === '/api/admin/settings' && M === 'POST') {
          const b = await request.json();
          const cur = await settings(env);
          const s = {
            name: clean(b.name || cur.name, 40), tagline: clean(b.tagline, 120),
            telegram: clean(b.telegram, 40).replace(/^@/, '').replace(/^https?:\/\/t\.me\//, '').replace(/[^a-zA-Z0-9_]/g, ''),
            categories: (Array.isArray(b.categories) ? b.categories : String(b.categories || '').split(',')).map(c => clean(c, 30)).filter(Boolean).slice(0, 12),
            shipping: (Array.isArray(b.shipping) ? b.shipping : []).map((x, i) => ({ id: clean(x.id || 's' + i, 20).replace(/[^a-z0-9]/gi, '') || 's' + i, name: clean(x.name, 40), price: money(x.price), needs: x.needs === 'address' ? 'address' : 'locker' })).filter(x => x.name).slice(0, 6),
            freeFrom: money(b.freeFrom), payBlik: b.payBlik !== false, payCod: !!b.payCod, codFee: money(b.codFee),
            blikInfo: clean(b.blikInfo, 300), about: clean(b.about, 2000), returns: clean(b.returns, 3000), contact: clean(b.contact, 200)
          };
          if (!s.categories.length) s.categories = cur.categories;
          if (!s.shipping.length) s.shipping = cur.shipping;
          await putJSON(env, 'settings', s);
          return json({ ok: true, settings: { ...DEFAULT_SETTINGS, ...s } });
        }
      }
      return err('Nie znaleziono.', 404);
    } catch (e) {
      return err('Błąd serwera: ' + String(e && e.message || e).slice(0, 200), 500);
    }
  }
};
