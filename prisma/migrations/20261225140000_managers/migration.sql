-- AlterEnum
ALTER TYPE "AdminRole" ADD VALUE 'MANAGER';

-- CreateTable
CREATE TABLE "admin_user_groups" (
    "adminUserId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,

    CONSTRAINT "admin_user_groups_pkey" PRIMARY KEY ("adminUserId","groupId")
);

-- CreateIndex
CREATE INDEX "admin_user_groups_groupId_idx" ON "admin_user_groups"("groupId");

-- AddForeignKey
ALTER TABLE "admin_user_groups" ADD CONSTRAINT "admin_user_groups_adminUserId_fkey" FOREIGN KEY ("adminUserId") REFERENCES "admin_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_user_groups" ADD CONSTRAINT "admin_user_groups_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "person_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;
