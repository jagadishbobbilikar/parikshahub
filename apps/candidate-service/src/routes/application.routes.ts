
import { Router } from "express";
import {
  submitApplicationController,
} from "../controllers/application.controller";

const router = Router();

// Submit a recruitment application
router.post("/submit", submitApplicationController);

export default router;
