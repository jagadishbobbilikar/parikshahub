
import { prisma } from "../config/database";

export const findCandidateById = (candidateId: string) => {
  return prisma.candidate.findUnique({
    where: { id: candidateId },
  });
};

export const findApplicationByCandidateId = (
  candidateId: string
) => {
  return prisma.application.findUnique({
    where: { candidateId },
  });
};

export const createApplication = (data: {
  applicationNumber: string;
  candidateId: string;
  districtPreference1: string;
  districtPreference2: string;
  districtPreference3: string;
  requiresGroundFloor: boolean;
  requiresScribe: boolean;
}) => {
  return prisma.application.create({
    data: {
      ...data,
      status: "SUBMITTED",
      submittedAt: new Date(),
    },
  });
};
