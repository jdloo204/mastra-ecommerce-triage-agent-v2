import crypto from "node:crypto";
import { Pool } from "pg";

export const appPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost")
    ? undefined
    : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

let schemaReady: Promise<void> | null = null;

function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = appPool
      .query(`
        CREATE TABLE IF NOT EXISTS webhook_events (
          event_id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS triage_review_queue (
          run_id TEXT PRIMARY KEY,
          ticket_id TEXT NOT NULL,
          store_name TEXT NOT NULL,
          proposed_reason TEXT NOT NULL,
          confidence NUMERIC(4, 3),
          status TEXT NOT NULL DEFAULT 'PENDING',
          reviewed_by TEXT,
          final_decision TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          resolved_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_triage_review_queue_status_store
          ON triage_review_queue (status, store_name, created_at DESC);
      `)
      .then(() => undefined)
      .catch((err) => {
        schemaReady = null;
        throw err;
      });
  }
  return schemaReady;
}

export function verifyBearerOrToken(provided?: string, expected?: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function claimWebhookEvent(eventId: string, source: string): Promise<boolean> {
  await ensureSchema();
  const result = await appPool.query(
    `INSERT INTO webhook_events (event_id, source)
     VALUES ($1, $2)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [eventId, source],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function enqueueSuspendedReview(params: {
  runId: string;
  ticketId: string;
  storeName: string;
  proposedReason: string;
  confidence?: number;
}): Promise<void> {
  await ensureSchema();
  await appPool.query(
    `INSERT INTO triage_review_queue (
       run_id, ticket_id, store_name, proposed_reason, confidence, status
     )
     VALUES ($1, $2, $3, $4, $5, 'PENDING')
     ON CONFLICT (run_id) DO NOTHING`,
    [
      params.runId,
      params.ticketId,
      params.storeName,
      params.proposedReason,
      params.confidence ?? null,
    ],
  );
}

export async function markReviewResolved(params: {
  runId: string;
  reviewerId: string;
  finalDecision: "ELIGIBLE" | "INELIGIBLE";
}): Promise<void> {
  await ensureSchema();
  await appPool.query(
    `UPDATE triage_review_queue
     SET status = 'RESOLVED',
         reviewed_by = $2,
         final_decision = $3,
         resolved_at = NOW()
     WHERE run_id = $1`,
    [params.runId, params.reviewerId, params.finalDecision],
  );
}
