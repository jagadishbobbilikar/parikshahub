import express, { Router } from "express";
import {
  createScanningBatchController,
  scanningBatchStatusController,
  uploadAnswerSheetController,
} from "../controllers/scanning.controller";
import { requireScanningHubAccess } from "../middleware/scanning-hub-access.middleware";

const router = Router();

router.use(express.json({ limit: "4mb" }));
router.post(
  "/batches",
  requireScanningHubAccess,
  createScanningBatchController
);
router.get(
  "/batches/:submissionId",
  requireScanningHubAccess,
  scanningBatchStatusController
);
router.put(
  "/batches/:submissionId/sheets/:logicalSheetId",
  requireScanningHubAccess,
  uploadAnswerSheetController
);

export default router;
