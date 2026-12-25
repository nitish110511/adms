-- CreateEnum
CREATE TYPE "PersonLevel" AS ENUM ('WORKER', 'MANAGER');

-- AlterTable
ALTER TABLE "device_users" ADD COLUMN     "privilege" INTEGER;

-- AlterTable
ALTER TABLE "devices" ADD COLUMN     "peopleLoadedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "person_groups" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "person_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "people" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "pin" TEXT NOT NULL,
    "name" TEXT,
    "level" "PersonLevel" NOT NULL DEFAULT 'WORKER',
    "groupId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "people_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "person_groups_companyId_name_key" ON "person_groups"("companyId", "name");

-- CreateIndex
CREATE INDEX "people_groupId_idx" ON "people"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "people_companyId_pin_key" ON "people"("companyId", "pin");

-- AddForeignKey
ALTER TABLE "person_groups" ADD CONSTRAINT "person_groups_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "people" ADD CONSTRAINT "people_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "people" ADD CONSTRAINT "people_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "person_groups"("id") ON DELETE SET NULL ON UPDATE CASCADE;
