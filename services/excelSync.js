// Sincronización de clientes con el Excel maestro (PACIENTES.xlsm), que vive en el
// ordenador de la clínica. El auxiliar de TECA de ese ordenador envía las filas del
// Excel y el servidor guarda solo lo necesario para la agenda: nombre y teléfonos.
// La fila del Excel (legacySourceRow) es el identificador del cliente.

const crypto = require("node:crypto");
const { legacyPhones, phonesToExcelColumns } = require("../utils/excelPhones");

const MAX_ROWS_PER_REQUEST = 300;
const FIRST_DATA_ROW = 6;

class ExcelSyncError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function normalizeName(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

function optionalCell(value, field, maxLength) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new ExcelSyncError("DATOS_NO_VALIDOS", `${field} no es válido`);
  }
  return value.trim() || null;
}

function validateExcelRow(row) {
  if (!row || typeof row !== "object") throw new ExcelSyncError("DATOS_NO_VALIDOS", "Fila no válida");
  if (!Number.isInteger(row.fila) || row.fila < FIRST_DATA_ROW || row.fila > 1_048_576) {
    throw new ExcelSyncError("DATOS_NO_VALIDOS", "Número de fila no válido");
  }
  const nombre = optionalCell(row.nombre, "El nombre", 200);
  if (!nombre) throw new ExcelSyncError("DATOS_NO_VALIDOS", `La fila ${row.fila} no tiene nombre`);
  return {
    fila: row.fila,
    nombre,
    carpeta: optionalCell(row.carpeta, "La carpeta", 250) || nombre,
    telefono1: optionalCell(row.telefono1, "El teléfono", 160),
    movil: optionalCell(row.movil, "El móvil", 160),
  };
}

function validateExcelRows(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS_PER_REQUEST) {
    throw new ExcelSyncError("DATOS_NO_VALIDOS", `Se esperan hasta ${MAX_ROWS_PER_REQUEST} filas`);
  }
  const validated = rows.map(validateExcelRow);
  if (new Set(validated.map((row) => row.fila)).size !== validated.length) {
    throw new ExcelSyncError("DATOS_NO_VALIDOS", "Hay filas repetidas");
  }
  return validated;
}

const excelPhonesKey = (telefono1, movil) => JSON.stringify([telefono1 || null, movil || null]);

function phoneSignature(phones) {
  return phones
    .map((phone) => `${phone.countryCode}|${phone.phoneNumber ?? ""}|${phone.rawValue ?? ""}`)
    .sort()
    .join("\n");
}

// Teléfonos nuevos a partir del Excel, conservando como teléfono de comunicaciones el
// que ya se había elegido en TECA si sigue existiendo.
function phonesFromExcel(row, previousPhones = []) {
  const { phones } = legacyPhones(row.telefono1, row.movil);
  const previous = previousPhones.find((phone) => phone.isCommunicationPhone && phone.phoneNumber);
  const kept = previous && phones.find((phone) => String(phone.phoneNumber) === String(previous.phoneNumber));
  if (kept) phones.forEach((phone) => (phone.isCommunicationPhone = phone === kept));
  return phones;
}

// Aplica un lote de filas del Excel. Si muchos clientes cambian de nombre a la vez es
// casi seguro que la tabla se ha ordenado o se han insertado filas: no se aplica nada
// para no mezclar las citas de unos clientes con otros.
async function applyExcelRows(db, inputRows) {
  const rows = validateExcelRows(inputRows);
  const existing = await db.customer.findMany({
    where: { legacySourceRow: { in: rows.map((row) => row.fila) } },
    select: {
      id: true,
      fullName: true,
      legacySourceRow: true,
      legacyFolderName: true,
      excelPhonesRaw: true,
      phones: true,
    },
  });
  const byRow = new Map(existing.map((customer) => [customer.legacySourceRow, customer]));

  const renamed = rows.filter((row) => {
    const customer = byRow.get(row.fila);
    return customer && normalizeName(customer.fullName) !== normalizeName(row.nombre);
  });
  const renameLimit = Math.max(10, Math.ceil(rows.length * 0.05));
  if (renamed.length > renameLimit) {
    throw new ExcelSyncError(
      "EXCEL_REORDENADO",
      `${renamed.length} clientes han cambiado de nombre a la vez. Parece que la tabla del Excel se ha ordenado o se han insertado filas; deshazlo (la copia está en Pacientes\\Copias TECA) para que las citas no se mezclen.`,
      409
    );
  }

  const stats = { creados: 0, actualizados: 0, enlazados: 0, sinCambios: 0 };
  let pendingByName = null;

  for (const row of rows) {
    const phonesKey = excelPhonesKey(row.telefono1, row.movil);
    const customer = byRow.get(row.fila);

    if (!customer) {
      // Un cliente creado en TECA que el auxiliar ya añadió al Excel pero cuya fila no
      // llegó a confirmarse: se enlaza en lugar de duplicarlo.
      pendingByName ||= await db.customer.findMany({
        where: { excelPending: true, legacySourceRow: null },
        select: { id: true, fullName: true, phones: true },
      });
      const matches = pendingByName.filter(
        (pending) => normalizeName(pending.fullName) === normalizeName(row.nombre)
      );
      if (matches.length === 1) {
        const [pending] = matches;
        await linkCustomerToRow(db, pending, row);
        pendingByName = pendingByName.filter((item) => item.id !== pending.id);
        stats.enlazados += 1;
        continue;
      }
      const phones = phonesFromExcel(row);
      await db.customer.create({
        data: {
          fullName: row.nombre,
          legacySourceRow: row.fila,
          legacyFolderName: row.carpeta,
          excelPhonesRaw: phonesKey,
          preferredCommunication: "PHONE",
          ...(phones.length ? { phones: { createMany: { data: phones } } } : {}),
        },
      });
      stats.creados += 1;
      continue;
    }

    const data = {};
    if (customer.fullName !== row.nombre) data.fullName = row.nombre;
    if (customer.legacyFolderName !== row.carpeta) data.legacyFolderName = row.carpeta;
    let replacementPhones = null;
    if (customer.excelPhonesRaw !== phonesKey) {
      data.excelPhonesRaw = phonesKey;
      const phones = phonesFromExcel(row, customer.phones);
      // Primera sincronización de un cliente importado: si sus teléfonos ya son los del
      // Excel no se tocan (se conservan etiquetas y preferencias).
      const alreadyEqual =
        customer.excelPhonesRaw === null && phoneSignature(phones) === phoneSignature(customer.phones);
      if (!alreadyEqual) replacementPhones = phones;
    }

    if (!Object.keys(data).length) {
      stats.sinCambios += 1;
      continue;
    }
    await db.$transaction(async (transaction) => {
      await transaction.customer.update({ where: { id: customer.id }, data });
      if (replacementPhones) {
        await transaction.phoneNumber.deleteMany({ where: { customerId: customer.id } });
        if (replacementPhones.length) {
          await transaction.phoneNumber.createMany({
            data: replacementPhones.map((phone) => ({ ...phone, customerId: customer.id })),
          });
        }
      }
    });
    stats.actualizados += 1;
  }
  return stats;
}

async function linkCustomerToRow(db, customer, row) {
  await db.customer.update({
    where: { id: customer.id },
    data: {
      legacySourceRow: row.fila,
      legacyFolderName: row.carpeta || row.nombre,
      excelPending: false,
      excelPhonesRaw: excelPhonesKey(row.telefono1, row.movil),
    },
  });
}

// Clientes creados en TECA que el auxiliar todavía tiene que añadir al Excel.
async function listPendingCustomers(db) {
  const customers = await db.customer.findMany({
    where: { excelPending: true, legacySourceRow: null },
    select: { id: true, fullName: true, phones: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  return customers.map((customer) => ({
    id: customer.id,
    nombre: customer.fullName,
    ...phonesToExcelColumns(customer.phones),
  }));
}

async function assignPendingRow(db, customerId, input) {
  const row = validateExcelRow({ ...input, nombre: input?.nombre || "x" });
  const customer = await db.customer.findUnique({
    where: { id: customerId },
    select: { id: true, fullName: true, excelPending: true, legacySourceRow: true },
  });
  if (!customer) throw new ExcelSyncError("NO_ENCONTRADO", "Cliente no encontrado", 404);
  if (customer.legacySourceRow === row.fila) return { yaAsignado: true };
  if (!customer.excelPending || customer.legacySourceRow !== null) {
    throw new ExcelSyncError("NO_PENDIENTE", "Este cliente ya está en el Excel", 409);
  }
  const occupied = await db.customer.findUnique({
    where: { legacySourceRow: row.fila },
    select: { id: true },
  });
  if (occupied) {
    throw new ExcelSyncError("FILA_OCUPADA", `La fila ${row.fila} ya pertenece a otro cliente`, 409);
  }
  await linkCustomerToRow(db, customer, { ...row, nombre: customer.fullName, carpeta: input.carpeta });
  return { yaAsignado: false };
}

// --- Dispositivos (ordenador con el Excel) ------------------------------------------------

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

async function createSyncDevice(db, { name, createdById }) {
  const token = `teca_${crypto.randomBytes(32).toString("base64url")}`;
  const device = await db.syncDevice.create({
    data: { name, tokenHash: hashToken(token), createdById },
    select: { id: true, name: true, createdAt: true },
  });
  return { token, device };
}

async function findSyncDevice(db, token) {
  if (typeof token !== "string" || !token.startsWith("teca_") || token.length > 200) return null;
  const device = await db.syncDevice.findUnique({ where: { tokenHash: hashToken(token) } });
  return device && !device.revokedAt ? device : null;
}

module.exports = {
  ExcelSyncError,
  MAX_ROWS_PER_REQUEST,
  applyExcelRows,
  assignPendingRow,
  createSyncDevice,
  findSyncDevice,
  listPendingCustomers,
  normalizeName,
};
