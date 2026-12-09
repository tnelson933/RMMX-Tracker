import express, { Router } from "express";
import { logger } from "../lib/logger";
import { WebhookHandlers, processConnectWebhook } from "../lib/payments/webhookHandlers";

// Stripe webhooks verify a signature over the raw body, so this router is mounted
// in app.ts before express.json() and outside the /api access-control router.
const router = Router();

// Stripe webhook — must be registered BEFORE express.json() to receive raw Buffer
router.post(
  "/api/stripe/webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    if (!signature) { res.status(400).json({ error: "Missing stripe-signature" }); return; }
    const sig = Array.isArray(signature) ? signature[0] : signature;
    try {
      await WebhookHandlers.processWebhook(req.body as Buffer, sig);
      res.status(200).json({ received: true });
    } catch (err: any) {
      logger.error({ err: err?.message }, "Stripe webhook error");
      res.status(400).json({ error: "Webhook processing error" });
    }
  }
);

// Events from clubs' own Stripe accounts (direct charges), also raw.
router.post(
  "/api/stripe/connect-webhook",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    if (!signature) { res.status(400).json({ error: "Missing stripe-signature" }); return; }
    try {
      await processConnectWebhook(req.body as Buffer, Array.isArray(signature) ? signature[0] : signature);
      res.status(200).json({ received: true });
    } catch (err: any) {
      logger.error({ err: err?.message }, "Stripe Connect webhook error");
      res.status(400).json({ error: "Webhook processing error" });
    }
  }
);

export default router;
