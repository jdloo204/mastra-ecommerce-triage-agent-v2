import crypto from "node:crypto";
import { Mastra } from "@mastra/core/mastra";
import { registerApiRoute } from "@mastra/core/server";
import { PinoLogger } from "@mastra/loggers";
import { Observability, DefaultExporter } from "@mastra/observability";
import { PostgresStore } from "@mastra/pg";
import { policyAnalystAgent, brandResponderAgent } from "./agents/ecommerce-agents";
import { returnTriageWorkflow } from "./workflows/return-triage-workflow";

function verifyHmacBase64(rawBody: string, secret: string, signatureHeader?: string): boolean {
  if (!signatureHeader || !secret) return false;
  const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
  const a = Buffer.from(digest);
  const b = Buffer.from(signatureHeader);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const shopifyWebhookRoute = registerApiRoute("/webhooks/shopify", {
  method: "POST",
  handler: async (c) => {
    const rawBody = await c.req.text();
    const hmac = c.req.header("x-shopify-hmac-sha256");
    const eventId = c.req.header("x-shopify-event-id") || crypto.randomUUID();

    if (!verifyHmacBase64(rawBody, process.env.SHOPIFY_WEBHOOK_SECRET || "", hmac)) {
      return c.json({ error: "Invalid Shopify HMAC signature" }, 401);
    }

    const payload = JSON.parse(rawBody);
    const mastra = c.get("mastra");

    void (async () => {
      try {
        const workflow = mastra.getWorkflow("returnTriageWorkflow");
        const run = await workflow.createRun();
        const result = await run.start({
          inputData: {
            ticketId: `shopify-${payload.id}`,
            storeName: payload.shop_domain || process.env.DEFAULT_STORE_NAME || "Store",
            policyUrl: process.env.STORE_POLICY_URL!,
            customerEmail: payload.note || payload.customer_note || "Customer requested return via portal.",
          },
        });

        if (result.status === "suspended") {
          mastra.getLogger().info(`Workflow suspended for HITL: runId=${run.runId}`);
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
    const authHeader = c.req.header("authorization");
    if (!process.env.HELPDESK_WEBHOOK_SECRET || authHeader !== `Bearer ${process.env.HELPDESK_WEBHOOK_SECRET}`) {
      return c.json({ error: "Unauthorized webhook" }, 401);
    }

    const payload = JSON.parse(rawBody);
    const mastra = c.get("mastra");

    void (async () => {
      try {
        const workflow = mastra.getWorkflow("returnTriageWorkflow");
        const run = await workflow.createRun();
        await run.start({
          inputData: {
            ticketId: String(payload.ticketId),
            storeName: payload.storeName || process.env.DEFAULT_STORE_NAME || "Store",
            policyUrl: payload.policyUrl || process.env.STORE_POLICY_URL!,
            customerEmail: payload.latestMessage,
          },
        });
      } catch (err) {
        mastra.getLogger().error("Helpdesk triage execution failed", { err });
      }
    })();

    return c.json({ accepted: true }, 202);
  },
});

const resumeTriageRoute = registerApiRoute("/custom/triage/resume", {
  method: "POST",
  handler: async (c) => {
    const internalToken = c.req.header("x-internal-secret");
    if (!internalToken || internalToken !== process.env.INTERNAL_API_SECRET) {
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
