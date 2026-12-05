require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const crypto = require('crypto');
const { MongoClient, ObjectId } = require('mongodb');

const env = process.env;
const trim = (u) => (u || '').replace(/\/$/, '');
const FRONTEND_URL = trim(env.FRONTEND_URL || 'http://localhost:3000');
const BACKEND_URL = trim(env.BACKEND_URL || 'http://localhost:8000');
const ADMIN_EMAILS = (env.ADMIN_EMAILS || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
const DELIVERY_FEE = Number(env.DELIVERY_FEE || 80);
const ONLINE_DISCOUNT = Number(env.ONLINE_DISCOUNT || 10);
const SSL_BASE = env.SSL_SANDBOX === 'false' ? 'https://securepay.sslcommerz.com' : 'https://sandbox.sslcommerz.com';
const CATEGORIES = ['Birthday', 'Wedding', 'Chocolate', 'Fruit', 'Cheesecake', 'Cupcakes'];
const STATUSES = ['Pending', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'];

let client;
async function db() {
  if (!client) client = new MongoClient(env.MONGODB_URI).connect().catch((e) => { client = null; throw e; });
  return (await client).db(env.DB_NAME || 'bakery');
}
const col = async (name) => (await db()).collection(name);

const app = express();
app.use(cors({ origin: FRONTEND_URL }));
app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: false }));

const fail = (status, message) => Object.assign(new Error(message), { status });
const oid = (id) => { if (!ObjectId.isValid(id)) throw fail(404, 'Not found'); return new ObjectId(id); };
const str = (v, max = 500) => String(v ?? '').trim().slice(0, max);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-11);

/* ---------- auth: verify Better Auth JWT through the frontend's JWKS ---------- */
let jwks;
async function verifyToken(token) {
  const { jwtVerify, createRemoteJWKSet } = await import('jose');
  jwks ||= createRemoteJWKSet(new URL(`${FRONTEND_URL}/api/auth/jwks`));
  const { payload } = await jwtVerify(token, jwks, { issuer: FRONTEND_URL, audience: FRONTEND_URL });
  return payload;
}
async function auth(req, res, next) {
  try {
    const p = await verifyToken((req.headers.authorization || '').replace('Bearer ', ''));
    const email = String(p.email || '').toLowerCase();
    req.user = {
      id: p.sub, email, name: p.name,
      isAdmin: p.role === 'admin' || (p.emailVerified === true && ADMIN_EMAILS.includes(email)),
    };
  } catch {
    return res.status(401).json({ error: 'Please sign in' });
  }
  next();
}
const admin = [auth, (req, res, next) => (req.user.isAdmin ? next() : res.status(403).json({ error: 'Admins only' }))];

app.get('/', (req, res) => res.json({ ok: true, service: 'bakery-api' }));
app.get('/api/me', auth, (req, res) => res.json(req.user));

/* ---------- settings (promo, hero slides, category images) ---------- */
app.get('/api/settings', async (req, res) => {
  const s = (await (await col('settings')).findOne({ _id: 'site' })) || {};
  res.json({ ...s, deliveryFee: DELIVERY_FEE, onlineDiscount: ONLINE_DISCOUNT });
});
app.put('/api/admin/settings', admin, async (req, res) => {
  const { promo, slides, categoryImages } = req.body;
  const set = {
    promo: str(promo, 200),
    slides: (Array.isArray(slides) ? slides : []).slice(0, 6).map((s) => ({
      kicker: str(s.kicker, 60), left: str(s.left, 20), right: str(s.right, 20), image: str(s.image),
      category: CATEGORIES.includes(s.category) ? s.category : '',
    })),
    categoryImages: Object.fromEntries(CATEGORIES.map((c) => [c, str(categoryImages?.[c])])),
  };
  await (await col('settings')).updateOne({ _id: 'site' }, { $set: set }, { upsert: true });
  res.json({ ok: true });
});

/* ---------- products ---------- */
function productBody(b) {
  const variants = (Array.isArray(b.variants) ? b.variants : [])
    .map((v) => ({ name: str(v.name, 40), price: Number(v.price) }))
    .filter((v) => v.name && v.price > 0);
  const price = variants.length ? Math.min(...variants.map((v) => v.price)) : Number(b.price);
  const p = {
    name: str(b.name, 100), category: str(b.category, 30), description: str(b.description, 3000),
    price, oldPrice: Number(b.oldPrice) || 0, stock: Math.max(0, Math.floor(Number(b.stock) || 0)), variants,
    images: (Array.isArray(b.images) ? b.images : []).map((i) => str(i)).filter(Boolean).slice(0, 6),
    isTrending: !!b.isTrending, isNewArrival: !!b.isNewArrival,
  };
  if (!p.name || !CATEGORIES.includes(p.category) || !(p.price > 0)) throw fail(400, 'Name, category and price are required');
  return p;
}

app.get('/api/products', async (req, res) => {
  const { q, category, min, max, sort, trending, newArrival, limit } = req.query;
  const filter = {};
  if (q) filter.name = { $regex: str(q, 60).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  if (category) filter.category = str(category, 30);
  if (Number(min) || Number(max)) filter.price = { ...(Number(min) && { $gte: Number(min) }), ...(Number(max) && { $lte: Number(max) }) };
  if (trending) filter.isTrending = true;
  if (newArrival) filter.isNewArrival = true;
  const order = { priceAsc: { price: 1 }, priceDesc: { price: -1 } }[sort] || { createdAt: -1 };
  res.json(await (await col('products')).find(filter).sort(order).limit(Math.min(Number(limit) || 100, 200)).toArray());
});

app.get('/api/products/:id', async (req, res) => {
  const product = await (await col('products')).findOne({ _id: oid(req.params.id) });
  if (!product) throw fail(404, 'Cake not found');
  const reviews = await (await col('reviews')).find({ productId: req.params.id }, { projection: { userId: 0 } }).sort({ createdAt: -1 }).limit(30).toArray();
  res.json({ ...product, reviews });
});

app.post('/api/admin/products', admin, async (req, res) => {
  const r = await (await col('products')).insertOne({ ...productBody(req.body), createdAt: new Date() });
  res.json({ _id: r.insertedId });
});
app.put('/api/admin/products/:id', admin, async (req, res) => {
  await (await col('products')).updateOne({ _id: oid(req.params.id) }, { $set: productBody(req.body) });
  res.json({ ok: true });
});
app.delete('/api/admin/products/:id', admin, async (req, res) => {
  await (await col('products')).deleteOne({ _id: oid(req.params.id) });
  res.json({ ok: true });
});

app.post('/api/admin/seed', admin, async (req, res) => {
  const products = await col('products');
  if (await products.countDocuments()) throw fail(400, 'Demo cakes can only be added to an empty store');
  const demo = [
    ['Classic Chocolate Truffle', 'Chocolate', 750, 'chocolate', 1, 0],
    ['Dark Fudge Drip Cake', 'Chocolate', 900, 'fudge', 1, 1],
    ['Strawberry Cream Dream', 'Fruit', 850, 'strawberry', 1, 0],
    ['Blueberry Cloud Cake', 'Fruit', 950, 'blueberry', 0, 1],
    ['Mango Delight', 'Fruit', 800, 'mango', 1, 1],
    ['Vanilla Sprinkle Party', 'Birthday', 650, 'vanilla', 1, 0],
    ['Pink Rosette Birthday', 'Birthday', 900, 'pink', 0, 1],
    ['Ivory Tier Wedding Cake', 'Wedding', 4500, 'wedding', 1, 0],
    ['Blush Floral Wedding Cake', 'Wedding', 5200, 'wedding-pink', 0, 1],
    ['New York Cheesecake', 'Cheesecake', 1100, 'cheesecake', 1, 1],
    ['Berry Cupcake Box (6)', 'Cupcakes', 480, 'cupcake', 1, 0],
    ['Chocolate Cupcake Box (6)', 'Cupcakes', 520, 'cupcake-choco', 0, 1],
  ];
  await products.insertMany(demo.map(([name, category, price, img, trending, fresh], i) => ({
    ...productBody({
      name, category, price, stock: 20, images: [`/img/${img}.svg`], isTrending: !!trending, isNewArrival: !!fresh,
      oldPrice: i % 4 === 0 ? Math.round(price * 1.2) : 0,
      description: `${name}, baked fresh to order. Please order at least one day ahead.`,
      variants: category === 'Cupcakes' ? [] : [['1 lb', 1], ['2 lb', 1.9], ['3 lb', 2.75]].map(([n, m]) => ({ name: n, price: Math.round(price * m) })),
    }),
    createdAt: new Date(Date.now() - i * 60000),
  })));
  res.json({ ok: true, count: demo.length });
});

/* ---------- image upload (ImgBB) ---------- */
const upload = multer({ limits: { fileSize: 4 * 1024 * 1024 } });
app.post('/api/admin/upload', admin, upload.single('image'), async (req, res) => {
  if (!req.file?.mimetype.startsWith('image/')) throw fail(400, 'Choose an image file');
  const body = new URLSearchParams({ image: req.file.buffer.toString('base64') });
  const data = await (await fetch(`https://api.imgbb.com/1/upload?key=${env.IMGBB_API_KEY}`, { method: 'POST', body })).json();
  if (!data.success) throw fail(502, 'Image upload failed. Check IMGBB_API_KEY');
  res.json({ url: data.data.url });
});

/* ---------- cart ---------- */
const cleanItems = (items) => (Array.isArray(items) ? items : []).slice(0, 40)
  .filter((i) => ObjectId.isValid(i.productId))
  .map((i) => ({
    productId: String(i.productId), variant: str(i.variant, 40), message: str(i.message, 60),
    qty: Math.min(20, Math.max(1, Math.floor(Number(i.qty) || 1))),
    name: str(i.name, 100), image: str(i.image), price: Number(i.price) || 0, // display only; orders reprice from DB
  }));

app.get('/api/cart', auth, async (req, res) => {
  const c = await (await col('carts')).findOne({ userId: req.user.id });
  const items = c?.items || [];
  const products = await (await col('products')).find({ _id: { $in: items.map((i) => new ObjectId(i.productId)) } }).toArray();
  res.json(items.map((i) => {
    const p = products.find((x) => String(x._id) === i.productId);
    return p ? { ...i, price: p.variants?.find((v) => v.name === i.variant)?.price ?? p.price } : i;
  }));
});
app.put('/api/cart', auth, async (req, res) => {
  await (await col('carts')).updateOne({ userId: req.user.id }, { $set: { items: cleanItems(req.body.items), updatedAt: new Date() } }, { upsert: true });
  res.json({ ok: true });
});

/* ---------- pricing ---------- */
async function priceOrder({ items, paymentMethod, phone, userId }) {
  const list = cleanItems(items);
  if (!list.length) throw fail(400, 'Your cart is empty');
  const products = await (await col('products')).find({ _id: { $in: list.map((i) => new ObjectId(i.productId)) } }).toArray();
  const lines = list.map((i) => {
    const p = products.find((x) => String(x._id) === i.productId);
    if (!p) throw fail(400, `${i.name || 'A cake'} is no longer available. Remove it from your cart`);
    const v = p.variants?.find((x) => x.name === i.variant);
    if (p.variants?.length && !v) throw fail(400, `Choose a size for ${p.name}`);
    return { productId: i.productId, name: p.name, image: p.images?.[0] || '', variant: v?.name || '', message: i.message, qty: i.qty, price: v?.price ?? p.price };
  });
  for (const p of products) {
    const wanted = lines.filter((l) => l.productId === String(p._id)).reduce((s, l) => s + l.qty, 0);
    if (wanted > p.stock) throw fail(400, p.stock ? `Only ${p.stock} of ${p.name} left` : `${p.name} is sold out`);
  }
  // First order = no earlier live order from this account or phone number
  const who = [{ userId }];
  if (phoneKey(phone)) who.push({ phoneKey: phoneKey(phone) });
  const previous = await (await col('orders')).countDocuments({
    $or: who, status: { $ne: 'Cancelled' }, $nor: [{ paymentMethod: 'online', paymentStatus: 'Unpaid' }],
  });
  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const discount = paymentMethod === 'online' ? Math.round((subtotal * ONLINE_DISCOUNT) / 100) : 0;
  const firstOrder = previous === 0;
  const delivery = firstOrder ? 0 : DELIVERY_FEE;
  return { items: lines, subtotal, discount, delivery, firstOrder, total: subtotal - discount + delivery };
}

app.post('/api/quote', auth, async (req, res) => {
  res.json(await priceOrder({ ...req.body, userId: req.user.id }));
});

/* ---------- stock + email ---------- */
async function takeStock(items) {
  const products = await col('products');
  const done = [];
  for (const i of items) {
    const r = await products.updateOne({ _id: new ObjectId(i.productId), stock: { $gte: i.qty } }, { $inc: { stock: -i.qty } });
    if (!r.modifiedCount) { await returnStock(done); return false; }
    done.push(i);
  }
  return true;
}
async function returnStock(items) {
  const products = await col('products');
  for (const i of items) await products.updateOne({ _id: new ObjectId(i.productId) }, { $inc: { stock: i.qty } });
}

async function emailAdmin(o) {
  const to = env.ADMIN_NOTIFY_EMAIL || ADMIN_EMAILS[0];
  if (!env.RESEND_API_KEY || !to) return;
  const rows = o.items.map((i) => `<tr><td>${esc(i.name)} ${esc(i.variant)}${i.message ? `<br><i>Message: ${esc(i.message)}</i>` : ''}</td><td>${i.qty}</td><td>Tk ${i.price * i.qty}</td></tr>`).join('');
  const s = o.shipping;
  const html = `<h2>New order ${esc(o.orderId)}</h2>
<p><b>${esc(s.name)}</b><br>${esc(s.phone)}<br>${esc(o.email)}<br>${esc(s.address)}, ${esc(s.city)}<br>Delivery date: ${esc(s.deliveryDate)}<br>Note: ${esc(s.note || '-')}</p>
<table border="1" cellpadding="6" cellspacing="0"><tr><th>Cake</th><th>Qty</th><th>Amount</th></tr>${rows}</table>
<p>Subtotal Tk ${o.subtotal}<br>Discount Tk ${o.discount}<br>Delivery Tk ${o.delivery}<br><b>Total Tk ${o.total}</b><br>Payment: ${o.paymentMethod === 'cod' ? 'Cash on Delivery' : 'Online (SSLCOMMERZ)'}, ${esc(o.paymentStatus)}</p>
${o.stockIssue ? '<p><b>Warning: stock ran out while this customer was paying. Please check.</b></p>' : ''}`;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'onboarding@resend.dev', to, subject: `New order ${o.orderId} - Tk ${o.total}`, html }),
    });
    if (!r.ok) console.error('Resend error', r.status, await r.text());
  } catch (e) { console.error('Resend error', e.message); }
}
const clearCart = async (userId) => (await col('carts')).updateOne({ userId }, { $set: { items: [] } });

/* ---------- orders ---------- */
app.post('/api/orders', auth, async (req, res) => {
  const { items, shipping = {}, paymentMethod } = req.body;
  if (!['cod', 'online'].includes(paymentMethod)) throw fail(400, 'Choose a payment method');
  const s = {
    name: str(shipping.name, 80), phone: str(shipping.phone, 20), address: str(shipping.address, 250),
    city: str(shipping.city, 60), deliveryDate: str(shipping.deliveryDate, 10), note: str(shipping.note, 300),
  };
  if (!s.name || !s.address || !s.city || !/^01\d{9}$/.test(phoneKey(s.phone))) throw fail(400, 'Enter your name, address, city and a valid 11-digit mobile number');
  const today = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10); // Dhaka date
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.deliveryDate) || s.deliveryDate <= today) throw fail(400, 'Delivery date must be tomorrow or later');

  const priced = await priceOrder({ items, paymentMethod, phone: s.phone, userId: req.user.id });
  const order = {
    ...priced,
    orderId: `CK${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    userId: req.user.id, email: req.user.email, phoneKey: phoneKey(s.phone), shipping: s,
    paymentMethod, paymentStatus: 'Unpaid', status: 'Pending', stockTaken: false, reviewed: [], createdAt: new Date(),
  };
  const orders = await col('orders');

  if (paymentMethod === 'cod') {
    if (!(await takeStock(order.items))) throw fail(400, 'Some cakes just sold out. Please review your cart');
    order.stockTaken = true;
    await orders.insertOne(order);
    await clearCart(req.user.id);
    await emailAdmin(order);
    return res.json({ orderId: order.orderId });
  }

  await orders.insertOne(order);
  const cb = (p) => `${BACKEND_URL}/api/payment/${p}`;
  const body = new URLSearchParams({
    store_id: env.SSL_STORE_ID || '', store_passwd: env.SSL_STORE_PASSWORD || '',
    total_amount: String(order.total), currency: 'BDT', tran_id: order.orderId,
    success_url: cb('success'), fail_url: cb('fail'), cancel_url: cb('cancel'), ipn_url: cb('ipn'),
    cus_name: s.name, cus_email: req.user.email, cus_add1: s.address, cus_city: s.city, cus_postcode: '1200',
    cus_country: 'Bangladesh', cus_phone: s.phone, shipping_method: 'NO',
    product_name: order.items.map((i) => i.name).join(', ').slice(0, 250), product_category: 'Cake', product_profile: 'general',
  });
  let data = {};
  try { data = await (await fetch(`${SSL_BASE}/gwprocess/v4/api.php`, { method: 'POST', body })).json(); } catch (e) { console.error('SSL init', e.message); }
  if (!data.GatewayPageURL) {
    await orders.updateOne({ orderId: order.orderId }, { $set: { status: 'Cancelled', paymentStatus: 'Failed' } });
    throw fail(502, 'Online payment is unavailable right now. Try Cash on Delivery');
  }
  res.json({ url: data.GatewayPageURL });
});

// Validate with SSLCOMMERZ, then mark paid exactly once (success redirect and IPN can both arrive)
async function confirmPayment({ tran_id, val_id }) {
  if (!tran_id || !val_id) return false;
  const orders = await col('orders');
  const order = await orders.findOne({ orderId: String(tran_id) });
  if (!order || order.paymentMethod !== 'online') return false;
  const q = new URLSearchParams({ val_id, store_id: env.SSL_STORE_ID || '', store_passwd: env.SSL_STORE_PASSWORD || '', format: 'json' });
  const v = await (await fetch(`${SSL_BASE}/validator/api/validationserverAPI.php?${q}`)).json();
  const ok = ['VALID', 'VALIDATED'].includes(v.status) && v.tran_id === order.orderId
    && v.currency_type === 'BDT' && Math.abs(Number(v.currency_amount) - order.total) < 1;
  if (!ok) return false;
  const r = await orders.updateOne(
    { orderId: order.orderId, paymentStatus: { $ne: 'Paid' } },
    { $set: { paymentStatus: 'Paid', status: 'Pending', valId: val_id, paidAt: new Date() } },
  );
  if (r.modifiedCount) {
    const stockTaken = await takeStock(order.items);
    await orders.updateOne({ orderId: order.orderId }, { $set: { stockTaken, stockIssue: !stockTaken } });
    await clearCart(order.userId);
    await emailAdmin({ ...order, paymentStatus: 'Paid', stockIssue: !stockTaken });
  }
  return true;
}
const abandon = async (tranId) => (await col('orders')).updateOne(
  { orderId: String(tranId), paymentMethod: 'online', paymentStatus: 'Unpaid' },
  { $set: { status: 'Cancelled', paymentStatus: 'Failed' } },
);

app.post('/api/payment/success', async (req, res) => {
  const ok = await confirmPayment(req.body).catch((e) => (console.error(e), false));
  res.redirect(303, ok ? `${FRONTEND_URL}/order/success?id=${encodeURIComponent(req.body.tran_id)}` : `${FRONTEND_URL}/checkout?payment=unverified`);
});
app.post('/api/payment/ipn', async (req, res) => {
  const ok = await confirmPayment(req.body);
  res.status(ok ? 200 : 400).json({ ok });
});
for (const kind of ['fail', 'cancel']) {
  app.post(`/api/payment/${kind}`, async (req, res) => {
    await abandon(req.body.tran_id);
    res.redirect(303, `${FRONTEND_URL}/checkout?payment=${kind}`);
  });
}

app.get('/api/orders/mine', auth, async (req, res) => {
  res.json(await (await col('orders')).find({ userId: req.user.id }).sort({ createdAt: -1 }).limit(100).toArray());
});

/* ---------- reviews ---------- */
app.post('/api/reviews', auth, async (req, res) => {
  const { orderId, productId, comment } = req.body;
  const rating = Math.round(Number(req.body.rating));
  if (!(rating >= 1 && rating <= 5)) throw fail(400, 'Choose a rating from 1 to 5');
  const r = await (await col('orders')).updateOne(
    { orderId: String(orderId), userId: req.user.id, status: 'Delivered', 'items.productId': String(productId), reviewed: { $ne: String(productId) } },
    { $addToSet: { reviewed: String(productId) } },
  );
  if (!r.modifiedCount) throw fail(400, 'This item cannot be reviewed');
  await (await col('reviews')).insertOne({ productId: String(productId), userId: req.user.id, name: req.user.name, rating, comment: str(comment, 600), createdAt: new Date() });
  res.json({ ok: true });
});

/* ---------- admin ---------- */
app.get('/api/admin/stats', admin, async (req, res) => {
  const orders = await col('orders');
  const [sales] = await orders.aggregate([
    { $match: { paymentStatus: 'Paid', status: { $ne: 'Cancelled' } } },
    { $group: { _id: null, total: { $sum: '$total' } } },
  ]).toArray();
  res.json({
    sales: sales?.total || 0,
    orders: await orders.countDocuments({ status: { $ne: 'Cancelled' } }),
    users: await (await col('user')).countDocuments(),
    products: await (await col('products')).countDocuments(),
  });
});
app.get('/api/admin/users', admin, async (req, res) => {
  res.json(await (await col('user')).find({}, { projection: { name: 1, email: 1, image: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(500).toArray());
});
app.get('/api/admin/orders', admin, async (req, res) => {
  const filter = STATUSES.includes(req.query.status) ? { status: req.query.status } : {};
  res.json(await (await col('orders')).find(filter).sort({ createdAt: -1 }).limit(300).toArray());
});
app.patch('/api/admin/orders/:id', admin, async (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) throw fail(400, 'Unknown status');
  const orders = await col('orders');
  const o = await orders.findOne({ _id: oid(req.params.id) });
  if (!o) throw fail(404, 'Order not found');
  const set = { status };
  if (status === 'Cancelled' && o.stockTaken) { await returnStock(o.items); set.stockTaken = false; }
  const confirmed = ['Confirmed', 'Shipped', 'Delivered'].includes(status);
  if (confirmed && !o.stockTaken && (o.paymentMethod === 'cod' || o.paymentStatus === 'Paid')) {
    if (!(await takeStock(o.items))) throw fail(400, 'Not enough stock to reopen this order');
    set.stockTaken = true;
  }
  if (o.paymentMethod === 'online' && o.paymentStatus !== 'Paid' && confirmed) throw fail(400, 'This online order has not been paid');
  if (o.paymentMethod === 'cod') set.paymentStatus = status === 'Delivered' ? 'Paid' : 'Unpaid';
  await orders.updateOne({ _id: o._id }, { $set: set });
  res.json({ ok: true });
});

/* ---------- landing pages ---------- */
app.get('/api/landing/:slug', async (req, res) => {
  const page = await (await col('landing')).findOne({ slug: req.params.slug });
  if (!page) throw fail(404, 'Page not found');
  const product = await (await col('products')).findOne({ _id: oid(page.productId) });
  if (!product) throw fail(404, 'Page not found');
  res.json({ ...page, product });
});
app.get('/api/admin/landing', admin, async (req, res) => {
  res.json(await (await col('landing')).find().sort({ createdAt: -1 }).toArray());
});
app.post('/api/admin/landing', admin, async (req, res) => {
  const b = req.body;
  const slug = str(b.slug, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!slug || !str(b.title) || !ObjectId.isValid(b.productId)) throw fail(400, 'Link name, headline and cake are required');
  await (await col('landing')).updateOne(
    { slug },
    {
      $set: {
        title: str(b.title, 120), subtitle: str(b.subtitle, 300), productId: String(b.productId), image: str(b.image),
        points: (Array.isArray(b.points) ? b.points : []).map((p) => str(p, 120)).filter(Boolean).slice(0, 8),
      },
      $setOnInsert: { createdAt: new Date() },
    },
    { upsert: true },
  );
  res.json({ slug });
});
app.delete('/api/admin/landing/:id', admin, async (req, res) => {
  await (await col('landing')).deleteOne({ _id: oid(req.params.id) });
  res.json({ ok: true });
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 413 ? 'Image must be under 4 MB' : status === 500 ? 'Something went wrong' : err.message });
});

if (require.main === module) app.listen(env.PORT || 8000, () => console.log(`API on ${env.PORT || 8000}`));
module.exports = app;
