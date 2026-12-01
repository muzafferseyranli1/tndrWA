-- CreateTable
CREATE TABLE "Registration" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "customerId" INTEGER NOT NULL,
    "brandId" INTEGER NOT NULL,
    "step" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT '',
    "address" TEXT NOT NULL DEFAULT '',
    "neighborhood" TEXT NOT NULL DEFAULT '',
    "district" TEXT NOT NULL DEFAULT '',
    "city" TEXT NOT NULL DEFAULT '',
    "lat" REAL,
    "lng" REAL,
    "areaVerified" BOOLEAN NOT NULL DEFAULT false,
    "consentAt" DATETIME,
    "consentVersion" TEXT NOT NULL DEFAULT '',
    "marketingConsent" BOOLEAN,
    "marketingAt" DATETIME,
    "completedAt" DATETIME,
    "posStatus" TEXT NOT NULL DEFAULT '',
    "posError" TEXT NOT NULL DEFAULT '',
    "posTries" INTEGER NOT NULL DEFAULT 0,
    "posNextAt" DATETIME,
    "promptedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Registration_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "Registration_customerId_step_idx" ON "Registration"("customerId", "step");

-- CreateIndex
CREATE INDEX "Registration_posStatus_idx" ON "Registration"("posStatus");
