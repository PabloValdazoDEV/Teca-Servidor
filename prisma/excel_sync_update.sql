-- Sincronización con el Excel maestro (PACIENTES.xlsm) a través del auxiliar de TECA.
-- Aditivo y repetible. Haz copia de PostgreSQL antes de aplicarlo en producción.

ALTER TABLE "Customer"
    ADD COLUMN IF NOT EXISTS "excelPending" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS "excelPhonesRaw" TEXT;

CREATE INDEX IF NOT EXISTS "Customer_excelPending_idx" ON "Customer"("excelPending");

CREATE TABLE IF NOT EXISTS "SyncDevice" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3),
    "lastSyncAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    CONSTRAINT "SyncDevice_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SyncDevice_tokenHash_key" ON "SyncDevice"("tokenHash");
