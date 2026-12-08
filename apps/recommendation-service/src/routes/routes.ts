import express, { Router } from "express";
import isAuthenticated from "../middleware/isAuthenticated";
import {
  getRecommendedProducts,
  postAiCopilot,
} from "../controller/controller";

const router: Router = express.Router();

router.get("/get-recommendation-products", isAuthenticated, getRecommendedProducts);
router.post("/ai/copilot", postAiCopilot);

export default router;
