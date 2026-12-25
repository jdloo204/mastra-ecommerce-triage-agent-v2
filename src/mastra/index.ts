import crypto from "node:crypto";
import { Mastra } from "@mastra/core/mastra";
import { registerApiRoute } from "@mastra/core/server";
import { PinoLogger } from "@mastra/loggers";
import { Observability, DefaultExporter } from "@mastra/observability";
import { PostgresStore } from "@mastra/pg";
import { policyAnalystAgent, brandResponderAgent } from "./agents/ecommerce-agents";
import { returnTriageWorkflow } from "./workflows/return-triage-workflow";
import {
  claimWebhookEvent,
  enqueueSuspendedReview,
  markReviewResolved,
  verifyBearerOrToken,
} from "./db";

function verifyHmacBase64(rawBody: string, secret: string, signatureHeader?: string): boolean {
  if (!signatureHeader || !secret) return false;
  const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
  const a = Buffer.from(digest);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extractSuspendPayload(result: any, fallbackTicketId: string, fallbackStoreName: string) {
  const suspendedMap = result?.suspended;
  if (suspendedMap && typeof suspendedMap === "object") {
    const firstEntry = Object.values(suspendedMap)[0] as any;
    const payload = firstEntry?.suspendPayload ?? firstEntry;
    if (payload && typeof payload === "object") {
      return {
        ticketId: String(payload.ticketId || fallbackTicketId),
        storeName: String(payload.storeName || fallbackStoreName),
        proposedReason: String(payload.proposedReason || "Flagged for human compliance review."),
        confidence: typeof payload.confidence === "number" ? payload.confidence : undefined,
      };
    }
  }
  return {
    ticketId: fallbackTicketId,
    storeName: fallbackStoreName,
    proposedReason: "Flagged for human compliance review.",
    confidence: undefined,
  };
}

const shopifyWebhookRoute = registerApiRoute("/webhooks/shopify", {
  method: "POST",
  handler: async (c) => {
    const rawBody = await c.req.text();
    const hmac = c.req.header("x-shopify-hmac-sha256");

    if (!verifyHmacBase64(rawBody, process.env.SHOPIFY_WEBHOOK_SECRET || "", hmac)) {
      return c.json({ error: "Invalid Shopify HMAC signature" }, 401);
    }

    const payload = JSON.parse(rawBody);
    const eventId =
      c.req.header("x-shopify-event-id") ||
      `shopify-${payload.id}-${crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 16)}`;

    const isNew = await claimWebhookEvent(eventId, "shopify");
    if (!isNew) {
      return c.json({ accepted: true, duplicate: true, eventId }, 200);
    }

    const mastra = c.get("mastra");
    const ticketId = `shopify-${payload.id}`;
    const storeName = payload.shop_domain || process.env.DEFAULT_STORE_NAME || "Store";

    void (async () => {
      try {
        const workflow = mastra.getWorkflow("returnTriageWorkflow");
        const run = await workflow.createRun();
        const result = await run.start({
          inputData: {
            ticketId,
            storeName,
            policyUrl: process.env.STORE_POLICY_URL!,
            customerEmail:
              payload.note || payload.customer_note || "Customer requested return via portal.",
          },
        });

        if (result.status === "suspended") {
          const item = extractSuspendPayload(result, ticketId, storeName);
          await enqueueSuspendedReview({ runId: run.runId, ...item });
          mastra.getLogger().info(`Queued suspended Shopify run: runId=${run.runId}`);
        }
      } catch (err) {
        mastra.getLogger().error("Shopify triage execution failed", { err, eventId });
      }
    })();

    return c.json({ accepted: true, eventId }, 202);
  },
});

const helpdeskWebhookRoute = registerApiRoute("/webhooks/helpdesk", {
  method: "POST",
  handler: async (c) => {
    const rawBody = await c.req.text();
    const authHeader = c.req.header("authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";

    if (!verifyBearerOrToken(token, process.env.HELPDESK_WEBHOOK_SECRET)) {
      return c.json({ error: "Unauthorized webhook" }, 401);
    }

    const payload = JSON.parse(rawBody);
    const eventId =
      c.req.header("x-webhook-id") ||
      payload.eventId ||
      `helpdesk-${payload.ticketId}-${crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 16)}`;

    const isNew = await claimWebhookEvent(eventId, "helpdesk");
    if (!isNew) {
      return c.json({ accepted: true, duplicate: true, eventId }, 200);
    }

    const mastra = c.get("mastra");
    const ticketId = String(payload.ticketId);
    const storeName = payload.storeName || process.env.DEFAULT_STORE_NAME || "Store";

    void (async () => {
      try {
        const workflow = mastra.getWorkflow("returnTriageWorkflow");
        const run = await workflow.createRun();
        const result = await run.start({
          inputData: {
            ticketId,
            storeName,
            policyUrl: payload.policyUrl || process.env.STORE_POLICY_URL!,
            customerEmail: payload.latestMessage,
          },
        });

        if (result.status === "suspended") {
          const item = extractSuspendPayload(result, ticketId, storeName);
          await enqueueSuspendedReview({ runId: run.runId, ...item });
          mastra.getLogger().info(`Queued suspended helpdesk run: runId=${run.runId}`);
        }
      } catch (err) {
        mastra.getLogger().error("Helpdesk triage execution failed", { err, eventId });
      }
    })();

    return c.json({ accepted: true, eventId }, 202);
  },
});

const resumeTriageRoute = registerApiRoute("/custom/triage/resume", {
  method: "POST",
  handler: async (c) => {
    const internalToken = c.req.header("x-internal-secret");
    if (!verifyBearerOrToken(internalToken, process.env.INTERNAL_API_SECRET)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const { runId, reviewerId, finalDecision, reviewerNote } = await c.req.json();
    const mastra = c.get("mastra");
    const workflow = mastra.getWorkflow("returnTriageWorkflow");

    const run = await workflow.createRun({ runId });
    const resumed = await run.resume({
      step: "human-review-gate",
      resumeData: {
        reviewerId,
        finalDecision,
        reviewerNote,
      },
    });

    if (resumed.status === "success") {
      await markReviewResolved({ runId, reviewerId, finalDecision });
    }

    return c.json({ status: resumed.status, result: resumed.result });
  },
});

export const mastra = new Mastra({
  storage: new PostgresStore({
    id: "neon-storage",
    connectionString: process.env.DATABASE_URL!,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  }),
  agents: { policyAnalystAgent, brandResponderAgent },
  workflows: { returnTriageWorkflow },
  server: {
    port: Number(process.env.PORT) || 4111,
    host: "0.0.0.0",
    cors: {
      origin: process.env.VERCEL_FRONTEND_URL ? [process.env.VERCEL_FRONTEND_URL] : [],
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "x-internal-secret"],
    },
    middleware: [
      {
        path: "/api/*",
        handler: async (c, next) => {
          if (c.req.method === "OPTIONS") {
            return next();
          }
          const secret = c.req.header("x-internal-secret");
          if (!verifyBearerOrToken(secret, process.env.INTERNAL_API_SECRET)) {
            return c.json({ error: "Forbidden: internal API requires x-internal-secret" }, 401);
          }
          return next();
        },
      },
    ],
    apiRoutes: [shopifyWebhookRoute, helpdeskWebhookRoute, resumeTriageRoute],
  },
  logger: new PinoLogger({
    name: "return-triage-railway",
    level: process.env.NODE_ENV === "production" ? "info" : "debug",
  }),
  observability: new Observability({
    configs: {
      default: {
        serviceName: "return-triage-railway",
        exporters: [new DefaultExporter()],
      },
    },
  }),
});
