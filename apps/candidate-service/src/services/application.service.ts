
import { randomUUID } from "crypto";

import {
  findCandidateById,
  findApplicationByCandidateId,
  createApplication,
} from "../repositories/application.repository";

interface SubmitApplicationInput {
  candidateId: string;
  districtPreference1: string;
  districtPreference2: string;
  districtPreference3: string;
  requiresGroundFloor: boolean;
  requiresScribe: boolean;
}

export const submitApplication = async (
  data: SubmitApplicationInput
) => {
  // Check whether candidate exists
  const candidate = await findCandidateById(data.candidateId);

  if (!candidate) {
    throw new Error("Candidate not found");
  }

  // Check whether candidate already has an application
  const existingApplication =
    await findApplicationByCandidateId(data.candidateId);

  if (existingApplication) {
    throw new Error("Application already submitted");
  }

  // Validate district preferences
  const preferences = [
    data.districtPreference1,
    data.districtPreference2,
    data.districtPreference3,
  ].map((district) => district.trim());

  if (preferences.some((district) => !district)) {
    throw new Error("All three district preferences are required");
  }

  if (new Set(preferences).size !== 3) {
    throw new Error("District preferences must be different");
  }

  // Generate a unique application number
  const applicationNumber = `APP-${randomUUID()}`;

  return createApplication({
    ...data,
    districtPreference1: preferences[0],
    districtPreference2: preferences[1],
    districtPreference3: preferences[2],
    applicationNumber,
  });
};
