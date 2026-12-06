import { createHash, randomBytes } from "node:crypto";

export const createScanningHubAccessToken = () => {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    tokenHash: hashScanningHubAccessToken(token),
  };
};

export const hashScanningHubAccessToken = (token: string): string =>
  createHash("sha256").update(token, "utf8").digest("hex");
