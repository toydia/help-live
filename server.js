"use strict";
/* Help EN VIVO — servidor compartido.
   Node.js puro (sin dependencias): http + node:sqlite.
   El programa reparte solo: el cliente pide, la solicitud aparece a los
   proveedores de ese servicio y el primero que acepta se la queda. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUB = path.join(ROOT, "public");
const DATA = path.join(ROOT, "data");
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, "help.db"));

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  phone TEXT PRIMARY KEY, name TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS providers(
  phone TEXT PRIMARY KEY, name TEXT NOT NULL, service TEXT NOT NULL,
  zone TEXT NOT NULL DEFAULT '', available INTEGER NOT NULL DEFAULT 1,
  ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, role TEXT NOT NULL, phone TEXT NOT NULL,
  ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS requests(
  id TEXT PRIMARY KEY, svc TEXT NOT NULL, price INTEGER NOT NULL,
  userPhone TEXT NOT NULL, userName TEXT NOT NULL, ref TEXT NOT NULL,
  car TEXT NOT NULL DEFAULT '', coords TEXT,
  status TEXT NOT NULL DEFAULT 'pendiente',
  provPhone TEXT, provName TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS payments(
  id TEXT PRIMARY KEY, requestId TEXT NOT NULL, amount INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'mxn', status TEXT NOT NULL,
  stripePaymentIntent TEXT, userPhone TEXT NOT NULL,
  provPhone TEXT, ts INTEGER NOT NULL);
`);
/* Columnas de tarjetas (solo REFERENCIAS de Stripe: jamás números de
   tarjeta en esta base). ALTER envuelto por si la columna ya existe. */
for (const sql of [
  "ALTER TABLE users ADD COLUMN stripeCustomer TEXT",
  "ALTER TABLE users ADD COLUMN cardBrand TEXT",
  "ALTER TABLE users ADD COLUMN cardLast4 TEXT",
  "ALTER TABLE users ADD COLUMN cardMethod TEXT",
  "ALTER TABLE providers ADD COLUMN stripeAccount TEXT",
  "ALTER TABLE providers ADD COLUMN payoutBrand TEXT",
  "ALTER TABLE providers ADD COLUMN payoutLast4 TEXT",
  "ALTER TABLE providers ADD COLUMN payoutReady INTEGER NOT NULL DEFAULT 0"
]) { try { db.exec(sql); } catch (e) { /* ya existe */ } }

/* Los servicios y precios son los de la app (los mismos de la base). */
const SERVICES = {
  corriente: 250, llanta: 500, compania: 350, grua: 1000,
  gasolina: 250, mecanica: 450, apertura: 350
};

/* ================= TARJETAS / STRIPE =================
   El pago es SOLO con tarjeta (sin efectivo, por orden del usuario).
   Las tarjetas se tokenizan con Stripe: aquí solo guardamos referencias
   (customer id, método de pago, marca y últimos 4 dígitos).
   Llaves por variables de entorno: STRIPE_SECRET_KEY y
   STRIPE_PUBLISHABLE_KEY (de PRUEBA, sk_test_/pk_test_).
   SIN llaves => MODO SIMULADO: se aceptan solo tarjetas de prueba de
   Stripe (4242…) y solo se guarda marca + últimos 4; ningún cargo real
   se intenta y los cargos quedan «preparados» en la tabla payments. */
const STRIPE_SECRET = process.env.STRIPE_SECRET_KEY || "";
const STRIPE_PUBLISHABLE = process.env.STRIPE_PUBLISHABLE_KEY || "";
const STRIPE_MODE = STRIPE_SECRET.startsWith("sk_test_") ? "stripe_test"
  : STRIPE_SECRET.startsWith("sk_live_") ? "stripe_live" : "simulado";

function stripeForm(obj, prefix, out) {
  out = out || new URLSearchParams();
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? prefix + "[" + k + "]" : k;
    if (typeof v === "object" && !Array.isArray(v)) stripeForm(v, key, out);
    else if (Array.isArray(v)) v.forEach((item, i) => {
      if (typeof item === "object") stripeForm(item, key + "[" + i + "]", out);
      else out.append(key + "[" + i + "]", String(item));
    });
    else out.append(key, String(v));
  }
  return out;
}
async function stripeApi(method, pathStr, params) {
  const r = await fetch("https://api.stripe.com/v1" + pathStr, {
    method,
    headers: { "Authorization": "Bearer " + STRIPE_SECRET,
      "Content-Type": "application/x-www-form-urlencoded" },
    body: params ? stripeForm(params).toString() : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || "Stripe no respondió.");
  return j;
}
function cardBrand(num) {
  if (/^4/.test(num)) return "Visa";
  if (/^(5[1-5]|2[2-7])/.test(num)) return "Mastercard";
  if (/^3[47]/.test(num)) return "American Express";
  if (/^6/.test(num)) return "Discover";
  return "Tarjeta";
}
/* Valida una tarjeta del MODO SIMULADO: solo números de prueba de Stripe. */
function simulatedCard(num) {
  const n = (num || "").replace(/\D/g, "");
  const TEST = ["4242424242424242", "5555555555554444", "378282246310005",
    "6011111111111117", "4000056655665556"];
  if (!TEST.includes(n)) return null;
  return { brand: cardBrand(n), last4: n.slice(-4) };
}

const normPhone = p => (p || "").replace(/\D/g, "");
const newToken = () => crypto.randomBytes(24).toString("hex");

function send(res, code, obj, type) {
  const body = type ? obj : JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": type || "application/json; charset=utf-8",
    "Cache-Control": "no-store" });
  res.end(body);
}
const fail = (res, code, msg) => send(res, code, { error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); }
      catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

function accountOf(role, phone) {
  if (role === "user") {
    const u = db.prepare("SELECT phone,name,cardBrand,cardLast4 FROM users WHERE phone=?").get(phone);
    return u ? { role, phone: u.phone, name: u.name,
      card: u.cardLast4 ? { brand: u.cardBrand, last4: u.cardLast4 } : null } : null;
  }
  const p = db.prepare("SELECT phone,name,service,zone,available,payoutBrand,payoutLast4,payoutReady,stripeAccount FROM providers WHERE phone=?").get(phone);
  return p ? { role, phone: p.phone, name: p.name, service: p.service,
    zone: p.zone, available: !!p.available,
    payout: p.payoutLast4 ? { brand: p.payoutBrand, last4: p.payoutLast4 } : null,
    payoutReady: !!p.payoutReady, payoutOnboarding: !!p.stripeAccount } : null;
}
function userCard(phone) {
  const u = db.prepare("SELECT stripeCustomer,cardBrand,cardLast4,cardMethod FROM users WHERE phone=?").get(phone);
  return u && u.cardLast4 ? u : null;
}
function providerPayout(phone) {
  const p = db.prepare("SELECT stripeAccount,payoutBrand,payoutLast4,payoutReady FROM providers WHERE phone=?").get(phone);
  return p && p.payoutReady ? p : null;
}
function auth(req) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!t) return null;
  const s = db.prepare("SELECT role,phone FROM sessions WHERE token=?").get(t);
  if (!s) return null;
  const acc = accountOf(s.role, s.phone);
  return acc ? { token: t, ...acc } : null;
}
function startSession(res, role, phone) {
  const token = newToken();
  db.prepare("INSERT INTO sessions(token,role,phone,ts) VALUES(?,?,?,?)")
    .run(token, role, phone, Date.now());
  send(res, 200, { token, account: accountOf(role, phone) });
}
function reqOut(r) {
  const pay = db.prepare("SELECT status FROM payments WHERE requestId=?").get(r.id);
  return { id: r.id, svc: r.svc, price: r.price, userPhone: r.userPhone,
    userName: r.userName, ref: r.ref, car: r.car,
    coords: r.coords ? JSON.parse(r.coords) : null, status: r.status,
    provPhone: r.provPhone, provName: r.provName, ts: r.ts,
    payment: pay ? pay.status : null };
}

/* Al completarse un servicio se deja el CARGO PREPARADO (no se cobra
   nada todavía): en modo Stripe se crea un PaymentIntent sin confirmar,
   con destino al proveedor (Connect); en modo simulado solo se anota. */
async function prepareCharge(r) {
  const id = "p" + Date.now() + crypto.randomBytes(3).toString("hex");
  let status = "preparado_simulado", piId = null;
  if (STRIPE_MODE !== "simulado") {
    const u = userCard(r.userPhone);
    const prov = db.prepare("SELECT stripeAccount FROM providers WHERE phone=?").get(r.provPhone);
    const params = { amount: r.price * 100, currency: "mxn",
      customer: u ? u.stripeCustomer : undefined,
      payment_method: u ? u.cardMethod : undefined,
      confirm: false, metadata: { help_request: r.id } };
    if (prov && prov.stripeAccount)
      params.transfer_data = { destination: prov.stripeAccount };
    const pi = await stripeApi("POST", "/payment_intents", params);
    piId = pi.id; status = "preparado";
  }
  db.prepare(`INSERT INTO payments(id,requestId,amount,currency,status,stripePaymentIntent,userPhone,provPhone,ts)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(id, r.id, r.price, "mxn", status, piId, r.userPhone, r.provPhone, Date.now());
}

const MIME = { ".html": "text/html; charset=utf-8", ".webp": "image/webp",
  ".png": "image/png", ".webmanifest": "application/manifest+json",
  ".js": "text/javascript", ".css": "text/css" };
function serveStatic(req, res, urlPath) {
  let rel = urlPath === "/" ? "/index.html" : urlPath;
  rel = rel.split("?")[0];
  const file = path.normalize(path.join(PUB, rel));
  if (!file.startsWith(PUB) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return fail(res, 404, "No encontrado");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (!p.startsWith("/api/")) return serveStatic(req, res, p);

    /* ---------- cuentas ---------- */
    if (p === "/api/register" && req.method === "POST") {
      const b = await readBody(req);
      const role = b.role === "prov" ? "prov" : "user";
      const name = (b.name || "").trim();
      const phone = normPhone(b.phone);
      if (name.length < 2) return fail(res, 400, "Escribe tu nombre.");
      if (phone.length < 8) return fail(res, 400, "Escribe un teléfono válido.");
      if (role === "prov") {
        if (!SERVICES[b.service]) return fail(res, 400, "Elige un servicio válido.");
        if (db.prepare("SELECT phone FROM providers WHERE phone=?").get(phone))
          return fail(res, 409, "Ese teléfono ya tiene cuenta. Inicia sesión.");
        db.prepare("INSERT INTO providers(phone,name,service,zone,ts) VALUES(?,?,?,?,?)")
          .run(phone, name, b.service, (b.zone || "").trim(), Date.now());
      } else {
        if (db.prepare("SELECT phone FROM users WHERE phone=?").get(phone))
          return fail(res, 409, "Ese teléfono ya tiene cuenta. Inicia sesión.");
        db.prepare("INSERT INTO users(phone,name,ts) VALUES(?,?,?)")
          .run(phone, name, Date.now());
      }
      return startSession(res, role, phone);
    }
    if (p === "/api/login" && req.method === "POST") {
      const b = await readBody(req);
      const role = b.role === "prov" ? "prov" : "user";
      const phone = normPhone(b.phone);
      if (!phone || !accountOf(role, phone))
        return fail(res, 404, "No encontramos una cuenta con ese teléfono. Crea tu cuenta primero.");
      return startSession(res, role, phone);
    }

    const me = auth(req);
    if (!me) return fail(res, 401, "Sesión no válida.");

    if (p === "/api/me" && req.method === "GET") return send(res, 200, { account: me });
    if (p === "/api/logout" && req.method === "POST") {
      db.prepare("DELETE FROM sessions WHERE token=?").run(me.token);
      return send(res, 200, { ok: true });
    }

    /* ---------- tarjetas (Stripe; el pago es solo con tarjeta) ---------- */
    if (p === "/api/payments/config" && req.method === "GET") {
      return send(res, 200, { mode: STRIPE_MODE,
        publishableKey: STRIPE_MODE === "simulado" ? "" : STRIPE_PUBLISHABLE });
    }
    /* Cliente: registrar / cambiar / quitar su tarjeta para pagar. */
    if (p === "/api/user/card" && req.method === "POST") {
      if (me.role !== "user") return fail(res, 403, "Solo los usuarios registran tarjeta para pagar.");
      const b = await readBody(req);
      if (STRIPE_MODE === "simulado") {
        const c = simulatedCard(b.number);
        if (!c) return fail(res, 400, "Modo de prueba: usa una tarjeta de prueba de Stripe (4242 4242 4242 4242).");
        db.prepare("UPDATE users SET stripeCustomer=?,cardBrand=?,cardLast4=?,cardMethod=? WHERE phone=?")
          .run("sim_" + me.phone, c.brand, c.last4, "simulado", me.phone);
      } else {
        if (!b.paymentMethod) return fail(res, 400, "Falta el método de pago de Stripe.");
        let u = db.prepare("SELECT stripeCustomer FROM users WHERE phone=?").get(me.phone);
        let customer = u && u.stripeCustomer;
        if (!customer) {
          const cust = await stripeApi("POST", "/customers",
            { name: me.name, phone: me.phone, metadata: { help_phone: me.phone } });
          customer = cust.id;
        }
        await stripeApi("POST", "/payment_methods/" + encodeURIComponent(b.paymentMethod) + "/attach",
          { customer });
        await stripeApi("POST", "/customers/" + encodeURIComponent(customer),
          { invoice_settings: { default_payment_method: b.paymentMethod } });
        const pm = await stripeApi("GET", "/payment_methods/" + encodeURIComponent(b.paymentMethod));
        db.prepare("UPDATE users SET stripeCustomer=?,cardBrand=?,cardLast4=?,cardMethod=? WHERE phone=?")
          .run(customer, (pm.card && pm.card.brand) || "Tarjeta",
            (pm.card && pm.card.last4) || "", b.paymentMethod, me.phone);
      }
      return send(res, 200, { account: accountOf("user", me.phone) });
    }
    if (p === "/api/user/card" && req.method === "DELETE") {
      if (me.role !== "user") return fail(res, 403, "Solo los usuarios quitan su tarjeta.");
      const u = userCard(me.phone);
      if (u && STRIPE_MODE !== "simulado" && u.cardMethod) {
        try { await stripeApi("POST", "/payment_methods/" + encodeURIComponent(u.cardMethod) + "/detach"); }
        catch (e) { /* si Stripe ya no lo tiene, seguimos */ }
      }
      db.prepare("UPDATE users SET cardBrand=NULL,cardLast4=NULL,cardMethod=NULL WHERE phone=?").run(me.phone);
      return send(res, 200, { account: accountOf("user", me.phone) });
    }
    /* Proveedor: destino para RECIBIR pagos (Stripe Connect o simulado). */
    if (p === "/api/provider/payout" && req.method === "POST") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores registran dónde recibir pagos.");
      const b = await readBody(req);
      if (STRIPE_MODE === "simulado") {
        const c = simulatedCard(b.number);
        if (!c) return fail(res, 400, "Modo de prueba: usa una tarjeta de prueba de Stripe (4242 4242 4242 4242).");
        db.prepare("UPDATE providers SET stripeAccount=?,payoutBrand=?,payoutLast4=?,payoutReady=1 WHERE phone=?")
          .run("sim_" + me.phone, c.brand, c.last4, me.phone);
        return send(res, 200, { account: accountOf("prov", me.phone) });
      }
      /* Connect Express: crea la cuenta y devuelve el enlace de registro
         de Stripe (ahí el proveedor pone SU tarjeta/cuenta bancaria). */
      let prov = db.prepare("SELECT stripeAccount FROM providers WHERE phone=?").get(me.phone);
      let acct = prov && prov.stripeAccount;
      if (!acct) {
        const created = await stripeApi("POST", "/accounts", {
          type: "express", country: "MX", email: undefined,
          capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
          metadata: { help_phone: me.phone } });
        acct = created.id;
        db.prepare("UPDATE providers SET stripeAccount=? WHERE phone=?").run(acct, me.phone);
      }
      const origin = (req.headers.origin || ("http://" + req.headers.host));
      const link = await stripeApi("POST", "/account_links", {
        account: acct, type: "account_onboarding",
        refresh_url: origin + "/#proveedor", return_url: origin + "/#proveedor" });
      return send(res, 200, { url: link.url, account: accountOf("prov", me.phone) });
    }
    if (p === "/api/provider/payout/status" && req.method === "GET") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores consultan su destino de pago.");
      if (STRIPE_MODE !== "simulado") {
        const prov = db.prepare("SELECT stripeAccount FROM providers WHERE phone=?").get(me.phone);
        if (prov && prov.stripeAccount) {
          const acct = await stripeApi("GET", "/accounts/" + encodeURIComponent(prov.stripeAccount));
          const ready = !!(acct.payouts_enabled && acct.charges_enabled);
          const card = acct.external_accounts && acct.external_accounts.data &&
            acct.external_accounts.data[0];
          db.prepare("UPDATE providers SET payoutReady=?,payoutBrand=?,payoutLast4=? WHERE phone=?")
            .run(ready ? 1 : 0, card ? (card.brand || card.bank_name || "Cuenta") : "Stripe",
              card ? (card.last4 || "") : "····", me.phone);
        }
      }
      return send(res, 200, { account: accountOf("prov", me.phone) });
    }

    /* ---------- cliente ---------- */
    if (p === "/api/requests" && req.method === "POST") {
      if (me.role !== "user") return fail(res, 403, "Solo los usuarios piden servicios.");
      if (!userCard(me.phone))
        return fail(res, 402, "Primero registra tu tarjeta en «Mi tarjeta»: el pago es solo con tarjeta.");
      const b = await readBody(req);
      if (!SERVICES[b.svc]) return fail(res, 400, "Servicio no válido.");
      const ref = (b.ref || "").trim();
      if (ref.length < 5) return fail(res, 400, "Escribe dónde estás, con una referencia.");
      const r = { id: "r" + Date.now() + crypto.randomBytes(3).toString("hex"),
        svc: b.svc, price: SERVICES[b.svc], userPhone: me.phone, userName: me.name,
        ref, car: (b.car || "").trim(),
        coords: b.coords ? JSON.stringify(b.coords) : null,
        status: "pendiente", provPhone: null, provName: "", ts: Date.now() };
      db.prepare(`INSERT INTO requests(id,svc,price,userPhone,userName,ref,car,coords,status,provPhone,provName,ts)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(r.id, r.svc, r.price, r.userPhone, r.userName, r.ref, r.car,
          r.coords, r.status, r.provPhone, r.provName, r.ts);
      return send(res, 201, { request: reqOut(r) });
    }
    if (p === "/api/requests/mine" && req.method === "GET") {
      if (me.role !== "user") return fail(res, 403, "Solo los usuarios tienen esta lista.");
      const rows = db.prepare("SELECT * FROM requests WHERE userPhone=? ORDER BY ts DESC").all(me.phone);
      return send(res, 200, { requests: rows.map(reqOut) });
    }
    const mCancel = p.match(/^\/api\/requests\/([\w-]+)\/cancel$/);
    if (mCancel && req.method === "POST") {
      if (me.role !== "user") return fail(res, 403, "Solo el cliente cancela su solicitud.");
      const r = db.prepare("SELECT * FROM requests WHERE id=?").get(mCancel[1]);
      if (!r || r.userPhone !== me.phone) return fail(res, 404, "Solicitud no encontrada.");
      if (r.status !== "pendiente") return fail(res, 409, "Esa solicitud ya no se puede cancelar.");
      db.prepare("UPDATE requests SET status='cancelada' WHERE id=?").run(r.id);
      return send(res, 200, { request: reqOut({ ...r, status: "cancelada" }) });
    }

    /* ---------- proveedor ---------- */
    if (p === "/api/provider/available" && req.method === "GET") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores reciben solicitudes.");
      /* El programa reparte solo: cada proveedor ve las solicitudes
         pendientes de SU servicio. */
      const rows = db.prepare(
        "SELECT * FROM requests WHERE status='pendiente' AND svc=? ORDER BY ts DESC")
        .all(me.service);
      return send(res, 200, { requests: rows.map(reqOut) });
    }
    if (p === "/api/provider/mine" && req.method === "GET") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores tienen esta lista.");
      const rows = db.prepare("SELECT * FROM requests WHERE provPhone=? ORDER BY ts DESC").all(me.phone);
      return send(res, 200, { requests: rows.map(reqOut) });
    }
    if (p === "/api/provider/availability" && req.method === "POST") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores cambian su disponibilidad.");
      const b = await readBody(req);
      db.prepare("UPDATE providers SET available=? WHERE phone=?")
        .run(b.available ? 1 : 0, me.phone);
      return send(res, 200, { account: accountOf("prov", me.phone) });
    }
    const mAcc = p.match(/^\/api\/provider\/requests\/([\w-]+)\/accept$/);
    if (mAcc && req.method === "POST") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores aceptan servicios.");
      if (!providerPayout(me.phone))
        return fail(res, 403, "Primero registra tu tarjeta para recibir pagos: sin ella no puedes aceptar servicios.");
      const r = db.prepare("SELECT * FROM requests WHERE id=?").get(mAcc[1]);
      if (!r) return fail(res, 404, "Solicitud no encontrada.");
      if (r.svc !== me.service) return fail(res, 403, "Esa solicitud no es de tu servicio.");
      const upd = db.prepare(
        "UPDATE requests SET status='aceptada', provPhone=?, provName=? WHERE id=? AND status='pendiente'")
        .run(me.phone, me.name, r.id);
      if (!upd.changes) return fail(res, 409, "Otro proveedor ya la aceptó.");
      return send(res, 200, { request: reqOut({ ...r, status: "aceptada",
        provPhone: me.phone, provName: me.name }) });
    }
    const mStep = p.match(/^\/api\/provider\/requests\/([\w-]+)\/step$/);
    if (mStep && req.method === "POST") {
      if (me.role !== "prov") return fail(res, 403, "Solo los proveedores avanzan el servicio.");
      const b = await readBody(req);
      const r = db.prepare("SELECT * FROM requests WHERE id=?").get(mStep[1]);
      if (!r || r.provPhone !== me.phone) return fail(res, 404, "Servicio no encontrado.");
      const next = { aceptada: "en_camino", en_camino: "completada" }[r.status];
      if (!next || b.status !== next)
        return fail(res, 409, "Ese cambio de estado no es válido.");
      db.prepare("UPDATE requests SET status=? WHERE id=?").run(next, r.id);
      if (next === "completada") {
        try { await prepareCharge({ ...r, status: next }); }
        catch (e) { console.error("Cargo preparado falló:", e.message); }
      }
      return send(res, 200, { request: reqOut({ ...r, status: next }) });
    }

    return fail(res, 404, "Ruta no encontrada.");
  } catch (e) {
    return fail(res, 500, "Error del servidor.");
  }
});

server.listen(PORT, () => {
  console.log("Help EN VIVO escuchando en el puerto " + PORT);
});
