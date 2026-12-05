-- CreateEnum
CREATE TYPE "AllocationStatus" AS ENUM ('ALLOCATED', 'UNALLOCATED');

-- CreateTable
CREATE TABLE "ExaminationDistrict" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "ExaminationDistrict_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExaminationCentre" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "districtId" TEXT NOT NULL,

    CONSTRAINT "ExaminationCentre_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExamSession" (
    "id" TEXT NOT NULL,
    "dayNumber" INTEGER NOT NULL,
    "shiftNumber" INTEGER NOT NULL,

    CONSTRAINT "ExamSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CentreSession" (
    "id" TEXT NOT NULL,
    "examinationCentreId" TEXT NOT NULL,
    "examSessionId" TEXT NOT NULL,

    CONSTRAINT "CentreSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExamSeat" (
    "id" TEXT NOT NULL,
    "centreSessionId" TEXT NOT NULL,
    "seatNumber" INTEGER NOT NULL,
    "groundFloorCompatible" BOOLEAN NOT NULL DEFAULT false,
    "scribeAvailable" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ExamSeat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationAllocation" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "seatId" TEXT,
    "status" "AllocationStatus" NOT NULL,
    "preferenceRank" INTEGER,
    "failureReason" TEXT,
    "allocatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApplicationAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ExaminationDistrict_name_key" ON "ExaminationDistrict"("name");

-- CreateIndex
CREATE INDEX "ExaminationCentre_districtId_id_idx" ON "ExaminationCentre"("districtId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ExaminationCentre_districtId_name_key" ON "ExaminationCentre"("districtId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ExamSession_dayNumber_shiftNumber_key" ON "ExamSession"("dayNumber", "shiftNumber");

-- CreateIndex
CREATE UNIQUE INDEX "CentreSession_examinationCentreId_examSessionId_key" ON "CentreSession"("examinationCentreId", "examSessionId");

-- CreateIndex
CREATE INDEX "ExamSeat_centreSessionId_groundFloorCompatible_scribeAvaila_idx" ON "ExamSeat"("centreSessionId", "groundFloorCompatible", "scribeAvailable", "seatNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ExamSeat_centreSessionId_seatNumber_key" ON "ExamSeat"("centreSessionId", "seatNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicationAllocation_applicationId_key" ON "ApplicationAllocation"("applicationId");

-- CreateIndex
CREATE UNIQUE INDEX "ApplicationAllocation_seatId_key" ON "ApplicationAllocation"("seatId");

-- CreateIndex
CREATE INDEX "ApplicationAllocation_status_idx" ON "ApplicationAllocation"("status");

-- CreateIndex
CREATE INDEX "Application_status_submittedAt_id_idx" ON "Application"("status", "submittedAt", "id");

-- AddForeignKey
ALTER TABLE "ExaminationCentre" ADD CONSTRAINT "ExaminationCentre_districtId_fkey" FOREIGN KEY ("districtId") REFERENCES "ExaminationDistrict"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CentreSession" ADD CONSTRAINT "CentreSession_examinationCentreId_fkey" FOREIGN KEY ("examinationCentreId") REFERENCES "ExaminationCentre"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CentreSession" ADD CONSTRAINT "CentreSession_examSessionId_fkey" FOREIGN KEY ("examSessionId") REFERENCES "ExamSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExamSeat" ADD CONSTRAINT "ExamSeat_centreSessionId_fkey" FOREIGN KEY ("centreSessionId") REFERENCES "CentreSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationAllocation" ADD CONSTRAINT "ApplicationAllocation_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "Application"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApplicationAllocation" ADD CONSTRAINT "ApplicationAllocation_seatId_fkey" FOREIGN KEY ("seatId") REFERENCES "ExamSeat"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Keep the configured examination schedule and physical seat records valid.
ALTER TABLE "ExamSession" ADD CONSTRAINT "ExamSession_dayNumber_check" CHECK ("dayNumber" BETWEEN 1 AND 2);
ALTER TABLE "ExamSession" ADD CONSTRAINT "ExamSession_shiftNumber_check" CHECK ("shiftNumber" BETWEEN 1 AND 3);
ALTER TABLE "ExamSeat" ADD CONSTRAINT "ExamSeat_seatNumber_check" CHECK ("seatNumber" > 0);
ALTER TABLE "ApplicationAllocation" ADD CONSTRAINT "ApplicationAllocation_preferenceRank_check" CHECK ("preferenceRank" IS NULL OR "preferenceRank" BETWEEN 1 AND 3);
ALTER TABLE "ApplicationAllocation" ADD CONSTRAINT "ApplicationAllocation_status_fields_check" CHECK (
    ("status" = 'ALLOCATED' AND "seatId" IS NOT NULL AND "preferenceRank" IS NOT NULL AND "allocatedAt" IS NOT NULL AND "failureReason" IS NULL)
    OR
    ("status" = 'UNALLOCATED' AND "seatId" IS NULL AND "preferenceRank" IS NULL AND "allocatedAt" IS NULL AND "failureReason" IS NOT NULL)
);
