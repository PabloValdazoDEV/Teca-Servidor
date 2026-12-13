const express = require("express");
const authMiddleware = require("../middelwares/authMiddleware");
const prisma = require("../prisma/prisma");
const {
  ExcelSyncError,
  applyExcelRows,
  assignPendingRow,
  createSyncDevice,
  findSyncDevice,
  listPendingCustomers,
} = require("../services/excelSync");

const router = express.Router();
const { requireRole } = authMiddleware;

function handleError(res, error) {
  if (error instanceof ExcelSyncError) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }
  console.error("Excel sync error", error);
  return res.status(500).json({ message: "Server error" });
}

// --- Administración: autorizar el ordenador del Excel --------------------------------

router.post(
  "/devices",
  authMiddleware,
  requireRole("SUPERADMIN", "ADMIN"),
  async (req, res) => {
    const name = typeof req.body.name === "string" ? req.body.name.trim().slice(0, 100) : "";
    try {
      const result = await createSyncDevice(prisma, {
        name: name || "Ordenador del Excel",
        createdById: req.user.id,
      });
      return res.status(201).json(result);
    } catch (error) {
      return handleError(res, error);
    }
  }
);

router.get("/devices", authMiddleware, requireRole("SUPERADMIN", "ADMIN"), async (req, res) => {
  const devices = await prisma.syncDevice.findMany({
    where: { revokedAt: null },
    select: { id: true, name: true, createdAt: true, lastSeenAt: true, lastSyncAt: true },
    orderBy: { createdAt: "desc" },
  });
  return res.json({ devices });
});

router.post(
  "/devices/:id/revoke",
  authMiddleware,
  requireRole("SUPERADMIN", "ADMIN"),
  async (req, res) => {
    await prisma.syncDevice.updateMany({
      where: { id: req.params.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return res.status(204).end();
  }
);

// --- Auxiliar del ordenador del Excel (token del dispositivo) ------------------------

async function deviceAuth(req, res, next) {
  const match = (req.get("Authorization") || "").match(/^Bearer ([^\s]+)$/);
  try {
    const device = match && (await findSyncDevice(prisma, match[1]));
    if (!device) {
      res.set("WWW-Authenticate", 'Bearer realm="teca-sync"');
      return res.status(401).json({ message: "Ordenador no autorizado" });
    }
    req.syncDevice = device;
    if (!device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > 60_000) {
      await prisma.syncDevice.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } });
    }
    return next();
  } catch (error) {
    return handleError(res, error);
  }
}

router.use("/excel", deviceAuth);

router.get("/excel/ping", (req, res) => res.json({ ok: true, device: req.syncDevice.name }));

router.post("/excel/customers", async (req, res) => {
  try {
    const stats = await applyExcelRows(prisma, req.body.clientes);
    await prisma.syncDevice.update({
      where: { id: req.syncDevice.id },
      data: { lastSyncAt: new Date() },
    });
    return res.json(stats);
  } catch (error) {
    return handleError(res, error);
  }
});

router.get("/excel/pending", async (req, res) => {
  try {
    return res.json({ pendientes: await listPendingCustomers(prisma) });
  } catch (error) {
    return handleError(res, error);
  }
});

router.post("/excel/pending/:id/row", async (req, res) => {
  try {
    return res.json(await assignPendingRow(prisma, req.params.id, req.body));
  } catch (error) {
    return handleError(res, error);
  }
});

module.exports = router;
