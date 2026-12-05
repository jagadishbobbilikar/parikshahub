
import { Router } from "express";
import { registerCandidateController } from "../controllers/candidate.controller";

const router = Router();

// Candidate registration endpoint
router.post("/register", registerCandidateController);

export default router;
