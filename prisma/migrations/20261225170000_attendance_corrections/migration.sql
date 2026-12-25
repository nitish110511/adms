-- CreateEnum
CREATE TYPE "CorrectionKind" AS ENUM ('ADD_PUNCH', 'IGNORE_PUNCH', 'SET_RESULT');

-- CreateEnum
CREATE TYPE "CorrectionResult" AS ENUM ('PRESENT', 'HALF_DAY', 'ABSENT', 'WEEKLY_OFF');

-- CreateEnum
CREATE TYPE "CorrectionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'UNDONE');

-- CreateTable
CREATE TABLE "attendance_corrections" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "pin" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "kind" "CorrectionKind" NOT NULL,
    "punchTime" TIMESTAMP(3),
    "result" "CorrectionResult",
    "hours" DOUBLE PRECISION,
    "overtimeMinutes" INTEGER,
    "reason" TEXT NOT NULL,
    "status" "CorrectionStatus" NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" TEXT,
    "closedBy" TEXT,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "attendance_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "attendance_corrections_companyId_pin_date_idx" ON "attendance_corrections"("companyId", "pin", "date");

-- CreateIndex
CREATE INDEX "attendance_corrections_companyId_status_idx" ON "attendance_corrections"("companyId", "status");

-- AddForeignKey
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

