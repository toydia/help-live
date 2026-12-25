/* Prueba del flujo completo de Help EN VIVO con dos perfiles simulados:
   cliente en un "teléfono" y proveedor en OTRO (tokens distintos, por HTTP).
   Uso:  node probar-flujo.mjs [urlBase]   (default http://localhost:3000) */
const BASE = process.argv[2] || "http://localhost:3000";
let paso = 0, fallas = 0;
function ok(cond, texto, extra) {
  paso++;
  console.log((cond ? "OK  " : "FALLA") + " paso " + paso + ": " + texto +
    (extra !== undefined ? " -> " + JSON.stringify(extra) : ""));
  if (!cond) fallas++;
}
async function call(method, path, token, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = {};
  try { j = await r.json(); } catch (e) {}
  return { status: r.status, j };
}

const tel = n => "33" + String(10000000 + Math.floor(Math.random() * 89999999)) + n;
const telCliente = tel(1), telProv = tel(2), telOtro = tel(3);

/* 1. Registro del cliente */
let r = await call("POST", "/api/register", null,
  { role: "user", name: "Cliente Prueba", phone: telCliente });
ok(r.status === 200 && r.j.token, "cliente se registra y recibe token", r.status);
const tokC = r.j.token;

/* 1b. El cliente registra su tarjeta de prueba (pago solo con tarjeta) */
r = await call("POST", "/api/user/card", tokC, { number: "4242424242424242" });
ok(r.status === 200 && r.j.account.card && r.j.account.card.last4 === "4242",
  "cliente registra su tarjeta para pagar", r.status);

/* 2. Registro del proveedor (servicio: corriente, zona: Tlaquepaque) */
r = await call("POST", "/api/register", null,
  { role: "prov", name: "Proveedor Prueba", phone: telProv,
    service: "corriente", zone: "Tlaquepaque y alrededores" });
ok(r.status === 200 && r.j.token && r.j.account.service === "corriente",
  "proveedor se registra (corriente) y recibe token", r.status);
const tokP = r.j.token;

/* 2b. El proveedor registra su tarjeta para recibir pagos */
r = await call("POST", "/api/provider/payout", tokP, { number: "5555555555554444" });
ok(r.status === 200 && r.j.account.payoutReady,
  "proveedor registra su tarjeta para recibir pagos", r.status);

/* 3. Otro proveedor de OTRO servicio (grúa): no debe ver la solicitud */
r = await call("POST", "/api/register", null,
  { role: "prov", name: "Gruero Prueba", phone: telOtro,
    service: "grua", zone: "Guadalajara" });
const tokG = r.j.token;
ok(r.status === 200, "segundo proveedor (grúa) registrado", r.status);

/* 4. El cliente crea una solicitud de paso de corriente */
r = await call("POST", "/api/requests", tokC,
  { svc: "corriente", ref: "Calle Gigantes 123, frente a la farmacia",
    car: "Nissan Versa gris", coords: { lat: 20.6597, lng: -103.3496 } });
ok(r.status === 201 && r.j.request.status === "pendiente" && r.j.request.price === 250,
  "cliente crea solicitud (pendiente, $250)", r.j.request && r.j.request.status);
const reqId = r.j.request.id;

/* 5. Al proveedor de corriente SÍ le aparece */
r = await call("GET", "/api/provider/available", tokP);
ok(r.status === 200 && r.j.requests.some(x => x.id === reqId),
  "la solicitud aparece al proveedor de corriente", r.j.requests.length);

/* 6. Al proveedor de grúa NO le aparece (reparto por servicio) */
r = await call("GET", "/api/provider/available", tokG);
ok(r.status === 200 && !r.j.requests.some(x => x.id === reqId),
  "la solicitud NO aparece al proveedor de grúa", r.j.requests.length);

/* 7. El proveedor de grúa no puede aceptarla (no es su servicio) */
r = await call("POST", `/api/provider/requests/${reqId}/accept`, tokG);
ok(r.status === 403, "grúa no puede aceptar solicitud de corriente", r.status);

/* 8. El proveedor de corriente la acepta */
r = await call("POST", `/api/provider/requests/${reqId}/accept`, tokP);
ok(r.status === 200 && r.j.request.status === "aceptada" &&
   r.j.request.provName === "Proveedor Prueba",
  "proveedor acepta -> aceptada con su nombre", r.j.request.status);

/* 9. Ya no está en disponibles y sí en «Mis servicios» del proveedor */
r = await call("GET", "/api/provider/available", tokP);
const yaNo = !r.j.requests.some(x => x.id === reqId);
r = await call("GET", "/api/provider/mine", tokP);
ok(yaNo && r.j.requests.some(x => x.id === reqId && x.status === "aceptada"),
  "aceptada: sale de disponibles y entra a Mis servicios del proveedor");

/* 10. El cliente la ve como «Proveedor asignado» con el nombre del proveedor */
r = await call("GET", "/api/requests/mine", tokC);
const mia = r.j.requests.find(x => x.id === reqId);
ok(!!mia && mia.status === "aceptada" && mia.provName === "Proveedor Prueba",
  "cliente ve su solicitud aceptada y quién la tomó", mia && mia.status);

/* 11. El cliente ya no puede cancelarla (ya fue aceptada) */
r = await call("POST", `/api/requests/${reqId}/cancel`, tokC);
ok(r.status === 409, "cancelar una aceptada es rechazado", r.status);

/* 12. El proveedor marca «Voy en camino» y el cliente lo ve */
r = await call("POST", `/api/provider/requests/${reqId}/step`, tokP, { status: "en_camino" });
ok(r.status === 200 && r.j.request.status === "en_camino", "proveedor: en camino", r.status);
r = await call("GET", "/api/requests/mine", tokC);
ok(r.j.requests.find(x => x.id === reqId).status === "en_camino",
  "cliente ve «Proveedor en camino»");

/* 13. Un salto de estado inválido es rechazado (de en_camino no a aceptada) */
r = await call("POST", `/api/provider/requests/${reqId}/step`, tokP, { status: "aceptada" });
ok(r.status === 409, "salto de estado inválido rechazado", r.status);

/* 14. El proveedor termina el servicio y el cliente lo ve completado */
r = await call("POST", `/api/provider/requests/${reqId}/step`, tokP, { status: "completada" });
ok(r.status === 200 && r.j.request.status === "completada", "proveedor: completada", r.status);
r = await call("GET", "/api/requests/mine", tokC);
ok(r.j.requests.find(x => x.id === reqId).status === "completada",
  "cliente ve «Completado»");

/* 15. Segunda solicitud: el cliente SÍ puede cancelarla estando pendiente */
r = await call("POST", "/api/requests", tokC,
  { svc: "corriente", ref: "Av. Río Nilo 456, junto al parque", car: "", coords: null });
const req2 = r.j.request.id;
r = await call("POST", `/api/requests/${req2}/cancel`, tokC);
ok(r.status === 200 && r.j.request.status === "cancelada",
  "cliente cancela una solicitud pendiente", r.status);

/* 16. Sin token no hay acceso */
r = await call("GET", "/api/requests/mine", null);
ok(r.status === 401, "sin sesión la API no deja entrar", r.status);

/* 17. Login con la cuenta ya creada (otro aparato) */
r = await call("POST", "/api/login", null, { role: "user", phone: telCliente });
ok(r.status === 200 && !!r.j.token, "login del cliente en otro aparato", r.status);

/* 18. La página y el manifiesto se sirven */
const home = await fetch(BASE + "/");
const mani = await fetch(BASE + "/manifest.webmanifest");
ok(home.status === 200 && (await home.text()).includes("Help") &&
   mani.status === 200, "la app web y el manifiesto responden", home.status + "/" + mani.status);

console.log("\nRESULTADO: " + (fallas ? fallas + " FALLA(S)" : "FLUJO COMPLETO OK") +
  " (" + paso + " pasos)");
process.exit(fallas ? 1 : 0);
