import { Router } from "express";
import {
  candidateResultHistoryController,
  createAnswerKeyVersionController,
  createNormalizationVersionController,
  createScoringRunController,
  getNormalizationVersionController,
  getScoringRunProgressController,
  listAnswerKeyVersionsController,
  publishScoringRunController,
} from "../controllers/scenario10.controller";
import { requireCandidateAccess } from "../middleware/candidate-access.middleware";
import { requireScenario10Admin } from "../middleware/scenario10-admin.middleware";

const router = Router();

router.get(
  "/results/history",
  requireCandidateAccess,
  candidateResultHistoryController
);
router.get(
  "/answer-keys",
  requireScenario10Admin,
  listAnswerKeyVersionsController
);
router.post(
  "/answer-keys",
  requireScenario10Admin,
  createAnswerKeyVersionController
);
router.post(
  "/normalizations",
  requireScenario10Admin,
  createNormalizationVersionController
);
router.get(
  "/normalizations/:normalizationVersionId",
  requireScenario10Admin,
  getNormalizationVersionController
);
router.post(
  "/runs",
  requireScenario10Admin,
  createScoringRunController
);
router.get(
  "/runs/:runId",
  requireScenario10Admin,
  getScoringRunProgressController
);
router.post(
  "/runs/:runId/publish",
  requireScenario10Admin,
  publishScoringRunController
);

export default router;
