import { createHash, randomBytes } from "node:crypto";

export const createCandidateAccessToken = () => {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: hashCandidateAccessToken(token),
  };
};

export const hashCandidateAccessToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");
