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
CREATE TABLE IF NOT EXISTS services(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, descr TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS admin(
  id INTEGER PRIMARY KEY CHECK(id=1), passHash TEXT NOT NULL,
  phone TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS admin_codes(
  pending TEXT PRIMARY KEY, codeHash TEXT NOT NULL, exp INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL, via TEXT NOT NULL DEFAULT 'local');
CREATE TABLE IF NOT EXISTS admin_sessions(
  token TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(
  k TEXT PRIMARY KEY, v TEXT);
`);
/* Bases ya creadas sin la columna «via» en admin_codes: se agrega. */
try { db.exec("ALTER TABLE admin_codes ADD COLUMN via TEXT NOT NULL DEFAULT 'local'"); }
catch (e) { /* ya existe */ }
/* Servicios dinámicos (panel de Administrador): la base manda. Si la
   tabla está vacía se siembra con los 7 servicios de siempre, con SOLO
   paso de corriente prendido («Pronto en tu ciudad», orden del dueño). */
if (!db.prepare("SELECT id FROM services LIMIT 1").get()) {
  const seed = [
    ["corriente", "Paso de corriente", 250, 1],
    ["llanta", "Cambio de llanta", 500, 0],
    ["compania", "Asistencia de compañía", 350, 0],
    ["grua", "Grúa", 1000, 0],
    ["gasolina", "Gasolina", 250, 0],
    ["mecanica", "Mecánica básica", 450, 0],
    ["apertura", "Apertura de puerta", 350, 0]
  ];
  const insSvc = db.prepare(
    "INSERT INTO services(id,name,price,active,sort,ts) VALUES(?,?,?,?,?,?)");
  seed.forEach((s, i) => insSvc.run(s[0], s[1], s[2], s[3], i, Date.now()));
}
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

/* Los servicios y precios viven en la tabla services (los cambia el
   dueño desde su panel de Administrador). */
function svcRow(id) {
  return db.prepare("SELECT id,name,descr,price,active FROM services WHERE id=?")
    .get(id) || null;
}
function svcOut(s) {
  return { id: s.id, name: s.name, descr: s.descr || "",
    price: s.price, active: !!s.active };
}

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

/* ================= ADMINISTRADOR (el dueño) =================
   Entrada en tres pasos: (1) la respuesta a su pregunta secreta,
   (2) su clave y (3) un código de 6 dígitos que llega por SMS a SU
   teléfono (el que registró al crear la clave).
   La clave se guarda hasheada (scrypt). El código, cuando se genera
   aquí (modo de prueba o proveedor genérico), se guarda hasheado,
   vence a los 10 minutos y sirve una sola vez; con Twilio Verify el
   código lo genera, manda y verifica Twilio y aquí NO se genera ni
   se guarda ninguno: la fila de admin_codes solo marca el intento
   (via='verify') y sigue contando vencimiento e intentos.
   El teléfono del dueño NUNCA se devuelve en ninguna respuesta de la
   API: se cifra con ADMIN_DATA_KEY si esa variable existe y, si no,
   queda solo en la base (hace falta en claro únicamente para mandar
   el SMS).
   Envío del código por variables de entorno, sin dependencias (fetch):
   - Twilio Verify (TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN): Twilio
     manda el código con SU plantilla, que sí funciona en cuentas de
     prueba (la API normal de mensajes está bloqueada ahí: error
     572006 «Invalid template name»). El servicio de Verify se crea
     UNA vez y su SID queda guardado en la tabla settings para
     reutilizarlo, salvo que el entorno traiga
     TWILIO_VERIFY_SERVICE_SID (ese manda). TWILIO_VERIFY_BASE_URL
     permite apuntar a otro host (default https://verify.twilio.com;
     las pruebas lo apuntan a un servidor falso local).
   - Genérico: SMS_PROVIDER_URL (+ SMS_PROVIDER_TOKEN opcional):
     recibe POST JSON { to, text, message }; el código se genera
     aquí y la verificación es local, como antes.
   Sin credenciales de Twilio ni proveedor genérico, el login
   responde 503 «Falta configurar el envío de SMS en el servidor.»
   Modo de pruebas: HELP_SMS_TEST_MODE=1 no manda SMS y devuelve el
   código en la respuesta del login (campo codigoPrueba) SOLO en ese
   modo. ADMIN_CODE_TTL_MS acorta la vigencia del código (pruebas).
   El teléfono se guarda normalizado a E.164 (normalizePhoneE164) y
   se vuelve a normalizar al enviar; si Twilio rechaza una llamada,
   su código y mensaje quedan en los logs del servidor (con el número
   enmascarado y sin el código SMS).
   CANDADO DE LA PREGUNTA SECRETA (orden del dueño, 2026-12-26):
   la pregunta «¿Cuál fue tu mascota favorita?» guarda DOS momentos:
   (a) crear la clave (setup) exige responderla bien antes de crear
   nada, y (b) es el paso 1 de CADA entrada (login): primero la
   respuesta, luego la clave y al final el código SMS. La respuesta
   correcta NUNCA está escrita en el código: el servidor solo trae
   su hash SHA-256 en la variable ADMIN_SECRET_HASH (de la respuesta
   normalizada: minúsculas, sin espacios a los lados y sin acentos)
   y compara el hash de lo que escriban, en tiempo constante. Sin
   esa variable, setup y login quedan BLOQUEADOS (503). Respuesta
   incorrecta → 403 sin crear nada y sin mandar SMS; los fallos
   cuentan para el límite de intentos (tras 5, bloqueo temporal de
   5 minutos: setupLock en el setup y el adminLock de siempre en el
   login). */
const SMS_TEST_MODE = process.env.HELP_SMS_TEST_MODE === "1";
const ADMIN_CODE_TTL = Number(process.env.ADMIN_CODE_TTL_MS) || 10 * 60 * 1000;
const ADMIN_SES_MS = 12 * 60 * 60 * 1000;
const adminLock = { fails: 0, until: 0 };
/* Hash SHA-256 (hex) de la respuesta a la pregunta secreta, ya
   normalizada. Solo el hash: la respuesta en claro no vive en el
   código ni en la base. Vacío = crear la clave está bloqueado. */
const ADMIN_SECRET_HASH = (process.env.ADMIN_SECRET_HASH || "")
  .trim().toLowerCase();
const setupLock = { fails: 0, until: 0 };

function hashPass(clave) {
  const salt = crypto.randomBytes(16).toString("hex");
  return salt + ":" + crypto.scryptSync(clave, salt, 64).toString("hex");
}
function verifyPass(clave, stored) {
  const parts = (stored || "").split(":");
  if (parts.length !== 2) return false;
  const h = crypto.scryptSync(clave, parts[0], 64);
  const orig = Buffer.from(parts[1], "hex");
  return orig.length === h.length && crypto.timingSafeEqual(orig, h);
}
/* La respuesta a la pregunta secreta se normaliza igual aquí que al
   calcular ADMIN_SECRET_HASH: minúsculas, sin espacios a los lados
   y sin acentos (la NFD separa la letra de su acento y se quitan
   las marcas combinantes). Así « Fíruláis », «FIRULAIS» y «firulais»
   son la misma respuesta. */
function normalizeSecretAnswer(raw) {
  return String(raw == null ? "" : raw)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}
/* Compara el hash de lo escrito contra ADMIN_SECRET_HASH en tiempo
   constante. Si la variable trae algo que no sea un SHA-256 hex
   válido, los largos no coinciden y nadie pasa. */
function secretAnswerOk(raw) {
  const h = crypto.createHash("sha256")
    .update(normalizeSecretAnswer(raw), "utf8").digest();
  const esperado = Buffer.from(ADMIN_SECRET_HASH, "hex");
  return esperado.length === h.length &&
    crypto.timingSafeEqual(esperado, h);
}
function encryptPhone(phone) {
  const keyEnv = process.env.ADMIN_DATA_KEY || "";
  if (!keyEnv) return "tel:" + phone;
  const key = crypto.createHash("sha256").update(keyEnv).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(phone, "utf8"), c.final()]);
  return "enc:" + iv.toString("base64") + ":" +
    c.getAuthTag().toString("base64") + ":" + data.toString("base64");
}
function decryptPhone(stored) {
  const s = stored || "";
  if (s.startsWith("tel:")) return s.slice(4);
  if (s.startsWith("enc:")) {
    const seg = s.split(":");
    const key = crypto.createHash("sha256")
      .update(process.env.ADMIN_DATA_KEY || "").digest();
    const d = crypto.createDecipheriv("aes-256-gcm", key,
      Buffer.from(seg[1], "base64"));
    d.setAuthTag(Buffer.from(seg[2], "base64"));
    return Buffer.concat([d.update(Buffer.from(seg[3], "base64")),
      d.final()]).toString("utf8");
  }
  return s;
}
function adminRow() {
  return db.prepare("SELECT passHash,phone FROM admin WHERE id=1").get() || null;
}
/* Normaliza un teléfono a formato internacional E.164 (el que exige
   Twilio). Se aplica al registrar el teléfono del dueño Y al mandar
   el SMS, así un número guardado antes del arreglo (solo dígitos, sin
   +52) se corrige solo al enviar, sin volver a registrarlo.
   Reglas: quita espacios/guiones y todo lo que no sea dígito; si son
   10 dígitos (México sin lada internacional) antepone +52; si son 12
   y empieza con 52, solo antepone +; si son 13 y empieza con 521
   (formato viejo de celular en México) quita ese «1»; si ya traía +,
   se respeta. */
function normalizePhoneE164(raw) {
  const s = String(raw || "").trim();
  const d = s.replace(/\D/g, "");
  if (!d) return "";
  if (d.length === 10) return "+52" + d;
  if (d.length === 12 && d.startsWith("52")) return "+" + d;
  if (d.length === 13 && d.startsWith("521")) return "+52" + d.slice(3);
  return "+" + d;
}
/* El teléfono enmascarado para los registros: solo los últimos 2
   dígitos. NUNCA se registra el número completo ni el código SMS. */
function maskPhone(intl) {
  return "***" + String(intl || "").slice(-2);
}
function adminAuth(req) {
  const h = req.headers.authorization || "";
  const t = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!t) return null;
  const s = db.prepare("SELECT token,ts FROM admin_sessions WHERE token=?").get(t);
  if (!s) return null;
  if (Date.now() - s.ts > ADMIN_SES_MS) {
    db.prepare("DELETE FROM admin_sessions WHERE token=?").run(t);
    return null;
  }
  return t;
}
/* ============ código del administrador: envío y verificación ============
   Tres caminos detrás de la misma interfaz (sendAdminCode /
   checkAdminCode los elige el login y el verify según el entorno):
   1) Twilio Verify — el código lo genera, manda y verifica Twilio.
   2) Proveedor genérico — el código se genera aquí y viaja en el
      texto del SMS; la verificación es local contra el hash guardado.
   3) Modo de prueba (HELP_SMS_TEST_MODE=1) — como el 2 pero sin
      mandar nada: el código vuelve en la respuesta del login. */
function twilioCreds() {
  return !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);
}
const TWILIO_VERIFY_BASE = (process.env.TWILIO_VERIFY_BASE_URL ||
  "https://verify.twilio.com").replace(/\/+$/, "");

/* Detalle de un error de Twilio para los logs: código + mensaje, con
   el número completo enmascarado si Twilio lo repite en su mensaje.
   El código SMS nunca forma parte de estos textos. */
function detalleTwilio(j, intl) {
  if (!j || !(j.code || j.message)) return "";
  let msg = String(j.message || "");
  if (intl) msg = msg.split(intl).join(maskPhone(intl));
  return " [Twilio " + (j.code ?? "?") + ": " + msg + "]";
}

/* Llamada POST a la API de Twilio Verify (form, auth básica
   SID:TOKEN). Si Twilio rechaza, su error queda en los logs. */
async function twilioVerifyApi(ruta, campos, intl) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const r = await fetch(TWILIO_VERIFY_BASE + ruta, {
    method: "POST",
    headers: { "Authorization": "Basic " + Buffer.from(
        sid + ":" + process.env.TWILIO_AUTH_TOKEN).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(campos).toString() });
  let j = {};
  try { j = await r.json(); } catch (e) { /* sin cuerpo legible */ }
  if (!r.ok) {
    console.error("[admin-sms] Twilio Verify rechazó " + ruta + " a " +
      maskPhone(intl) + " (HTTP " + r.status + ")" + detalleTwilio(j, intl));
    throw new Error("Twilio Verify no aceptó la llamada." +
      detalleTwilio(j, intl));
  }
  return j;
}

/* El Service SID de Verify (VA...): si el entorno trae
   TWILIO_VERIFY_SERVICE_SID se usa ese; si no, se busca el guardado
   en la tabla settings y, solo la primera vez, se crea el servicio
   («Help Administrador») y se guarda su SID para reutilizarlo. */
async function verifyServiceSid(intl) {
  if (process.env.TWILIO_VERIFY_SERVICE_SID)
    return process.env.TWILIO_VERIFY_SERVICE_SID;
  const row = db.prepare("SELECT v FROM settings WHERE k=?")
    .get("twilio_verify_service_sid");
  if (row && row.v) return row.v;
  const j = await twilioVerifyApi("/v2/Services",
    { FriendlyName: "Help Administrador" }, intl);
  if (!j.sid)
    throw new Error("Twilio Verify no devolvió el SID del servicio.");
  db.prepare("INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)")
    .run("twilio_verify_service_sid", j.sid);
  return j.sid;
}

/* Manda el código con Twilio Verify: Twilio lo genera y lo guarda;
   aquí no se genera ni se guarda código alguno. */
async function sendCodeViaVerify(intl) {
  const vsid = await verifyServiceSid(intl);
  await twilioVerifyApi("/v2/Services/" + vsid + "/Verifications",
    { To: intl, Channel: "sms" }, intl);
  return true;
}

/* Pregunta a Twilio Verify si el código es el bueno: SOLO
   status=approved cuenta como éxito. El código viaja SOLO con
   dígitos: si llega con espacios u otros caracteres, Twilio lo
   rechaza con su error 60200 «Invalid parameter: Code» (visto en
   los logs reales de Render el 2026-12-26), así que se limpia
   aquí también, además de en el endpoint que llama. */
async function checkCodeViaVerify(intl, code) {
  const vsid = await verifyServiceSid(intl);
  const j = await twilioVerifyApi(
    "/v2/Services/" + vsid + "/VerificationCheck",
    { To: intl, Code: String(code || "").replace(/\D/g, "") }, intl);
  return j.status === "approved";
}

/* Proveedor genérico: manda el código (generado aquí) en el texto
   del SMS. Devuelve false si no hay proveedor configurado. */
async function sendSmsCode(phone, code) {
  const msg = "Help: tu código de administrador es " + code +
    ". Vence en 10 minutos.";
  /* Se normaliza AQUÍ también: un teléfono guardado sin normalizar
     (solo dígitos) se manda ya en E.164 sin tocar la base. */
  const intl = normalizePhoneE164(phone);
  if (process.env.SMS_PROVIDER_URL) {
    const r = await fetch(process.env.SMS_PROVIDER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        ...(process.env.SMS_PROVIDER_TOKEN
          ? { "Authorization": "Bearer " + process.env.SMS_PROVIDER_TOKEN } : {}) },
      body: JSON.stringify({ to: intl, text: msg, message: msg }) });
    if (!r.ok) {
      console.error("[admin-sms] El proveedor de SMS rechazó el envío a " +
        maskPhone(intl) + " (HTTP " + r.status + ")");
      throw new Error("El proveedor de SMS no mandó el código.");
    }
    return true;
  }
  return false;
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
        if (!svcRow(b.service)) return fail(res, 400, "Elige un servicio válido.");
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

    /* ---------- servicios públicos (solo los prendidos) ---------- */
    if (p === "/api/services" && req.method === "GET") {
      const rows = db.prepare(
        "SELECT * FROM services WHERE active=1 ORDER BY sort,id").all();
      return send(res, 200, { services: rows.map(svcOut) });
    }

    /* ---------- administrador: estado y entrada en tres pasos ---------- */
    if (p === "/api/admin/status" && req.method === "GET") {
      return send(res, 200, { configurado: !!adminRow() });
    }
    if (p === "/api/admin/setup" && req.method === "POST") {
      if (adminRow()) return fail(res, 409, "Ya hay un administrador.");
      /* Candado de la pregunta secreta: sin ADMIN_SECRET_HASH en el
         servidor, crear la clave está BLOQUEADO para todos. */
      if (!ADMIN_SECRET_HASH) {
        console.error("[admin-setup] ADMIN_SECRET_HASH no está puesta " +
          "en el servidor: crear la clave de administrador está bloqueado.");
        return fail(res, 503, "Falta configurar la pregunta secreta en el servidor.");
      }
      if (Date.now() < setupLock.until)
        return fail(res, 429, "Demasiados intentos. Espera unos minutos e intenta de nuevo.");
      const b = await readBody(req);
      if (!secretAnswerOk(b.respuesta)) {
        setupLock.fails++;
        if (setupLock.fails >= 5) {
          setupLock.until = Date.now() + 5 * 60 * 1000; setupLock.fails = 0;
        }
        return fail(res, 403, "Respuesta incorrecta.");
      }
      setupLock.fails = 0;
      const clave = b.clave || "";
      if (clave.length < 6)
        return fail(res, 400, "La clave debe tener al menos 6 letras o números.");
      if (clave !== (b.clave2 || ""))
        return fail(res, 400, "La clave y su confirmación no son iguales.");
      /* El teléfono del dueño se guarda YA normalizado a E.164
         (+52...), que es el formato que Twilio exige al enviar. */
      const phone = normalizePhoneE164(b.telefono);
      if (!/^\+\d{10,15}$/.test(phone))
        return fail(res, 400, "Escribe tu número de teléfono.");
      db.prepare("INSERT INTO admin(id,passHash,phone,ts) VALUES(1,?,?,?)")
        .run(hashPass(clave), encryptPhone(phone), Date.now());
      const token = newToken();
      db.prepare("INSERT INTO admin_sessions(token,ts) VALUES(?,?)")
        .run(token, Date.now());
      return send(res, 200, { token });
    }
    if (p === "/api/admin/login" && req.method === "POST") {
      const adm = adminRow();
      if (!adm) return fail(res, 404, "Primero crea tu clave de administrador.");
      /* La pregunta secreta es el paso 1 de CADA entrada (orden del
         dueño, 2026-12-26): sin ADMIN_SECRET_HASH el login queda
         bloqueado, igual que el setup, y una respuesta mala se
         rechaza SIN mandar el SMS y cuenta para el mismo límite
         de intentos que la clave. */
      if (!ADMIN_SECRET_HASH) {
        console.error("[admin-login] ADMIN_SECRET_HASH no está puesta " +
          "en el servidor: la entrada de administrador está bloqueada.");
        return fail(res, 503, "Falta configurar la pregunta secreta en el servidor.");
      }
      if (Date.now() < adminLock.until)
        return fail(res, 429, "Demasiados intentos. Espera unos minutos e intenta de nuevo.");
      const b = await readBody(req);
      if (!secretAnswerOk(b.respuesta)) {
        adminLock.fails++;
        if (adminLock.fails >= 5) {
          adminLock.until = Date.now() + 5 * 60 * 1000; adminLock.fails = 0;
        }
        return fail(res, 403, "Respuesta incorrecta.");
      }
      if (!verifyPass(b.clave || "", adm.passHash)) {
        adminLock.fails++;
        if (adminLock.fails >= 5) {
          adminLock.until = Date.now() + 5 * 60 * 1000; adminLock.fails = 0;
        }
        return fail(res, 401, "Clave incorrecta.");
      }
      adminLock.fails = 0;
      const pending = newToken();
      const intl = normalizePhoneE164(decryptPhone(adm.phone));
      /* Tres caminos (ver la nota de sendCodeViaVerify/sendSmsCode):
         modo de prueba y proveedor genérico generan el código aquí y
         guardan su hash; con Twilio Verify el código lo genera y lo
         verifica Twilio, así que NO se genera ni se guarda código:
         la fila solo marca el intento con via='verify'. */
      let via = "local", codeHash = "", codigoPrueba = null;
      if (SMS_TEST_MODE) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        codeHash = crypto.createHash("sha256")
          .update(pending + ":" + code).digest("hex");
        codigoPrueba = code;
      } else if (twilioCreds()) {
        try { await sendCodeViaVerify(intl); via = "verify"; }
        catch (e) {
          /* El detalle (ya enmascarado) queda en los logs; al cliente
             solo va el mensaje genérico de siempre. */
          console.error("[admin-login] No se pudo mandar el SMS: " +
            (e && e.message ? e.message : e));
          return fail(res, 502, "No se pudo mandar el código por SMS. Intenta de nuevo.");
        }
      } else if (process.env.SMS_PROVIDER_URL) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        codeHash = crypto.createHash("sha256")
          .update(pending + ":" + code).digest("hex");
        let sent = false;
        try { sent = await sendSmsCode(intl, code); }
        catch (e) {
          console.error("[admin-login] No se pudo mandar el SMS: " +
            (e && e.message ? e.message : e));
          return fail(res, 502, "No se pudo mandar el código por SMS. Intenta de nuevo.");
        }
        if (!sent) return fail(res, 503, "Falta configurar el envío de SMS en el servidor.");
      } else {
        return fail(res, 503, "Falta configurar el envío de SMS en el servidor.");
      }
      db.prepare("DELETE FROM admin_codes").run();
      db.prepare(`INSERT INTO admin_codes(pending,codeHash,exp,used,attempts,ts,via)
        VALUES(?,?,?,?,0,?,?)`)
        .run(pending, codeHash, Date.now() + ADMIN_CODE_TTL, 0, Date.now(), via);
      const out = { paso: "codigo", pending };
      if (SMS_TEST_MODE) out.codigoPrueba = codigoPrueba;
      return send(res, 200, out);
    }
    if (p === "/api/admin/verify" && req.method === "POST") {
      const b = await readBody(req);
      const row = db.prepare("SELECT * FROM admin_codes WHERE pending=?")
        .get(b.pending || "");
      if (!row || row.used)
        return fail(res, 401, "Ese código ya no sirve. Entra de nuevo.");
      if (Date.now() > row.exp)
        return fail(res, 401, "El código venció. Entra de nuevo para recibir otro.");
      if (row.attempts >= 5)
        return fail(res, 401, "Demasiados intentos con ese código. Entra de nuevo.");
      /* Con via='verify' el código lo comprueba Twilio Verify (solo
         status=approved entra); en los demás caminos se compara el
         hash local de siempre. El conteo de intentos y el vencimiento
         de la fila aplican igual en ambos. */
      let bueno = false;
      if (row.via === "verify") {
        const adm = adminRow();
        const intl = normalizePhoneE164(decryptPhone(adm.phone));
        /* El código se deja SOLO con dígitos antes de preguntarle
           a Twilio: con espacios u otros caracteres, Verify lo
           rechazaba con su error 60200 «Invalid parameter: Code»
           (visto en los logs reales). Con menos de 4 dígitos ni
           se le pregunta a Twilio: error claro al cliente y el
           intento NO se gasta (sigue pudiendo escribirlo bien). */
        const codeDigits = String(b.codigo || "").replace(/\D/g, "");
        if (codeDigits.length < 4)
          return fail(res, 400,
            "Escribe el código completo que te llegó por SMS (solo números).");
        try { bueno = await checkCodeViaVerify(intl, codeDigits); }
        catch (e) {
          console.error("[admin-verify] Twilio Verify no contestó: " +
            (e && e.message ? e.message : e));
          return fail(res, 502, "No se pudo verificar el código. Intenta de nuevo.");
        }
      } else {
        const h = crypto.createHash("sha256")
          .update(row.pending + ":" + (b.codigo || "")).digest("hex");
        bueno = h === row.codeHash;
      }
      if (!bueno) {
        db.prepare("UPDATE admin_codes SET attempts=attempts+1 WHERE pending=?")
          .run(row.pending);
        return fail(res, 401, "Código incorrecto.");
      }
      db.prepare("UPDATE admin_codes SET used=1 WHERE pending=?").run(row.pending);
      const token = newToken();
      db.prepare("INSERT INTO admin_sessions(token,ts) VALUES(?,?)")
        .run(token, Date.now());
      return send(res, 200, { token });
    }

    /* ---------- administrador: panel (exige su sesión) ---------- */
    if (p.startsWith("/api/admin/")) {
      const aTok = adminAuth(req);
      if (!aTok) return fail(res, 401, "Entra como administrador primero.");
      if (p === "/api/admin/services" && req.method === "GET") {
        const rows = db.prepare("SELECT * FROM services ORDER BY sort,id").all();
        return send(res, 200, { services: rows.map(svcOut) });
      }
      if (p === "/api/admin/services" && req.method === "POST") {
        const b = await readBody(req);
        const name = (b.nombre || "").trim();
        const price = Math.round(Number(b.precio));
        if (name.length < 3) return fail(res, 400, "Escribe el nombre del servicio.");
        if (!price || price < 1) return fail(res, 400, "Escribe un precio válido.");
        let id = name.toLowerCase().normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "servicio";
        if (svcRow(id)) id = id + "-" + crypto.randomBytes(2).toString("hex");
        const maxSort = db.prepare(
          "SELECT COALESCE(MAX(sort),0) AS m FROM services").get().m;
        db.prepare(`INSERT INTO services(id,name,price,active,sort,ts)
          VALUES(?,?,?,?,?,?)`)
          .run(id, name, price, 1, maxSort + 1, Date.now());
        return send(res, 201, { service: svcOut(svcRow(id)) });
      }
      const mSvc = p.match(/^\/api\/admin\/services\/([\w-]+)$/);
      if (mSvc && req.method === "PUT") {
        const cur = svcRow(mSvc[1]);
        if (!cur) return fail(res, 404, "Servicio no encontrado.");
        const b = await readBody(req);
        const name = b.nombre !== undefined ? String(b.nombre).trim() : cur.name;
        const price = b.precio !== undefined ? Math.round(Number(b.precio)) : cur.price;
        const active = b.activo !== undefined ? (b.activo ? 1 : 0) : cur.active;
        if (name.length < 3) return fail(res, 400, "Escribe el nombre del servicio.");
        if (!price || price < 1) return fail(res, 400, "Escribe un precio válido.");
        db.prepare("UPDATE services SET name=?,price=?,active=? WHERE id=?")
          .run(name, price, active, cur.id);
        return send(res, 200, { service: svcOut(svcRow(cur.id)) });
      }
      if (mSvc && req.method === "DELETE") {
        if (!svcRow(mSvc[1])) return fail(res, 404, "Servicio no encontrado.");
        db.prepare("DELETE FROM services WHERE id=?").run(mSvc[1]);
        return send(res, 200, { ok: true });
      }
      if (p === "/api/admin/clave" && req.method === "POST") {
        const adm = adminRow();
        const b = await readBody(req);
        if (!verifyPass(b.actual || "", adm.passHash))
          return fail(res, 401, "Tu clave actual no es correcta.");
        const nueva = b.nueva || "";
        if (nueva.length < 6)
          return fail(res, 400, "La clave nueva debe tener al menos 6 letras o números.");
        if (nueva !== (b.nueva2 || ""))
          return fail(res, 400, "La clave nueva y su confirmación no son iguales.");
        db.prepare("UPDATE admin SET passHash=? WHERE id=1").run(hashPass(nueva));
        return send(res, 200, { ok: true });
      }
      /* Salir de la administración MATA la sesión (orden del dueño,
         2026-12-26, tema delicado): la fila se borra de la base, así
         el token no vuelve a servir aunque alguien lo conserve. La
         sesión solo vive (hasta 12 h) MIENTRAS no salga del panel;
         el panel llama a este endpoint en TODAS sus salidas
         («Salir del panel» y «Volver a la app»). */
      if (p === "/api/admin/logout" && req.method === "POST") {
        db.prepare("DELETE FROM admin_sessions WHERE token=?").run(aTok);
        return send(res, 200, { ok: true });
      }
      return fail(res, 404, "Ruta no encontrada.");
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
      if (acct) {
        /* Si la cuenta guardada no existe en el modo actual de Stripe
           (p. ej. se creó en modo prueba y ya estamos en vivo), se olvida
           y se crea una nueva. */
        try { await stripeApi("GET", "/accounts/" + encodeURIComponent(acct)); }
        catch (e) {
          db.prepare("UPDATE providers SET stripeAccount=NULL,payoutReady=0 WHERE phone=?").run(me.phone);
          acct = null;
        }
      }
      if (!acct) {
        const created = await stripeApi("POST", "/accounts", {
          country: "MX", email: undefined,
          controller: { losses: { payments: "stripe" },
            fees: { payer: "account" }, stripe_dashboard: { type: "express" } },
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
          try {
            const acct = await stripeApi("GET", "/accounts/" + encodeURIComponent(prov.stripeAccount));
            const ready = !!(acct.payouts_enabled && acct.charges_enabled);
            const card = acct.external_accounts && acct.external_accounts.data &&
              acct.external_accounts.data[0];
            db.prepare("UPDATE providers SET payoutReady=?,payoutBrand=?,payoutLast4=? WHERE phone=?")
              .run(ready ? 1 : 0, card ? (card.brand || card.bank_name || "Cuenta") : "Stripe",
                card ? (card.last4 || "") : "····", me.phone);
          } catch (e) {
            /* Cuenta de otro modo de Stripe: se olvida para crearla de nuevo. */
            db.prepare("UPDATE providers SET stripeAccount=NULL,payoutReady=0 WHERE phone=?").run(me.phone);
          }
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
      const svc = svcRow(b.svc);
      if (!svc || !svc.active)
        return fail(res, 400, "Ese servicio no está disponible por ahora.");
      const ref = (b.ref || "").trim();
      if (ref.length < 5) return fail(res, 400, "Escribe dónde estás, con una referencia.");
      const r = { id: "r" + Date.now() + crypto.randomBytes(3).toString("hex"),
        svc: b.svc, price: svc.price, userPhone: me.phone, userName: me.name,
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
     console.error("[500]", req.method, p, "-", e && e.message);
    return fail(res, 500, "Error del servidor.");
  }
});

server.listen(PORT, () => {
  console.log("Help EN VIVO escuchando en el puerto " + PORT);
});
