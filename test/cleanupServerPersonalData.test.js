process.env.NODE_ENV = "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { PERSONAL_FIELDS, removeStoredFiles } = require("../scripts/cleanupServerPersonalData");

test("solo vacía datos personales: nombre, email, contacto y teléfonos se conservan", () => {
  for (const kept of ["fullName", "emailAddress", "preferredCommunication", "legacySourceRow"]) {
    assert.equal(PERSONAL_FIELDS.includes(kept), false, kept);
  }
  assert.ok(PERSONAL_FIELDS.includes("dateBirth"));
  assert.ok(PERSONAL_FIELDS.includes("address"));
});

test("borra los archivos de documentos sin salir de su carpeta", async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "teca-cleanup-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, "documents");
  await fs.mkdir(path.join(root, "cliente", "doc"), { recursive: true });
  await fs.writeFile(path.join(root, "cliente", "doc", "a.docx"), "x");
  await fs.writeFile(path.join(base, "fuera.txt"), "no tocar");

  const removed = await removeStoredFiles(
    [path.join("cliente", "doc", "a.docx"), path.join("..", "fuera.txt"), "no-existe.pdf"],
    root
  );
  assert.equal(removed, 1);
  await fs.access(path.join(base, "fuera.txt"));
  await assert.rejects(fs.access(path.join(root, "cliente")));
});
