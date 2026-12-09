import { createHash } from "node:crypto"

import type { Lead } from "@/lib/leads"

// Meta Conversions API: the server sends the same Lead event the browser
// Pixel sends, with the lead ID as the event ID, so Meta counts it once
// (deduplication) but still receives it when an ad blocker, a privacy setting
// or an in-app browser stops the Pixel. Personal details are SHA-256 hashed
// before they leave, as Meta requires. Sent only for visitors who accepted
// cookies, the same rule as the Pixel. Setup is in docs/TRACKING.md.

const GRAPH = "https://graph.facebook.com"
const DEFAULT_VERSION = "v26.0"

const PIXEL_ID = process.env.NEXT_PUBLIC_META_PIXEL_ID?.trim()
const VALID_PIXEL_ID = PIXEL_ID && /^\d{8,20}$/.test(PIXEL_ID) ? PIXEL_ID : null

/** What the server knows about the visitor's browser when the form arrives */
export type MetaBrowserContext = {
  ip?: string
  userAgent?: string
  /** The _fbp cookie the Pixel sets */
  fbp?: string
  /** The _fbc cookie the Pixel sets when the visit came from an ad click */
  fbc?: string
  /** The page the form was sent from */
  sourceUrl?: string
}

type Settings = {
  pixelId: string
  token: string
  version: string
  testEventCode?: string
}

function readSettings(): Settings | null {
  const token = process.env.META_CAPI_ACCESS_TOKEN?.trim()
  if (!VALID_PIXEL_ID || !token) return null
  const version = process.env.META_GRAPH_API_VERSION?.trim()
  return {
    pixelId: VALID_PIXEL_ID,
    token,
    version: version && /^v\d+\.\d+$/.test(version) ? version : DEFAULT_VERSION,
    testEventCode: process.env.META_CAPI_TEST_EVENT_CODE?.trim() || undefined,
  }
}

/** True when a token and a valid Pixel ID are set */
export function metaConversionsEnabled() {
  return readSettings() !== null
}

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex")

/** Meta's normalisation, then the hash; empty values are left out */
const hash = (value: string | undefined) =>
  value ? [sha256(value)] : undefined

/** Names: lowercase, no spaces or punctuation */
const normaliseName = (value: string | undefined) =>
  value?.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "") || undefined

/** UK mobile 07700900123 → 447700900123 (country code, digits only) */
const normalisePhone = (mobile: string) =>
  mobile.startsWith("0") ? `44${mobile.slice(1)}` : mobile.replace(/\D/g, "")

const FB_COOKIE = /^fb\.\d\.\d{10,13}\.[\w.-]{1,500}$/

/** Keeps a cookie value only if it looks like one Meta set */
const fbCookie = (value: string | undefined) =>
  value && FB_COOKIE.test(value) ? value : undefined

/**
 * The Lead event for one enquiry. Without the Pixel's _fbc cookie, the click
 * ID is rebuilt from the fbclid the visit landed with, in Meta's format.
 */
export function buildLeadEvent(
  lead: Lead,
  browser: MetaBrowserContext,
  now = Date.now()
) {
  const [first, ...rest] = lead.name.trim().split(/\s+/)
  const fbclid = lead.tracking.fbclid
  const fbc =
    fbCookie(browser.fbc) ??
    (fbclid && /^[\w.-]{1,500}$/.test(fbclid)
      ? `fb.1.${now}.${fbclid}`
      : undefined)

  return {
    event_name: "Lead",
    event_time: Math.floor(now / 1000),
    // The same ID the browser Pixel sends as eventID, so Meta counts one lead
    event_id: lead.leadId,
    action_source: "website",
    event_source_url: browser.sourceUrl,
    user_data: {
      ph: hash(normalisePhone(lead.mobile)),
      em: hash(lead.email.trim().toLowerCase() || undefined),
      fn: hash(normaliseName(first)),
      ln: hash(normaliseName(rest.join(""))),
      country: hash("gb"),
      client_ip_address: browser.ip,
      client_user_agent: browser.userAgent,
      fbp: fbCookie(browser.fbp),
      fbc,
    },
    custom_data: {
      content_name: lead.concern,
      content_category: lead.concernPage,
    },
  }
}

/**
 * Sends the Lead event to Meta. Never throws: a failure is logged by lead ID
 * only (Meta's error text names fields, not values), and the lead itself has
 * already reached the clinic.
 */
export async function sendLeadToMeta(lead: Lead, browser: MetaBrowserContext) {
  const settings = readSettings()
  if (!settings) return

  try {
    const response = await fetch(
      `${GRAPH}/${settings.version}/${settings.pixelId}/events`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The token goes in the body, so it never appears in a logged URL
        body: JSON.stringify({
          data: [buildLeadEvent(lead, browser)],
          access_token: settings.token,
          test_event_code: settings.testEventCode,
        }),
        signal: AbortSignal.timeout(10_000),
      }
    )
    const result = (await response.json().catch(() => ({}))) as {
      events_received?: number
      fbtrace_id?: string
      error?: { message?: string; code?: number; fbtrace_id?: string }
    }
    if (!response.ok || result.error) {
      console.error(
        `[meta] Conversions API rejected lead ${lead.leadId}: ${response.status} ${result.error?.code ?? ""} ${result.error?.message ?? ""} (trace ${result.error?.fbtrace_id ?? result.fbtrace_id ?? "none"})`
      )
      return
    }
    console.info(
      `[meta] Conversions API received lead ${lead.leadId}${settings.testEventCode ? " as a test event" : ""} (trace ${result.fbtrace_id ?? "none"})`
    )
  } catch (error) {
    console.error(
      `[meta] Conversions API failed for lead ${lead.leadId}: ${error instanceof Error ? error.message : error}`
    )
  }
}
