-- AlterTable
ALTER TABLE "Order" ADD COLUMN "pointsReminderAt" DATETIME;
-- AlterTable
ALTER TABLE "Customer" ADD COLUMN "pointsReminderOptOut" BOOLEAN NOT NULL DEFAULT false;
