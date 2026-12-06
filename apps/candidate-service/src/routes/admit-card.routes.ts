import { Router } from "express";
import {
  admitCardDownloadController,
  admitCardStatusController,
  admitCardVerificationController,
} from "../controllers/admit-card.controller";
import { requireCandidateAccess } from "../middleware/candidate-access.middleware";

const router = Router();

router.get(
  "/applications/:applicationId/admit-card/status",
  requireCandidateAccess,
  admitCardStatusController
);
router.get(
  "/applications/:applicationId/admit-card/download",
  requireCandidateAccess,
  admitCardDownloadController
);
router.get("/admit-cards/verify/:token", admitCardVerificationController);

export default router;
