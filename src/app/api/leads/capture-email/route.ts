import { NextRequest, NextResponse } from 'next/server';
import { callreadyQuizDb } from '@/lib/callready-quiz-db';
import { dedupCheck } from '@/lib/sds';
import { createCorsResponse, handleCorsOptions } from '@/lib/cors-headers';
import { formatE164, formatPhoneForGHL } from '@/utils/phone-utils';
import * as crypto from 'crypto';
import { sendLeadEvent } from '@/lib/meta-capi-service';
import { validatePhoneWithTrestle, type TrestlePhoneValidationResult } from '@/lib/trestle-phone-validation';
import { classifyPhone } from '@/lib/phone-tier';
import {
  buildWebhookPayload,
  logWebhookDelivery,
  sendLeadToGhl,
} from '@/lib/webhook-delivery';

const SITE_KEY = 'parentsimple.org';

function logPhoneValidationBlock(args: {
  sessionId: string | null;
  phone: string;
  funnelType: string | null;
  pageUrl: string | null;
  userAgent: string | null;
  ipAddress: string | null;
  trestle: TrestlePhoneValidationResult;
  rejectedReason: string | null;
  reasons: string[];
}) {
  const { sessionId, phone, funnelType, pageUrl, userAgent, ipAddress, trestle, rejectedReason, reasons } = args;
  const digits = (phone || '').replace(/\D/g, '');
  const phoneLast4 = digits.length >= 4 ? digits.slice(-4) : null;
  callreadyQuizDb
    .from('analytics_events')
    .insert({
      event_name: 'phone_validation_block',
      event_category: 'validation',
      event_label: SITE_KEY,
      session_id: sessionId || null,
      user_id: sessionId || null,
      page_url: pageUrl || null,
      user_agent: userAgent || null,
      ip_address: ipAddress || null,
      properties: {
        site_key: SITE_KEY,
        funnel_type: funnelType || null,
        path: pageUrl || null,
        tier: 'C',
        blocked: true,
        valid: false,
        line_type: trestle.lineType || null,
        carrier: trestle.carrier || null,
        activity_score: trestle.activityScore ?? null,
        is_prepaid: trestle.isPrepaid ?? null,
        country_code: trestle.countryCode || null,
        rejected_reason: rejectedReason || null,
        reasons: reasons || [],
        phone_last4: phoneLast4,
        blocked_at: 'submit',
      },
    })
    .then(({ error }) => {
      if (error) console.warn('⚠️ phone_validation_block analytics write failed:', error.message);
    });
}

export async function OPTIONS() {
  return handleCorsOptions();
}

// Helper function to hash phone number
function phoneHash(phone: string | null): string | null {
  if (!phone) return null;
  return crypto.createHash('sha256').update(phone).digest('hex');
}

// Helper function to upsert contact
async function upsertContact(email: string, firstName: string | null, lastName: string | null, phone: string | null = null) {
  const emailLower = email?.toLowerCase();
  const normalizedPhone = phone ? formatE164(phone) : null;
  
  // Try to find existing contact by email or phone
  const { data: existingByEmail } = await callreadyQuizDb
    .from('contacts')
    .select('*')
    .eq('email', emailLower)
    .maybeSingle();
  
  // If phone provided, also check by phone_hash
  let existingByPhone = null;
  if (normalizedPhone) {
    const phoneHashVal = phoneHash(normalizedPhone);
    const { data: phoneMatch } = await callreadyQuizDb
      .from('contacts')
      .select('*')
      .eq('phone_hash', phoneHashVal)
      .maybeSingle();
    existingByPhone = phoneMatch;
  }
  
  const existing = existingByEmail || existingByPhone;
  
  if (existing?.id) {
    // Update existing contact with new info
    const updateData: any = {};
    if (firstName && !existing.first_name) updateData.first_name = firstName;
    if (lastName && !existing.last_name) updateData.last_name = lastName;
    if (normalizedPhone && !existing.phone) {
      updateData.phone = normalizedPhone;
      updateData.phone_hash = phoneHash(normalizedPhone);
    }
    if (emailLower && !existing.email) updateData.email = emailLower;
    
    if (Object.keys(updateData).length > 0) {
      const { data: updated } = await callreadyQuizDb
        .from('contacts')
        .update(updateData)
        .eq('id', existing.id)
        .select('*')
        .single();
      return updated || existing;
    }
    return existing;
  }
  
  // Create new contact
  const contactData: any = {
    email: emailLower,
    first_name: firstName,
    last_name: lastName,
    source: 'parentsimple_quiz',
  };
  
  if (normalizedPhone) {
    contactData.phone = normalizedPhone;
    contactData.phone_hash = phoneHash(normalizedPhone);
  }
  
  const { data: newContact, error } = await callreadyQuizDb
    .from('contacts')
    .insert(contactData)
    .select('*')
    .single();
  
  if (error) {
    // Try without optional columns if they don't exist
    if (error.message?.includes('phone_hash') || error.message?.includes('source')) {
      const fallbackData: any = {
        email: emailLower,
        first_name: firstName,
        last_name: lastName,
      };
      if (normalizedPhone) fallbackData.phone = normalizedPhone;
      
      const { data: fallbackContact } = await callreadyQuizDb
        .from('contacts')
        .insert(fallbackData)
        .select('*')
        .single();
      
      if (fallbackContact) return fallbackContact;
    }
    throw error;
  }
  
  return newContact;
}

export async function POST(request: NextRequest) {
  console.log('🟠 [LEAD] Capture-email request received');
  console.log('⏰ [LEAD] Timestamp:', new Date().toISOString());

  try {
    const body = await request.json();
    const { 
      email, 
      firstName, 
      lastName,
      studentFirstName,
      phoneNumber, // Now accepts phone number
      quizAnswers, 
      sessionId, 
      funnelType = 'insurance', // Default for ParentSimple
      zipCode,
      state,
      stateName,
      licensingInfo,
      calculatedResults,
      utmParams,
      metaCookies,
      metaEventId,
      isHealthDq,
      disqualified,
      dqReason,
      testSubmission,
    } = body;

    // WO-1277 Rev 3 reversal (2026-10-27) — the 65+ gate (Rev 1) is removed.
    // Seniors now flow as regular verified life_insurance_us leads so Meta
    // Lead + CAPI + GHL term-agent push all fire; the broker pivots to
    // whole-life / final-expense on the call. age_range is still captured in
    // quiz_answers in case the gate is re-introduced later.
    // WO-1277 Rev 2 (unchanged) — Health screen DQ (cancer, stroke, heart
    // attack, dementia in last 5y): save the lead, skip CAPI + GHL, fire a
    // non-optimized event.
    const isHealthDqFlag =
      Boolean(isHealthDq) || dqReason === 'health_screen_major_condition';
    const isDisqualified = Boolean(disqualified) || isHealthDqFlag;
    const effectiveDqReason = isHealthDqFlag ? 'health_screen_major_condition' : null;
    const skipAgentDelivery = isHealthDqFlag;

    if (!email) {
      return createCorsResponse({ error: 'Email is required' }, 400);
    }

    console.log('🧭 [LEAD] Route summary:', {
      funnelType,
      sessionId: sessionId || null,
      email,
      hasPhone: Boolean(phoneNumber),
      eventId: metaEventId || null,
    });

    const requestPageUrl = request.headers.get('referer') || request.headers.get('referrer') || null;
    const requestUserAgent = request.headers.get('user-agent') || null;
    const requestIpAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      request.headers.get('x-real-ip') ||
      null;

    // Trestle phone re-validation gate. Runs only when a phone is supplied —
    // shadow leads / email-only captures stay unaffected. Tier C returns 422
    // and writes a phone_validation_block row before any lead/contact writes
    // so we don't pollute the table with rejected phones.
    let trestleResult: TrestlePhoneValidationResult | null = null;
    let trestleClassification: ReturnType<typeof classifyPhone> | null = null;
    if (phoneNumber && String(phoneNumber).trim()) {
      try {
        trestleResult = await validatePhoneWithTrestle(String(phoneNumber));
      } catch (validationError) {
        console.error('⚠️ Trestle unavailable — passing lead through unvalidated:', validationError);
        trestleResult = null;
      }

      if (trestleResult) {
        trestleClassification = classifyPhone(trestleResult);
        if (trestleClassification.tier === 'C') {
          logPhoneValidationBlock({
            sessionId: sessionId || null,
            phone: String(phoneNumber),
            funnelType: funnelType || null,
            pageUrl: requestPageUrl,
            userAgent: requestUserAgent,
            ipAddress: requestIpAddress,
            trestle: trestleResult,
            rejectedReason: trestleClassification.rejected_reason || null,
            reasons: trestleClassification.reasons || [],
          });
          return createCorsResponse(
            {
              error: trestleClassification.helper_message || trestleResult.error || 'Please provide a valid mobile phone number.',
              phoneValidation: {
                valid: false,
                error: trestleClassification.helper_message || trestleResult.error || null,
                lineType: trestleResult.lineType,
                rejected_reason: trestleClassification.rejected_reason || null,
                tier: trestleClassification.tier,
                normalizedPhone: trestleResult.normalizedPhone,
              },
            },
            422,
          );
        }
      }
    }

    const isLifeInsuranceUs = funnelType === 'life_insurance_us';

    // Upsert contact (with phone if provided)
    const contact = await upsertContact(email, firstName, lastName, phoneNumber || null);
    const contactId = contact.id || contact;
    console.log('👤 [LEAD] Contact upserted:', contactId);

    // Extract UTM parameters - use null instead of defaults to clearly indicate missing UTM data
    const utmSource = utmParams?.utm_source || null;
    const utmMedium = utmParams?.utm_medium || null;
    const utmCampaign = utmParams?.utm_campaign || null;
    const utmTerm = utmParams?.utm_term || null;
    const utmContent = utmParams?.utm_content || null;
    const utmId = utmParams?.utm_id || null;
    const gclid = utmParams?.gclid || null;
    const fbclid = utmParams?.fbclid || null;
    const msclkid = utmParams?.msclkid || null;

    // Check if a lead row already exists for this session — either a prior
    // capture from the same contact, or a shadow row written by
    // /api/leads/progress while the user was still in the quiz (no
    // contact_id yet). Match on (session_id, funnel_type) so the shadow
    // row gets promoted instead of inserting a duplicate.
    let existingLead = null;
    if (sessionId) {
      const { data: existing } = await callreadyQuizDb
        .from('leads')
        .select('*')
        .eq('session_id', sessionId)
        .eq('funnel_type', funnelType || 'college_consulting')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      existingLead = existing;
      if (existingLead && !existingLead.contact_id) {
        console.log('🪄 [LEAD] Promoting shadow lead:', { leadId: existingLead.id, sessionId });
      }
    }

    // WO-1888 / DDS: SDS decides at the life submit (phone present), before
    // the lead write. Policy is accept — a repeat still goes to the same agent,
    // only tagged and announced in #notifications-leads. A session that
    // already carries a decision keeps it, so a retry never reads as a
    // repeat. Fail-open, bounded at 2s.
    const sds =
      isLifeInsuranceUs && phoneNumber && !existingLead?.sds_disposition
        ? await dedupCheck({
            brand: 'parentsimple.org',
            funnel: 'life_insurance_us',
            phone: trestleResult?.normalizedPhone || String(phoneNumber),
            email,
            session_id: sessionId || null,
            submitted_fields: {
              state: state || null,
              age_range: quizAnswers?.age_range ?? null,
              health_screen: quizAnswers?.health_screen ?? null,
            },
          })
        : null;
    const sdsFields =
      sds && !sds.degraded
        ? {
            sds_identity_id: sds.identity_id,
            sds_disposition: sds.disposition,
            is_duplicate: sds.actions.mark_duplicate === true,
          }
        : {};

    // Get referrer and landing page from request headers
    const referrer = request.headers.get('referer') || request.headers.get('referrer') || null;
    const landingPage = request.headers.get('x-forwarded-url') || request.url || referrer || null;
    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0] ||
      request.headers.get('x-real-ip') ||
      null;
    const userAgent = request.headers.get('user-agent') || null;

    // Server-side EMQ enrichment: cookies are authoritative on this side, since
    // the client is unable to read HttpOnly cookies and may strip values across
    // navigations. Vercel injects geo headers from its edge.
    const fbpFromCookie = request.cookies.get('_fbp')?.value || null;
    const fbcFromCookie = request.cookies.get('_fbc')?.value || null;
    const inferredCity = request.headers.get('x-vercel-ip-city') || null;
    const inferredPostalCode = request.headers.get('x-vercel-ip-postal-code') || null;
    
    // Get user_id from analytics_events if available (for this session)
    let userId = null;
    if (sessionId) {
      const { data: sessionEvent } = await callreadyQuizDb
        .from('analytics_events')
        .select('user_id')
        .eq('session_id', sessionId)
        .not('user_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      userId = sessionEvent?.user_id || email; // Fallback to email if no user_id found
    } else {
      userId = email; // Use email as user_id if no session
    }
    
    // Get contact data for contact JSONB field
    const contactData = {
      email: email,
      phone: phoneNumber || null,
      first_name: firstName,
      last_name: lastName,
      student_first_name: studentFirstName || null,
      zip_code: zipCode || null
    };

    // Insert or update lead (not verified yet - OTP verification comes later)
    // NOTE: Do NOT include optional columns (form_type, attributed_ad_account, profit_center) 
    // as they don't exist in the current schema and will cause PGRST204 errors
    // For life_insurance_us we mark the lead verified at capture-email since
    // the OTP step is removed. Trestle line-type validation is the gate; the
    // GHL push fires below in this same request.
    const verifiedNow = isLifeInsuranceUs && Boolean(phoneNumber);
    const leadStatus = verifiedNow
      ? 'verified'
      : phoneNumber
        ? 'phone_captured'
        : 'email_captured';

    const leadData: any = {
      contact_id: contactId,
      session_id: sessionId,
      site_key: 'parentsimple.org',
      funnel_type: funnelType || 'college_consulting',
      status: leadStatus,
      is_verified: verifiedNow,
      verified_at: verifiedNow ? new Date().toISOString() : null,
      // WO-1277 Rev 2 — write the DQ flag to the real column so reporting can filter without
      // unpacking quiz_answers. The dq_reason text column has a CHECK constraint
      // (leads_dq_reason_check) that doesn't yet accept 'health_screen_major_condition';
      // the specific reason stays in quiz_answers.dq_reason until the companion migration
      // in callready-database widens the enum.
      disqualified: isDisqualified || null,
      zip_code: zipCode,
      state: state,
      state_name: stateName,
      referrer: referrer, // Populate from request headers
      landing_page: landingPage, // Populate from request headers
      user_id: userId, // Populate from analytics_events or email
      contact: contactData, // Populate contact JSONB from contact data
      quiz_answers: {
        // Preserve any progress fields the shadow lead accumulated
        // (progress.last_step, meta_cookies, etc.) by merging the existing
        // row's quiz_answers under the new payload.
        ...(existingLead?.quiz_answers || {}),
        ...quizAnswers,
        student_first_name: studentFirstName || null,
        household_income: quizAnswers?.household_income || null,
        calculated_results: calculatedResults,
        licensing_info: licensingInfo,
        utm_parameters: utmParams || existingLead?.quiz_answers?.utm_parameters || {},
        trestle_phone_validation: trestleResult || existingLead?.quiz_answers?.trestle_phone_validation || null,
        phone_tier: trestleClassification?.tier || existingLead?.quiz_answers?.phone_tier || null,
        phone_tier_reasons: trestleClassification?.reasons || existingLead?.quiz_answers?.phone_tier_reasons || null,
        ...(isDisqualified
          ? { disqualified: true, dq_reason: effectiveDqReason }
          : {}),
        ...(testSubmission ? { test_submission: true } : {}),
      },
      utm_source: utmSource,
      utm_medium: utmMedium,
      utm_campaign: utmCampaign,
      utm_term: utmTerm,
      utm_content: utmContent,
      // WO-1888: a test submission is a test row, so it posts no Slack card,
      // is never billed and stays out of drought baselines.
      is_test: Boolean(testSubmission) || Boolean(existingLead?.is_test),
      ...sdsFields,
      // Note: utm_id, gclid, fbclid, msclkid are stored in quiz_answers.utm_parameters JSONB
      // They are not top-level columns in the leads table schema
      // Optional columns removed - they don't exist in schema:
      // form_type: 'quiz',
      // attributed_ad_account: 'CallReady - Insurance',
      // profit_center: 'ParentSimple.org',
    };

    let lead;
    if (existingLead?.id) {
      // Update existing lead with all new data
      const { data: updated, error: updateError } = await callreadyQuizDb
        .from('leads')
        .update({
          ...leadData,
          id: existingLead.id, // Preserve existing ID
        })
        .eq('id', existingLead.id)
        .select('*')
        .single();

      if (updateError) {
        const errorCode = updateError.code || '';
        const errorMessage = String(updateError.message || updateError.details || '').toLowerCase();
        const isPGRST204 = errorCode === 'PGRST204';
        const mentionsColumn = errorMessage.includes('column') || errorMessage.includes('could not find');
        
        console.log('🟡 [LEAD] Update error, retrying without optional columns:', {
          error: updateError.message || updateError,
          code: errorCode,
          details: updateError.details,
          isPGRST204,
          mentionsColumn
        });
        
        // If it's a schema/column error (PGRST204 or mentions column), remove ALL optional columns and retry
        if (isPGRST204 || mentionsColumn) {
          // Remove all optional columns
          delete leadData.form_type;
          delete leadData.attributed_ad_account;
          delete leadData.profit_center;
          
          console.log('🔄 [LEAD] Retrying update without optional columns');
          
          const { data: fallbackUpdated, error: fallbackError } = await callreadyQuizDb
            .from('leads')
            .update(leadData)
            .eq('id', existingLead.id)
            .select('*')
            .single();
          
          if (fallbackUpdated) {
            lead = fallbackUpdated;
            console.log('🟢 [LEAD] Lead updated (without optional columns):', lead.id);
          } else {
            console.error('🔴 [LEAD] Fallback lead update failed:', fallbackError);
            throw updateError;
          }
        } else {
          throw updateError;
        }
      } else {
        lead = updated || existingLead;
        console.log('🟢 [LEAD] Lead updated:', lead.id);
      }
    } else {
      // Create new lead
      const { data: newLead, error: leadError } = await callreadyQuizDb
        .from('leads')
        .insert(leadData)
        .select('*')
        .single();

      if (leadError) {
        const errorCode = leadError.code || '';
        const errorMessage = String(leadError.message || leadError.details || '').toLowerCase();
        const isPGRST204 = errorCode === 'PGRST204';
        const mentionsColumn = errorMessage.includes('column') || errorMessage.includes('could not find');
        
        console.log('🟡 [LEAD] Creation error, retrying without optional columns:', {
          error: leadError.message || leadError,
          code: errorCode,
          details: leadError.details,
          isPGRST204,
          mentionsColumn
        });
        
        // If it's a schema/column error (PGRST204 or mentions column), remove ALL optional columns and retry
        if (isPGRST204 || mentionsColumn) {
          // Remove all optional columns
          delete leadData.form_type;
          delete leadData.attributed_ad_account;
          delete leadData.profit_center;
          
          console.log('🔄 [LEAD] Retrying create without optional columns');
          
          const { data: fallbackLead, error: fallbackError } = await callreadyQuizDb
            .from('leads')
            .insert(leadData)
            .select('*')
            .single();
          
          if (fallbackLead) {
            lead = fallbackLead;
            console.log('🟢 [LEAD] Lead created (without optional columns):', lead.id);
          } else {
            console.error('🔴 [LEAD] Fallback lead creation failed:', fallbackError);
            throw leadError; // Throw original error
          }
        } else {
          // Not a column error, throw it
          throw leadError;
        }
      } else {
        lead = newLead;
        console.log('🟢 [LEAD] Lead created:', lead.id);
      }
    }

    // WO-1888: point the SDS scope at this row. Never blocks the lead.
    if (lead?.id && sds?.scope_id && !sds.degraded) {
      const { error: attachErr } = await callreadyQuizDb.rpc('sds_attach_lead', {
        p_scope_id: sds.scope_id,
        p_lead_id: lead.id,
        p_disposition: sds.disposition,
      });
      if (attachErr) console.warn('⚠️ [LEAD] sds_attach_lead failed:', attachErr.message);
    }

    if (lead?.id) {
      if (funnelType === 'life_insurance_us' && !skipAgentDelivery) {
        try {
          console.log('🟣 [LEAD] Dispatching Meta CAPI Lead:', {
            funnelType,
            leadId: lead.id,
            sessionId: sessionId || null,
            eventId: metaEventId || null,
            email,
          });

          const capiResult = await sendLeadEvent({
            leadId: lead.id,
            eventId: metaEventId || undefined,
            email,
            phone: phoneNumber || null,
            firstName: firstName || null,
            lastName: lastName || null,
            // Server cookies win over client-passed values — see comment above.
            fbp: fbpFromCookie || metaCookies?.fbp || null,
            fbc: fbcFromCookie || metaCookies?.fbc || null,
            fbLoginId: metaCookies?.fbLoginId || null,
            ipAddress,
            userAgent,
            externalId: sessionId || null,
            city: inferredCity,
            state: state || null,
            zipCode: zipCode || inferredPostalCode || null,
            country: 'us',
            value: 0,
            currency: 'USD',
            customData: {
              funnel_type: funnelType,
              state,
              zip_code: zipCode,
            },
            eventSourceUrl: referrer || request.url,
            funnelType,
          });

          if (!capiResult.success) {
            console.error('🔴 [LEAD] Meta CAPI Lead failed:', capiResult.error);
          } else {
            console.log('🟢 [LEAD] Meta CAPI Lead sent:', capiResult.eventId);
          }
        } catch (capiError) {
          console.error('💥 [LEAD] Meta CAPI Lead exception:', capiError);
        }
      } else if (funnelType === 'life_insurance_us' && skipAgentDelivery) {
        console.log('⚪ [LEAD] Skipping Meta CAPI Lead — DQ gate:', {
          leadId: lead.id,
          sessionId: sessionId || null,
          dqReason: effectiveDqReason,
        });
      } else {
        console.log('⚪ [LEAD] CAPI deferred to OTP verification for funnel:', {
          funnelType,
          leadId: lead.id,
        });
      }

      // GHL push for life_insurance_us happens here — OTP step is removed,
      // Trestle line-type validation above is the gate. Other funnels still
      // route through /api/leads/verify-otp-and-send-to-ghl.
      // DQ gate (WO-1277 Rev 2): skip term-agent delivery for leads who
      // flagged a major health condition on the screening step. The 65+ gate
      // (Rev 1) was reversed on 2026-10-27 — seniors now reach the broker.
      if (verifiedNow && phoneNumber && skipAgentDelivery) {
        console.log('⏭️ [LEAD] Skipping GHL term-agent push — DQ gate:', {
          leadId: lead.id,
          dqReason: effectiveDqReason,
        });
      }
      if (verifiedNow && phoneNumber && !skipAgentDelivery) {
        try {
          const householdIncome =
            quizAnswers?.household_income ?? lead.quiz_answers?.household_income ?? null;
          const webhookPayload = buildWebhookPayload({
            firstName: firstName || '',
            lastName: lastName || '',
            email,
            phone: formatPhoneForGHL(phoneNumber),
            zipCode: zipCode || lead.zip_code || '',
            state: state || lead.state || '',
            stateName: stateName || lead.state_name || '',
            householdIncome,
            funnelType,
            quizAnswers: {
              ...(lead.quiz_answers || quizAnswers || {}),
              household_income: householdIncome,
            },
            calculatedResults,
            licensingInfo,
            leadScore:
              calculatedResults?.totalScore || calculatedResults?.readiness_score || 0,
            utmParams: utmParams || lead.quiz_answers?.utm_parameters || {},
            sessionId: sessionId || undefined,
            ipAddress: ipAddress || undefined,
            userAgent: userAgent || undefined,
          });

          console.log('📤 [LEAD] Sending life_insurance_us lead to GHL:', { leadId: lead.id });
          const deliveryResult = await sendLeadToGhl(webhookPayload, true);

          await logWebhookDelivery(
            lead.id,
            contactId,
            sessionId || '',
            deliveryResult,
            webhookPayload,
            utmParams,
          );

          if (deliveryResult.ghl?.success) {
            console.log('✅ [LEAD] GHL delivery succeeded:', { leadId: lead.id });
          } else {
            console.error('❌ [LEAD] GHL delivery failed:', deliveryResult);
          }
        } catch (ghlError) {
          console.error('💥 [LEAD] GHL push exception:', ghlError);
        }
      }
    }

    // Save to analytics_events for retargeting
    const eventName = phoneNumber ? 'lead_captured' : 'email_captured';
    const { data: event, error } = await callreadyQuizDb
      .from('analytics_events')
      .insert({
        event_name: eventName,
        event_category: 'lead_generation',
        event_label: 'parentsimple_quiz',
        user_id: email,
        session_id: sessionId,
        page_url: request.headers.get('referer'),
        user_agent: request.headers.get('user-agent'),
        ip_address: request.headers.get('x-forwarded-for') || request.headers.get('x-real-ip'),
        // Store UTM parameters in top-level fields for easy querying (only columns that exist in schema)
        utm_source: utmSource,
        utm_medium: utmMedium,
        utm_campaign: utmCampaign,
        utm_term: utmTerm,
        utm_content: utmContent,
        // Note: utm_id, gclid, fbclid, msclkid are stored in properties.utm_parameters JSONB
        // They are not top-level columns in the analytics_events table schema
        properties: {
          site_key: 'parentsimple.org',
          email,
          first_name: firstName,
          last_name: lastName,
          phone: phoneNumber || null,
          quiz_answers: quizAnswers,
          calculated_results: calculatedResults,
          funnel_type: funnelType || 'college_consulting',
          zip_code: zipCode,
          state: state,
          state_name: stateName,
          licensing_info: licensingInfo,
          status: phoneNumber ? 'lead_captured' : 'email_captured_for_retargeting',
          is_verified: false,
          utm_parameters: utmParams || {} // Store full UTM object in properties
        }
      })
      .select()
      .single();

    if (error) {
      console.error('🟡 [LEAD] Analytics event save failed (non-critical):', error);
    } else {
      console.log('🟢 [LEAD] Analytics event saved:', event.id);
    }

    return createCorsResponse({ 
      success: true, 
      eventId: event?.id,
      contactId,
      leadId: lead?.id,
      isVerified: false // Will be true after OTP verification
    });

  } catch (error: any) {
    console.error('💥 [LEAD] Capture-email exception:', {
      error: error.message || error,
      stack: error.stack,
      details: error.details || error.hint || 'No additional details',
      code: error.code,
      timestamp: new Date().toISOString()
    });
    return createCorsResponse({ 
      error: 'Internal server error', 
      details: error.message || 'Unknown error',
      code: error.code 
    }, 500);
  }
}
