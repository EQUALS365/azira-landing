"use server"

import { cookies, headers } from "next/headers"
import { after } from "next/server"

import { getConcern, site } from "@/content"
import { enquirySchema, errorSummary, fieldErrors } from "@/lib/enquiry-schema"
import { readValues, type EnquiryState } from "@/lib/enquiry-values"
import { deliverLead, readHiddenFields, type Lead } from "@/lib/leads"
import {
  metaConversionsEnabled,
  sendLeadToMeta,
  type MetaBrowserContext,
} from "@/lib/meta-conversions"

export async function submitEnquiry(
  _previous: EnquiryState,
  formData: FormData
): Promise<EnquiryState> {
  const values = readValues(formData)

  // Honeypot: people never see this field, so anything in it is a bot.
  // Report success so the bot learns nothing.
  if (String(formData.get("company") ?? "")) {
    return { status: "success", firstName: "", mobile: "", leadId: "" }
  }

  const page = getConcern(String(formData.get("slug") ?? ""))
  if (!page) {
    return {
      status: "error",
      message: "Something went wrong with this form. Please call the clinic.",
      fieldErrors: {},
      values,
    }
  }

  // The same schema the form already checked in the browser
  const parsed = enquirySchema(page.form).safeParse(values)
  if (!parsed.success) {
    const errors = fieldErrors(parsed.error)
    return {
      status: "error",
      message: errorSummary(Object.keys(errors).length),
      fieldErrors: errors,
      values,
    }
  }

  // The lowest "from" price on the page, so the CRM can value the lead
  const prices = page.treatments.items.flatMap((t) =>
    t.fromPrice === null ? [] : [t.fromPrice]
  )

  const leadId = crypto.randomUUID()
  const lead: Lead = {
    ...parsed.data,
    ...readHiddenFields(formData),
    leadId,
    receivedAt: new Date().toISOString(),
    clinic: site.clinic.name,
    concernPage: page.concern,
    fromPrice: prices.length ? Math.min(...prices) : undefined,
  }
  const { ok } = await deliverLead(lead)

  if (!ok) {
    return {
      status: "error",
      message:
        "We couldn't send your enquiry just now. Please try again, or call the clinic.",
      fieldErrors: {},
      values,
    }
  }

  // Tell Meta about the lead from the server too, after the visitor has their
  // answer. Only with cookie consent, the same rule as the browser Pixel.
  if (formData.get("consent") === "granted" && metaConversionsEnabled()) {
    const browser = await readBrowserContext()
    after(() => sendLeadToMeta(lead, browser))
  }

  return {
    status: "success",
    firstName: parsed.data.name.split(/\s+/)[0],
    mobile: parsed.data.mobile,
    leadId,
  }
}

/** The visitor's browser details Meta uses to match the lead to an ad click */
async function readBrowserContext(): Promise<MetaBrowserContext> {
  const [headerList, cookieStore] = await Promise.all([headers(), cookies()])
  const forwarded = headerList.get("x-forwarded-for")?.split(",")[0]?.trim()
  let sourceUrl: string | undefined
  try {
    const referer = new URL(headerList.get("referer") ?? "")
    if (referer.protocol === "https:" || referer.protocol === "http:") {
      sourceUrl = referer.href.slice(0, 1000)
    }
  } catch {
    // No referer: Meta accepts the event without a source URL
  }
  return {
    ip: forwarded || headerList.get("x-real-ip") || undefined,
    userAgent: headerList.get("user-agent")?.slice(0, 500) || undefined,
    fbp: cookieStore.get("_fbp")?.value,
    fbc: cookieStore.get("_fbc")?.value,
    sourceUrl,
  }
}
