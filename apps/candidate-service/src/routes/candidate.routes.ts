
import express, { Router } from "express";
import {
  registerCandidateController,
  updateCandidatePhotoController,
} from "../controllers/candidate.controller";
import { requireCandidateAccess } from "../middleware/candidate-access.middleware";

const router = Router();

// Candidate registration endpoint
router.post("/register", registerCandidateController);
router.put(
  "/me/photo",
  requireCandidateAccess,
  express.raw({
    type: ["image/png", "image/jpeg"],
    limit: "5mb",
  }),
  updateCandidatePhotoController
);

export default router;
