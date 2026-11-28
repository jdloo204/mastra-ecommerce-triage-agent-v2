import { createWorkflow, createStep } from "@mastra/core/workflows";
import { z } from "zod";
import * as cheerio from "cheerio";
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({
  apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
});

async function generateWithFallback(prompt: string, jsonMode = false): Promise<string> {
  const candidateModels: string[] = [];
  try {
    const pager = await ai.models.list();
    for await (const m of pager) {
      const name = (m.name || "").replace("models/", "");
      if (
        name.includes("gemini") &&
        !name.includes("embedding") &&
        !name.includes("image") &&
        !name.includes("tts") &&
        !name.includes("veo")
      ) {
        candidateModels.push(name);
      }
    }
  } catch {
    // Fallback if listing fails
  }

  candidateModels.sort((a, b) => {
    const score = (s: string) => (s.includes("flash") ? 0 : s.includes("pro") ? 1 : 2);
    return score(a) - score(b);
  });

  const modelsToTry = candidateModels.length > 0 ? candidateModels : ["gemini-3.8-flash"];

  let lastError: unknown;
  for (const model of modelsToTry) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await ai.models.generateContent({
          model,
          contents: prompt,
          config: jsonMode ? { responseMimeType: "application/json" } : undefined,
        });
        if (res.text) return res.text.trim();
      } catch (err: any) {
        lastError = err;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastError;
}

const triageInputSchema = z.object({
  storeName: z.string(),
  policyUrl: z.string().url(),
  customerEmail: z.string(),
  manualPolicyText: z.string().optional(),
});

const fetchPolicyStep = createStep({
  id: "fetch-policy",
  inputSchema: triageInputSchema,
  outputSchema: z.object({
    storeName: z.string(),
    customerEmail: z.string(),
    policyText: z.string(),
  }),
  execute: async ({ inputData }) => {
    if (inputData.manualPolicyText && inputData.manualPolicyText.trim().length > 20) {
      return {
        storeName: inputData.storeName,
        customerEmail: inputData.customerEmail,
        policyText: inputData.manualPolicyText.trim().slice(0, 6000),
      };
    }

    let cleanText = "";

    // Attempt 1: Direct HTML fetch + Cheerio
    try {
      const response = await fetch(inputData.policyUrl, {
        signal: AbortSignal.timeout(12000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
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
        cleanText = rawText.replace(/\s+/g, " ").trim().slice(0, 6000);
      }
    } catch {
      // Fall through to reader proxy
    }

    // Attempt 2: Jina Reader Proxy fallback
    if (cleanText.length < 150) {
      try {
        const readerRes = await fetch(`https://jina.ai{inputData.policyUrl}`, {
          signal: AbortSignal.timeout(20000),
          headers: {
            Accept: "text/plain",
            "X-Remove-Selector": "nav, footer, header, .sidebar, #ads",
          },
        });
        if (readerRes.ok) {
          const markdown = await readerRes.text();
          cleanText = markdown.replace(/\s+/g, " ").trim().slice(0, 6000);
        }
      } catch {
        // Fall through to clear error message
      }
    }

    if (!cleanText) {
      throw new Error(
        `Could not auto-scrape ${inputData.policyUrl} (site blocks bots). Copy-paste their return policy text into the optional manualPolicyText field to run immediately.`
      );
    }

    return {
      storeName: inputData.storeName,
      customerEmail: inputData.customerEmail,
      policyText: cleanText,
    };
  },
});

const analyzePolicyStep = createStep({
  id: "analyze-policy",
  inputSchema: z.object({
    storeName: z.string(),
    customerEmail: z.string(),
    policyText: z.string(),
  }),
  outputSchema: z.object({
    decision: z.enum(["ELIGIBLE", "INELIGIBLE", "NEEDS_HUMAN_REVIEW"]),
    reason: z.string(),
    customerEmail: z.string(),
    storeName: z.string(),
  }),
  execute: async ({ inputData }) => {
    const prompt = `You are an e-commerce compliance specialist for ${inputData.storeName}.
Compare the customer's email against the Store Return Policy below.
Respond ONLY with valid JSON matching this schema:
{"decision": "ELIGIBLE" | "INELIGIBLE" | "NEEDS_HUMAN_REVIEW", "reason": "1-2 sentences citing the exact policy window, condition, or fee rules"}

Store Return Policy:
${inputData.policyText}

Customer Email:
${inputData.customerEmail}`;

    const rawJson = await generateWithFallback(prompt, true);
    const parsed = z
      .object({
        decision: z.enum(["ELIGIBLE", "INELIGIBLE", "NEEDS_HUMAN_REVIEW"]),
        reason: z.string(),
      })
      .parse(JSON.parse(rawJson));

    return {
      decision: parsed.decision,
      reason: parsed.reason,
      customerEmail: inputData.customerEmail,
      storeName: inputData.storeName,
    };
  },
});

const draftReplyStep = createStep({
  id: "draft-reply",
  inputSchema: z.object({
    decision: z.enum(["ELIGIBLE", "INELIGIBLE", "NEEDS_HUMAN_REVIEW"]),
    reason: z.string(),
    customerEmail: z.string(),
    storeName: z.string(),
  }),
  outputSchema: z.object({
    decision: z.enum(["ELIGIBLE", "INELIGIBLE", "NEEDS_HUMAN_REVIEW"]),
    reason: z.string(),
    draftReply: z.string(),
  }),
  execute: async ({ inputData }) => {
    const prompt = `You are a helpful customer support representative for ${inputData.storeName}.
Write a polite, clear email reply (under 110 words) to the customer based on the triage decision below.

Decision: ${inputData.decision}
Policy Reasoning: ${inputData.reason}

Customer Email:
${inputData.customerEmail}

Guidelines:
- If ELIGIBLE: Confirm eligibility and outline standard next steps to complete the return.
- If INELIGIBLE: Empathetically explain why the item cannot be returned per store policy.
- If NEEDS_HUMAN_REVIEW: Let the customer know a specialist is reviewing their request and ask for any missing details if applicable.
- Return ONLY the email reply text (no subject line or commentary).`;

    const draftReply = await generateWithFallback(prompt, false);

    return {
      decision: inputData.decision,
      reason: inputData.reason,
      draftReply,
    };
  },
});

export const returnTriageWorkflow = createWorkflow({
  id: "return-triage-workflow",
  inputSchema: triageInputSchema,
  outputSchema: z.object({
    decision: z.enum(["ELIGIBLE", "INELIGIBLE", "NEEDS_HUMAN_REVIEW"]),
    reason: z.string(),
    draftReply: z.string(),
  }),
})
  .then(fetchPolicyStep)
  .then(analyzePolicyStep)
  .then(draftReplyStep)
  .commit();
