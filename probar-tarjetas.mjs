/* Prueba automática de TARJETAS (modo simulado, sin llaves de Stripe):
   node probar-tarjetas.mjs [puerto]
   - sin tarjeta el cliente NO puede pedir (402)
   - tarjeta de prueba 4242… se registra (solo marca + últimos 4)
   - sin destino de pago el proveedor NO puede aceptar (403)
   - con destino registrado acepta, completa y el cargo queda PREPARADO */
const BASE = "http://127.0.0.1:" + (process.argv[2] || 3000);
let ok = 0, total = 0;
function check(name, cond, extra) {
  total++;
  if (cond) { ok++; console.log("OK  ", name); }
  else console.log("FALLA", name, extra !== undefined ? JSON.stringify(extra) : "");
}
async function api(method, path, token, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}

const uPhone = "331111" + Math.floor(Math.random() * 9000 + 1000);
const pPhone = "332222" + Math.floor(Math.random() * 9000 + 1000);

let r = await api("GET", "/api/payments/config", null);
check("config responde 401 sin sesión (ruta protegida)", r.status === 401, r.status);

r = await api("POST", "/api/register", null, { role: "user", name: "Cliente Prueba", phone: uPhone });
const uTok = r.j.token;
check("cliente registrado", r.status === 200 && !!uTok, r.j);
r = await api("GET", "/api/payments/config", uTok);
check("modo simulado sin llaves", r.status === 200 && r.j.mode === "simulado", r.j);

r = await api("POST", "/api/requests", uTok, { svc: "corriente", ref: "Calle Prueba 123, centro" });
check("sin tarjeta NO puede pedir (402)", r.status === 402, r.status);

r = await api("POST", "/api/user/card", uTok, { number: "1234567890123456" });
check("tarjeta que no es de prueba se rechaza (400)", r.status === 400, r.status);

r = await api("POST", "/api/user/card", uTok, { number: "4242424242424242", exp: "12/34", cvc: "123" });
check("tarjeta de prueba registrada", r.status === 200 && r.j.account.card &&
  r.j.account.card.last4 === "4242" && r.j.account.card.brand === "Visa", r.j);

r = await api("POST", "/api/requests", uTok, { svc: "corriente", ref: "Calle Prueba 123, centro" });
check("con tarjeta SÍ puede pedir (201)", r.status === 201, r.status);
const reqId = r.j.request && r.j.request.id;

r = await api("POST", "/api/register", null, { role: "prov", name: "Proveedor Prueba", phone: pPhone, service: "corriente", zone: "Centro" });
const pTok = r.j.token;
check("proveedor registrado", r.status === 200 && !!pTok, r.j);

r = await api("POST", "/api/provider/requests/" + reqId + "/accept", pTok);
check("sin destino de pago NO puede aceptar (403)", r.status === 403, r.status);

r = await api("POST", "/api/provider/payout", pTok, { number: "5555555555554444" });
check("destino de pago registrado", r.status === 200 && r.j.account.payoutReady &&
  r.j.account.payout.last4 === "4444", r.j);

r = await api("POST", "/api/provider/requests/" + reqId + "/accept", pTok);
check("con destino SÍ acepta", r.status === 200 && r.j.request.status === "aceptada", r.j);

r = await api("POST", "/api/provider/requests/" + reqId + "/step", pTok, { status: "en_camino" });
check("en camino", r.status === 200, r.j);
r = await api("POST", "/api/provider/requests/" + reqId + "/step", pTok, { status: "completada" });
check("completada con pago preparado", r.status === 200 &&
  r.j.request.payment === "preparado_simulado", r.j);

r = await api("DELETE", "/api/user/card", uTok);
check("quitar tarjeta", r.status === 200 && r.j.account.card === null, r.j);
r = await api("POST", "/api/requests", uTok, { svc: "llanta", ref: "Calle Prueba 456" });
check("sin tarjeta otra vez no puede pedir (402)", r.status === 402, r.status);

console.log(`\n${ok}/${total} pasos OK`);
process.exit(ok === total ? 0 : 1);
