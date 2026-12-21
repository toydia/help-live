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
`);

/* Los servicios y precios son los de la app (los mismos de la base). */
const SERVICES = {
  corriente: 250, llanta: 500, compania: 350, grua: 1000,
  gasolina: 250, mecanica: 450, apertura: 350
};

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
    const u = db.prepare("SELECT phone,name FROM users WHERE phone=?").get(phone);
    return u ? { role, phone: u.phone, name: u.name } : null;
  }
  const p = db.prepare("SELECT phone,name,service,zone,available FROM providers WHERE phone=?").get(phone);
  return p ? { role, phone: p.phone, name: p.name, service: p.service,
    zone: p.zone, available: !!p.available } : null;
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
  return { id: r.id, svc: r.svc, price: r.price, userPhone: r.userPhone,
    userName: r.userName, ref: r.ref, car: r.car,
    coords: r.coords ? JSON.parse(r.coords) : null, status: r.status,
    provPhone: r.provPhone, provName: r.provName, ts: r.ts };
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

    /* ---------- cliente ---------- */
    if (p === "/api/requests" && req.method === "POST") {
      if (me.role !== "user") return fail(res, 403, "Solo los usuarios piden servicios.");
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
