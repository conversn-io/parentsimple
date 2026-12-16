/**
 * SDS — Network Dedup & Suppression Service client (WO-1888; service WO-907).
 *
 * This file holds no dedup logic. The rule (30-day window, accept vs reject,
 * what counts as a repeat) lives once, in the CRM's `sds.brand_policy`. For
 * parentsimple.org/life_insurance_us that policy is `accept`: a repeat is still
 * delivered to the same agent — SDS only identifies and tags them so
 * #notifications-leads can say so. Contract:
 * callready-database/supabase/functions/sds-dedup/CONTRACT.md
 *
 * FAIL-OPEN. A dedup service that is down must never cost a lead. Every path
 * returns a synthetic NEW on failure and the funnel behaves exactly as it did
 * before SDS existed.
 */
import { callreadyQuizDb } from '@/lib/callready-quiz-db';

/** 2s is generous: the decision itself runs in single-digit ms. */
const TIMEOUT_MS = 2000;

export type SdsDisposition = 'NEW' | 'DUPLICATE' | 'UPDATE_SUPERSEDE';

export interface SdsDecision {
  disposition: SdsDisposition;
  reason: string;
  decision_id: number | null;
  identity_id: string | null;
  scope_id: string | null;
  existing_lead_id: string | null;
  submission_count?: number;
  degraded: boolean;
  actions: {
    mark_duplicate: boolean;
    post_to_buyer: boolean;
    [k: string]: unknown;
  };
}

function degradedNew(reason: string): SdsDecision {
  return {
    disposition: 'NEW',
    reason,
    decision_id: null,
    identity_id: null,
    scope_id: null,
    existing_lead_id: null,
    degraded: true,
    actions: { mark_duplicate: false, post_to_buyer: true },
  };
}

export async function dedupCheck(input: {
  brand: string;
  funnel: string;
  phone?: string | null;
  email?: string | null;
  submitted_fields?: Record<string, unknown>;
  session_id?: string | null;
}): Promise<SdsDecision> {
  try {
    const call = callreadyQuizDb.functions.invoke('sds-dedup/check', { body: input });
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout after ${TIMEOUT_MS}ms`)), TIMEOUT_MS),
    );
    const { data, error } = (await Promise.race([call, timeout])) as {
      data: SdsDecision | null;
      error: Error | null;
    };
    if (error) throw error;
    if (!data?.actions) throw new Error('malformed decision');
    return data;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.warn(`🧬 [sds] failing open | funnel=${input.funnel} | ${msg}`);
    return degradedNew(`sds_call_failed: ${msg.slice(0, 200)}`);
  }
}

/**
 * The properties a lead_submit event carries so rr_upsert_lead_from_event
 * stamps the decision on the leads row and attaches the SDS scope.
 */
export function sdsEventProperties(d: SdsDecision) {
  return {
    sds_identity_id: d.identity_id,
    sds_scope_id: d.scope_id,
    sds_disposition: d.degraded ? null : d.disposition,
    sds_is_duplicate: d.actions.mark_duplicate === true,
    sds_reason: d.reason,
    sds_degraded: d.degraded,
  };
}
