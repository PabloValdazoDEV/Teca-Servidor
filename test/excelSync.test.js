process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-with-at-least-32-bytes!!";

const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const {
  applyExcelRows,
  assignPendingRow,
  createSyncDevice,
  findSyncDevice,
  listPendingCustomers,
} = require("../services/excelSync");

// Base de datos mínima en memoria con lo que usa el servicio.
function memoryDb(initial = []) {
  let nextId = 1;
  const customers = initial.map((customer) => ({
    excelPending: false,
    excelPhonesRaw: null,
    legacyFolderName: null,
    ...customer,
  }));
  let phones = initial.flatMap((customer) =>
    (customer.phones || []).map((phone) => ({ ...phone, id: `p${nextId++}`, customerId: customer.id }))
  );
  customers.forEach((customer) => delete customer.phones);
  const devices = [];

  const withPhones = (customer) => ({
    ...customer,
    phones: phones.filter((phone) => phone.customerId === customer.id),
  });
  const matches = (customer, where = {}) =>
    Object.entries(where).every(([key, condition]) =>
      condition && typeof condition === "object" && "in" in condition
        ? condition.in.includes(customer[key])
        : customer[key] === condition
    );

  const db = {
    customers,
    get phones() {
      return phones;
    },
    customer: {
      findMany: async ({ where }) => customers.filter((customer) => matches(customer, where)).map(withPhones),
      findUnique: async ({ where }) => {
        const found = customers.find((customer) => matches(customer, where));
        return found ? withPhones(found) : null;
      },
      create: async ({ data }) => {
        const { phones: nested, ...rest } = data;
        const customer = { id: `c${nextId++}`, excelPending: false, legacySourceRow: null, ...rest };
        customers.push(customer);
        for (const phone of nested?.createMany?.data || []) {
          phones.push({ ...phone, id: `p${nextId++}`, customerId: customer.id });
        }
        return customer;
      },
      update: async ({ where, data }) => {
        const customer = customers.find((item) => item.id === where.id);
        Object.assign(customer, data);
        return customer;
      },
    },
    phoneNumber: {
      deleteMany: async ({ where }) => {
        phones = phones.filter((phone) => phone.customerId !== where.customerId);
      },
      createMany: async ({ data }) => {
        for (const phone of data) phones.push({ ...phone, id: `p${nextId++}` });
      },
    },
    syncDevice: {
      create: async ({ data }) => {
        const device = { id: `d${nextId++}`, createdAt: new Date(), revokedAt: null, ...data };
        devices.push(device);
        return device;
      },
      findUnique: async ({ where }) => devices.find((device) => device.tokenHash === where.tokenHash) || null,
    },
    $transaction: async (fn) => fn(db),
  };
  return db;
}

const imported = (fila, fullName, phones = []) => ({
  id: `imp${fila}`,
  fullName,
  legacySourceRow: fila,
  legacyFolderName: fullName,
  phones,
});

test("crea los clientes nuevos del Excel con sus teléfonos", async () => {
  const db = memoryDb();
  const stats = await applyExcelRows(db, [
    { fila: 6, nombre: "ANA RUIZ", carpeta: "ANA RUIZ", telefono1: null, movil: "600 11 22 33 / madre" },
  ]);
  assert.deepEqual(stats, { creados: 1, actualizados: 0, enlazados: 0, sinCambios: 0 });
  assert.equal(db.customers[0].legacySourceRow, 6);
  assert.equal(String(db.phones[0].phoneNumber), "600112233");
  assert.equal(db.phones[0].isCommunicationPhone, true);
});

test("la primera sincronización de un cliente importado no rehace sus teléfonos", async () => {
  const db = memoryDb([
    imported(6, "ANA RUIZ", [
      { label: "Móvil", kind: "MOBILE", rawValue: "600112233", countryCode: "+34", phoneNumber: 600112233n, isCommunicationPhone: true },
    ]),
  ]);
  const before = db.phones[0].id;
  const stats = await applyExcelRows(db, [{ fila: 6, nombre: "ANA RUIZ", movil: "600112233" }]);
  assert.equal(stats.actualizados, 1);
  assert.equal(db.phones[0].id, before);
  assert.equal(db.customers[0].excelPhonesRaw, JSON.stringify([null, "600112233"]));
  // Segunda vez: nada cambia.
  assert.equal((await applyExcelRows(db, [{ fila: 6, nombre: "ANA RUIZ", movil: "600112233" }])).sinCambios, 1);
});

test("actualiza nombre y teléfonos cambiados en el Excel", async () => {
  const db = memoryDb([imported(6, "ANA RUIZ")]);
  await applyExcelRows(db, [{ fila: 6, nombre: "ANA RUIZ GIL", carpeta: "ANA RUIZ GIL", movil: "611 22 33 44" }]);
  assert.equal(db.customers[0].fullName, "ANA RUIZ GIL");
  assert.equal(db.customers[0].legacyFolderName, "ANA RUIZ GIL");
  assert.equal(String(db.phones[0].phoneNumber), "611223344");
});

test("no aplica nada si parece que la tabla del Excel se ha reordenado", async () => {
  const names = Array.from({ length: 40 }, (_, index) => `CLIENTE ${index}`);
  const db = memoryDb(names.map((name, index) => imported(index + 6, name)));
  const shuffled = names.map((_, index) => ({ fila: index + 6, nombre: names[(index + 1) % names.length] }));
  await assert.rejects(applyExcelRows(db, shuffled), { code: "EXCEL_REORDENADO" });
  assert.deepEqual(db.customers.map((customer) => customer.fullName), names);
});

test("los clientes creados en TECA quedan pendientes y se enlazan con su fila", async () => {
  const db = memoryDb([
    { id: "nuevo", fullName: "LUIS PEÑA", legacySourceRow: null, excelPending: true, phones: [
      { label: "Casa", kind: "LANDLINE", rawValue: "91 555 44 33", countryCode: "+34", phoneNumber: 915554433n, isCommunicationPhone: false },
      { label: "Móvil", kind: "MOBILE", rawValue: null, countryCode: "+34", phoneNumber: 699000111n, isCommunicationPhone: true },
    ] },
  ]);
  assert.deepEqual(await listPendingCustomers(db), [
    { id: "nuevo", nombre: "LUIS PEÑA", telefono1: "91 555 44 33", movil: "699000111" },
  ]);
  await assignPendingRow(db, "nuevo", { fila: 3685, carpeta: "LUIS PEÑA", telefono1: "91 555 44 33", movil: "699000111" });
  assert.equal(db.customers[0].legacySourceRow, 3685);
  assert.equal(db.customers[0].excelPending, false);
  assert.deepEqual(await listPendingCustomers(db), []);
  // La siguiente sincronización de esa fila no lo duplica.
  const stats = await applyExcelRows(db, [{ fila: 3685, nombre: "LUIS PEÑA", telefono1: "91 555 44 33", movil: "699000111" }]);
  assert.equal(stats.creados, 0);
  assert.equal(db.customers.length, 1);
});

test("si la fila no llegó a confirmarse, enlaza el pendiente por nombre en vez de duplicar", async () => {
  const db = memoryDb([{ id: "nuevo", fullName: "Luis Peña", legacySourceRow: null, excelPending: true }]);
  const stats = await applyExcelRows(db, [{ fila: 3685, nombre: "LUIS PEÑA" }]);
  assert.equal(stats.enlazados, 1);
  assert.equal(db.customers.length, 1);
  assert.equal(db.customers[0].legacySourceRow, 3685);
});

test("no asigna una fila que ya es de otro cliente", async () => {
  const db = memoryDb([
    imported(3685, "OTRA PERSONA"),
    { id: "nuevo", fullName: "LUIS PEÑA", legacySourceRow: null, excelPending: true },
  ]);
  await assert.rejects(assignPendingRow(db, "nuevo", { fila: 3685 }), { code: "FILA_OCUPADA" });
});

test("valida las filas recibidas", async () => {
  const db = memoryDb();
  await assert.rejects(applyExcelRows(db, [{ fila: 2, nombre: "X" }]), { code: "DATOS_NO_VALIDOS" });
  await assert.rejects(applyExcelRows(db, [{ fila: 6, nombre: "" }]), { code: "DATOS_NO_VALIDOS" });
  await assert.rejects(applyExcelRows(db, [{ fila: 6, nombre: "A" }, { fila: 6, nombre: "B" }]), { code: "DATOS_NO_VALIDOS" });
  await assert.rejects(applyExcelRows(db, "nope"), { code: "DATOS_NO_VALIDOS" });
});

test("los tokens de dispositivo se guardan como hash y se pueden comprobar", async () => {
  const db = memoryDb();
  const { token, device } = await createSyncDevice(db, { name: "Recepción", createdById: "u1" });
  assert.match(token, /^teca_/);
  assert.equal(device.name, "Recepción");
  assert.equal(JSON.stringify(db.syncDevice).includes(token), false);
  assert.equal((await findSyncDevice(db, token)).name, "Recepción");
  assert.equal(await findSyncDevice(db, "teca_otro"), null);
  assert.equal(await findSyncDevice(db, "sin-prefijo"), null);
});

test("las rutas del auxiliar exigen un token de dispositivo válido", async (t) => {
  const app = require("../app");
  const prisma = require("../prisma/prisma");
  const original = prisma.syncDevice.findUnique;
  prisma.syncDevice.findUnique = async () => null;
  t.after(() => (prisma.syncDevice.findUnique = original));

  await request(app).get("/sync/excel/pending").expect(401);
  await request(app).get("/sync/excel/pending").set("Authorization", "Bearer teca_falso").expect(401);
  await request(app).post("/sync/devices").send({ name: "x" }).expect(401);
});
