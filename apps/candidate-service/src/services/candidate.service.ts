
import {
  createCandidate,
  findCandidateByEmail,
} from "../repositories/candidate.repository";

interface RegisterCandidateInput {
  fullName: string;
  email: string;
  mobile: string;
  dateOfBirth: string;
}

export const registerCandidate = async (
  data: RegisterCandidateInput
) => {
  // Check whether the email is already registered
  const existingCandidate = await findCandidateByEmail(data.email);

  if (existingCandidate) {
    throw new Error("Candidate with this email already exists");
  }

  // Convert date string into JavaScript Date
  const dateOfBirth = new Date(data.dateOfBirth);

  if (Number.isNaN(dateOfBirth.getTime())) {
    throw new Error("Invalid date of birth");
  }

  // Create candidate with the correct date format
  return createCandidate({
    ...data,
    dateOfBirth,
  });
};
