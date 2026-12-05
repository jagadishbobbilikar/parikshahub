import { Router } from "express";
import { initiatePaymentController } from "../controllers/payment.controller";
import { paymentCallbackController } from "../controllers/payment-callback.controller";
import { paymentStatusController } from "../controllers/payment-status.controller";

const router = Router();

router.post("/initiate", initiatePaymentController);
router.post("/callback", paymentCallbackController);
router.get("/:paymentId/status", paymentStatusController);

export default router;