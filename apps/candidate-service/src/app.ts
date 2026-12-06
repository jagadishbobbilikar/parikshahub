
import express from "express";
import cors from "cors";
import helmet from "helmet";

import scanningRoutes from "./routes/scanning.routes";
import candidateRoutes from "./routes/candidate.routes";
import applicationRoutes from "./routes/application.routes";
import paymentRoutes from "./routes/payment.routes";
import admitCardRoutes from "./routes/admit-card.routes";
import scenario10Routes from "./routes/scenario10.routes";
import portalRoutes from "./routes/portal.routes";
const app = express();

// Security and request middleware
app.use(helmet());
app.use(cors());
app.use("/api/scanning", scanningRoutes);
app.use(express.json());

// Health check
app.get("/health", (_req, res) => {
  res.status(200).json({
    success: true,
    message: "Candidate Service is running",
  });
});

// API routes
app.use("/api/candidates", candidateRoutes);
app.use("/api/applications", applicationRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api", admitCardRoutes);
app.use("/api/scoring", scenario10Routes);
app.use("/api/portal", portalRoutes);
export default app;
