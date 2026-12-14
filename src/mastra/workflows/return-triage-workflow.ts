import { createWorkflow, createStep } from "@mastra/core/workflows";
import { z } from "zod";
import * as cheerio from "cheerio";

const triageInputSchema = z.object({
  ticketId: z.string().min(1),
  storeName: z.string().min(1).max(120),
  policyUrl: z.string().url(),
  customerEmail: z.string().min(1).max(5000),
  manualPolicyText: z.string().max(20000).optional(),
  allowGoodwillDiscount: z.boolean().default(false),
});

const analysisSchema = z.object({
  decision: z.enum(["ELIGIBLE", "INELIGIBLE", "NEEDS_HUMAN_REVIEW"]),
  reason: z.string(),
  confidence: z.number().min(0).max(1),
});

const workflowOutputSchema = z.object({
  ticketId: z.string(),
  decision: z.enum(["ELIGIBLE", "INELIGIBLE"]),
  reason: z.string(),
  reviewedBy: z.string(),
  draftReply: z.string(),
});

function assertSafePublicUrl(rawUrl: string): void {
  const parsed = new URL(rawUrl);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Only HTTP/HTTPS policy URLs are allowed.");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    host.startsWith("169.254.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    throw new Error("Private or internal network URLs are blocked.");
  }
}

const fetchPolicyStep = createStep({
  id: "fetch-policy",
  inputSchema: triageInputSchema,
  outputSchema: triageInputSchema.extend({
    policyText: z.string(),
  }),
  execute: async ({ inputData }) => {
    if (inputData.manualPolicyText && inputData.manualPolicyText.trim().length > 20) {
      return {
        ...inputData,
        policyText: inputData.manualPolicyText.trim().slice(0, 12000),
      };
    }

    assertSafePublicUrl(inputData.policyUrl);
    let cleanText = "";

    try {
      const response = await fetch(inputData.policyUrl, {
        signal: AbortSignal.timeout(10000),
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; ReturnTriageBot/1.0)",
          Accept: "text/html,application/xhtml+xml",
        },
      });

      if (response.ok) {
        const html = await response.text();
        const $ = cheerio.load(html);
        $("script, style, nav, footer, header, noscript, iframe").remove();
        const mainText = $("main").text().trim();
        const bodyText = $("body").text().trim();
        const rawText = mainText.length > 200 ? mainText : bodyText;
        cleanText = rawText.replace(/\s+/g, " ").trim().slice(0, 12000);
      }
    } catch {
      // Fall through to Jina Reader
    }

    if (cleanText.length < 150) {
      try {
        const readerRes = await fetch(`https://jina.ai{inputData.policyUrl}`, {
          signal: AbortSignal.timeout(18000),
          headers: {
            Accept: "text/plain",
            ...(process.env.JINA_API_KEY
              ? { Authorization: `Bearer ${process.env.JINA_API_KEY}` }
              : {}),
            "X-Remove-Selector": "nav, footer, header, .sidebar, #ads",
          },
        });
        if (readerRes.ok) {
          const markdown = await readerRes.text();
          cleanText = markdown.replace(/\s+/g, " ").trim().slice(0, 12000);
        }
      } catch {
        // Fall through
      }
    }

    if (cleanText.length < 100) {
      throw new Error(
        `Could not auto-scrape ${inputData.policyUrl}. Supply manualPolicyText or pre-index the store policy.`
      );
    }

    return {
      ...inputData,
      policyText: cleanText,
    };
  },
});

const analyzePolicyStep = createStep({
  id: "analyze-policy",
  inputSchema: triageInputSchema.extend({
    policyText: z.string(),
  }),
  outputSchema: triageInputSchema.extend({
    analysis: analysisSchema,
  }),
  execute: async ({ inputData, mastra }) => {
    const analyst = mastra.getAgent("policyAnalystAgent");
    const prompt = `Store Name: ${inputData.storeName}

<store_policy>
${inputData.policyText}
</store_policy>

<customer_email>
${inputData.customerEmail}
</customer_email>`;

    try {
      const response = await analyst.generate(prompt, {
        structuredOutput: {
          schema: analysisSchema,
        },
      });

      if (!response.object) {
        throw new Error(`Empty structured output for ticket ${inputData.ticketId}`);
      }

      const analysis =
        response.object.confidence < 0.75
          ? { ...response.object, decision: "NEEDS_HUMAN_REVIEW" as const }
          : response.object;

      return {
        ...inputData,
        analysis,
      };
    } catch (err: any) {
      if (err?.name === "TripWire" || String(err?.message).includes("Tripwire")) {
        return {
          ...inputData,
          analysis: {
            decision: "NEEDS_HUMAN_REVIEW" as const,
            reason: "Flagged by automated security guardrail for manual review.",
            confidence: 0,
          },
        };
      }
      throw err;
    }
  },
});

const humanReviewGateStep = createStep({
  id: "human-review-gate",
  inputSchema: triageInputSchema.extend({
    analysis: analysisSchema,
  }),
  suspendSchema: z.object({
    ticketId: z.string(),
    storeName: z.string(),
    proposedReason: z.string(),
    confidence: z.number(),
  }),
  resumeSchema: z.object({
    reviewerId: z.string(),
    finalDecision: z.enum(["ELIGIBLE", "INELIGIBLE"]),
    reviewerNote: z.string().optional(),
  }),
  outputSchema: triageInputSchema.extend({
    finalDecision: z.enum(["ELIGIBLE", "INELIGIBLE"]),
    finalReason: z.string(),
    reviewedBy: z.string(),
  }),
  execute: async ({ inputData, resumeData, suspend }) => {
    if (inputData.analysis.decision !== "NEEDS_HUMAN_REVIEW") {
      return {
        ...inputData,
        finalDecision: inputData.analysis.decision,
        finalReason: inputData.analysis.reason,
        reviewedBy: "automated-compliance-agent",
      };
    }

    if (resumeData) {
      const noteSuffix = resumeData.reviewerNote ? ` (${resumeData.reviewerNote})` : "";
      return {
        ...inputData,
        finalDecision: resumeData.finalDecision,
        finalReason: `${inputData.analysis.reason}${noteSuffix}`,
        reviewedBy: resumeData.reviewerId,
      };
    }

    return await suspend({
      ticketId: inputData.ticketId,
      storeName: inputData.storeName,
      proposedReason: inputData.analysis.reason,
      confidence: inputData.analysis.confidence,
    });
  },
});

const draftReplyStep = createStep({
  id: "draft-reply",
  inputSchema: triageInputSchema.extend({
    finalDecision: z.enum(["ELIGIBLE", "INELIGIBLE"]),
    finalReason: z.string(),
    reviewedBy: z.string(),
  }),
  outputSchema: workflowOutputSchema,
  execute: async ({ inputData, mastra }) => {
    const responder = mastra.getAgent("brandResponderAgent");
    const prompt = `Store Name: ${inputData.storeName}
Final Decision: ${inputData.finalDecision}
Policy Reasoning: ${inputData.finalReason}
allowGoodwillDiscount: ${inputData.allowGoodwillDiscount}

<customer_email>
${inputData.customerEmail}
</customer_email>`;

    const response = await responder.generate(prompt);

    if (!response.text) {
      throw new Error(`Failed to generate customer reply for ticket ${inputData.ticketId}`);
    }

    return {
      ticketId: inputData.ticketId,
      decision: inputData.finalDecision,
      reason: inputData.finalReason,
      reviewedBy: inputData.reviewedBy,
draftReply: response.text.trim(),
};
},
});
export const returnTriageWorkflow = createWorkflow({
id: "return-triage-workflow",
inputSchema: triageInputSchema,
outputSchema: workflowOutputSchema,
})
.then(fetchPolicyStep)
.then(analyzePolicyStep)
.then(humanReviewGateStep)
.then(draftReplyStep)
.commit();
EOFcat << 'EOF' > src/mastra/index.ts
import crypto from "node:crypto";
import { Mastra } from "@mastra/core/mastra";
import { registerApiRoute } from "@mastra/core/server";
import { PinoLogger } from "@mastra/loggers";
import { Observability, DefaultExporter } from "@mastra/observability";
import { PostgresStore } from "@mastra/pg";
import { policyAnalystAgent, brandResponderAgent } from "./agents/ecommerce-agents";
import { returnTriageWorkflow } from "./workflows/return-triage-workflow";function verifyHmacBase64(rawBody: string, secret: string, signatureHeader?: string): boolean {
if (!signatureHeader || !secret) return false;
const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");
const a = Buffer.from(digest);
const b = Buffer.from(signatureHeader);
return a.length === b.length && crypto.timingSafeEqual(a, b);
}const shopifyWebhookRoute = registerApiRoute("/webhooks/shopify", {
method: "POST",
handler: async (c) => {
const rawBody = await c.req.text();
const hmac = c.req.header("x-shopify-hmac-sha256");
const eventId = c.req.header("x-shopify-event-id") || crypto.randomUUID();
if (!verifyHmacBase64(rawBody, process.env.SHOPIFY_WEBHOOK_SECRET || "", hmac)) {
return c.json({ error: "Invalid Shopify HMAC signature" }, 401);
}const payload = JSON.parse(rawBody);
const mastra = c.get("mastra");
void (async () => {
try {
const workflow = mastra.getWorkflow("returnTriageWorkflow");
const run = await workflow.createRun();
const result = await run.start({
inputData: {
ticketId: shopify-${payload.id},
storeName: payload.shop_domain || process.env.DEFAULT_STORE_NAME || "Store",
policyUrl: process.env.STORE_POLICY_URL!,
customerEmail: payload.note || payload.customer_note || "Customer requested return via portal.",
},
});if (result.status === "suspended") {
mastra.getLogger().info(Workflow suspended for HITL: runId=${run.runId});
}
} catch (err) {
mastra.getLogger().error("Shopify triage execution failed", { err, eventId });
}
})();
return c.json({ accepted: true, eventId }, 202);
},
});const helpdeskWebhookRoute = registerApiRoute("/webhooks/helpdesk", {
method: "POST",
handler: async (c) => {
const rawBody = await c.req.text();
const authHeader = c.req.header("authorization");
if (!process.env.HELPDESK_WEBHOOK_SECRET || authHeader !== Bearer ${process.env.HELPDESK_WEBHOOK_SECRET}) {
return c.json({ error: "Unauthorized webhook" }, 401);
}const payload = JSON.parse(rawBody);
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
});} catch (err) {
mastra.getLogger().error("Helpdesk triage execution failed", { err });
}
})();
return c.json({ accepted: true }, 202);
},
});const resumeTriageRoute = registerApiRoute("/api/triage/resume", {
method: "POST",
handler: async (c) => {
const internalToken = c.req.header("x-internal-secret");
if (!internalToken || internalToken !== process.env.INTERNAL_API_SECRET) {
return c.json({ error: "Unauthorized" }, 401);
}const { runId, reviewerId, finalDecision, reviewerNote } = await c.req.json();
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
});return c.json({ status: resumed.status, result: resumed.result });
},
});
export const mastra = new Mastra({
storage: new PostgresStore({
id: "neon-storage",
connectionString: process.env.DATABASE_URL!,
max: 10,
idleTimeoutMillis: 30000,
connectionTimeoutMillis: 5000,
}),agents: { policyAnalystAgent, brandResponderAgent },
workflows: { returnTriageWorkflow },
server: {
port: Number(process.env.PORT) || 4111,
host: "0.0.0.0",
cors: {
origin: process.env.VERCEL_FRONTEND_URL ? [process.env.VERCEL_FRONTEND_URL] : [],
allowMethods: ["GET", "POST", "OPTIONS"],
allowHeaders: ["Content-Type", "Authorization", "x-internal-secret"],
},apiRoutes: [shopifyWebhookRoute, helpdeskWebhookRoute, resumeTriageRoute],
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
},},
}),
});
