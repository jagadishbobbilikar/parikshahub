
import { prisma } from "../config/database";

interface CreateCandidateInput {
  fullName: string;
  email: string;
  mobile: string;
  dateOfBirth: Date;
  admitCardAccessTokenHash: string;
}

export const createCandidate = (data: CreateCandidateInput) => {
  return prisma.candidate.create({
    data,
    select: {
      id: true,
      fullName: true,
      email: true,
      mobile: true,
      dateOfBirth: true,
      photoObjectKey: true,
      createdAt: true,
    },
  });
};

export const findCandidateByEmail = (email: string) => {
  return prisma.candidate.findUnique({
    where: { email },
  });
};

export const findCandidateById = (id: string) => {
  return prisma.candidate.findUnique({
    where: { id },
  });
};
