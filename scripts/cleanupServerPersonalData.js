require("dotenv").config();

// Limpieza de datos que el servidor ya no necesita: los datos personales y los
// documentos clínicos viven en el Excel maestro y en las carpetas del ordenador de la
// clínica. El servidor solo conserva nombre, teléfonos, email, forma de contacto y
// citas.
//
//   npm run cleanup:plan                       → solo cuenta lo que se borraría
//   npm run cleanup:apply -- --confirmo-borrado → borra (irreversible)
//
// Antes de aplicarlo: haz copia de PostgreSQL (pg_dump) y de la carpeta
// DOCUMENT_STORAGE_PATH.

const fs = require("node:fs/promises");
const path = require("node:path");
const prisma = require("../prisma/prisma");
const { storageRoot } = require("../services/documentStorage");

// Campos de Customer que se vacían. Se mantienen: fullName, emailAddress,
// preferredCommunication, teléfonos, citas y los enlaces con el Excel.
const PERSONAL_FIELDS = [
  "age",
  "weight",
  "height",
  "profession",
  "province",
  "population",
  "cD",
  "address",
  "children",
  "observationChildren",
  "dateBirth",
];

async function planCleanup(db) {
  const withPersonalData = await db.customer.count({
    where: { OR: PERSONAL_FIELDS.map((field) => ({ [field]: { not: null } })) },
  });
  const [documents, versions, fichas, assessments] = await Promise.all([
    db.doc.count(),
    db.documentVersion.count(),
    db.ficha.count(),
    db.bodyPartAssessment.count(),
  ]);
  return { withPersonalData, documents, versions, fichas, assessments };
}

async function storedFiles(db) {
  const [docs, versions] = await Promise.all([
    db.doc.findMany({ where: { storageKey: { not: null } }, select: { storageKey: true } }),
    db.documentVersion.findMany({ select: { storageKey: true } }),
  ]);
  return [...new Set([...docs, ...versions].map((item) => item.storageKey))];
}

async function removeStoredFiles(keys, root) {
  let removed = 0;
  for (const key of keys) {
    const file = path.resolve(root, key);
    // Nunca fuera de la carpeta de documentos.
    if (!file.startsWith(`${root}${path.sep}`)) continue;
    try {
      await fs.rm(file);
      removed += 1;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  // Quita las carpetas que hayan quedado vacías (paciente/documento).
  const dirs = new Set(keys.flatMap((key) => {
    const parts = path.dirname(key).split(path.sep);
    return parts.map((_, index) => parts.slice(0, index + 1).join(path.sep));
  }));
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    await fs.rmdir(path.resolve(root, dir)).catch(() => {});
  }
  return removed;
}

async function applyCleanup(db, root) {
  const keys = await storedFiles(db);
  const result = await db.$transaction(async (transaction) => {
    const customers = await transaction.customer.updateMany({
      where: { OR: PERSONAL_FIELDS.map((field) => ({ [field]: { not: null } })) },
      data: Object.fromEntries(PERSONAL_FIELDS.map((field) => [field, null])),
    });
    // Borra documentos; versiones, fichas y valoraciones se borran en cascada.
    const documents = await transaction.doc.deleteMany({});
    return { customers: customers.count, documents: documents.count };
  });
  const files = await removeStoredFiles(keys, root);
  return { ...result, files };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const confirmed = process.argv.includes("--confirmo-borrado");
  const plan = await planCleanup(prisma);
  console.log("Datos que el servidor ya no necesita:");
  console.log(`  Clientes con datos personales: ${plan.withPersonalData}`);
  console.log(`  Documentos: ${plan.documents} (versiones: ${plan.versions})`);
  console.log(`  Fichas: ${plan.fichas} (valoraciones: ${plan.assessments})`);
  console.log(`  Carpeta de documentos: ${storageRoot}`);

  if (!apply) {
    console.log("\nSimulación: no se ha borrado nada.");
    console.log("Para borrar: npm run cleanup:apply -- --confirmo-borrado (tras hacer copias).");
    return;
  }
  if (!confirmed) {
    console.error("\nFalta --confirmo-borrado. No se ha borrado nada.");
    process.exitCode = 1;
    return;
  }
  const result = await applyCleanup(prisma, storageRoot);
  console.log(
    `\nBorrado: datos personales de ${result.customers} clientes, ${result.documents} documentos y ${result.files} archivos.`
  );
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = { PERSONAL_FIELDS, applyCleanup, planCleanup, removeStoredFiles };
