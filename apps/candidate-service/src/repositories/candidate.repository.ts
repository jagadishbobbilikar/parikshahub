
import { prisma } from "../config/database";

interface CreateCandidateInput {
  fullName: string;
  email: string;
  mobile: string;
  dateOfBirth: Date;
}

export const createCandidate = (data: CreateCandidateInput) => {
  return prisma.candidate.create({
    data,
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
