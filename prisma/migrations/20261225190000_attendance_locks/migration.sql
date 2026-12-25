-- AlterTable
ALTER TABLE "companies" ADD COLUMN     "punchesDeletedTo" TIMESTAMP(3);

-- Nobody noted so far what data retention has deleted. For a company that had a
-- device before its cutoff, take it that everything up to the cutoff is gone.
UPDATE "companies" c
SET "punchesDeletedTo" = s."cutoff"
FROM (
    SELECT (now() AT TIME ZONE 'UTC') - make_interval(days => COALESCE("punchRetentionDays", "dataRetentionDays")) AS "cutoff"
    FROM "platform_settings"
) s
WHERE EXISTS (SELECT 1 FROM "devices" d WHERE d."companyId" = c."id" AND d."createdAt" < s."cutoff");

-- CreateTable
CREATE TABLE "attendance_locks" (
    "companyId" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "lockedBy" TEXT NOT NULL,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_locks_pkey" PRIMARY KEY ("companyId","month")
);

-- CreateTable
CREATE TABLE "locked_attendance" (
    "companyId" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "pin" TEXT NOT NULL,
    "name" TEXT,
    "groupId" TEXT,
    "groupName" TEXT,
    "level" "PersonLevel" NOT NULL,
    "days" JSONB NOT NULL,

    CONSTRAINT "locked_attendance_pkey" PRIMARY KEY ("companyId","month","pin")
);

-- CreateTable
CREATE TABLE "attendance_lock_events" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "locked" BOOLEAN NOT NULL,
    "by" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,

    CONSTRAINT "attendance_lock_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "attendance_lock_events_companyId_month_idx" ON "attendance_lock_events"("companyId", "month");

-- AddForeignKey
ALTER TABLE "attendance_locks" ADD CONSTRAINT "attendance_locks_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "locked_attendance" ADD CONSTRAINT "locked_attendance_companyId_month_fkey" FOREIGN KEY ("companyId", "month") REFERENCES "attendance_locks"("companyId", "month") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_lock_events" ADD CONSTRAINT "attendance_lock_events_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
